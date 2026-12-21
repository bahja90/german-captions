const DEFAULTS = { capPos: 0, capBg: 'dark', targetLang: 'en', enabled: true, showDe: true, showEn: true, pauseOnClick: true, fontSize: 22, translator: 'auto', wordColors: true };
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
    // Sliders send many 'input' events while dragged; chrome.storage.sync allows only about two
    // writes a second, so writing each one made most of them fail and the text size seemed stuck.
    // Write a slider's value once it settles, and when it's let go.
    let t = null;
    const write = () => { clearTimeout(t); chrome.storage.sync.set({ [k]: el.type === 'checkbox' ? el.checked : Number(el.value) }); };
    if (el.type === 'range') {
      el.addEventListener('input', () => {
        showVals();
        // Live preview on the video while sliding; the setting itself is saved once the slider settles.
        if (tab) chrome.tabs.sendMessage(tab.id, { type: 'preview', key: k, value: Number(el.value) }, () => void chrome.runtime.lastError);
        clearTimeout(t); t = setTimeout(write, 400);
      });
      el.addEventListener('change', write);
    } else el.addEventListener('input', write);
  });
  showVals();
  const syncBg = (v) => document.querySelectorAll('#bg button').forEach((b) => { b.classList.toggle('on', b.dataset.bg === v); b.setAttribute('aria-checked', String(b.dataset.bg === v)); });
  if (!['none', 'light', 'dark'].includes(s.capBg)) { s.capBg = 'dark'; chrome.storage.sync.set({ capBg: 'dark' }); }
  syncBg(s.capBg);
  $('#bg').addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; chrome.storage.sync.set({ capBg: b.dataset.bg }); syncBg(b.dataset.bg); });
  $('#review').addEventListener('click', () => { chrome.tabs.create({ url: chrome.runtime.getURL('src/review.html') }); window.close(); });
  const { savedWords = [] } = await chrome.storage.local.get('savedWords');
  const due = DCSrs.dueCount(savedWords, Date.now());
  const { savedLines = [] } = await chrome.storage.local.get('savedLines');
  $('#due').textContent = savedWords.length ? (due ? due + ' words due' : 'All caught up') + (savedLines.length ? ' · ' + savedLines.length + ' lines' : '') : savedLines.length ? savedLines.length + ' saved lines' : 'Save words with ☆, lines with B';
  $('#due').classList.toggle('has', due > 0);
  $('#options').addEventListener('click', (e) => { e.preventDefault(); chrome.runtime.openOptionsPage(); });
  syncMaster();
  $('[data-key=enabled]').addEventListener('change', syncMaster);

  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const live = await send({ type: 'live-state' });
  liveOn = !!(live && live.liveTabId === tab.id);
  renderLive();

  const known = /^https:\/\/www\.(youtube|netflix)\.com\//.test(tab.url || '');
  if (!tab.url || !/^https?:\/\//.test(tab.url)) {
    setStatus('idle', 'Open a video on any site (YouTube, Netflix, Disney+, Prime Video, Crunchyroll…).');
    return;
  }
  chrome.tabs.sendMessage(tab.id, { type: 'status' }, (st) => {
    if (chrome.runtime.lastError || !st) {
      // Other sites load the captions once a video plays; until then nothing answers here.
      if (!known) setStatus('idle', 'Start the video. Captions appear by themselves when it has German subtitles; if not, use Live listen.');
      else setStatus('error', 'Reload this tab to start dual captions.');
      return;
    }
    const map = {
      idle: 'Open a video to start.',
      loading: 'Loading German captions…',
      ready: `German ${st.isAuto ? 'auto-captions' : 'subtitles'} ready · ${st.cueCount} lines · ${trName} by ${st.englishSource === 'deepl' ? 'DeepL' : st.englishSource === 'google' ? 'Google Translate' : st.englishSource === 'chrome' ? 'Chrome (free, on this computer)' : st.englishSource === 'youtube' ? 'YouTube' : st.englishSource === 'netflix' ? 'Netflix' : st.englishSource === 'site' ? 'the site' : st.englishSource === 'gemini' ? 'Google AI' : '…'}`,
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

function showVals() {
  $('#sizeVal').textContent = $('[data-key=fontSize]').value + 'px';
  const p = Number($('[data-key=capPos]').value);
  $('#posVal').textContent = p ? p + '%' : 'Auto';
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

// Chrome's free built-in translator not downloaded yet: show the one-click setup here too.
chrome.runtime.sendMessage({ type: 'bt-status' }, (r) => {
  if (chrome.runtime.lastError || !r || !r.supported || r.ready || r.deepl) return;
  $('#btSetup').hidden = false;
});
