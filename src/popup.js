const DEFAULTS = { targetLang: 'en', enabled: true, showDe: true, showEn: true, pauseOnClick: true, fontSize: 22, translator: 'auto', wordColors: true };
const $ = (s) => document.querySelector(s);
let tab = null, liveOn = false, trName = 'English';

function send(msg) { return chrome.runtime.sendMessage(msg).catch(() => null); }

async function init() {
  const s = await chrome.storage.sync.get(DEFAULTS);
  // Translation language: English or Arabic.
  const LANG = { en: { name: 'English', chip: 'English' }, ar: { name: 'Arabic', chip: 'العربية' } };
  const syncLang = (l) => {
    document.querySelectorAll('#lang button').forEach((b) => { b.classList.toggle('on', b.dataset.lang === l); b.setAttribute('aria-checked', String(b.dataset.lang === l)); });
    $('#sub').textContent = 'German + ' + LANG[l].name;
    $('#trChip').textContent = LANG[l].chip;
    $('#trChip').lang = l;
    trName = LANG[l].name;
  };
  syncLang(LANG[s.targetLang] ? s.targetLang : 'en');
  $('#lang').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    chrome.storage.sync.set({ targetLang: b.dataset.lang });
    syncLang(b.dataset.lang);
  });
  document.querySelectorAll('[data-key]').forEach((el) => {
    const k = el.dataset.key;
    if (el.type === 'checkbox') el.checked = !!s[k]; else el.value = s[k];
    el.addEventListener('input', () => chrome.storage.sync.set({ [k]: el.type === 'checkbox' ? el.checked : Number(el.value) }));
  });
  $('#review').addEventListener('click', () => { chrome.tabs.create({ url: chrome.runtime.getURL('src/review.html') }); window.close(); });
  const { savedWords = [] } = await chrome.storage.local.get('savedWords');
  const due = DCSrs.dueCount(savedWords, Date.now());
  $('#due').textContent = savedWords.length ? (due ? due + ' due now' : 'All caught up') : 'Save words with ☆';
  $('#due').classList.toggle('has', due > 0);
  $('#options').addEventListener('click', (e) => { e.preventDefault(); chrome.runtime.openOptionsPage(); });
  syncMaster();
  $('[data-key=enabled]').addEventListener('change', syncMaster);

  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const live = await send({ type: 'live-state' });
  liveOn = !!(live && live.liveTabId === tab.id);
  renderLive();

  if (!tab.url || !/^https:\/\/www\.(youtube|netflix)\.com\//.test(tab.url)) {
    setStatus('idle', 'Open a YouTube or Netflix video with German subtitles.');
    return;
  }
  chrome.tabs.sendMessage(tab.id, { type: 'status' }, (st) => {
    if (chrome.runtime.lastError || !st) { setStatus('error', 'Reload this tab to start dual captions.'); return; }
    const map = {
      idle: 'Open a video to start.',
      loading: 'Loading German captions…',
      ready: `German ${st.isAuto ? 'auto-captions' : 'subtitles'} ready · ${st.cueCount} lines · ${trName} by ${st.englishSource === 'deepl' ? 'DeepL' : st.englishSource === 'google' ? 'Google Translate' : st.englishSource === 'youtube' ? 'YouTube' : st.englishSource === 'netflix' ? 'Netflix' : st.englishSource === 'gemini' ? 'Google AI' : '…'}`,
      'no-german': 'No German subtitles here. Try Live listen.',
      error: 'Problem: ' + st.message,
      live: 'Live listening is on.',
    };
    setStatus(st.status, map[st.status] || st.status);
    // German dub with subtitles translated from another language: Live listen is the way to
    // get captions that match the voices.
    const mac = /Mac/i.test(navigator.platform);
    if (st.dubReady) setStatus('ready', 'Using captions made from the German audio · ' + st.cueCount + ' lines');
    else if (st.dub && !liveOn) {
      setStatus('warn', 'These German subtitles are translated from the ' + st.dub + ' original, so they won’t match the German voices. Use Live listen below (' + (mac ? '⌥⇧L' : 'Alt+Shift+L') + ').');
      $('#live').classList.add('suggest');
      $('#live .tmeta').textContent = 'Captions what the German voices say';
    }
  });
}

function setStatus(kind, text) {
  $('#status').className = 'status ' + kind;
  $('#statusText').textContent = text;
}

function renderLive() {
  $('#liveIcon').textContent = liveOn ? '⏹' : '🎤';
  $('#liveName').textContent = liveOn ? 'Stop listening' : 'Live listen';
  $('#live').classList.toggle('on', liveOn);
}

function syncMaster() { $('.master').classList.toggle('off', !$('[data-key=enabled]').checked); }

$('#live').addEventListener('click', async () => {
  if (liveOn) { await send({ type: 'live-stop' }); liveOn = false; renderLive(); return; }
  try {
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    const r = await send({ type: 'live-start', tabId: tab.id, streamId });
    if (!r || !r.ok) { setStatus('error', (r && r.error) || 'Could not start live listening.'); return; }
    liveOn = true; renderLive();
  } catch (e) {
    setStatus('error', 'Could not capture this tab: ' + e.message);
  }
});

init();
