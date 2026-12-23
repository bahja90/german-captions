const $ = (s) => document.querySelector(s);
const SPEAK = 'M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0 0 14 7.97v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z';
let queue = [], total = 0, doneCount = 0, cur = null, revealed = false;

// Link back to where a word was saved. Older entries only have a YouTube id; newer ones keep
// the page address (Netflix and other sites too). Only http(s) links are ever shown.
function wordLink(w) {
  if (w.url) { try { const u = new URL(w.url); if (u.protocol === 'https:' || u.protocol === 'http:') return u.href; } catch (_) { /* ignore */ } return ''; }
  if (w.videoId && /^[\w-]{6,20}$/.test(w.videoId)) return 'https://www.youtube.com/watch?v=' + w.videoId + (w.t ? '&t=' + Math.max(0, Math.floor(w.t) - 2) + 's' : '');
  return '';
}
function send(msg) { return chrome.runtime.sendMessage(msg).catch(() => null); }

function svgIcon(d) {
  const NS = 'http://www.w3.org/2000/svg';
  const s = document.createElementNS(NS, 'svg'); s.setAttribute('viewBox', '0 0 24 24');
  const p = document.createElementNS(NS, 'path'); p.setAttribute('d', d); s.appendChild(p);
  return s;
}

function germanVoice() {
  const de = speechSynthesis.getVoices().filter((v) => /^de([-_]|$)/i.test(v.lang));
  for (const re of [/google deutsch/i, /^anna/i]) { const v = de.find((x) => re.test(x.name)); if (v) return v; }
  return de.find((v) => /de[-_]DE/i.test(v.lang)) || de[0] || null;
}
function voicesReady() {
  if (speechSynthesis.getVoices().length) return Promise.resolve();
  return new Promise((res) => { speechSynthesis.addEventListener('voiceschanged', res, { once: true }); setTimeout(res, 1500); });
}
async function speak(text, rate) {
  await voicesReady();
  const v = germanVoice();
  if (!v) return;
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text); u.voice = v; u.lang = v.lang; u.rate = rate || 0.9;
  speechSynthesis.speak(u);
}

// The sentence with the saved word highlighted (case-insensitive, whole word).
function fillSentence(node, sentence, word) {
  node.textContent = '';
  const s = sentence || '';
  const esc = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp('(^|[^\\p{L}])(' + esc + ')(?![\\p{L}])', 'iu');
  const m = s.match(re);
  if (!m) { node.textContent = s; return; }
  const at = m.index + m[1].length;
  const mark = document.createElement('mark'); mark.textContent = m[2];
  node.append(s.slice(0, at), mark, s.slice(at + m[2].length));
}

async function start() {
  const { savedWords = [] } = await chrome.storage.local.get('savedWords');
  const now = Date.now();
  queue = DCSrs.queue(savedWords, now);
  total = queue.length;
  if (!savedWords.length) return finish('No saved words yet', 'While watching, click a German word and press the ☆ star to save it. It will show up here for review.');
  if (!queue.length) {
    const next = savedWords.filter((w) => w.due).sort((a, b) => a.due - b.due)[0];
    return finish('All done for now', next ? 'Next review ' + when(next.due - now) + '. ' + savedWords.length + ' words saved.' : '');
  }
  next();
}

function when(ms) {
  if (ms < 3600000) return 'in ' + Math.max(1, Math.round(ms / 60000)) + ' minutes';
  if (ms < 86400000) return 'in ' + Math.round(ms / 3600000) + ' hours';
  const d = Math.round(ms / 86400000);
  return d === 1 ? 'tomorrow' : 'in ' + d + ' days';
}

function finish(title, text) {
  $('#card').hidden = true; $('#show').hidden = true; $('#grades').hidden = true;
  $('#done').hidden = false; $('#doneTitle').textContent = title; $('#doneText').textContent = text;
  $('#bar').style.width = '100%'; $('#left').textContent = '';
}

function progress() {
  $('#bar').style.width = (total ? (doneCount / total) * 100 : 0) + '%';
  $('#left').textContent = queue.length + ' left';
}

