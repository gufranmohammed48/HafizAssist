import { openQuranLab } from './quranlab-client.js';
import { loadQuranLabVectors, runQuranLabLiveVectorChecks } from './quranlab-feedback-vectors.js';

const HEADS = ['log_probs', 'inter1_log_probs', 'timing_log_probs', 'attr_qalqalah', 'gem'];
let running;

/**
 * Development-only, no microphone: the SDK supplies its own sample clips.
 * These completed CPU takes exercise the same whole-head judge as the page.
 * No audio, decoded text, or learner data is uploaded by this helper.
 */
export function runQuranLabSampleChecks({ onHeard = () => {}, onStatus = () => {} } = {}) {
  if (!running) running = run({ onHeard, onStatus }).finally(() => { running = null; });
  return running;
}

async function run({ onHeard, onStatus }) {
  onStatus('Opening Quran Lab V4 and its sample clips…');
  const { client, model } = await openQuranLab(progress => {
    if (progress.bytesTotal) onStatus(`Downloading V4: ${Math.round(progress.bytesDone / progress.bytesTotal * 100)}%`);
  });
  if (!model.sampleClips?.length) throw new Error('The loaded model has no sample clips.');
  const sha = model.calibration?.sha256;
  const file = sha ? await loadQuranLabVectors(sha) : null;
  const skipped = file ? null : `No engine vectors for calibration ${sha ?? 'unavailable'} yet.`;
  if (skipped) onStatus(skipped);
  const contexts = file ? file.model.contexts : [model.defaultContext];
  for (const context of contexts) {
    if (!model.contexts.includes(context)) throw new Error(`Published vector context ${context} is not available in the loaded model.`);
  }
  if (file && !model.reference) throw new Error('The loaded model has no reference for the live vector check.');
  if (model.reference) await model.reference.fetch();
  const clips = file ? Array.from(model.sampleClips) : [model.sampleClips[0]];
  let heard = '';
  let checks = 0;
  const details = [];
  for (const context of contexts) {
    for (const clip of clips) {
      const base = file?.cases.find(c => c.context === context && c.clip === clip.name && (c.kind === 'clean' || c.kind === 'planted'));
      if (file && !base) throw new Error(`No published sample case for ${context}/${clip.name}.`);
      onStatus(`CPU sample ${clip.name} · ${context}…`);
      let session;
      let finished = false;
      let text = '';
      try {
        session = await model.listen({ from: clip, heads: HEADS, backend: 'cpu', pace: 'fast', context });
        if (base?.ayah) session.reportRecited(base.ayah[0], base.ayah[1], base.ayah[1]);
        for await (const chunk of session.chunks) {
          text = chunk.decoded.text;
          if (!heard) onHeard(text);
        }
        const heads = await session.finish();
        finished = true;
        text = heads.decoded().text || text;
        if (!heard) { heard = text; onHeard(heard); }
        if (file) {
          const reference = await model.reference.units(base.ayah[0], base.ayah[1]);
          const result = runQuranLabLiveVectorChecks({ file, heads, calibration: model.calibration.json,
            context, clip: clip.name, reference, tokens: model.tokens });
          checks += result.passed;
          details.push({ context, clip: clip.name, passed: result.passed });
        }
      } finally {
        if (session && !finished) await session.cancel().catch(() => {});
      }
      // Leave a rendering turn between exact numerical checks in the main
      // thread. Live learner checks use the page's separate feedback worker.
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  }
  const diagnosis = await client.diagnose();
  if (diagnosis.key.accepted === false) throw new Error(`Quran Lab refused the key: ${diagnosis.key.reason}.`);
  if (!diagnosis.model?.verified) throw new Error('Quran Lab did not verify the model.');
  const summary = { heard, checks, contexts, clips: clips.map(c => c.name), diagnosis,
    calibration: sha ?? null, model: model.version, backend: model.backend.name, skipped, details };
  onStatus(file ? `Passed ${checks} live vector cases across ${contexts.length} contexts.` : 'Sample finished. ' + skipped);
  return summary;
}
