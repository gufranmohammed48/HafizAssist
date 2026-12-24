// V4 place following only. The distances below locate speech in the Mushaf;
// they never decide a mistake, a correct word, a score or a Tajweed flag.
// Recitation feedback belongs to the separate, whole-take calibrated engine.
const referenceLoads = new WeakMap();
const ayahCaches = new WeakMap();
const isUnit = id => Number.isInteger(id) && id >= 2 && id <= 37;
const sameUnits = (a, b) => a.length === b.length && a.every((id, i) => id === b[i]);

async function referenceReady(model) {
  if (!model?.reference) return false;
  let load = referenceLoads.get(model);
  if (!load) {
    load = model.reference.fetch();
    referenceLoads.set(model, load);
    load.catch(() => referenceLoads.delete(model));
  }
  await load;
  return true;
}

/**
 * Map SDK phonetic words to this app's written-word positions, conservatively.
 * Muqatta'at names with stoppableAfter=false form one written word. An unknown
 * split/merge is not guessed: available=false prevents a flag on another word.
 * sdkToDisplay maps the SDK's zero-based word index to the displayed position.
 */
export async function mapQuranLabAyah(model, surah, ayah, expectedWordCount) {
  const unavailable = reason => ({ available: false, reason, surah, ayah,
    expectedWordCount, groups: [], sdkToDisplay: [], units: [], words: [], referenceWords: [] });
  if (!Number.isInteger(expectedWordCount) || expectedWordCount < 1)
    return unavailable('The displayed verse has no reliable word count.');
  if (!await referenceReady(model)) return unavailable('This model has no reference table.');
  let cache = ayahCaches.get(model);
  if (!cache) { cache = new Map(); ayahCaches.set(model, cache); }
  const key = `${surah}:${ayah}:${expectedWordCount}`;
  if (cache.has(key)) return cache.get(key);
  const loading = (async () => {
    const [raw, referenceWords] = await Promise.all([
      model.reference.units(surah, ayah), model.reference.words(surah, ayah),
    ]);
    if (!Array.isArray(raw?.units) || !Array.isArray(raw.words) || raw.units.length !== raw.words.length ||
        !Array.isArray(referenceWords) || referenceWords.length !== raw.wordCount)
      return unavailable('The SDK reference has inconsistent word positions.');
    const groups = [], sdkToDisplay = [];
    let group;
    for (const item of referenceWords) {
      if (!Number.isInteger(item.index) || sdkToDisplay[item.index] !== undefined ||
          !Array.isArray(item.units) || !item.units.length || !item.units.every(isUnit))
        return unavailable('The SDK reference has an unsupported phonetic word.');
      if (!group) group = { position: groups.length, units: [], referenceWords: [], sdkWordIndices: [] };
      sdkToDisplay[item.index] = group.position;
      group.units.push(...item.units); group.referenceWords.push(item); group.sdkWordIndices.push(item.index);
      if (item.stoppableAfter !== false) { groups.push(group); group = null; }
    }
    if (group) groups.push(group);
    if (groups.length !== expectedWordCount)
      return unavailable(`Reference mapping differs: ${groups.length} phonetic groups for ${expectedWordCount} displayed words.`);
    const canonical = raw.units.filter(id => id !== 1);
    if (!canonical.every(isUnit) || !sameUnits(canonical, groups.flatMap(item => item.units)) ||
        raw.units.some((id, index) => id !== 1 && sdkToDisplay[raw.words[index]] === undefined))
      return unavailable('The SDK units and phonetic words do not describe the same path.');
    for (const item of groups) {
      // Alternative legal forms help following after a breath or at an ayah
      // boundary. They are for location only, never for acoustic judgement.
      const variants = [item.units];
      if (item.referenceWords.length === 1) {
        for (const form of item.referenceWords[0].forms || []) {
          if (Array.isArray(form.units) && form.units.length && form.units.every(isUnit) &&
              !variants.some(units => sameUnits(units, form.units))) variants.push(form.units);
        }
      }
      item.variants = variants;
    }
    return { available: true, reason: '', surah, ayah, expectedWordCount, groups, sdkToDisplay, referenceWordToDisplay: sdkToDisplay,
      units: raw.units, words: raw.words, wordCount: raw.wordCount, referenceWords };
  })();
  cache.set(key, loading);
  loading.catch(() => cache.delete(key));
  return loading;
}

