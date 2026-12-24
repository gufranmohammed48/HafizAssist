/**
 * Recite Al Quran's feedback engine, not a judgement supplied by the SDK.
 * Implements https://sdk.quranlab.ai/docs/engine against whole, finished takes.
 * All fitted weights, cuts, statuses and thresholds come from the loaded model.
 * Live decoded tokens belong to the position tracker and never enter this judge.
 */
const NEG = Number.NEGATIVE_INFINITY;
const SITE_PRESETS = ['strict', 'balanced', 'sensitive', 'very_sensitive'];
const LENGTH_PRESETS = ['strict', 'balanced'];
const WORD_PRESETS = ['strict', 'general', 'beginner'];
const isVowel = id => id >= 31 && id <= 36;
const isConsonant = id => id >= 2 && id <= 30;
const isSite = id => id >= 2 && id <= 29;

function add(a, b) {
  if (a === NEG) return b;
  if (b === NEG) return a;
  const hi = Math.max(a, b);
  return hi + Math.log1p(Math.exp(Math.min(a, b) - hi));
}
const add3 = (a, b, c) => add(add(a, b), c);
const clip = (x, limits) => Math.max(limits[0], Math.min(limits[1], x));
const allowed = (status, name, chosen) => status === 'validated' ||
  ((status === 'experimental' || status === 'unverified') && chosen.has(name));

function readHead(heads, name, required = false) {
  const head = typeof heads?.get === 'function' ? heads.get(name) : heads?.[name];
  if (!head && !required) return null;
  if (!head || !Number.isInteger(head.frames) || !Number.isInteger(head.classes) ||
      head.frames < 1 || head.classes < 1 || !head.values ||
      head.values.length !== head.frames * head.classes) {
    throw new Error(`Whole-take head ${name} is unavailable or malformed.`);
  }
  return head;
}

function prepareHead(head, mergeBar) {
  if (head.classes !== 38) throw new Error('This engine requires the 38-token tj3 vocabulary.');
  const values = Float64Array.from(head.values);
  for (let t = 0; t < head.frames; t++) {
    const offset = t * head.classes;
    if (mergeBar) {
      values[offset] = add(values[offset], values[offset + 1]);
      values[offset + 1] = NEG;
    }
  }
  return { ...head, values };
}

/** Exact CTC forward/backward, with the suffix excluding its current emission. */
function lattice(head, path) {
  const { frames: T, classes: C, values: H } = head;
  const S = 2 * path.length + 1;
  const labels = new Int16Array(S);
  for (let i = 0; i < path.length; i++) labels[2 * i + 1] = path[i];
  const forward = new Float64Array(T * S).fill(NEG);
  const backward = new Float64Array(T * S).fill(NEG);
  forward[0] = H[0];
  if (path.length) forward[1] = H[path[0]];
  for (let t = 1; t < T; t++) {
    const prev = (t - 1) * S;
    const row = t * S;
    const h = t * C;
    for (let s = 0; s < S; s++) {
      let sum = forward[prev + s];
      if (s > 0) sum = add(sum, forward[prev + s - 1]);
      if (s > 1 && labels[s] !== 0 && labels[s] !== labels[s - 2]) {
        sum = add(sum, forward[prev + s - 2]);
      }
      forward[row + s] = sum + H[h + labels[s]];
    }
  }
  const end = (T - 1) * S;
  backward[end + S - 1] = 0;
  if (S > 1) backward[end + S - 2] = 0;
  for (let t = T - 2; t >= 0; t--) {
    const row = t * S;
    const next = (t + 1) * S;
    const h = (t + 1) * C;
    for (let s = 0; s < S; s++) {
      let sum = backward[next + s] + H[h + labels[s]];
      if (s + 1 < S) sum = add(sum, backward[next + s + 1] + H[h + labels[s + 1]]);
      if (s + 2 < S && labels[s + 2] !== 0 && labels[s] !== labels[s + 2]) {
        sum = add(sum, backward[next + s + 2] + H[h + labels[s + 2]]);
      }
      backward[row + s] = sum;
    }
  }
  const ll = S === 1 ? forward[end] : add(forward[end + S - 1], forward[end + S - 2]);
  return { head, path, labels, S, forward, backward, ll };
}