function next() {
  if (!queue.length) {
    return finish('Session complete', 'You reviewed ' + doneCount + (doneCount === 1 ? ' card' : ' cards') + '. Come back tomorrow for the next ones.');
  }
  cur = queue.shift();
  revealed = false;
  $('#card').hidden = false; $('#done').hidden = true;
  $('#card').style.animation = 'none'; void $('#card').offsetWidth; $('#card').style.animation = '';
  $('#word').textContent = cur.word;
  fillSentence($('#sentence'), cur.sentence, cur.word);
  $('#speakSentence').hidden = !cur.sentence;
  $('#back').hidden = true; $('#show').hidden = false; $('#grades').hidden = true;
  for (const id of ['#translation', '#grammar', '#sentenceEn', '#defs']) $(id).textContent = '';
  const w = $('#watch');
  const link = wordLink(cur);
  if (link) { w.hidden = false; w.href = link; }
  else w.hidden = true;
  const now = Date.now();
  document.querySelectorAll('#grades button').forEach((b) => { b.querySelector('small').textContent = DCSrs.label(cur, b.dataset.g, now); });
  progress();
  fillBack(cur);
}

async function fillBack(card) {
  $('#translation').textContent = card.translation || '…';
  const [res, tr] = await Promise.all([
    send({ type: 'lookup', word: card.word, sentence: card.sentence || '' }),
    card.sentence ? send({ type: 'translate-batch', texts: [card.sentence], free: true }) : null,
  ]);
  if (cur !== card) return;
  if (!card.translation && res && res.translation) $('#translation').textContent = res.translation;
  if (res && res.grammar) $('#grammar').textContent = res.grammar;
  if (tr && tr.ok && tr.translations[0]) $('#sentenceEn').textContent = '“' + tr.translations[0] + '”';
  const defs = $('#defs');
  if (res && res.entries) {
    for (const en of res.entries.slice(0, 2)) {
      const pos = document.createElement('div'); pos.className = 'pos';
      pos.textContent = en.partOfSpeech + (en.lemma && en.lemma !== card.word ? ' · ' + en.lemma : '');
      const ol = document.createElement('ol');
      for (const d of en.definitions.slice(0, 3)) { const li = document.createElement('li'); li.textContent = d; li.dir = 'auto'; ol.appendChild(li); }
      defs.append(pos, ol);
    }
  }
}

function reveal() {
  if (!cur || revealed) return;
  revealed = true;
  $('#back').hidden = false; $('#show').hidden = true; $('#grades').hidden = false;
  speak(cur.word, 0.85);
}

async function grade(g) {
  if (!cur || !revealed) return;
  const now = Date.now();
  const updated = DCSrs.schedule(cur, g, now);
  const { savedWords = [] } = await chrome.storage.local.get('savedWords');
  const i = savedWords.findIndex((w) => w.word === cur.word);
  if (i >= 0) { savedWords[i] = { ...savedWords[i], ...pick(updated) }; await chrome.storage.local.set({ savedWords }); }
  if (g === 'again') queue.push(updated); else doneCount++;
  if (g === 'again') total = Math.max(total, doneCount + queue.length);
  next();
}

function pick(w) {
  const out = {};
  for (const k of ['due', 'ivl', 'ease', 'reps', 'lapses', 'last', 'first']) if (w[k] !== undefined) out[k] = w[k];
  return out;
}

$('#speakWord').appendChild(svgIcon(SPEAK));
$('#speakWord').addEventListener('click', () => cur && speak(cur.word, 0.85));
$('#speakSentence').addEventListener('click', () => cur && speak(cur.sentence, 0.9));
$('#show').addEventListener('click', reveal);
document.querySelectorAll('#grades button').forEach((b) => b.addEventListener('click', () => grade(b.dataset.g)));
document.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); if (!revealed) reveal(); else grade('good'); }
  else if (e.key === '1') grade('again');
  else if (e.key === '2') grade('good');
  else if (e.key === '3') grade('easy');
  else if (e.key.toLowerCase() === 'p' && cur) speak(cur.word, 0.85);
});
speechSynthesis.getVoices();
start();
