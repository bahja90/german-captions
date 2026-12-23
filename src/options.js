const $ = (s) => document.querySelector(s);

async function init() {
  // Keys are kept in the extension's own storage (src/secrets.js), out of reach of web pages.
  const { deeplKey = '', deepgramKey = '', anthropicKey = '', geminiKey = '' } = await ZZSecrets.get();
  $('#deeplKey').value = deeplKey;
  $('#deepgramKey').value = deepgramKey;
  $('#anthropicKey').value = anthropicKey;
  $('#geminiKey').value = geminiKey;
  if (deeplKey || deepgramKey || anthropicKey || geminiKey || location.hash === '#keys') $('#keysBox').open = true;
  const { smartSpeakers = true, llmModel = 'gemini-3.5-flash' } = await chrome.storage.sync.get(['smartSpeakers', 'llmModel']);
  $('#smartSpeakers').checked = smartSpeakers;
  $('#smartSpeakers').addEventListener('change', (e) => chrome.storage.sync.set({ smartSpeakers: e.target.checked }));
  document.querySelectorAll('input[name=llmModel]').forEach((r) => {
    r.checked = r.value === llmModel;
    r.addEventListener('change', () => chrome.storage.sync.set({ llmModel: r.value }));
  });
  const { translator = 'auto' } = await chrome.storage.sync.get('translator');
  document.querySelectorAll('input[name=translator]').forEach((r) => {
    r.checked = r.value === translator;
    r.addEventListener('change', () => chrome.storage.sync.set({ translator: r.value }));
  });
  const { targetLang = 'en' } = await chrome.storage.sync.get('targetLang');
  $('#targetLang').value = targetLang;
  $('#targetLang').addEventListener('change', (e) => chrome.storage.sync.set({ targetLang: e.target.value }));
  const { knownTop = 0 } = await chrome.storage.sync.get('knownTop');
  $('#knownTop').value = String(knownTop);
  $('#knownTop').addEventListener('change', (e) => chrome.storage.sync.set({ knownTop: Number(e.target.value) }));
  const { wordStatus = {} } = await chrome.storage.local.get('wordStatus');
  const vals = Object.values(wordStatus);
  $('#knownCount').textContent = `You've marked ${vals.filter((v) => v === 'k').length} words as known and ${vals.filter((v) => v === 'l').length} as learning.`;
  const { hoverPeek = true, steadyLive = true } = await chrome.storage.sync.get(['hoverPeek', 'steadyLive']);
  for (const [id, v] of [['hoverPeek', hoverPeek], ['steadyLive', steadyLive]]) {
    $('#' + id).checked = v;
    $('#' + id).addEventListener('change', (e) => chrome.storage.sync.set({ [id]: e.target.checked }));
  }
  const { showPrefs = {} } = await chrome.storage.local.get('showPrefs');
  const n = Object.keys(showPrefs).length;
  $('#showCount').textContent = n ? 'Remembered for ' + n + ' show' + (n === 1 ? '' : 's') + '.' : '';
  $('#forgetShows').hidden = !n;
  $('#forgetShows').addEventListener('click', async () => { await chrome.storage.local.remove('showPrefs'); $('#showCount').textContent = 'Forgotten.'; $('#forgetShows').hidden = true; });
  renderWords();
}

$('#saveKeys').addEventListener('click', async () => {
  await ZZSecrets.set({ deeplKey: $('#deeplKey').value.trim(), deepgramKey: $('#deepgramKey').value.trim(), anthropicKey: $('#anthropicKey').value.trim(), geminiKey: $('#geminiKey').value.trim() });
  $('#saved').textContent = 'Saved. Reload your YouTube tab to use the new keys.';
  setTimeout(() => { $('#saved').textContent = ''; }, 5000);
});

async function renderWords() {
  const { savedWords = [] } = await chrome.storage.local.get('savedWords');
  $('#count').textContent = savedWords.length ? `(${savedWords.length})` : '';
  const tb = $('#words tbody');
  tb.textContent = '';
  if (!savedWords.length) {
    const td = document.createElement('td');
    td.colSpan = 4; td.className = 'hint'; td.textContent = 'Click ☆ Save in a word popup to collect words here.';
    tb.textContent = ''; tb.append(document.createElement('tr')); tb.firstChild.append(td);
    return;
  }
  savedWords.forEach((w, i) => {
    const tr = document.createElement('tr');
    for (const v of [w.word, w.translation, w.sentence]) { const td = document.createElement('td'); td.textContent = v || ''; td.dir = 'auto'; tr.appendChild(td); }
    const td = document.createElement('td');
    const b = document.createElement('button'); b.textContent = '✕'; b.title = 'Remove';
    b.addEventListener('click', async () => { savedWords.splice(i, 1); await chrome.storage.local.set({ savedWords }); renderWords(); });
    td.appendChild(b); tr.appendChild(td); tb.appendChild(tr);
  });
}

$('#reviewBtn').addEventListener('click', () => chrome.tabs.create({ url: chrome.runtime.getURL('src/review.html') }));

$('#export').addEventListener('click', async () => {
  const { savedWords = [] } = await chrome.storage.local.get('savedWords');
  // One CSV cell. Caption text comes from websites, so a cell that starts with = + - @ or a
// tab could run as a formula in Excel or Sheets: prefix it with ' so it stays plain text.
  const q = (s) => { let t = String(s == null ? '' : s); if (/^[=+\-@\t\r]/.test(t)) t = "'" + t; return '"' + t.replace(/"/g, '""') + '"'; };
  const link = (w) => {
    if (w.url) { try { const u = new URL(w.url); return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : ''; } catch (_) { return ''; } }
    return w.videoId && /^[\w-]{6,20}$/.test(w.videoId) ? 'https://youtu.be/' + w.videoId : '';
  };
  const csv = 'German,Translation,Sentence,Video\n' + savedWords.map((w) =>
    [w.word, w.translation, w.sentence, link(w)].map(q).join(',')).join('\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv' }));
  a.download = 'german-words.csv';
  a.click();
});

$('#clear').addEventListener('click', async () => {
  if (!confirm('Remove all saved words?')) return;
  await chrome.storage.local.set({ savedWords: [] });
  renderWords();
});

init();