/**
 * Exact window splice. Prefix/suffix tables are reused; only changed states are
 * propagated over every frame. No time band, beam, or heuristic cuts are used.
 */
function windowLikelihood(base, start, end, replacement) {
  const { head: { frames: T, classes: C, values: H }, path, S, forward: F, backward: B } = base;
  const leftBlank = 2 * start;
  const leftToken = leftBlank - 1;
  const suffix = end < path.length;
  const rightToken = 2 * end + 1;
  const rightId = path[end];
  const m = replacement.length;
  let total = NEG;
  if (!m) {
    if (!suffix) {
      const row = (T - 1) * S;
      return leftToken >= 0 ? add(F[row + leftBlank], F[row + leftToken]) : F[row];
    }
    // All paths cross into the first shared suffix unit once, at frame t.
    for (let t = 0; t < T; t++) {
      let entering = t === 0 && start === 0 ? 0 : NEG;
      if (t) {
        const prev = (t - 1) * S;
        entering = F[prev + leftBlank];
        if (leftToken >= 0 && path[start - 1] !== rightId) entering = add(entering, F[prev + leftToken]);
      }
      total = add(total, entering + H[t * C + rightId] + B[t * S + rightToken]);
    }
    return total;
  }
  // Local first unit, blank, next unit, ... final blank. Shared left blank
  // remains in the original prefix and is never counted a second time here.
  const L = 2 * m;
  const labels = new Int16Array(L);
  for (let i = 0; i < m; i++) labels[2 * i] = replacement[i];
  let prev = new Float64Array(L).fill(NEG);
  let next = new Float64Array(L).fill(NEG);
  for (let t = 0; t < T; t++) {
    const h = t * C;
    // Exit before updating local states: it consumes this frame in the suffix.
    if (suffix && t) {
      let entering = prev[L - 1];
      if (replacement[m - 1] !== rightId) entering = add(entering, prev[L - 2]);
      total = add(total, entering + H[h + rightId] + B[t * S + rightToken]);
    }
    let entering = t === 0 && start === 0 ? 0 : NEG;
    if (t) {
      const row = (t - 1) * S;
      entering = F[row + leftBlank];
      if (leftToken >= 0 && path[start - 1] !== replacement[0]) {
        entering = add(entering, F[row + leftToken]);
      }
    }
    next[0] = add(prev[0], entering) + H[h + replacement[0]];
    for (let s = 1; s < L; s++) {
      let sum = add(prev[s], prev[s - 1]);
      if (s > 1 && labels[s] !== 0 && labels[s] !== labels[s - 2]) sum = add(sum, prev[s - 2]);
      next[s] = sum + H[h + labels[s]];
    }
    [prev, next] = [next, prev];
  }
  return suffix ? total : add(prev[L - 1], prev[L - 2]);
}

/** Full forward, exported solely to check the optimized splice numerically. */
export function quranLabCtcLikelihood(head, path) {
  return lattice(prepareHead(head, false), path).ll;
}

/** Numerical gate for the exact prefix/suffix splice; no fitted constants. */
export function quranLabCtcWindowLikelihood(head, path, start, end, replacement) {
  return windowLikelihood(lattice(prepareHead(head, false), path), start, end, replacement);
}

function editClass(kind, before, after) {
  if (kind === 'ins') return 'vowel_ins';
  if (kind === 'del') return isVowel(before) ? 'vowel_del' : 'cons_del';
  if (!isVowel(before)) return 'cons_sub';
  if ((before <= 33 && after === before + 3) || (before >= 34 && after === before - 3)) {
    return before <= 33 ? 'short_to_long' : 'long_to_short';
  }
  return 'vowel_sub';
}

