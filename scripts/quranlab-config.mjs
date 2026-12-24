import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

// Web app keys are public, origin restricted SDK keys. No setup/assistant
// credentials are ever read here. Env files stay git-ignored.
export async function quranLabConfig(root, environment) {
  let key = process.env.QURANLAB_KEY?.trim();
  if (!key) {
    const text = await readFile(resolve(root, '.env.' + environment + '.local'), 'utf8').catch(() => '');
    const match = text.match(/^\s*QURANLAB_KEY\s*=\s*(.+?)\s*$/m);
    key = match?.[1]?.replace(/^(['"])(.*)\1$/, '$2');
  }
  if (!key) return { configured: false, environment };
  if (!/^qlk_v1_[A-Za-z0-9_-]+$/.test(key)) throw new Error('QURANLAB_KEY must be a Quran Lab app key.');
  return { configured: true, environment, key };
}
