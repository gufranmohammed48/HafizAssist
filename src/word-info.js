import { timingRules } from './tajweed-timing.js';

// Rule positions in schema 2 refer to characters in aya_text, not phonemes.
export function wordRules(verse, names) {
  return [...verse.aya_text.matchAll(/\S+/gu)].map(token => (verse.rules || [])
    .filter(([position]) => position >= token.index && position < token.index + token[0].length)
    .map(([position, id, length]) => ({ id, position: position - token.index, letter: verse.aya_text[position],
      en: names[id]?.en || `Rule ${id}`, ar: names[id]?.ar || '',
      beats: id >= 1 && id <= 7 ? length : null })));
}

// Match by written letters as well as position: the two sources occasionally
// split a written word differently. Never attach another word's annotations.
export function referenceWords(verse, entries) {
  const letters = text => text.replace(/ٱ/g, 'ا').normalize('NFKD').replace(/[^\u0621-\u063a\u0641-\u064a]/gu, '');
  const current = verse.aya_text.trim().split(/\s+/u);
  const source = Object.entries(entries || {}).sort((a, b) => Number(a[0]) - Number(b[0])).map(([, value]) => value);
  let offset = 0;
  const spans = source.map(entry => {
    const start = offset; offset += letters(entry[0]).length;
    return { entry, start, end: offset };
  });
  const sameText = current.map(letters).join('') === source.map(entry => letters(entry[0])).join('');
  offset = 0;
  return current.map((text, index) => {
    const start = offset; offset += letters(text).length;
    const matches = sameText ? spans.filter(span => span.start < offset && span.end > start).map(span => span.entry)
      : source[index] && letters(source[index][0]) === letters(text) ? [source[index]] : [];
    if (!matches.length) return null;
    return { text: matches.map(entry => entry[0]).join(' '), phoneme: matches.map(entry => entry[1]).join(''),
      rules: matches.flatMap(entry => (entry[2] || '').split(',').filter(Boolean).map(item => {
        const separator = item.indexOf(':');
        return { letter: item.slice(0, separator), name: item.slice(separator + 1) };
      })) };
  });
}