function* edits(window, tokens) {
  for (let p = 0; p < window.length; p++) {
    const before = window[p];
    const low = isVowel(before) ? 31 : 2;
    const high = isVowel(before) ? 36 : 30;
    for (let id = low; id <= high; id++) {
      if (id === before) continue;
      const alternative = window.slice();
      alternative[p] = id;
      yield { kind: 'sub', p, before, after: id, class: editClass('sub', before, id), alternative, label: `sub${p}:${tokens[id] ?? id}` };
    }
    const alternative = [...window.slice(0, p), ...window.slice(p + 1)];
    yield { kind: 'del', p, before, class: editClass('del', before), alternative, label: `del${p}` };
    if (isConsonant(before) && !isVowel(window[p + 1])) {
      for (let id = 31; id <= 36; id++) {
        yield { kind: 'ins', p, before, after: id, class: 'vowel_ins',
          alternative: [...window.slice(0, p + 1), id, ...window.slice(p + 1)], label: `ins${p}:${tokens[id] ?? id}` };
      }
    }
  }
}

function timingSpans(head, path, words) {
  if (!head) return path.map((_, i) => [i, null, null]);
  const { frames: T, classes: C, values: H } = head;
  const labels = [0];
  const unitOf = [-1];
  for (let i = 0; i < path.length; i++) {
    labels.push(path[i]); unitOf.push(i);
    if (i === path.length - 1 || words[i] !== words[i + 1]) {
      labels.push(0); unitOf.push(-1);
    }
  }
  const S = labels.length;
  let prev = new Float64Array(S).fill(NEG);
  let next = new Float64Array(S).fill(NEG);
  const trace = new Uint8Array(T * S);
  prev[0] = H[0];
  if (path.length) prev[1] = H[path[0]];
  for (let t = 1; t < T; t++) {
    for (let s = 0; s < S; s++) {
      let score = prev[s];
      let move = 0;
      if (s > 0 && prev[s - 1] > score) { score = prev[s - 1]; move = 1; }
      if (s > 1 && labels[s - 1] === 0 && labels[s] !== 0 && prev[s - 2] > score) {
        score = prev[s - 2]; move = 2;
      }
      next[s] = score + H[t * C + labels[s]];
      trace[t * S + s] = move;
    }
    [prev, next] = [next, prev];
  }
  let state = S - 1;
  if (S > 1 && prev[S - 2] > prev[S - 1]) state = S - 2;
  if (!Number.isFinite(prev[state])) return path.map((_, i) => [i, null, null]);
  const spans = path.map((_, i) => [i, null, null]);
  for (let t = T - 1; t >= 0; t--) {
    const unit = unitOf[state];
    if (unit >= 0) {
      spans[unit][1] = t;
      if (spans[unit][2] === null) spans[unit][2] = t + 1;
    }
    if (t) state -= trace[t * S + state];
  }
  return spans;
}

