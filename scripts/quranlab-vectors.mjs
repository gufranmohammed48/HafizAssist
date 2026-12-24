import { readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { evaluateQuranLabTake, quranLabCtcLikelihood, quranLabCtcWindowLikelihood } from '../src/quranlab-feedback.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fixtures = resolve(root, 'tests/fixtures/quranlab');
const index = JSON.parse(await readFile(resolve(fixtures, 'index.json'), 'utf8'));
const tokensText = await readFile(resolve(fixtures, 'tokens.txt'), 'utf8');
const tokens = [];
for (const line of tokensText.trim().split(/\r?\n/)) {
  const split = line.lastIndexOf(' ');
  tokens[Number(line.slice(split + 1))] = line.slice(0, split);
}

function decodeHeads(raw) {
  return Object.fromEntries(Object.entries(raw).map(([name, h]) => {
    const bytes = Buffer.from(h.float32le_base64, 'base64');
    const values = new Float32Array(h.frames * h.classes);
    for (let i = 0; i < values.length; i++) values[i] = bytes.readFloatLE(i * 4);
    return [name, { frames: h.frames, classes: h.classes, values }];
  }));
}

function changeCalibration(text, changes) {
  const cal = JSON.parse(text);
  for (const [path, value] of Object.entries(changes ?? {})) {
    const parts = path.split('.');
    let target = cal;
    for (const part of parts.slice(0, -1)) target = target[part];
    target[parts.at(-1)] = value;
  }
  return cal;
}

function compare(actual, expected, tolerance, path) {
  if (expected === null || typeof expected !== 'object') {
    if (typeof expected === 'number') {
      let allowed = tolerance.llr;
      if (/\.spans\b|\.path(?:_word)?\b|\.scoring\b|\.count\b|\.i$|\.word$|\.window\b|\.alternative\b/.test(path)) allowed = tolerance.spans;
      else if (/\.p_burst$|\.p_held$/.test(path)) allowed = tolerance.probability;
      else if (/\.ratio$|short_vowel_median_frames$/.test(path)) allowed = tolerance.ratio;
      if (!Number.isFinite(actual) || Math.abs(actual - expected) > allowed) throw new Error(`${path}: ${actual} != ${expected} (tolerance ${allowed})`);
    } else if (actual !== expected) throw new Error(`${path}: ${JSON.stringify(actual)} != ${JSON.stringify(expected)}`);
    return;
  }
  if (!actual || typeof actual !== 'object') throw new Error(`${path}: missing object`);
  if (Array.isArray(expected) && actual.length !== expected.length) throw new Error(`${path}: length ${actual.length} != ${expected.length}`);
  for (const [key, value] of Object.entries(expected)) compare(actual[key], value, tolerance, `${path}.${key}`);
}

let casesPassed = 0;
for (const listed of index.files) {
  const bytes = await readFile(resolve(fixtures, `${listed.calibration_sha256}.json`));
  const hash = createHash('sha256').update(bytes).digest('hex');
  if (hash !== listed.sha256) throw new Error(`Fixture checksum mismatch: ${listed.calibration_sha256}`);
  const file = JSON.parse(bytes.toString('utf8'));
  const calibrationHash = createHash('sha256').update(file.calibration).digest('hex');
  if (calibrationHash !== listed.calibration_sha256) throw new Error('Calibration checksum mismatch.');
  const tokenHash = createHash('sha256').update(tokensText).digest('hex');
  if (tokenHash !== file.model.tokens_sha256) throw new Error('Vocabulary checksum mismatch.');
  const byId = new Map(file.cases.map(c => [c.id, c]));
  const decoded = new Map();
  let passed = 0;
  for (const item of file.cases) {
    const source = item.heads ? item : byId.get(item.heads_from);
    if (!source?.heads) continue; // Non-default contexts are the browser live gate.
    if (!decoded.has(source.id)) decoded.set(source.id, decodeHeads(source.heads));
    const heads = decoded.get(source.id);
    const result = evaluateQuranLabTake({ heads, calibration: changeCalibration(file.calibration, item.calibration_changes),
      context: item.context, ...item.input, optIn: item.opt_in, tokens });
    if (!result.available) throw new Error(`${item.id}: ${result.reason}`);
    for (const name of ['path', 'path_word', 'sites', 'words', 'spans', 'madd', 'qalqalah', 'gemination', 'must_flag']) {
      if (!Object.hasOwn(item, name)) continue; // Some calibrations have no per-word readout.
      compare(result[name], item[name], file.tolerance, `${item.id}.${name}`);
    }
    passed++; casesPassed++;
  }
  // Independently compare the prefix/suffix splice with full forward on the
  // same published heads, including start/end windows, repeats and deletions.
  const first = file.cases.find(c => c.heads);
  const head = decodeHeads(first.heads).log_probs;
  const p = first.path;
  for (const [start, end, replacement] of [[0, 1, []], [0, 1, [p[1]]], [2, 3, []],
    [3, 4, [p[3], 31]], [p.length - 1, p.length, []], [p.length - 2, p.length, [p.at(-1)]]]) {
    const changed = [...p.slice(0, start), ...replacement, ...p.slice(end)];
    const full = quranLabCtcLikelihood(head, changed);
    const splice = quranLabCtcWindowLikelihood(head, p, start, end, replacement);
    if (Math.abs(full - splice) > file.tolerance.llr) throw new Error(`Window/full forward disagree: ${splice} vs ${full}`);
  }
  console.log(`PASS ${listed.model_id} ${listed.version}: ${passed} published cases with whole-take heads; all numbers and flags match.`);
}
console.log(`PASS ${casesPassed} published cases; SHA-256 fixtures/vocabulary/calibrations and exact window-splice checks.`);
