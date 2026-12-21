// Saved lines tab on the review page: every line saved with B while watching, with its
// translation, where it came from, a link back to that moment, and a button to hear it.
(() => {
  const $ = (s) => document.querySelector(s);
  let lines = [];

  function el(tag, cls, text, attrs) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    if (attrs) for (const k in attrs) n.setAttribute(k, attrs[k]);
    return n;
  }
  function stamp(t) { const m = Math.floor(t / 60), s = Math.floor(t % 60); return m + ':' + String(s).padStart(2, '0'); }

  function germanVoice() {
    const de = speechSynthesis.getVoices().filter((v) => /^de([-_]|$)/i.test(v.lang));
    return de.find((v) => /google deutsch/i.test(v.name)) || de.find((v) => /de[-_]DE/i.test(v.lang)) || de[0] || null;
  }
  function say(text) {
    const go = () => { const v = germanVoice(); if (!v) return; speechSynthesis.cancel(); const u = new SpeechSynthesisUtterance(text); u.voice = v; u.lang = v.lang; u.rate = 0.9; speechSynthesis.speak(u); };
    if (speechSynthesis.getVoices().length) go(); else { speechSynthesis.addEventListener('voiceschanged', go, { once: true }); setTimeout(go, 1200); }
  }

  async function load() {
    ({ savedLines: lines = [] } = await chrome.storage.local.get('savedLines'));
    $('#lineCount').textContent = lines.length ? '(' + lines.length + ')' : '';
    render();
  }

  function render() {
    const list = $('#linesList');
    list.textContent = '';
    if (!lines.length) { list.append(el('p', 'hint', 'No saved lines yet. While a video plays, press B (or the bookmark button in the caption toolbar) to keep the line on screen.')); return; }
    lines.forEach((l, i) => {
      const row = el('div', 'line');
      const body = el('div', 'line-body');
      body.append(el('div', 'line-de', l.de, { lang: 'de' }));
      if (l.en) body.append(el('div', 'line-tr', l.en, { lang: l.lang || 'en', dir: 'auto' }));
      const meta = el('div', 'line-meta');
      const where = [l.show && l.show !== l.title ? l.show : '', l.title || '', stamp(l.t || 0)].filter(Boolean).join(' · ');
      const a = el('a', '', where + ' ↗', { href: l.url, target: '_blank', rel: 'noopener' });
      meta.append(a, el('span', '', ' · ' + new Date(l.at).toLocaleDateString()));
      body.append(meta);
      const hear = el('button', 'line-btn', '🔊', { title: 'Hear it' });
      hear.addEventListener('click', () => say(l.de));
      const del = el('button', 'line-btn', '✕', { title: 'Remove' });
      del.addEventListener('click', async () => { lines.splice(i, 1); await chrome.storage.local.set({ savedLines: lines }); load(); });
      row.append(body, hear, del);
      list.append(row);
    });
  }

  function show(which) {
    const linesMode = which === 'lines';
    document.body.classList.toggle('lines-mode', linesMode);
    $('#lines').hidden = !linesMode;
    $('#tabLines').classList.toggle('on', linesMode);
    $('#tabWords').classList.toggle('on', !linesMode);
    if (linesMode) load();
    history.replaceState(null, '', linesMode ? '#lines' : '#');
  }

  $('#tabWords').addEventListener('click', () => show('words'));
  $('#tabLines').addEventListener('click', () => show('lines'));
  // Review shortcuts (Space, 1, 2, 3) belong to the word cards, not this list.
  window.addEventListener('keydown', (e) => { if (document.body.classList.contains('lines-mode')) e.stopImmediatePropagation(); }, true);
  $('#linesCsv').addEventListener('click', () => {
    const q = (s) => '"' + String(s || '').replace(/"/g, '""') + '"';
    const csv = 'German,Translation,Show,Title,Link\n' + lines.map((l) => [l.de, l.en, l.show, l.title, l.url].map(q).join(',')).join('\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['\ufeff' + csv], { type: 'text/csv' }));
    a.download = 'german-lines.csv';
    a.click();
  });
  chrome.storage.onChanged.addListener((c, area) => { if (area === 'local' && c.savedLines) load(); });
  load();
  if (location.hash === '#lines') show('lines');
})();