export function createWordInfo(getInfo) {
  const bookLayout = document.body.classList.contains('book-view');
  const tip = document.createElement('div');
  tip.id = 'word-info'; tip.setAttribute('role', 'dialog');
  tip.setAttribute('aria-modal', 'false'); tip.setAttribute('aria-labelledby', 'word-info-title');
  tip.hidden = true; document.body.append(tip);
  let active, closeTimer, refreshActive, activeSignature;
  function hide() {
    clearTimeout(closeTimer);
    active?.setAttribute('aria-expanded', 'false');
    active = null; refreshActive = null; activeSignature = null; tip.hidden = true;
  }
  function closeAndReturn() {
    const button = active;
    hide();
    // Focus without reopening through the word's focus handler.
    suppressFocus = true; button?.focus({ preventScroll: true }); suppressFocus = false;
  }
  let suppressFocus = false;
  function scheduleHide() {
    clearTimeout(closeTimer);
    closeTimer = setTimeout(() => {
      if (!tip.matches(':hover') && !active?.matches(':hover') &&
          !tip.contains(document.activeElement) && document.activeElement !== active) hide();
    }, 220);
  }
  function position() {
    if (!active || tip.hidden) return;
    const rect = active.getBoundingClientRect();
    if (bookLayout) {
      // Anchor details beside their word; tall content scrolls within the
      // available space instead of becoming a fixed panel in the page margin.
      tip.style.removeProperty('max-height');
      const above = Math.max(0, rect.top - 16);
      const below = Math.max(0, innerHeight - rect.bottom - 16);
      const placeAbove = above >= tip.offsetHeight || (below < tip.offsetHeight && above > below);
      const space = placeAbove ? above : below;
      tip.style.maxHeight = `${Math.max(48, Math.min(innerHeight - 16, space))}px`;
      tip.style.left = Math.max(8, Math.min(innerWidth - tip.offsetWidth - 8, rect.left + rect.width / 2 - tip.offsetWidth / 2)) + 'px';
      tip.style.top = Math.max(8, Math.min(innerHeight - tip.offsetHeight - 8, placeAbove ? rect.top - tip.offsetHeight - 8 : rect.bottom + 8)) + 'px';
      return;
    }
    tip.style.left = Math.max(8, Math.min(innerWidth - tip.offsetWidth - 8, rect.left)) + 'px';
    tip.style.top = Math.max(8, rect.top >= tip.offsetHeight + 12 ? rect.top - tip.offsetHeight - 8 :
      Math.min(innerHeight - tip.offsetHeight - 8, rect.bottom + 8)) + 'px';
  }
  function textElement(tag, text, className) {
    const node = document.createElement(tag); node.textContent = text;
    if (className) node.className = className;
    return node;
  }
  function field(label, value, arabic = false, display = null) {
    const row = document.createElement('div'); row.className = 'word-info-field';
    row.append(textElement('strong', label));
    const content = textElement('div', value);
    content.dir = 'auto';
    if (arabic) { content.lang = 'ar'; content.className = 'word-info-arabic'; }
    if (bookLayout && display) {
      content.textContent = display.text;
      content.style.fontFamily = display.font;
      content.setAttribute('aria-label', value);
    }
    row.append(content); return row;
  }
  function referenceContent(word) {
    const content = document.createElement('div'); content.className = 'word-info-reference';
    const reference = bookLayout && !word.reference?.rules?.length ? null : word.reference;
    const rules = reference ? reference.rules.map(r => r.name + ' → ' + r.letter)
      : (word.rules || []).map(r => r.en + ' · ' + r.ar + (r.beats ? ' · ' + r.beats + ' counts' : ''));
    if (rules.length) {
      const list = document.createElement('ul');
      if (bookLayout && reference) {
        reference.rules.forEach(rule => {
          const item = textElement('li', rule.name + ' → ');
          const letter = textElement('span', rule.letter);
          letter.lang = 'ar'; letter.dir = 'rtl';
          item.append(letter); list.append(item);
        });
      } else rules.forEach(rule => list.append(textElement('li', rule)));
      content.append(list);
    } else content.append(textElement('p', 'No rule annotation supplied for this word.', 'word-info-note'));
    return content;
  }
  function bind(button, index) {
    button.setAttribute('aria-haspopup', 'dialog');
    button.setAttribute('aria-controls', tip.id);
    button.setAttribute('aria-expanded', 'false');
    function show(force = false) {
      if (suppressFocus) return;
      if (!force) clearTimeout(closeTimer);
      if (active === button && !tip.hidden && !force) return;
      const info = getInfo(index);
      const { word, state, detail, hidden, recoveryDisplay, madd } = info;
      const signature = JSON.stringify({ state, detail, hidden, madd });
      if (force && signature === activeSignature) return;
      // Do not remove a focused reference-rules control during live updates.
      if (force && tip.contains(document.activeElement)) return;
      const referenceOpen = force && tip.querySelector('details')?.open;
      const scrollTop = force ? tip.scrollTop : 0;
      if (bookLayout) active?.setAttribute('aria-expanded', 'false');
      else hide();
      active = button; button.setAttribute('aria-expanded', 'true');
      activeSignature = signature; refreshActive = () => show(true);
      tip.replaceChildren();
      tip.classList.toggle('is-review', !hidden && state === 'review');
      const header = document.createElement('div'); header.className = 'word-info-heading';
      // Hafs uses display glyphs; reuse the rendered word, not its Unicode transcription.
      const title = textElement('span', hidden ? 'Hidden word' : button.textContent, hidden ? '' : 'word-info-word');
      title.id = 'word-info-title';
      if (!hidden) {
        title.lang = 'ar'; title.dir = 'rtl';
        title.style.fontFamily = getComputedStyle(button).fontFamily;
        title.setAttribute('aria-label', word.accessible);
      }
      header.append(title);
      if (!hidden) {
        const pronunciation = textElement('span', word.reference ? '/' + word.reference.phoneme + '/' : word.phoneme, 'word-info-pronunciation');
        pronunciation.dir = 'auto';
        header.append(pronunciation);
      }
      tip.append(header);
      if (hidden) tip.append(textElement('p', 'Use the eye button to show word details.'));
      else if (state === 'review') {
        title.setAttribute('aria-label', 'Expected word: ' + word.accessible);
        const possibleSkip = detail?.recoveryWord && !detail?.heard;
        const vowelReview = detail?.kind === 'vowel-substitution';
        if (detail?.kind !== 'quranlab-calibrated') tip.append(field('Issue', vowelReview ? 'Possible vowel mistake (experimental).' : possibleSkip
          ? 'Possible skipped word. Tracking matched a later word.'
          : 'Couldn’t confidently match this word.'));
        if (vowelReview) {
          const names = { 'َ': 'Fatha · a (◌َ)', 'ُ': 'Damma · u (◌ُ)', 'ِ': 'Kasra · i (◌ِ)' };
          for (const change of detail.vowelChanges) {
            if (change.type) tip.append(field('Vowel check', change.type === 'omission' ? 'Possible missing vowel' :
              change.type === 'addition' ? 'Possible extra vowel' : 'Possible changed vowel'));
            tip.append(field('Expected vowel', names[change.expected] || 'No short vowel'),
              field('Detected vowel', names[change.detected] || 'No short vowel detected'));
            if (change.expectedPhoneme && change.detectedPhoneme)
              tip.append(field('Expected sound', change.expectedPhoneme, true), field('Recognized sound', change.detectedPhoneme, true));
          }
        }
        if (detail?.kind === 'quranlab-calibrated') {
          const labels = { vowel_sub: 'Vowel sound', vowel_del: 'Missing vowel sound', vowel_ins: 'Extra vowel sound',
            short_to_long: 'Short vowel heard long', long_to_short: 'Long vowel heard short',
            cons_sub: 'Letter sound', cons_del: 'Missing letter sound', madd: 'Madd timing',
            qalqalah: 'Qalqalah', gemination: 'Shadda', word: 'Word sound' };
          const section = document.createElement('section'); section.className = 'word-info-calibrated';
          for (const flag of detail.calibrated || []) {
            section.append(textElement('strong', (labels[flag.kind] || flag.kind) + ' · Calibrated suggestion'));
            if (flag.expectedSounds) section.append(field('Expected sounds', flag.expectedSounds));
            if (flag.heardSounds) section.append(field('Heard instead', flag.heardSounds));
            if (flag.kind === 'madd') section.append(field('Estimated counts', flag.count + ' · Reference ' + flag.expectedCounts.join(' / ')));
            if (flag.citation) {
              section.append(textElement('p', 'Where the books state this rule'));
              section.append(textElement('p', flag.citation.name_en || flag.citation.name_ar));
              const row = flag.citation.row;
              if (row) {
                const source = [row.work, row.edition, row.volume, row.page, row.bayt].filter(Boolean).join(' · ');
                if (source) section.append(textElement('p', source));
                if (row.url?.startsWith('https://')) {
                  const link = textElement('a', flag.citation.statusLabel);
                  link.href = row.url; link.target = '_blank'; link.rel = 'noopener';
                  section.append(link);
                }
              }
            }
          }
          section.append(textElement('p', 'Automatic feedback can be wrong.', 'word-info-note'));
          tip.append(section);
        }
        if (detail?.heard) {
          tip.append(field('Recognized sounds nearby', detail.heard, true));
          if (!bookLayout) tip.append(textElement('p', 'This fragment may cover more than one word; it is not a confirmed transcription of what you said for this word.', 'word-info-note'));
        } else if (detail?.kind !== 'quranlab-calibrated') tip.append(field('Heard', 'No reliable sound fragment was isolated for this word.'));
        if (detail?.recoveryWord) tip.append(field('Tracking resumed at', detail.recoveryWord, true, recoveryDisplay));
        if (!bookLayout) tip.append(textElement('p', 'Recognition can be wrong. This flag does not confirm a specific pronunciation or Tajweed mistake.', 'word-info-note'));
        const details = document.createElement('details');
        details.append(textElement('summary', 'Tajweed rules'), referenceContent(word));
        if (referenceOpen) details.open = true;
        details.addEventListener('toggle', position); tip.append(details);
      } else {
        tip.append(referenceContent(word));
      }
      if (!hidden && document.documentElement.dataset.tajweedReview === 'experimental') {
        const review = madd?.timingReview;
        const assessments = review?.assessments || [];
        if (assessments.length || timingRules(word).length) {
          const section = document.createElement('section'); section.className = 'word-info-madd word-info-timing-preview';
          section.append(textElement('strong', 'Tajweed timing · Preview'));
          const statuses = { underheld: 'Possibly too short', overheld: 'Possibly too long',
            'within-range': 'Within preview range', unavailable: 'Not assessed' };
          for (const assessment of assessments) {
            const label = `${assessment.name} · ${statuses[assessment.status] || 'Not assessed'}`;
            const measured = Number.isFinite(assessment.estimatedMs) && assessment.status !== 'unavailable';
            const counts = assessment.allowedCounts?.length ? assessment.allowedCounts.join(' / ') : assessment.referenceCounts;
            const reference = assessment.kind === 'shaddah' || !counts ? '' : ` · Reference ${counts} harakat`;
            const value = measured ? `Estimated ${(assessment.estimatedMs / 1000).toFixed(2)} s${reference}` :
              (assessment.reason || 'Usable timing is unavailable.') + reference;
            section.append(field(label, value));
            if (measured) section.append(textElement('p', assessment.status === 'underheld' ? 'Try holding this sound longer.' :
              assessment.status === 'overheld' ? 'Try a shorter hold.' : 'No timing adjustment suggested.', 'word-info-note'));
          }
          if (!assessments.length) section.append(field(state ? 'Not assessed' : 'Awaiting recitation',
            state ? madd?.timingUnavailable || madd?.note || 'No isolated recognition timing is available for this word.' :
              'Timing appears after this word is recognized.'));
          if (assessments.length) {
            const pace = madd?.speed === 'fast' ? 'Fast' : madd?.speed === 'slow' ? 'Slow' : 'Normal';
            section.append(textElement('p', `CTC timing estimate · ${pace} pace`, 'word-info-note'));
          }
          // Keep the preview visible ahead of the longer reference-rule list.
          tip.insertBefore(section, tip.querySelector(':scope > .word-info-reference, :scope > details'));
        }
      } else if (!hidden && document.documentElement.dataset.maddTiming === 'experimental') {
        const rules = (word.rules || []).filter(rule => rule.id >= 1 && rule.id <= 7);
        if (rules.length) {
          const section = document.createElement('section'); section.className = 'word-info-madd';
          section.append(textElement('strong', 'Madd · timing study'));
          const grouped = new Map();
          for (const rule of rules) {
            const key = `${rule.id}:${rule.beats}`;
            const entry = grouped.get(key) || { rule, occurrences: 0 };
            entry.occurrences++; grouped.set(key, entry);
          }
          for (const { rule, occurrences } of grouped.values()) section.append(field(
            rule.en + (occurrences > 1 ? ` · ${occurrences} annotated locations` : ''), Number.isFinite(rule.beats)
              ? `Reference annotation: ${rule.beats} counts` : 'Count not supplied in reference'));
          for (const timing of madd?.measurements || []) {
            section.append(field('Decoded vowel-token interval', `${timing.emissionIntervalMs} ms`));
          }
          if (madd?.note) section.append(textElement('p', madd.note, 'word-info-note'));
          tip.append(section);
        }
      }
      tip.style.left = '8px';
      tip.hidden = false; position();
      tip.scrollTop = scrollTop;
      if (bookLayout) requestAnimationFrame(position);
    }
    button.addEventListener('mouseenter', () => show());
    button.addEventListener('focus', () => show());
    button.addEventListener('click', () => show());
    button.addEventListener('mouseleave', scheduleHide);
    button.addEventListener('blur', scheduleHide);
    button.addEventListener('keydown', event => {
      if (event.key === 'Tab' && !event.shiftKey && active === button && !tip.hidden) {
        const summary = tip.querySelector('summary');
        if (summary) { event.preventDefault(); summary.focus(); }
        else hide();
      }
    });
  }
  tip.addEventListener('mouseenter', () => clearTimeout(closeTimer));
  tip.addEventListener('mouseleave', scheduleHide);
  tip.addEventListener('focusin', () => clearTimeout(closeTimer));
  tip.addEventListener('focusout', scheduleHide);
  document.addEventListener('pointerdown', event => {
    if (active && !active.contains(event.target) && !tip.contains(event.target)) hide();
  });
  window.addEventListener('scroll', event => { if (!tip.contains(event.target)) hide(); }, true);
  window.addEventListener('resize', bookLayout ? position : hide);
  if (bookLayout) {
    const layoutObserver = new ResizeObserver(() => requestAnimationFrame(position));
    layoutObserver.observe(document.querySelector('.reader'));
    layoutObserver.observe(document.querySelector('main'));
  }
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && active) { event.preventDefault(); closeAndReturn(); }
  });
  return { bind, hide, refresh: () => { if (!tip.hidden) refreshActive?.(); } };
}
