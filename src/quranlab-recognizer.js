import { openQuranLab, quranLabError } from './quranlab-client.js';
import { createQuranLabPassage, mapQuranLabAyah } from './quranlab-tracking.js';

let passageSequence = 0;
const MADD_PRESET = 'very_sensitive';
const HEADS = ['log_probs', 'inter1_log_probs', 'timing_log_probs', 'gem', 'attr_qalqalah'];
const keyOf = word => `${word.surah}:${word.ayah}:${Boolean(word.bismillah)}`;
const coordinates = word => ({ surah: word.surah, ayah: word.ayah, position: word.position, bismillah: Boolean(word.bismillah) });

// A main-page adapter, not an inference Worker: the official SDK starts and
// owns its iframe/Worker. It implements the app's capture barrier protocol.
export function createQuranLabRecognizer({ getPassage, getQuiet, preview }) {
  let disposed = false, chain = Promise.resolve(), opened, take, finishing, id = 0;
  let feedbackWorker, feedbackSequence = 0;
  const feedbackJobs = new Map();
  const assessments = new Set();
  const adapter = { onmessage: null, onerror: null, postMessage, terminate };
  const emit = data => { if (!disposed) adapter.onmessage?.({ data }); };
  const show = message => { preview?.feedback(message); };
  const enqueue = task => {
    chain = chain.then(async () => { if (!disposed) await task(); }).catch(error => {
      if (!disposed) emit({ type: 'error', message: quranLabError(error) });
    });
  };

  async function init() {
    opened = await openQuranLab(progress => emit({ type: 'progress',
      value: progress.bytesTotal ? progress.bytesDone / progress.bytesTotal * 100 : 0,
      message: 'Preparing TajweedFormer V4…' }));
    if (!disposed) emit({ type: 'ready' });
  }

  async function newTake(sessionId) {
    id = sessionId;
    const snapshot = getPassage();
    const diagnostic = await opened.client.diagnose();
    const context = diagnostic.context || opened.model.defaultContext;
    const tracker = await createQuranLabPassage(opened.model, snapshot.words, snapshot.cursor);
    const current = { sessionId, page: snapshot.page, generation: snapshot.generation, words: snapshot.words.slice(),
      startIndex: snapshot.cursor, cursor: snapshot.cursor, startWord: snapshot.words[snapshot.cursor],
      tracker, context, seen: new Map(), samples: 0, hasSpeech: false, tokenOffset: 0,
      crossedPage: false, lastDecoded: null, serial: ++passageSequence };
    take = current;
    current.session = opened.model.session({ sampleRate: 16000, heads: HEADS, context,
      onChunk: chunk => receiveChunk(current, chunk.decoded),
      onEvent: event => {
        if (event.type === 'ended' && event.reason === 'limit' && take === current)
          enqueue(() => completeTake({ restart: true, reason: 'limit' }));
        if (event.type === 'ended' && event.reason === 'error')
          emit({ type: 'error', message: quranLabError(event.error || new Error('V4 inference stopped.')) });
      } });
    if (tracker.unavailable?.length) show('Some words could not be mapped safely. Their feedback will stay unavailable.');
    return current;
  }

  function receiveChunk(current, decoded) {
    if (disposed || (take !== current && finishing !== current) || current.sessionId !== id) return;
    current.lastDecoded = decoded;
    const tokens = decoded.tokens.slice(current.tokenOffset);
    const local = { ...decoded, tokens, settled: Math.max(0, decoded.settled - current.tokenOffset) };
    const followed = current.tracker.follow(local);
    for (const index of followed.followed) {
      const word = current.words[index];
      if (word) current.seen.set(`${keyOf(word)}:${word.position}`, word);
    }
    current.cursor = followed.cursor;
    // Matching follows the reader's place only. It never emits an error or a
    // correctness verdict. Only completeTake's calibrated engine can do that.
    emit({ type: 'v4-follow', sessionId: current.sessionId, page: current.page,
      ...followed, decoded, quietMs: getQuiet().quietForMs });
    preview?.heard(decoded.text);
  }

  function grade(input) {
    if (!feedbackWorker) {
      feedbackWorker = new Worker(new URL('./quranlab-feedback-worker.js?v=62', import.meta.url), { type: 'module' });
      feedbackWorker.onmessage = ({data}) => {
        const pending = feedbackJobs.get(data.id); feedbackJobs.delete(data.id);
        if (!pending) return;
        data.error ? pending.reject(new Error(data.error)) : pending.resolve(data.result);
      };
      feedbackWorker.onerror = () => {
        for (const job of feedbackJobs.values()) job.reject(new Error('The V4 feedback checker could not run.'));
        feedbackJobs.clear(); feedbackWorker.terminate(); feedbackWorker = null;
      };
    }
    return new Promise((resolve, reject) => {
      const jobId = ++feedbackSequence; feedbackJobs.set(jobId, { resolve, reject });
      feedbackWorker.postMessage({ id: jobId, input });
    });
  }

  async function assess(current, heads, reason) {
    const { model } = opened;
    const start = current.startWord;
    const seen = [...current.seen.values()];
    const range = new Set(seen.map(keyOf));
    const last = seen.at(-1);
    // The calibrated path is one Hafs ayah from start to stop. We never
    // reinterpret joined/partial audio as a complete ayah or slice chunk heads.
    if (!start || start.position !== 0 || range.size !== 1 || !range.has(keyOf(start)) ||
        !last || last.position !== last.wordCount - 1 || current.crossedPage ||
        !['silence', 'stop'].includes(reason)) {
      show('Heard only · This take was partial, joined, or interrupted. Pause after a complete ayah for feedback.');
      return;
    }
    if (!model.calibration) { show('Heard only · Calibration is unavailable for this model.'); return; }
    const surah = start.bismillah ? 1 : start.surah, ayah = start.bismillah ? 1 : start.ayah;
    const mapping = await mapQuranLabAyah(model, surah, ayah, start.wordCount);
    if (!mapping.available) { show('Heard only · The ayah’s words could not be mapped safely.'); return; }
    const { units, words } = mapping;
    const reference = { units, words };
    // Match the public dataset's exact path before assigning timing rules.
    const { loadQuranLabRules, quranLabAyahRules, quranLabCitation } = await import('./quranlab-rules.js');
    const ruleTable = await loadQuranLabRules().catch(() => null);
    const candidate = quranLabAyahRules(ruleTable, surah, ayah);
    const annotations = candidate?.units.length === units.length &&
      candidate.units.every((unit, index) => unit === units[index]) ? candidate : null;
    const lengthening = annotations?.lengthening ?? [];
    const geminate = annotations?.geminate ?? [];
    const tokenNames = Array.from({ length: model.tokens.count }, (_, i) => model.tokens.name(i));
    const packedHeads = Object.fromEntries(HEADS.map(name => {
      const head = heads.get(name);
      if (!head) throw new Error('Whole-take head unavailable: ' + name);
      return [name, { frames: head.frames, classes: head.classes, values: head.values, frameMs: head.frameMs }];
    }));
    show('Checking completed ayah ' + surah + ':' + ayah + '…');
    const result = await grade({ heads: packedHeads, calibration: model.calibration.json,
      context: current.context, ...reference, lengthening, geminate, tokens: tokenNames,
      preset: 'strict', maddPreset: MADD_PRESET, optIn: [] });
    if (!result.available) {
      preview?.maddDebug?.(current.serial, { ayah: surah + ':' + ayah, reason: result.reason });
      show('Heard only · ' + result.reason); return;
    }
    const results = [];
    for (const flag of result.flags) {
      if (['madd', 'qalqalah', 'gemination'].includes(flag.kind) && !annotations) continue;
      const position = mapping.referenceWordToDisplay?.[flag.word];
      if (!Number.isInteger(position)) continue;
      results.push({ ...flag, position, surah: start.surah, ayah: start.ayah,
        bismillah: Boolean(start.bismillah),
        expectedSounds: flag.expected?.map(i => tokenNames[i]).join(' '),
        heardSounds: flag.heard?.map(i => tokenNames[i]).join(' '),
        citation: quranLabCitation(ruleTable, annotations, flag, {
          aaredAtStop: result.madd.items.some(item => item.i === flag.unit && item.aared_at_stop),
        }) });
    }
    try {
      if (preview?.maddDebug) {
        const timingHead = packedHeads.timing_log_probs;
        const frameMs = timingHead.frameMs;
        const { madd } = result;
        const maddPreset = madd.preset ?? 'strict';
        const measurements = new Map(madd.items.map(item => [item.i, item]));
        const referenceStatus = annotations ? 'Matched'
          : !ruleTable ? 'Rule table unavailable' : !candidate ? 'Ayah missing from rule table'
          : 'Rule table units differ from model reference';
        preview.maddDebug(current.serial, {
          ayah: surah + ':' + ayah, context: current.context, preset: 'strict', maddPreset,
          ruleReference: referenceStatus, timingFrameMs: frameMs,
          shortVowelsMeasured: madd.shortVowelsMeasured, shortVowelsRequired: madd.shortVowelsRequired,
          medianShortVowelMs: madd.short_vowel_median_frames === null ? null : madd.short_vowel_median_frames * frameMs,
          longVowels: result.path.flatMap((id, unit) => {
            if (id < 34 || id > 36) return [];
            const item = measurements.get(unit);
            const position = mapping.referenceWordToDisplay?.[result.path_word[unit]];
            const word = current.words.find(word => keyOf(word) === keyOf(start) && word.position === position);
            const [, first, end] = result.spans[unit] ?? [];
            const hasSpan = Number.isFinite(first) && Number.isFinite(end);
            const shown = results.some(flag => flag.kind === 'madd' && flag.unit === unit);
            return [{
              word: word?.accessible ?? null, wordNumber: word ? word.position + 1 : null,
              sound: tokenNames[id], unit, ruleClass: item?.class ?? null,
              alignedStartMs: hasSpan ? first * frameMs : null,
              alignedEndMs: hasSpan ? end * frameMs : null,
              heldMs: hasSpan ? (end - first) * frameMs : null,
              ratioToShortVowel: item?.ratio == null ? null : Number(item.ratio.toFixed(3)),
              ratioCutoffs: item?.timing?.ratioCutoffs ?? null,
              estimatedCounts: item?.count[maddPreset] ?? null, allowedCounts: item?.scoring ?? null,
              flaggedByEngine: item?.flagged[maddPreset] ?? false, shown,
              reason: !annotations ? referenceStatus
                : !item ? 'No Madd rule entry for this vowel'
                : item.flagged[maddPreset] && !shown ? 'Flag could not be mapped to a displayed word'
                : item.timing?.reason ?? (item.count[maddPreset] == null
                  ? 'No calibrated count returned'
                  : item.scoring.includes(item.count[maddPreset]) ? 'Estimated count is allowed'
                  : item.flagged[maddPreset] ? 'Estimated count falls outside the allowed counts'
                  : 'Check disabled by calibration'),
            }];
          }),
        });
      }
    } catch (error) {
      // Diagnostics are optional and must never block feedback or Teacher.
      preview?.maddDebug?.(current.serial, { ayah: surah + ':' + ayah, reason: error.message });
    }
    emit({ type: 'v4-review', sessionId: current.sessionId, page: current.page, generation: current.generation,
      calibration: model.calibration.sha256, context: current.context,
      start: coordinates(start), result, flags: results });
    show('Checked ' + surah + ':' + ayah + ' · ' + results.length + ' calibrated suggestion' + (results.length === 1 ? '' : 's') +
      (results.length ? '. Hover the marked words for details.' : '. No validated checks flagged.'));
  }

  async function completeTake({ restart = false, reason = 'stop' } = {}) {
    const current = take;
    if (!current) return;
    take = null; finishing = current;
    try {
      const heads = await current.session.finish();
      receiveChunk(current, heads.decoded());
      const seen = [...current.seen.values()];
      if (seen.length && seen.every(word => word.bismillah)) current.session.reportRecited(1, 1, 1);
      const first = seen[0], last = seen.at(-1);
      if (first && last && !seen.some(word => word.bismillah) && first.surah === last.surah)
        current.session.reportRecited(first.surah, first.ayah, last.ayah);
      // Free the audio session before checking; the CPU feedback worker can
      // take time on long ayahs while the next take keeps receiving the mic.
      const assessment = (current.samples && reason !== 'teacher' ? assess(current, heads, reason) : Promise.resolve()).catch(error => show('Feedback unavailable · ' + error.message));
      assessments.add(assessment);
      void assessment.finally(() => assessments.delete(assessment));
      if (reason === 'stop') await Promise.all([...assessments]);
    } finally { finishing = null; }
    if (restart && !disposed) await newTake(id);
  }

  function postMessage(data) {
    if (disposed) return;
    if (data.type === 'init') enqueue(init);
    if (data.type === 'start' || data.type === 'rebase') enqueue(async () => {
      await completeTake({ reason: 'teacher' });
      await newTake(data.sessionId);
      emit({ type: 'started', sessionId: data.sessionId });
    });
    if (data.type === 'audio') enqueue(async () => {
      if (data.sessionId !== id || !take) { emit({ type: 'ack', sessionId: data.sessionId }); return; }
      const current = take;
      current.session.push(data.samples); current.samples += data.samples.length;
      const quiet = getQuiet();
      if (quiet.voiced) current.hasSpeech = true;
      emit({ type: 'ack', sessionId: id, audioMs: data.samples.length / 16, processMs: 0 });
      // Segmentation affects when a whole-take check runs, never its cuts.
      // Sustained voiced Madd keeps the existing acoustic activity gate live.
      if (current.hasSpeech && quiet.quietForMs >= 1200 && !quiet.voiced) {
        await completeTake({ restart: true, reason: 'silence' });
      }
    });
    if (data.type === 'passage') enqueue(async () => {
      if (!take) return;
      const snapshot = getPassage();
      if (take.page === snapshot.page) return; // A silence finish already opened the next page's take.
      take.crossedPage = true;
      take.tokenOffset += take.tracker.consumedTokenCount || take.lastDecoded?.tokens.length || 0;
      take.page = snapshot.page; take.generation = snapshot.generation; take.words = snapshot.words.slice(); take.cursor = snapshot.cursor;
      take.tracker = await createQuranLabPassage(opened.model, snapshot.words, snapshot.cursor);
      if (take.lastDecoded) receiveChunk(take, take.lastDecoded);
    });
    if (data.type === 'finish') enqueue(async () => {
      await completeTake({ reason: 'stop' });
      emit({ type: 'finished', sessionId: data.sessionId });
    });
  }

  function terminate() {
    disposed = true;
    void take?.session.cancel().catch(() => {}); take = null;
    feedbackWorker?.terminate(); feedbackWorker = null;
    for (const job of feedbackJobs.values()) job.reject(new DOMException('Test session ended.', 'AbortError'));
    feedbackJobs.clear();
  }
  return adapter;
}
