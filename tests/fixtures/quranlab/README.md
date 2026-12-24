# Quran Lab feedback-engine fixtures

These are Quran Lab's published, unmodified engine vectors, downloaded from
https://sdk.quranlab.ai/engine-vectors/index.json on 2026-12-12. Each JSON file
is named by its calibration SHA-256. Its file SHA-256 is recorded in index.json.
The tj3 vocabulary is the public file at
https://github.com/Quran-Lab/quran-g2p/blob/main/artifacts/tokenizer_tj3/tokens.txt;
its SHA-256 is recorded in each fixture's model.tokens_sha256.

Run only the SDK's numerical gate with:

```powershell
node scripts/quranlab-vectors.mjs
```

The gate checks every published case having whole-take heads (including cases
that reuse another case's heads), every numeric field within the published
tolerance, every flag, and prefix/suffix window likelihoods against full CTC
forward likelihoods. Cases for other contexts intentionally omit heads and
belong to the browser's CPU live-sample gate. Neither gate uses a learner's
recording or sends audio to an external service.

The implementation is src/quranlab-feedback.js. The browser live-gate helper is
src/quranlab-feedback-vectors.js. Thresholds are never copied from these test
fixtures into the runtime: a learner's take uses its loaded model.calibration.
