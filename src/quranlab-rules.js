// Public Quran Lab reference data only. This table describes the written rule;
// it never judges a learner or substitutes for the loaded model's calibration.
let defaultTablePromise;

export function loadQuranLabRules(url = '/data/quranlab-rules.json') {
  const load = async () => {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Quran Lab rule references unavailable (${response.status}).`);
    const table = await response.json();
    if (table.schema !== 1 || !table.ayahs || !table.rules) {
      throw new Error('Quran Lab rule reference format is unsupported.');
    }
    return table;
  };
  if (url !== '/data/quranlab-rules.json') return load();
  defaultTablePromise ??= load().catch(error => {
    defaultTablePromise = undefined;
    throw error;
  });
  return defaultTablePromise;
}

export function quranLabAyahRules(table, surah, ayah) {
  return table?.ayahs?.[`${Number(surah)}:${Number(ayah)}`] ?? null;
}

const statusLabels = {
  quoted: 'The quoted words are on this page',
  bayt: 'The cited bayt is on this page',
  on_cited_page: "This page holds the rule's terms",
  located: "Found in this work by the rule's terms",
};
const geminationRules = new Set([
  'R141_IDGHAM_GHUNNA', 'R141_IDGHAM_GHUNNA_NAQIS',
  'R142_IDGHAM_BILA_GHUNNA', 'R160_MUTAMATHILAYN',
  'R170_GHUNNA_MUSHADDADAH', 'R133_R160_IDGHAM_KAMIL',
]);
const qalqalahRules = new Set([
  'R200_QALQALAH_SUGHRA', 'R201_QALQALAH_KUBRA', 'R202_QALQALAH_AKBAR',
]);
const prefixMatch = (ids, prefixes) => ids.find(id => prefixes.some(prefix => id.startsWith(prefix)));

/**
 * Look up the book reference for one calibrated flag.
 *
 * quranLabCitation(table, ayahAnnotations, flag, {aaredAtStop})
 * quranLabCitation(table, {surah, ayah, unit, kind, aaredAtStop})
 *
 * Returned citation fields retain the source wording. A missing row means only
 * the rule name may show. null means no applicable/citable rule at this unit.
 */
export function quranLabCitation(table, annotations, flag, options = {}) {
  if (!table) return null;
  if (!flag && annotations?.surah != null && annotations?.ayah != null) {
    flag = annotations;
    annotations = quranLabAyahRules(table, flag.surah, flag.ayah);
    options = {aaredAtStop: flag.aaredAtStop ?? flag.aared_at_stop};
  }
  if (!annotations || !flag) return null;
  const unit = Number(flag.unit ?? flag.i ?? flag.unitIndex);
  if (!Number.isInteger(unit) || unit < 0) return null;
  const item = (annotations.annotations ?? []).find(entry => Number(entry.unit) === unit);
  if (!item) return null;
  const ids = Array.isArray(item.rules) ? item.rules.filter(id => id !== 'EMIT') : [];
  const kind = flag.kind ?? flag.type ?? flag.check ?? flag.siteClass ?? flag.site_class;
  let ruleId;
  if (kind === 'madd' || kind === 'lengthening') {
    const aaredAtStop = options.aaredAtStop ?? flag.aaredAtStop ?? flag.aared_at_stop;
    const entry = (annotations.lengthening ?? []).find(entry => Number(entry.unit) === unit);
    if (aaredAtStop) ruleId = ids.find(id => id.startsWith('R189_AARED'));
    else {
      const lengthClass = flag.maddClass ?? flag.lengthClass ?? flag.class ?? entry?.class;
      if (lengthClass === 'lazim') ruleId = prefixMatch(ids, ['R187', 'R188', 'R011_MUQATTAAT']);
      else if (lengthClass === 'muttasil') ruleId = prefixMatch(ids, ['R185_MUTTASIL']);
      else if (lengthClass === 'free') ruleId = prefixMatch(ids, ['R186_MUNFASIL', 'R189_AARED', 'R184_SILAH_KUBRA']);
      else ruleId = ids.find(id => ['R181_BADAL', 'R121_MADD_EWAD', 'R180_PAUSAL_GLIDE'].includes(id)) ?? 'R180_TABEEI';
    }
  } else if (kind === 'qalqalah') {
    ruleId = ids.find(id => qalqalahRules.has(id));
  } else if (kind === 'gemination' || kind === 'shadda') {
    if (item.skipCitation) return null;
    ruleId = ids.find(id => geminationRules.has(id));
  } else return null; // Vowel/letter/per-word flags have no Tajweed citation.
  if (!ruleId) return null;
  const rule = table.rules?.[ruleId];
  if (!rule) return null;
  const sourceRow = [...(rule.citations ?? [])]
    .sort((a, b) => Number(a.n ?? 0) - Number(b.n ?? 0))
    .find(row => Object.hasOwn(statusLabels, row.status));
  const row = sourceRow ? {...sourceRow} : null;
  if (row?.remark) delete row.excerpt;
  return {
    ruleId,
    name_ar: rule.name_ar,
    name_en: rule.name_en,
    row,
    statusLabel: row ? statusLabels[row.status] : null,
  };
}
