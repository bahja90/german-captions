// One-click setup for Chrome's built-in translator (free, runs on this computer, no key).
// Chrome downloads a language pair only right after a click in the extension's own page,
// so this small page is shown in the video (as a frame), the toolbar menu and Settings.
// After the download the extension translates in the background without any click.
const LANG_CODE = { en: 'en', ar: 'ar' };
const LANG_NAME = { en: 'English', ar: 'Arabic' };
const params = new URLSearchParams(location.search);
if (params.get('in') === 'page') document.body.classList.add('page');

const box = document.getElementById('bt');
const text = document.getElementById('btText');
const go = document.getElementById('btGo');
const bar = document.getElementById('btBar');
const fill = document.getElementById('btFill');
let lang = 'en';

function pairs() { const t = LANG_CODE[lang]; return lang === 'en' ? [['de', 'en']] : [['de', t], ['en', t]]; }

function show(state, msg) {
  box.dataset.state = state;
  text.textContent = msg;
  go.hidden = state !== 'needed' && state !== 'error';
  bar.hidden = state !== 'downloading';
  // Tell the frame's host (the video overlay) when it can go away.
  if (window.parent !== window) window.parent.postMessage({ dcSetup: state }, '*');
}

async function check() {
  ({ targetLang: lang = 'en' } = await chrome.storage.sync.get('targetLang'));
  if (!('Translator' in self)) { show('unsupported', 'This version of Chrome has no built-in translator. Update Chrome to use it.'); return; }
  const av = await Promise.all(pairs().map(([s, t]) => Translator.availability({ sourceLanguage: s, targetLanguage: t }).catch(() => 'unavailable')));
  if (av[0] === 'unavailable') show('unsupported', 'Chrome can\u2019t translate German into ' + LANG_NAME[lang] + ' on this computer.');
  else if (av.every((a) => a === 'available' || a === 'unavailable')) show('ready', '\u2713 Free ' + LANG_NAME[lang] + ' translation is ready (Chrome, on your computer)');
  else show('needed', 'Free German \u2192 ' + LANG_NAME[lang] + ' translation, built into Chrome. One-time download.');
}

go.addEventListener('click', async () => {
  // Start every download right away, while Chrome still counts this as a click.
  const loaded = pairs().map(() => 0);
  show('downloading', 'Downloading the ' + LANG_NAME[lang] + ' language model\u2026');
  const jobs = pairs().map(([s, t], i) => Translator.create({
    sourceLanguage: s, targetLanguage: t,
    monitor(m) {
      m.addEventListener('downloadprogress', (e) => {
        loaded[i] = e.loaded;
        fill.style.width = Math.round(loaded.reduce((a, b) => a + b, 0) / loaded.length * 100) + '%';
      });
    },
  }).then((tr) => tr.destroy && tr.destroy(), (e) => { if (i === 0) throw e; }));
  try {
    await Promise.all(jobs);
    show('ready', '\u2713 Free ' + LANG_NAME[lang] + ' translation is ready (Chrome, on your computer)');
    chrome.runtime.sendMessage({ type: 'bt-ready' }).catch(() => {});
  } catch (e) {
    show('error', 'The download didn\u2019t finish (' + (e && e.message || e) + '). Try again.');
  }
});

chrome.storage.onChanged.addListener((c, area) => { if (area === 'sync' && c.targetLang) check(); });
check();
