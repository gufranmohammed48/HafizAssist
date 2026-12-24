// The protected loader/model stay on Quran Lab's hosts. This module uses
// only the public SDK. A single client is shared across test-page sessions.
let opening;
const configUrl = new URL('../quranlab-config.json', import.meta.url);
const CONFIG_CACHE = 'recitealquran-quranlab-public-config-v1';

async function configuration() {
  let response;
  try {
    response = await fetch(configUrl, { cache: 'no-store' });
    if (!response.ok) throw new Error('Configuration unavailable');
    const config = await response.clone().json();
    if (!config.configured || !/^qlk_v1_[A-Za-z0-9_-]+$/.test(config.key || ''))
      throw new Error('Set QURANLAB_KEY in the ignored development env file, then use npm run dev.');
    try { const cache = await caches.open(CONFIG_CACHE); await cache.put(configUrl, response.clone()); } catch {}
    return config;
  } catch (error) {
    if (!navigator.onLine) {
      const saved = await caches.open(CONFIG_CACHE).then(cache => cache.match(configUrl)).catch(() => null);
      if (saved?.ok) return saved.json();
    }
    throw error;
  }
}

function script(src) {
  return new Promise((resolve, reject) => {
    const element = document.createElement('script'); element.src = src; element.crossOrigin = 'anonymous';
    element.onload = resolve; element.onerror = () => { element.remove(); reject(new Error('Quran Lab loader could not be reached. Connect to the internet and try again.')); };
    document.head.append(element);
  });
}

export function openQuranLab(onProgress = () => {}) {
  if (!opening) opening = (async () => {
    const config = await configuration();
    if (!globalThis.QuranLab?.TajweedClient) {
      try { await script('https://web.quranlab.ai/4/loader.js'); }
      catch { await script('https://web2.quranlab.ai/4/loader.js'); }
    }
    const client = await QuranLab.TajweedClient.create({ key: config.key,
      appVersion: document.querySelector('.app-version')?.textContent.trim() || 'V59' });
    try {
      await client.prefetch({ onProgress: progress => onProgress(progress) });
      const model = await client.model();
      if (!model.reference) throw new Error('This model has no Quran reference; tracking is unavailable.');
      await model.reference.fetch();
      return { client, model, environment: config.environment };
    } catch (error) { await client.close().catch(() => {}); throw error; }
  })().catch(error => { opening = null; throw error; });
  return opening;
}

export function quranLabError(error) {
  if (error.code === 'needs_connection') return 'Connect to the internet and try again.';
  if (error.code === 'download_failed') return 'The Quran Lab download failed. Try again later.';
  return [error.message, error.fix].filter(Boolean).join(' ');
}
