import { evaluateQuranLabTake } from './quranlab-feedback.js';

// Development-only support for Quran Lab's required whole-take CPU live gate.
// This file sends no audio, recognitions, or learner identifiers anywhere.
const RESULT_FIELDS = ['path', 'path_word', 'sites', 'words', 'spans', 'madd', 'qalqalah', 'gemination', 'must_flag'];

async function sha256(bytes) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('');
}

export async function loadQuranLabVectors(calibrationSha, { baseUrl = '/tests/fixtures/quranlab/' } = {}) {
  const base = new URL(baseUrl, location.href);
  const indexResponse = await fetch(new URL('index.json', base), { cache: 'no-cache' });
  if (!indexResponse.ok) throw new Error(`Engine vector index unavailable (${indexResponse.status}).`);
  const index = await indexResponse.json();
  const entry = index.files?.find(f => f.calibration_sha256 === calibrationSha);
  if (!entry) return null;
  const response = await fetch(new URL(`${calibrationSha}.json`, base), { cache: 'no-cache' });
  if (!response.ok) throw new Error(`Engine vectors unavailable (${response.status}).`);
  const bytes = await response.arrayBuffer();
  if (await sha256(bytes) !== entry.sha256) throw new Error('Engine vector checksum mismatch.');
  const file = JSON.parse(new TextDecoder().decode(bytes));
  if (await sha256(new TextEncoder().encode(file.calibration)) !== calibrationSha) throw new Error('Vector calibration checksum mismatch.');
  return file;
}

function compare(actual, expected, tolerance, path) {
  if (expected === null || typeof expected !== 'object') {
    if (typeof expected === 'number') {
      let limit = tolerance.llr;
      if (/\.spans\b|\.path(?:_word)?\b|\.scoring\b|\.count\b|\.i$|\.word$|\.window\b|\.alternative\b/.test(path)) limit = tolerance.spans;
      else if (/\.p_burst$|\.p_held$/.test(path)) limit = tolerance.probability;
      else if (/\.ratio$|short_vowel_median_frames$/.test(path)) limit = tolerance.ratio;
      if (!Number.isFinite(actual) || Math.abs(actual - expected) > limit) throw new Error(`${path}: ${actual} != ${expected} (tolerance ${limit})`);
    } else if (actual !== expected) throw new Error(`${path}: ${JSON.stringify(actual)} != ${JSON.stringify(expected)}`);
    return;
  }
  if (!actual || typeof actual !== 'object') throw new Error(`${path}: missing object`);
  if (Array.isArray(expected) && actual.length !== expected.length) throw new Error(`${path}: length ${actual.length} != ${expected.length}`);
  for (const [key, value] of Object.entries(expected)) compare(actual[key], value, tolerance, `${path}.${key}`);
}

export function compareQuranLabVector(actual, expectedCase, tolerance) {
  if (!actual.available) throw new Error(`${expectedCase.id}: ${actual.reason}`);
  for (const field of RESULT_FIELDS) {
    if (Object.hasOwn(expectedCase, field)) compare(actual[field], expectedCase[field], tolerance, `${expectedCase.id}.${field}`);
  }
  return true;
}

function changedCalibration(value, changes) {
  const text = value.json ?? value;
  const result = typeof text === 'string' ? JSON.parse(text) : structuredClone(text);
  for (const [path, replacement] of Object.entries(changes ?? {})) {
    const parts = path.split('.');
    let obj = result;
    for (const key of parts.slice(0, -1)) obj = obj[key];
    obj[parts.at(-1)] = replacement;
  }
  return result;
}

/**
 * One completed CPU sample take supplies all published cases for that clip in
 * this context. Reference ids/words come from model.reference, never a decode.
 * When no joined table is supplied, the published sample's table is used only
 * for this gate (it is not a production reference or permission to infer rules).
 */
export function runQuranLabLiveVectorChecks({ file, heads, calibration, context, clip,
  reference, lengthening, geminate, tokens }) {
  const cases = file.cases.filter(c => c.context === context && c.clip === clip);
  if (!cases.length) return { passed: 0, cases: [] };
  const clean = cases.find(c => c.kind === 'clean' || c.kind === 'planted');
  if (!clean) throw new Error(`No base vector for ${context}/${clip}.`);
  const sourceUnits = Array.from(reference.units);
  const sourceWords = Array.from(reference.words);
  compare(sourceUnits, clean.input.units, file.tolerance, `${clip}.path.reference_units`);
  compare(sourceWords, clean.input.words, file.tolerance, `${clip}.path.reference_words`);
  const passed = [];
  for (const item of cases) {
    let input = { units: sourceUnits.slice(), words: sourceWords.slice(),
      lengthening: structuredClone(lengthening ?? clean.input.lengthening),
      geminate: [...(geminate ?? clean.input.geminate)] };
    if (item.mutation) {
      let unit = 0;
      for (let i = 0; i < input.units.length; i++) {
        if (input.units[i] === 1) continue;
        if (unit === item.mutation.unit) { input.units[i] = item.mutation.to; break; }
        unit++;
      }
      input.lengthening = input.lengthening.filter(e => e.unit !== item.mutation.unit);
      input.geminate = input.geminate.filter(e => (typeof e === 'number' ? e : e.unit) !== item.mutation.unit);
    }
    // A probe's published input deliberately changes the rule class or another
    // input to exercise gates/cuts; these changes never reach a learner's take.
    if (item.kind === 'probe') input = structuredClone(item.input);
    const result = evaluateQuranLabTake({ heads, calibration: changedCalibration(calibration, item.calibration_changes),
      context, ...input, optIn: item.opt_in, tokens });
    compareQuranLabVector(result, item, file.tolerance);
    passed.push(item.id);
  }
  return { passed: passed.length, cases: passed };
}