// These costs tolerate a recognizer's vowel/length revisions for place
// following. They are deliberately separate from all calibration thresholds.
function trackingCost(a, b) {
  if (a === b) return 0;
  if (a >= 31 && a <= 36 && b >= 31 && b <= 36)
    return (a - 31) % 3 === (b - 31) % 3 ? 0.15 : 0.5;
  return 1;
}

function locateWindow(entries, heard, tokens, stableCount, final) {
  const expected = [], owner = [];
  entries.forEach((entry, index) => {
    for (const id of entry.units) { expected.push(id); owner.push(index); }
  });
  const n = expected.length;
  // The initial allowance can absorb an isti'adha or a repeated phrase. The
  // earliest equally good location wins, so repeated words cannot reuse audio.
  const m = Math.min(heard.length, Math.max(48, n + 32));
  if (!n || !m) return null;
  const stride = n + 1;
  const costs = new Float64Array((m + 1) * stride);
  const back = new Uint8Array(costs.length);
  for (let j = 1; j <= n; j++) { costs[j] = j; back[j] = 1; }
  for (let i = 1; i <= m; i++) {
    const row = i * stride, previous = row - stride;
    for (let j = 1; j <= n; j++) {
      const diagonal = costs[previous + j - 1] + trackingCost(expected[j - 1], heard[i - 1].id);
      const deletion = costs[row + j - 1] + 1;
      const insertion = costs[previous + j] + 0.9;
      if (diagonal <= deletion && diagonal <= insertion) { costs[row + j] = diagonal; back[row + j] = 0; }
      else if (deletion <= insertion) { costs[row + j] = deletion; back[row + j] = 1; }
      else { costs[row + j] = insertion; back[row + j] = 2; }
    }
  }
  let best;
  for (let end = 1; end <= m; end++) {
    const cost = costs[end * stride + n] / n;
    if (cost > (n < 4 ? 0.1 : 0.3) || best && cost >= best.cost - 1e-9) continue;
    let i = end, j = n, lastSound = false, missingTail = false;
    const supported = entries.map(() => 0);
    while (j > 0) {
      const operation = i ? back[i * stride + j] : 1;
      if (operation === 0) {
        if (trackingCost(expected[j - 1], heard[i - 1].id) < 0.5) supported[owner[j - 1]]++;
        lastSound = true; i--; j--;
      } else if (operation === 1) { if (!lastSound) missingTail = true; j--; }
      else i--;
    }
    if (missingTail) continue;
    const last = entries.length - 1;
    if (supported[last] < Math.min(3, entries[last].units.length) ||
        supported[last] / entries[last].units.length < 0.55) continue;
    if (entries.length === 1 && supported[0] / n < 0.65) continue;
    // Recover past one unlocated word only after two following anchors, not
    // from a coincidental short sound. Recovery still does not flag that word.
    if (supported[0] / entries[0].units.length < 0.3 &&
        (entries.length < 3 || supported[1] / entries[1].units.length < 0.55)) continue;
    const originalEnd = heard[end - 1].original + 1;
    let next = originalEnd;
    while (next < stableCount && tokens[next].id === 0) next++;
    const boundary = next < stableCount ? tokens[next].id === 1 : final && next === tokens.length;
    if (entries[last].units.length < 4 && !boundary) continue;
    best = { cost, originalEnd, end, words: entries.length };
  }
  return best || null;
}

/**
 * A tracker is one cumulative SDK take. Make another tracker when the SDK
 * session restarts (including a Teacher playback barrier or a page change).
 * Its cursor is monotonic; followed indices express location, never a verdict.
 */