const median = values => {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

function mean(head, first, end, columns) {
  if (!head || first === null || end === null || first >= head.frames) return null;
  const stop = Math.min(head.frames, end);
  if (stop <= first) return null;
  let sum = 0;
  for (let t = first; t < stop; t++) for (const col of columns) sum += head.values[t * head.classes + col];
  return sum / (stop - first);
}

function lengthReadout(path, pathWords, spans, entries, context, chosen, maddSet) {
  const cfg = context.madd;
  const durations = path.flatMap((id, i) => id >= 31 && id <= 33 && spans[i][1] !== null
    ? [spans[i][2] - spans[i][1]] : []);
  const middle = durations.length >= cfg?.min_short_vowels ? median(durations) : null;
  const byUnit = new Map(entries.map(e => [e.unit, e]));
  const items = [];
  const lastWord = pathWords.at(-1);
  for (let i = 0; i < path.length; i++) {
    if (path[i] < 34 || path[i] > 36) continue;
    const supplied = byUnit.get(i);
    let cls = supplied?.class;
    let scoring = supplied?.scoring?.slice();
    let atStop = false;
    if ((!supplied || cls === 'fixed2') && pathWords[i] === lastWord &&
        i === path.length - 2 && isSite(path[i + 1])) {
      cls = 'free'; scoring = [2, 4, 6]; atStop = true;
    }
    if (!cls || !Array.isArray(scoring)) continue;
    const ratio = middle > 0 && spans[i][1] !== null ? (spans[i][2] - spans[i][1]) / middle : null;
    const count = {};
    const flagged = {};
    const timing = {};
    for (const preset of new Set([...LENGTH_PRESETS, maddSet])) {
      const cuts = cfg?.preset_cuts?.[preset]?.[cls] ?? cfg?.cuts?.[cls] ?? cfg?.preset_cuts?.[preset]?.free ?? cfg?.cuts?.free;
      if (ratio === null || !cuts || !Number.isFinite(cuts['2|4']) || !Number.isFinite(cuts['4|6'])) count[preset] = null;
      else {
        const upper = Math.max(cuts['2|4'], cuts['4|6']);
        count[preset] = ratio < cuts['2|4'] ? 2 : ratio < upper ? 4 : 6;
      }
      const mayShow = allowed(cfg?.status, 'madd', chosen) &&
        (cls !== 'lazim' || allowed(cfg?.cuts?.lazim?.status, 'lazim', chosen));
      flagged[preset] = count[preset] !== null && mayShow && !scoring.includes(count[preset]);
      if (preset === maddSet) {
        const cutsAvailable = Number.isFinite(cuts?.['2|4']) && Number.isFinite(cuts?.['4|6']);
        timing.status = cfg?.status ?? null;
        timing.classStatus = cls === 'lazim' ? cfg?.cuts?.lazim?.status ?? null : null;
        timing.ratioCutoffs = cutsAvailable ? { twoToFour: cuts['2|4'], fourToSix: Math.max(cuts['2|4'], cuts['4|6']) } : null;
        timing.reason = !mayShow ? 'Disabled for this calibration or rule class'
          : spans[i][1] === null ? 'No aligned timing span'
          : middle === null ? 'Too few aligned short vowels to estimate pace'
          : middle <= 0 ? 'Unusable short-vowel median'
          : !cutsAvailable ? 'Calibrated ratio cutoffs unavailable'
          : flagged[preset] ? 'Estimated count falls outside the allowed counts'
          : 'Estimated count is allowed';
      }
    }
    items.push({ i, class: cls, scoring, aared_at_stop: atStop, ratio, count, flagged, timing });
  }
  return { short_vowel_median_frames: middle, preset: maddSet, shortVowelsMeasured: durations.length, shortVowelsRequired: cfg?.min_short_vowels ?? null, items };
}

/**
 * Inputs match the documented engine. `words` is parallel to units (including
 * bars), as returned by model.reference.units(). `tokens` is model.tokens.
 * `flags` contains only the requested preset's permitted checks; other details
 * are numerical evidence for the official vector gate, never live feedback.
 */
export function evaluateQuranLabTake({ heads, calibration, context: contextName,
  units, words, lengthening = [], geminate = [], preset = 'strict', maddPreset, optIn = [], tokens = [] }) {
  if (!calibration) return { available: false, reason: 'calibration_unavailable', flags: [] };
  const text = calibration.json ?? calibration;
  const cal = typeof text === 'string' ? JSON.parse(text) : text;
  const context = cal.contexts?.[contextName];
  if (!context) return { available: false, reason: 'calibration_context_unavailable', flags: [] };
  if (!Array.isArray(units) && !ArrayBuffer.isView(units)) throw new Error('Expected reference units are required.');
  if (!words || words.length !== units.length) throw new Error('Reference words must be parallel to reference units.');
  const path = [];
  const pathWord = [];
  for (let i = 0; i < units.length; i++) {
    if (units[i] === 1) continue;
    if (!Number.isInteger(units[i]) || units[i] < 2 || units[i] > 37) throw new Error('Unexpected reference unit.');
    path.push(units[i]); pathWord.push(words[i]);
  }
  if (!path.length) return { available: false, reason: 'reference_empty', flags: [] };
  const chosen = new Set(optIn);
  const tokenNames = typeof tokens?.name === 'function'
    ? Array.from({ length: tokens.count }, (_, id) => tokens.name(id)) : tokens;
  const fusion = context.fusion;
  if (!fusion?.a || !Array.isArray(fusion.clip)) return { available: false, reason: 'fusion_unavailable', flags: [] };
  const A = lattice(prepareHead(readHead(heads, 'log_probs', true), false), path);
  const B = lattice(prepareHead(readHead(heads, 'inter1_log_probs', true), true), path);
  if (A.head.frames !== B.head.frames) throw new Error('The two whole-take CTC heads have different frame counts.');
  if (!Number.isFinite(A.ll) || !Number.isFinite(B.ll)) return { available: false, reason: 'reference_unalignable', flags: [] };
  const cache = new Map();
  function evidence(start, edit) {
    const index = start + edit.p;
    const key = `${edit.kind}:${index}:${edit.after ?? ''}`;
    if (cache.has(key)) return cache.get(key);
    let replacement;
    if (edit.kind === 'sub') replacement = [edit.after];
    else if (edit.kind === 'ins') replacement = [path[index], edit.after];
    else replacement = [];
    const llrA = windowLikelihood(A, index, index + 1, replacement) - A.ll;
    const llrB = windowLikelihood(B, index, index + 1, replacement) - B.ll;
    const weight = fusion.a[edit.class] ?? fusion.a.default;
    if (!Number.isFinite(weight)) throw new Error(`Calibration has no fusion weight for ${edit.class}.`);
    let fused = weight * llrA + (1 - weight) * llrB;
    if (Number.isNaN(fused)) fused = fusion.clip[0];
    const result = { llr_log_probs: clip(llrA, fusion.clip), llr_inter1: clip(llrB, fusion.clip), fused: clip(fused, fusion.clip) };
    cache.set(key, result);
    return result;
  }
  const sites = [];
  const mustFlag = Object.fromEntries(SITE_PRESETS.map(p => [p, []]));
  for (let i = 0; i < path.length; i++) {
    if (!isSite(path[i])) continue;
    const width = isVowel(path[i + 1]) ? 2 : 1;
    const window = path.slice(i, i + width);
    const best = {};
    for (const edit of edits(window, tokenNames)) {
      const value = evidence(i, edit);
      if (!best[edit.class] || value.fused > best[edit.class].fused) {
        best[edit.class] = { alternative: edit.alternative, label: edit.label, ...value };
      }
    }
    const flagged = {};
    for (const set of SITE_PRESETS) {
      const classes = [];
      let siteClass = null;
      for (const cls of cal.classes) {
        const cfg = context.sites?.[cls];
        const value = best[cls];
        if (!value || !allowed(cfg?.status, cls, chosen) || !(value.fused > cfg?.thresholds?.[set])) continue;
        classes.push(cls);
        if (siteClass === null || value.fused > best[siteClass].fused) siteClass = cls;
      }
      flagged[set] = { classes, site_class: siteClass };
      if (siteClass !== null) mustFlag[set].push([i, siteClass]);
    }
    sites.push({ i, window, word: pathWord[i], classes: best, flagged });
  }
  const wordResults = [];
  if (context.word) {
    for (let i = 0; i < path.length;) {
      let end = i + 1;
      while (end < path.length && pathWord[end] === pathWord[i]) end++;
      const window = path.slice(i, end);
      let best = null;
      for (const edit of edits(window, tokenNames)) {
        if (!edit.alternative.length) continue;
        const value = evidence(i, edit);
        if (best === null || value.fused > best.fused) best = { ...value, label: edit.label, class: edit.class, alternative: edit.alternative };
      }
      const flagged = {};
      for (const set of WORD_PRESETS) flagged[set] = best !== null && allowed(context.word.status, 'word', chosen) &&
        best.fused >= Math.max(context.word.presets?.[set]?.tau ?? Infinity, context.word.floor ?? NEG);
      if (best) wordResults.push({ word: pathWord[i], ...best, flagged });
      i = end;
    }
  }
  const spans = timingSpans(readHead(heads, 'timing_log_probs'), path, pathWord);
  const lengthSet = LENGTH_PRESETS.includes(preset) ? preset : 'strict';
  const maddSet = SITE_PRESETS.includes(maddPreset) ? maddPreset : lengthSet;
  const madd = lengthReadout(path, pathWord, spans, lengthening, context, chosen, maddSet);
  const qalHead = readHead(heads, 'attr_qalqalah');
  const gemHead = readHead(heads, 'gem');
  const qalqalah = [];
  const gemination = [];
  for (let i = 0; i < path.length; i++) {
    if (![3, 6, 9, 17, 22].includes(path[i]) || isVowel(path[i + 1])) continue;
    const end = spans[i][2];
    const probability = end === null ? null : mean(qalHead, end + 2, end + 14, [1, 2]);
    const flagged = {};
    for (const set of LENGTH_PRESETS) flagged[set] = probability !== null && allowed(context.qalqalah?.status, 'qalqalah', chosen) &&
      probability < (context.qalqalah?.preset_tau?.[set] ?? context.qalqalah?.tau);
    qalqalah.push({ i, p_burst: probability, flagged });
  }
  for (const raw of geminate) {
    const i = typeof raw === 'number' ? raw : raw.unit;
    if (!spans[i]) continue;
    const [, first, end] = spans[i];
    const probability = first === null ? null : mean(gemHead, first, Math.max(first + 1, end), [1]);
    const flagged = {};
    for (const set of LENGTH_PRESETS) flagged[set] = probability !== null && allowed(context.gemination?.status, 'gemination', chosen) &&
      probability < (context.gemination?.preset_tau?.[set] ?? context.gemination?.tau);
    gemination.push({ i, p_held: probability, flagged });
  }
  const flags = [];
  const selected = SITE_PRESETS.includes(preset) ? preset : 'strict';
  for (const site of sites) {
    const cls = site.flagged[selected].site_class;
    if (cls) flags.push({ kind: cls, unit: site.i, word: site.word, status: context.sites[cls].status,
      expected: site.window, heard: site.classes[cls].alternative, value: site.classes[cls].fused,
      threshold: context.sites[cls].thresholds[selected], preset: selected });
  }
  for (const item of madd.items) if (item.flagged[maddSet]) flags.push({ kind: 'madd', unit: item.i, word: pathWord[item.i],
    status: context.madd.status, class: item.class, value: item.ratio, count: item.count[maddSet], expectedCounts: item.scoring, preset: maddSet });
  for (const item of qalqalah) if (item.flagged[lengthSet]) flags.push({ kind: 'qalqalah', unit: item.i, word: pathWord[item.i],
    status: context.qalqalah.status, value: item.p_burst, preset: lengthSet });
  for (const item of gemination) if (item.flagged[lengthSet]) flags.push({ kind: 'gemination', unit: item.i, word: pathWord[item.i],
    status: context.gemination.status, value: item.p_held, preset: lengthSet });
  for (const item of wordResults) if (item.flagged.strict) flags.push({ kind: 'word', word: item.word,
    status: context.word.status, value: item.fused, expected: path.filter((_, i) => pathWord[i] === item.word), heard: item.alternative,
    class: item.class, preset: 'strict' });
  return { available: true, context: contextName, preset: selected, path, path_word: pathWord, sites,
    words: wordResults, spans, madd, qalqalah, gemination, must_flag: mustFlag, flags };
}
