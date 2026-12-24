import { openQuranLab, quranLabError } from './quranlab-client.js';

export function createQuranLabPreview() {
  const panel = document.createElement('details'); panel.className = 'quranlab-preview';
  panel.innerHTML = '<summary>TajweedFormer V4 · Test preview</summary><div><p id="quranlab-state" role="status">Preparing Quran Lab…</p><p id="quranlab-feedback" role="status">Live highlights follow your place. Pause after a complete ayah for calibrated feedback.</p><output id="quranlab-heard" aria-label="Sounds recognized by V4"></output><p>Madd uses Very sensitive. Other checks use Strict. Only validated checks are shown. Partial ayahs and joined ayahs are left ungraded. Voice search keeps the existing V3 engine in this preview.</p><p>Automatic Tajweed feedback can be wrong. It does not replace a qualified teacher.</p><p>The first model download needs internet; the SDK manages its offline cache. Anonymous usage statistics are on. Each learner chooses whether to share recordings in Quran Lab’s own prompt.</p><p><a href="https://sdk.quranlab.ai/privacy" target="_blank" rel="noopener">Quran Lab privacy</a></p><div id="quranlab-dev" hidden><details><summary>Madd timing debug</summary><p>Last completed ayah check. The report stays in this tab and can be copied as text.</p><pre id="quranlab-madd-debug" tabindex="0">Recite one complete ayah and pause to see the report.</pre></details><button type="button" id="quranlab-sample">Run SDK sample</button><button type="button" id="quranlab-diagnose">Show SDK diagnosis</button><pre id="quranlab-diagnostic"></pre></div></div>';
  (document.getElementById('book-settings') || document.querySelector('main')).append(panel);
  const state = panel.querySelector('#quranlab-state'), feedback = panel.querySelector('#quranlab-feedback');
  const heard = panel.querySelector('#quranlab-heard');
  const diagnostic = panel.querySelector('#quranlab-diagnostic');
  const local = ['localhost','127.0.0.1'].includes(location.hostname);
  panel.querySelector('#quranlab-dev').hidden = !local;
  const maddDebug = panel.querySelector('#quranlab-madd-debug');
  let busy = false, lastMaddCheck = 0;
  const update = message => { state.textContent = message; };
  const begin = openQuranLab(progress => {
    const percent = progress.bytesTotal ? Math.round(progress.bytesDone / progress.bytesTotal * 100) : 0;
    update('Preparing V4 model · ' + percent + '%');
  }).then(({model}) => { update('Ready · TajweedFormer ' + model.version + ' · ' + (model.calibration ? 'calibration loaded' : 'heard-only mode: calibration unavailable')); });
  begin.catch(error => { panel.open = true; update(quranLabError(error)); });
  panel.querySelector('#quranlab-diagnose').onclick = async () => {
    try { const {client} = await openQuranLab(); diagnostic.textContent = JSON.stringify(await client.diagnose(), null, 2); }
    catch (error) { diagnostic.textContent = quranLabError(error); }
  };
  panel.querySelector('#quranlab-sample').onclick = async () => {
    if (busy || document.body.classList.contains('reciting')) return;
    busy = true; panel.open = true;
    try {
      const { runQuranLabSampleChecks } = await import('./quranlab-sample.js');
      const result = await runQuranLabSampleChecks({ onHeard: text => { heard.textContent = text; }, onStatus: update });
      diagnostic.textContent = JSON.stringify(result, null, 2);
      globalThis.__quranlabSampleResult = result;
      update('Sample run finished · ' + result.checks);
    } catch (error) { update(quranLabError(error)); globalThis.__quranlabSampleResult = { error: error.message }; }
    finally { busy = false; }
  };
  if (local && new URL(location.href).searchParams.has('quranlab-sample')) {
    begin.then(() => panel.querySelector('#quranlab-sample').click()).catch(() => {});
  }
  return { begin, get busy() { return busy; }, state: update,
    heard: text => { heard.textContent = text || ''; },
    feedback: text => { feedback.textContent = text; },
    maddDebug: local ? (sequence, report) => {
      if (sequence < lastMaddCheck) return;
      lastMaddCheck = sequence;
      maddDebug.textContent = JSON.stringify(report, null, 2);
    } : null };
}