export async function createQuranLabPassage(model, words, startIndex = 0, { consumedTokens = 0 } = {}) {
  const snapshot = [...words];
  const initial = Math.max(0, Math.min(snapshot.length, Math.trunc(startIndex) || 0));
  const ayahs = new Map();
  for (const word of snapshot) {
    const surah = word.bismillah ? 1 : word.surah;
    const ayah = word.bismillah ? 1 : word.ayah;
    const key = `${surah}:${ayah}:${word.wordCount}`;
    if (!ayahs.has(key)) ayahs.set(key, mapQuranLabAyah(model, surah, ayah, word.wordCount));
  }
  await Promise.all(ayahs.values());
  const mappings = [];
  for (let index = 0; index < snapshot.length; index++) {
    const word = snapshot[index], surah = word.bismillah ? 1 : word.surah, ayah = word.bismillah ? 1 : word.ayah;
    const reference = await ayahs.get(`${surah}:${ayah}:${word.wordCount}`);
    const group = reference.groups[word.position];
    mappings.push({ index, word, referenceSurah: surah, referenceAyah: ayah, position: word.position,
      reference, available: reference.available && Boolean(group), reason: reference.reason || (!group ? 'Word position is not in the reference.' : ''),
      units: group?.units || [], variants: group?.variants || [], sdkWordIndices: group?.sdkWordIndices || [] });
  }
  const unavailable = mappings.filter(item => !item.available).map(item => ({ index: item.index, reason: item.reason }));
  // A new page in the SAME take starts at the prior page's consumedTokens.
  // This preserves fresh speech beyond the page edge without replaying audio.
  const initialToken = Math.max(0, Math.trunc(consumedTokens) || 0);
  let cursor = initial, consumed = initialToken, previousStable = -1, previousFinal = false;
  let consumedAnchor = [];
  function reset(nextIndex = initial, tokenOffset = 0) {
    cursor = Math.max(0, Math.min(snapshot.length, Math.trunc(nextIndex) || 0));
    consumed = Math.max(0, Math.trunc(tokenOffset) || 0); previousStable = -1; previousFinal = false; consumedAnchor = [];
  }
  function follow(decoded) {
    const tokens = Array.isArray(decoded?.tokens) ? decoded.tokens : [];
    const stable = decoded?.isFinal ? tokens.length : Math.max(0, Math.min(tokens.length, Math.trunc(decoded?.settled) || 0));
    const result = (followed = [], resetRequired = false) => ({ cursor, followed, heard: decoded?.text || '',
      settled: stable, atEnd: cursor >= snapshot.length, mappingIssues: unavailable, resetRequired, consumedTokens: consumed });
    if (tokens.length < consumed || consumedAnchor.some((id, offset) => tokens[consumed - consumedAnchor.length + offset]?.id !== id))
      return result([], true);
    if (stable === previousStable && Boolean(decoded?.isFinal) === previousFinal) return result();
    previousStable = stable; previousFinal = Boolean(decoded?.isFinal);
    const followed = [];
    while (cursor < mappings.length && consumed < stable) {
      if (!mappings[cursor].available) break;
      const heard = [];
      for (let index = consumed; index < stable; index++) {
        if (isUnit(tokens[index].id)) heard.push({ id: tokens[index].id, original: index });
      }
      if (!heard.length) break;
      const window = [];
      for (let index = cursor; index < Math.min(mappings.length, cursor + 4) && mappings[index].available; index++) window.push(mappings[index]);
      let best;
      // Longer supported phrases establish a reliable frontier when the model
      // omits an earlier word. No intervening word is labelled a mistake.
      for (let count = window.length; count >= 1 && !best; count--) {
        const entries = window.slice(0, count);
        best = locateWindow(entries, heard, tokens, stable, Boolean(decoded?.isFinal));
        if (count === 1) {
          for (const units of entries[0].variants.slice(1)) {
            const candidate = locateWindow([{ ...entries[0], units }], heard, tokens, stable, Boolean(decoded?.isFinal));
            if (candidate && (!best || candidate.cost < best.cost - 1e-9)) best = candidate;
          }
        }
      }
      if (!best) break;
      for (let index = cursor; index < cursor + best.words; index++) followed.push(index);
      cursor += best.words; consumed = best.originalEnd;
      while (consumed < stable && (tokens[consumed].id === 0 || tokens[consumed].id === 1)) consumed++;
      consumedAnchor = tokens.slice(Math.max(0, consumed - 8), consumed).map(item => item.id);
    }
    return result(followed);
  }
  return { startIndex: initial, get cursor() { return cursor; }, get consumedTokenCount() { return consumed; }, mappings, unavailable, follow, reset };
}
