# TajweedFormer V4 preview (V59)

Open http://localhost:5173/test.html after running `npm run dev` from this project. Restart an already-running server after this update: the new server reads the ignored development key. A plain Python server cannot read this configuration automatically.

Only test.html enables V4 (`data-quranlab-v4="enabled"`). index.html and mobile.html keep the working Zipformer V3 engine. No deployment or Git push is part of this change.

## What to try

1. Let the V4 model finish preparing. Its first download needs internet. Quran Lab's SDK manages the model/cache and later offline use; browser storage must be allowed.
2. Start the main microphone and recite a complete ayah, starting with its first word. Pause at its end for at least about 1.2 seconds. Live highlights mean followed, not correct. Completed-ayah feedback uses the loaded calibration at strict sensitivity and validated checks only.
3. Hover a marked word to see expected/heard sounds or estimated Madd counts. These are automatic suggestions, not a ruling. Some mistakes are missed by the calibrated checker.
4. Turn Teacher on to hear its existing pause hints and calibrated completed-ayah corrections. Reference audio is excluded from recognition through the capture/finish/reset barrier. An isolated one-word retry follows your place and preserves the original flag; it is not graded as a complete ayah.
5. Mid-ayah starts, interrupted takes, and joined ayahs remain heard-only. This first integration conservatively leaves page-spanning takes ungraded. Voice search retains the existing V3 engine in the preview; it may load the old model when used.

## Configuration and privacy

- Development: `.env.development.local`, `QURANLAB_KEY`, git-ignored. Production build: `.env.production.local` or the build environment variable `QURANLAB_KEY`. These are origin-restricted public web app keys, never setup or assistant tokens.
- `scripts/serve.mjs` exposes the development web key at `/quranlab-config.json`; `scripts/build.mjs` writes the production web key into ignored `dist/quranlab-config.json`. Only the V4 test document reads it.
- Anonymous SDK counts/errors are always on. Learners choose recording sharing through Quran Lab's own prompt. See [Quran Lab privacy](https://sdk.quranlab.ai/privacy).
- No V4 model files or protected SDK loader/frame are copied into this repository or served from R2.

## Mandatory SDK checks

The official skill requires engine vectors and a CPU sample run. Run the offline vector gate with `node scripts/quranlab-vectors.mjs`. On localhost only, open `test.html?quranlab-sample` to run all supplied sample clips/contexts against the matching calibration vectors. Diagnosis and results appear in the V4 disclosure inside Settings and `window.__quranlabSampleResult`. No microphone or learner recording is used by this gate.

## Going back

Production pages already retain the old engine. To restore the former test experiment, remove `data-quranlab-v4="enabled"` from test.html and restore its previous `data-vowel-review="experimental" data-madd-timing="experimental" data-tajweed-review="experimental"` attributes. Keep all other user changes; do not reset the repository. Bump the badge/service-worker version for that delivery.

The preview disclosure adapts the interaction of [21st.dev Collapsible](https://21st.dev/@cnippet-dev/components/cnippet-collapsible) to the existing vanilla HTML/CSS design.

The compact rule table comes from the public Quran Lab phonetics dataset and its documented tj3 join. See scripts/build-quranlab-rules.py and licenses/QuranLab-tajweed-phonetics.txt. The raw dataset stays outside the project.
