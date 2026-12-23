// Content script (isolated world): draws the dual caption overlay on YouTube and Netflix,
// keeps it in sync with the video, and shows the word popup.
(() => {
  const DC = window.DualCaptions;
  const FROM_MAIN = 'dual-captions:main';
  const FROM_CONTENT = 'dual-captions:content';

  const DEFAULTS = { targetLang: 'en', enabled: true, showDe: true, showEn: true, pauseOnClick: true, fontSize: 22, translator: 'auto', smartSpeakers: true, llmModel: 'gemini-3.5-flash', autoPause: false, wordColors: true, knownTop: 0 };
  // Caption look and comfort (see "Smoother captions" below).
  Object.assign(DEFAULTS, { capPos: 0, capBg: 'dark', hoverPeek: true, steadyLive: true });
  let settings = { ...DEFAULTS };
  // YouTube and Netflix have their own page scripts; every other site uses the universal one.
  const SITE = /(^|\.)netflix\.com$/.test(location.hostname) ? 'netflix' : /(^|\.)youtube\.com$/.test(location.hostname) ? 'youtube' : 'generic';

  const state = {
    videoId: null,
    title: '',
    status: 'idle', // idle | loading | ready | no-german | error | live
    message: '',
    isAuto: false,
    cues: [],          // [{start, end, text, en}]
    englishSource: '', // 'deepl' | 'youtube' | ''
    activeIndex: -2,
    live: { on: false, interim: [], finals: [] },
    dub: null,         // Netflix: { original } when the German subtitles don't match a German dub
  };

  // Captions made from the audio (see "Captions made from the audio" below).
  const dubT = { key: null, data: null, saveT: null };
  const hist = [];               // recent {w: wall ms, t: video s, p: not playing, r: rate}
  let sampleTimer = null;

  // ---------- DOM ----------
  // Build elements without innerHTML (YouTube enforces Trusted Types).
  function el(tag, cls, children, attrs) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    for (const c of [].concat(children == null ? [] : children)) n.append(c);
    if (attrs) for (const k in attrs) n.setAttribute(k, attrs[k]);
    return n;
  }

  let root, box, badge, notice, popup, tools, panel, panelList, stateEl;

  // Translations are in English or Arabic (settings.targetLang). Every translated piece of text
  // gets its language and dir="auto", so Arabic reads right to left and English left to right.
  const LANG_NAME = { en: 'English', ar: 'Arabic' };
  function langName() { return LANG_NAME[settings.targetLang] || 'English'; }
  function tr(tag, cls, children) {
    return el(tag, (cls ? cls + ' ' : '') + 'dc-tl', children, { lang: settings.targetLang, dir: 'auto' });
  }
  // Tell the page scripts which language to fetch the site's own translation in.
  function postConfig() { window.postMessage({ source: FROM_CONTENT, type: 'config', lang: settings.targetLang }, location.origin); }

  function ensureOverlay() {
    const player = playerEl();
    if (!player) return false;
    if (root && root.isConnected && root.parentElement === player) return true;
    // The player box changed (fullscreen, or a site rebuilt its player): move the overlay along.
    if (root) { player.appendChild(root); return true; }
    root = document.createElement('div');
    root.className = 'dc-root dc-site-' + SITE + (state.ad ? ' dc-ad' : '');
    badge = el('div', 'dc-badge');
    notice = el('div', 'dc-notice');
    notice.style.display = 'none';
    box = el('div', 'dc-box');
    tools = buildTools();
    panelList = el('div', 'dc-plist');
    panel = el('div', 'dc-panel', [
      el('div', 'dc-phead', [el('span', '', 'Transcript'), el('button', 'dc-pclose', '✕', { title: 'Close (V)' })]),
      panelList,
    ]);
    panel.style.display = 'none';
    panel.querySelector('.dc-pclose').addEventListener('click', () => togglePanel(false));
    ['wheel', 'pointerdown'].forEach((t) => panelList.addEventListener(t, () => { state.panelUserAt = Date.now(); }, { passive: true }));
    panelList.addEventListener('pointerdown', onPanelPointer);
    stateEl = buildStatePill();
    root.append(badge, notice, box, tools, panel, stateEl);
    renderNotice();
    // Keep clicks on captions from pausing/playing the video underneath.
    ['click', 'dblclick', 'mousedown', 'mouseup', 'pointerdown', 'pointerup'].forEach((t) =>
      root.addEventListener(t, (e) => e.stopPropagation()));
    // Act on pointerdown: while the video plays the line can re-render before a full click completes.
    box.addEventListener('pointerdown', (e) => { if (e.button === 0) { if (e.target.closest('.dc-word')) onWordClick(e); else startDrag(e); } });
    box.addEventListener('dblclick', (e) => { if (!e.target.closest('.dc-word')) resetPosition(); });
    box.addEventListener('pointerover', onPeekOver);
    box.addEventListener('pointerout', onPeekOut);
    player.appendChild(root);
    applySettings();
    return true;
  }

  function applySettings() {
    document.documentElement.classList.toggle('dc-active', settings.enabled && state.status !== 'no-german' && state.status !== 'idle');
    if (!root) return;
    root.style.display = settings.enabled ? '' : 'none';
    root.style.setProperty('--dc-size', settings.fontSize + 'px');
    root.dataset.tl = settings.targetLang;
    root.classList.toggle('dc-has-cues', state.cues.length > 0 || state.live.on);
    root.classList.toggle('dc-no-de', !settings.showDe);
    root.classList.toggle('dc-no-en', !settings.showEn);
    applyLook();
    renderNotice();
  }

  function setBadge(text, ms) {
    if (!ensureOverlay()) return;
    badge.textContent = text || '';
    badge.style.display = text ? '' : 'none';
    clearTimeout(setBadge.t);
    if (text && ms) setBadge.t = setTimeout(() => { badge.style.display = 'none'; }, ms);
  }

  // A note that stays up (until closed) when the German subtitles can't match the voices:
  // on a German dub of e.g. a Japanese show, Netflix's German subtitles are translated from
  // the Japanese script, while the German voice actors read a different script.
  // Small label in the study toolbar: do these captions match what you hear?
  function renderMatch() {
    const m = tools && tools.querySelector('.dc-match');
    if (!m) return;
    let text = '', kind = '', tip = '';
    if (SITE === 'netflix') {
      if (state.live.on) { text = '🎤 Live'; kind = 'live'; tip = 'Captions from the German audio, about half a second behind'; }
      else if (state.dub && !dubReady()) {
        text = 'Dub · subtitles differ'; kind = 'warn';
        tip = 'Netflix’s German subtitles come from the ' + (state.dub.original || 'original') + ' script, not the German dub. Press ' + LIVE_KEY + ' for Live listen.';
      } else if (state.status === 'ready' && state.audioLang && !/^de\b/.test(state.audioLang)) {
        text = 'Audio isn’t German'; kind = 'warn'; tip = 'Switch Netflix’s audio to German to hear what these captions say.';
      } else if (state.status === 'ready') {
        text = '✓ Matches the audio'; kind = 'ok';
        tip = state.subs && state.subs.cc ? 'German captions written from the German audio' : 'German subtitles for German audio';
      }
    }
    if (SITE === 'generic') {
      if (state.live.on) { text = '🎤 Live'; kind = 'live'; tip = 'Captions from the German audio, about half a second behind'; }
      else if (state.status === 'ready') { text = 'Site subtitles'; kind = 'ok'; tip = 'German subtitles from this site. If they don’t match the voices, press ' + LIVE_KEY + ' for Live listen.'; }
    }
    m.textContent = text;
    m.className = 'dc-match' + (kind ? ' dc-match-' + kind : '');
    m.title = tip;
    m.style.display = text ? '' : 'none';
  }

  function renderNotice() {
    renderMatch();
    if (!notice) return;
    const d = state.dub;
    if (!d || d.closed || state.live.on || dubReady() || !settings.enabled) { renderSetupNotice(); return; }
    notice.classList.remove('dc-notice-setup');
    const from = d.original ? 'the ' + d.original + ' original' : 'the original language';
    const close = el('button', 'dc-notice-x', '✕', { title: 'Hide' });
    close.addEventListener('click', () => { d.closed = true; renderNotice(); });
    notice.replaceChildren(
      el('div', 'dc-notice-t', 'These German subtitles won’t match the German voices'),
      el('div', 'dc-notice-b', 'Netflix translated them from ' + from + ', and the German dub uses a different script. ' +
        'Press ' + LIVE_KEY + ' (Live listen) to caption what the voices say as you watch.'),
      close);
    notice.style.display = '';
  }
  const LIVE_KEY = /Mac/i.test(navigator.platform) ? '⌥⇧L' : 'Alt+Shift+L';

  // Chrome's built-in translator isn't downloaded yet: offer the one-click setup on the video.
  // The button sits in a small frame of the extension's own page, because Chrome only lets the
  // extension download the language after a click inside one of its own pages.
  let setupFrame = null;
  function renderSetupNotice() {
    if (!state.btSetup || state.btClosed || state.live.on || !settings.enabled || !state.cues.length) {
      notice.style.display = 'none'; notice.classList.remove('dc-notice-setup'); return;
    }
    if (notice.classList.contains('dc-notice-setup') && notice.style.display !== 'none') return;
    const close = el('button', 'dc-notice-x', '✕', { title: 'Hide' });
    close.addEventListener('click', () => { state.btClosed = true; renderNotice(); });
    setupFrame = el('iframe', 'dc-setup-frame', null, { src: chrome.runtime.getURL('src/setup.html'), allow: 'translator', title: 'Set up free translation' });
    notice.replaceChildren(
      el('div', 'dc-notice-t', 'Better ' + langName() + ' for free, with no key'),
      el('div', 'dc-notice-b', 'Chrome has a translator built in that runs on your computer. It needs a one-time download.'),
      setupFrame, close);
    notice.classList.add('dc-notice-setup');
    notice.style.display = '';
    // The frame answers within a moment. If it doesn't (blocked or removed by another
    // extension), offer the same one-click setup in Settings instead.
    setupFrame.dataset.wait = '1';
    clearTimeout(renderSetupNotice.t);
    renderSetupNotice.t = setTimeout(() => {
      if (setupFrame && setupFrame.isConnected && !setupFrame.dataset.wait) return;
      const b = el('button', 'dc-setup-btn', 'Set up free translation');
      b.addEventListener('click', () => send({ type: 'open-setup' }));
      if (setupFrame && setupFrame.isConnected) setupFrame.replaceWith(b);
      else notice.insertBefore(b, notice.querySelector('.dc-notice-x'));
      setupFrame = null;
    }, 4000);
  }
  window.addEventListener('message', (ev) => {
    if (!setupFrame || ev.source !== setupFrame.contentWindow || !ev.data) return;
    const st = ev.data.dcSetup;
    delete setupFrame.dataset.wait;
    if (st === 'ready' || st === 'unsupported') {
      setTimeout(() => { state.btSetup = false; renderNotice(); }, st === 'ready' ? 2500 : 0);
    }
  });


  // ---------- Word status (new / learning / known) and frequency ----------
  // wordStatus: { lowercased word: 'k' (known) | 'l' (learning) }, kept in chrome.storage.local.
  let wordStatus = {};
  const COMMON = 2000; // new words in the 2000 most frequent are worth learning first
  chrome.storage.local.get('wordStatus', (r) => { wordStatus = r.wordStatus || {}; recolorWords(); });

  function wordKey(token) { return DC.normalizeWord(token).toLowerCase(); }
  function rankOf(key) { return window.DCFreq ? DCFreq.rank(key) : 0; }
  function statusOf(key) {
    const s = wordStatus[key];
    if (s === 'k' || s === 'l') return s;
    const r = rankOf(key);
    if (settings.knownTop && r && r <= settings.knownTop) return 'k';
    if (/^\d+$/.test(key)) return 'k';
    return 'n';
  }
  function wordClass(key) {
    if (!settings.wordColors) return 'dc-word';
    const st = statusOf(key);
    if (st === 'l') return 'dc-word dc-w-learning';
    if (st === 'n') { const r = rankOf(key); return 'dc-word dc-w-new' + (r && r <= COMMON ? ' dc-w-common' : ''); }
    return 'dc-word';
  }
  function recolorWords() {
    if (!root) return;
    for (const w of root.querySelectorAll('.dc-word')) {
      const sel = w.classList.contains('dc-sel');
      w.className = wordClass(wordKey(w.textContent)) + (sel ? ' dc-sel' : '');
    }
  }
  async function setWordStatus(key, st) {
    const { wordStatus: cur = {} } = await chrome.storage.local.get('wordStatus');
    if (st === 'n') delete cur[key]; else cur[key] = st;
    wordStatus = cur;
    await chrome.storage.local.set({ wordStatus: cur });
    recolorWords();
  }

  function germanLine(text) {
    const line = el('div', 'dc-de');
    for (const tok of DC.tokenize(text || '')) {
      line.append(tok.word ? el('span', wordClass(wordKey(tok.text)), tok.text) : tok.text);
    }
    return line;
  }

  // Pair each speaker's German with its English. If the English can't be split
  // into the same number of turns, show it once under all the German turns.
  function makeTurns(deText, enText) {
    const de = DC.splitSpeakers(deText);
    const en = DC.splitSpeakers(enText);
    if (de.length <= 1) return { turns: [{ de: de[0] || '', en: enText ? DC.cleanText(enText) : '' }], tail: '' };
    if (en.length === de.length) return { turns: de.map((d, i) => ({ de: d, en: en[i] })), tail: '' };
    return { turns: de.map((d) => ({ de: d, en: '' })), tail: DC.cleanText(enText) };
  }

  // turns: [{de, en}]; several turns mean several people are speaking.
  function render(turns, tail) {
    if (!ensureOverlay()) return;
    // Same words as on screen already: leave the line alone (keeps hover cards and selections steady).
    const sig = JSON.stringify([turns, tail, settings.targetLang]);
    if (sig === box.dcSig && box.isConnected) return;
    box.dcSig = sig;
    const wasEmpty = !box.childNodes.length;
    if (peekEl && box.contains(peekEl.dcSpan)) hidePeek();
    box.textContent = '';
    const multi = turns.length > 1;
    box.classList.toggle('dc-multi', multi);
    const one = turns.length === 1 && turns[0].spk != null ? turns[0].spk % 4 : -1;
    for (let k = 0; k < 4; k++) box.classList.toggle('dc-spk-' + k, k === one);
    // Fade in only when a caption appears on an empty screen. Re-running it on every update
    // (live captions change several times a second) made the text flash.
    if (wasEmpty) { box.classList.remove('dc-anim'); void box.offsetWidth; box.classList.add('dc-anim'); }
    turns.forEach((t, i) => {
      const turn = el('div', 'dc-turn' + (multi ? ' dc-speaker-' + ((t.spk == null ? i : t.spk) % 4) : ''));
      if (t.de) turn.append(germanLine(t.de));
      if (t.en) turn.append(tr('div', 'dc-en', t.en));
      if (turn.childNodes.length) box.append(turn);
    });
    if (tail) box.append(el('div', 'dc-turn', tr('div', 'dc-en', tail)));
    box.style.visibility = box.childNodes.length ? 'visible' : 'hidden';
  }

  function show(deText, enText) {
    const { turns, tail } = makeTurns(deText, enText);
    render(turns, tail);
  }

  // ---------- Sync loop ----------
  function playerEl() {
    if (SITE === 'youtube') return document.getElementById('movie_player');
    if (SITE === 'generic') return gPlayer();
    const v = document.querySelector('.watch-video video, video');
    return document.querySelector('.watch-video--player-view') || document.querySelector('[data-uia="player"]') || (v && v.parentElement);
  }
  function video() {
    if (SITE === 'generic') return gVideo();
    return SITE === 'youtube' ? document.querySelector('#movie_player video') : document.querySelector('.watch-video video, video');
  }
  // The episode's own time. On Netflix with ads the <video> clock can include ad breaks, so the
  // page script sends the gap ('clock' message) and captions follow the episode instead.
  function vt(v) { return SITE === 'netflix' ? v.currentTime - (state.clockOffset || 0) : v.currentTime; }
  // Caption time: the video time moved by the viewer's timing nudge (G / H). shift > 0 shows lines later.
  function ct(v) { return vt(v) - (state.shift || 0); }
  // Netflix's player crashes if its <video> is driven directly, so go through its own API there.
  function toMain(type, extra) { window.postMessage({ source: FROM_CONTENT, type, ...extra }, location.origin); }
  function pauseV(v) { if (SITE === 'netflix') toMain('pause'); else v.pause(); }
  function playV(v) { if (SITE === 'netflix') toMain('play'); else v.play(); }

  function tick() {
    requestAnimationFrame(tick);
    if (!settings.enabled || state.live.on || state.status !== 'ready' || state.ad) return;
    const v = video();
    if (!v) return;
    const i = DC.findCue(state.cues, ct(v));
    // Auto-pause: stop shortly before the line ends so it can be replayed or studied.
    if (settings.autoPause && !v.paused && i >= 0) {
      const c = state.cues[i];
      if (state.apDone !== i && ct(v) >= Math.max(c.start + 0.4, c.end - 0.5)) { state.apDone = i; pauseV(v); }
    }
    if (i === state.activeIndex) return;
    if (i !== state.apDone) state.apDone = -1;
    state.activeIndex = i;
    highlightPanel(i);
    if (i < 0) { show('', ''); return; }
    const c = state.cues[i];
    // Only the line being spoken; the speaker shows as a colour accent on the caption.
    if (c.spk != null) render([{ spk: c.spk, de: c.text, en: c.en || '' }], '');
    else if (c.enParts) render(c.parts.map((d, k) => ({ de: d, en: c.enParts[k] || '' })), '');
    else show(c.text, c.en || '');
  }
  requestAnimationFrame(tick);

  // ---------- Loading captions ----------
  function resetForVideo(videoId) {
    state.videoId = videoId;
    state.cues = [];
    state.activeIndex = -2;
    state.englishSource = '';
    state.smart = null;
    state.apDone = -1;
    state.dub = null;
    state.subs = null;
    state.audioLang = null;
    state.clockOffset = 0;
    dubT.key = null; dubT.data = null;
    renderNotice();
    closePopup();
    if (root) { show('', ''); schedulePanel(); }
  }

  async function onCaptions(msg) {
    if (msg.videoId !== state.videoId) resetForVideo(msg.videoId);
    state.isAuto = msg.isAuto;
    const cues = DC.cuesFromJson3(msg.de, msg.isAuto);
    if (!cues.length) { state.status = 'error'; state.message = 'German captions were empty'; setBadge('German captions were empty', 5000); return; }
    // The page script may still have fetched the site's translation in the previous language.
    if (msg.lang && msg.lang !== settings.targetLang) { msg = { ...msg, en: null }; postConfig(); }
    // Show YouTube's free translation right away, then upgrade to DeepL if configured.
    const ytEn = msg.en ? DC.alignEnglish(cues, msg.en) : [];
    cues.forEach((c, i) => { c.en = ytEn[i] || ''; });
    state.cues = cues;
    state.englishSource = ytEn.length ? (msg.enSource || 'youtube') : '';
    state.status = 'ready';
    state.activeIndex = -2;
    applySettings();
    schedulePanel();
    if (!state.dub && !msg.quiet) setBadge(msg.isAuto ? 'Dual captions on (German auto-captions)' : SITE === 'netflix' ? (msg.cc ? 'Dual captions on (Netflix German closed captions, matching the audio)' : 'Dual captions on (Netflix German subtitles)') : 'Dual captions on', 3000);
    if (msg.isAuto && settings.smartSpeakers) startSmart(msg.videoId, msg.de, cues);

    // 'YouTube English' only exists on YouTube; elsewhere always translate.
    if (settings.translator === 'youtube' && msg.en) return;
    // Netflix's own English subtitles are human translations: keep them unless DeepL is set up.
    if ((msg.enSource === 'netflix' || msg.enSource === 'site') && ytEn.some(Boolean) && !(await send({ type: 'has-deepl' }) || {}).yes) return;
    const videoId = msg.videoId;
    // Translate each speaker's part on its own so German and English turns line up.
    cues.forEach((c) => { c.parts = DC.splitSpeakers(c.text); });
    const texts = cues.flatMap((c) => c.parts);
    const req = { type: 'translate-batch', cacheKey: 'v:' + videoId + (msg.isAuto ? ':a' : '') + (msg.cc ? ':cc' : '') + (msg.cacheTag || '') + ':s', texts, allowFallback: true };
    let res = await send(req);
    if (!res && state.videoId === videoId) { await new Promise((r) => setTimeout(r, 1500)); res = await send(req); }
    if (!res && state.videoId === videoId) setBadge(langName() + ' translation failed to load. Reload the page to try again.', 6000);
    if (state.videoId !== videoId) return;
    if (res && res.lang && res.lang !== settings.targetLang) return;
    if (res && res.ok) {
      let k = 0;
      cues.forEach((c) => {
        c.enParts = c.parts.map(() => res.translations[k++] || '');
        c.en = c.enParts.join(' ');
      });
      state.englishSource = res.source || 'deepl';
      state.activeIndex = -2;
      schedulePanel();
      if (res.setup !== undefined && res.setup !== state.btSetup) { state.btSetup = res.setup; renderNotice(); }
    } else if (res && res.error && res.error !== 'no-key') {
      if (res.setup) { state.btSetup = true; renderNotice(); }
      setBadge('Translation: ' + res.error + (state.englishSource === 'youtube' ? ' (using YouTube’s translation)' : ''), 6000);
    }
  }

  window.addEventListener('message', (ev) => {
    if (ev.source !== window || !ev.data || ev.data.source !== FROM_MAIN) return;
    const msg = ev.data;
    if (msg.type === 'video') {
      if (msg.videoId !== state.videoId) resetForVideo(msg.videoId);
      state.title = msg.title;
      if (msg.audioLang != null && msg.audioLang !== state.audioLang) { audioSwitched(state.audioLang, msg.audioLang); state.audioLang = msg.audioLang; loadDub(); }
      if (state.live.on) return;
      if (msg.hasGerman) { state.status = 'loading'; state.message = ''; }
      else {
        state.status = 'no-german';
        state.message = 'This video has no German captions. Use "Live listen" in the extension menu.';
        ensureOverlay();
        show('', '');
        setBadge('No German captions here. Open Zweizeile and press "Live listen".', 6000);
      }
      applySettings();
    } else if (msg.type === 'meta') {
      onMeta(msg);
    } else if (msg.type === 'clock') {
      state.clockOffset = Number(msg.offset) || 0;
      state.activeIndex = -2;
    } else if (msg.type === 'ad') {
      // Hide everything while a Netflix ad plays; Live listen ignores what it hears meanwhile.
      state.ad = !!msg.on;
      if (root) root.classList.toggle('dc-ad', state.ad);
      if (state.ad) { closePopup(); show('', ''); state.activeIndex = -2; }
    } else if (msg.type === 'waiting') {
      if (!state.live.on && state.status === 'loading') setBadge('German captions will load when the video starts playing', 4000);
    } else if (msg.type === 'captions') {
      if (!state.live.on) onCaptions(msg);
    } else if (msg.type === 'netflix-ttml') {
      if (msg.videoId !== state.videoId) resetForVideo(msg.videoId);
      if (msg.audioLang != null && msg.audioLang !== state.audioLang) { audioSwitched(state.audioLang, msg.audioLang); state.audioLang = msg.audioLang; }
      state.subs = { videoId: msg.videoId, de: dfxpToEvents(msg.text), en: msg.enText ? dfxpToEvents(msg.enText) : null, cc: msg.cc, lang: msg.lang };
      const closed = state.dub && state.dub.closed;
      state.dub = msg.dubMismatch ? { ...msg.dubMismatch, closed } : null;
      if (state.live.on) return;
      loadDub().then(useCaptions);
    } else if (msg.type === 'error') {
      state.status = 'error';
      state.message = msg.message;
      setBadge('Dual captions: ' + msg.message, 6000);
    } else if (msg.type === 'no-video') {
      state.status = 'idle';
      applySettings();
    }
  });

  // Netflix subtitle files are TTML (IMSC). Sound descriptions like [Musik] are dropped.
  function dfxpToEvents(xml) {
    const doc = new DOMParser().parseFromString(xml, 'text/xml');
    const tt = doc.documentElement;
    const tick = Number(tt.getAttribute('ttp:tickRate') || tt.getAttributeNS('http://www.w3.org/ns/ttml#parameter', 'tickRate')) || 10000000;
    const events = [];
    for (const p of doc.getElementsByTagName('p')) {
      const start = DC.ttmlTime(p.getAttribute('begin'), tick), end = DC.ttmlTime(p.getAttribute('end'), tick);
      const lines = [];
      let cur = '';
      const walk = (n) => {
        for (const c of n.childNodes) {
          if (c.nodeType === 3) cur += c.nodeValue;
          else if (c.nodeName.toLowerCase().endsWith('br')) { lines.push(cur); cur = ''; }
          else walk(c);
        }
      };
      walk(p);
      lines.push(cur);
      const text = lines.map((l) => l.replace(/\[[^\]]*\]/g, '').replace(/^[-–]?\s*$/, '').trim()).filter(Boolean).join('\n');
      if (text && end > start) events.push({ tStartMs: Math.round(start * 1000), dDurationMs: Math.round((end - start) * 1000), segs: [{ utf8: text }] });
    }
    return { events };
  }

  // ---------- Speaker structure for auto-captions ----------
  // A language model reads the caption text in chunks, adds punctuation and splits it into
  // speaker turns; the result replaces the plain YouTube lines chunk by chunk, starting
  // with the part being watched.
  const CHUNK_LINES = 40;

  function startSmart(videoId, json, rawCues) {
    const lines = DC.asrLineList(json);
    if (!lines.length) return;
    const bounds = DC.chunkBounds(lines, CHUNK_LINES);
    state.smart = { videoId, lines, rawCues, bounds, chunks: [], busy: false, noKey: false, failed: 0, model: settings.llmModel };
    for (let k = 0; k < bounds.length - 1; k++) state.smart.chunks.push({ status: 'idle', units: null, turns: null });
    pumpSmart();
  }

  function chunkRange(sm, k) {
    const from = sm.bounds[k], to = sm.bounds[k + 1];
    const t0 = k === 0 ? 0 : sm.lines[from][0].start - 0.1;
    const t1 = to >= sm.lines.length ? Infinity : sm.lines[to][0].start - 0.1;
    return { from, to, t0, t1 };
  }

  function currentChunk(sm) {
    const v = video();
    const t = v ? vt(v) : 0;
    for (let k = sm.chunks.length - 1; k >= 0; k--) if (t >= chunkRange(sm, k).t0) return k;
    return 0;
  }

  function rebuildCues() {
    const sm = state.smart;
    const out = [];
    sm.chunks.forEach((c, k) => {
      const r = chunkRange(sm, k);
      if (c.status === 'done' && c.units) out.push(...c.units.filter((u) => u.start < r.t1).map((u) => ({ ...u, end: Math.min(u.end, r.t1) })));
      else out.push(...sm.rawCues.filter((q) => q.start >= r.t0 && q.start < r.t1));
    });
    out.sort((a, b) => a.start - b.start);
    state.cues = out;
    state.activeIndex = -2;
    schedulePanel();
  }

  async function pumpSmart() {
    const sm = state.smart;
    if (!sm || sm.busy || sm.noKey || state.videoId !== sm.videoId || state.live.on) return;
    if (sm.waitUntil && Date.now() < sm.waitUntil) return;
    const cur = currentChunk(sm);
    const order = [cur, cur + 1, cur + 2, cur - 1, cur + 3, cur + 4];
    const k = order.find((x) => x >= 0 && x < sm.chunks.length && sm.chunks[x].status === 'idle');
    if (k === undefined) return;
    sm.busy = true;
    const chunk = sm.chunks[k];
    chunk.status = 'busy';
    try {
      const r = chunkRange(sm, k);
      const prev = sm.chunks[k - 1];
      const prompt = DC.buildChunkPrompt(sm.lines, r.from, r.to, prev && prev.turns);
      const res = await send({ type: 'llm-turns', cacheKey: sm.videoId + ':' + r.from, system: prompt.system, user: prompt.user, model: sm.model });
      if (state.smart !== sm) return;
      if (!res || !res.ok) {
        chunk.status = 'idle';
        if (res && res.error === 'no-key') {
          sm.noKey = true;
          setBadge('Add a free Google AI key in Settings to show who is speaking', 9000);
        } else if (res && res.error === 'rate-limited') {
          // Free tiers allow only a few requests a minute: wait and retry, don't give up.
          sm.waitUntil = Date.now() + 30000;
          if (!sm.warnedRate) { sm.warnedRate = true; setBadge('Speaker structure is waiting for the free API limit (retrying)', 6000); }
        } else {
          sm.failed++;
          if (sm.failed === 1) setBadge('Speaker structure: ' + ((res && res.error) || 'failed') + ' (showing YouTube lines)', 8000);
          if (sm.failed >= 3) sm.noKey = true; // stop retrying
        }
        return;
      }
      const turns = DC.parseTurns(res.text);
      if (!turns) { chunk.status = 'error'; return; }
      const words = sm.lines.slice(r.from, r.to).flat();
      chunk.units = DC.unitsFromAligned(DC.alignTurns(words, turns));
      chunk.turns = turns;
      chunk.status = 'done';
      // Cues are visible right away; English follows once translated.
      rebuildCues();
      // Translate whole sentences, so a sentence split over two lines gets one correct English.
      const sentences = [...new Set(chunk.units.map((u) => u.sentence))];
      const res2 = await send({ type: 'translate-batch', cacheKey: 'v:' + sm.videoId + ':s' + r.from + ':' + sm.model, texts: sentences, allowFallback: true });
      if (state.smart !== sm) return;
      if (res2 && res2.ok && (!res2.lang || res2.lang === settings.targetLang)) chunk.units.forEach((u) => { u.en = res2.translations[sentences.indexOf(u.sentence)] || ''; });
      rebuildCues();
    } catch (e) {
      chunk.status = 'error';
    } finally {
      sm.busy = false;
    }
    pumpSmart();
  }
  setInterval(pumpSmart, 1500);

  // ---------- Live listening (speech-to-text) ----------
  // Deepgram labels every word with a speaker number. We turn that into speaker turns,
  // keep the last few on screen, and merge neighbouring pieces from the same speaker
  // into one line so a sentence is never split across two lines.
  const LIVE_KEEP_MS = 7000;
  let liveTimer = null;

  function turnsFromWords(words, transcript) {
    if (!words || !words.length) return transcript ? [{ spk: 0, text: DC.cleanText(transcript) }] : [];
    const out = [];
    for (const w of words) {
      const last = out[out.length - 1];
      if (last && last.spk === w.s) last.text += ' ' + w.w; else out.push({ spk: w.s, text: w.w });
    }
    return out;
  }

  function liveRender() {
    const now = Date.now();
    // Steady mode: a new turn still waiting for its translation is held back (at most a second)
    // so German and translation appear together instead of one after the other.
    const held = (t) => settings.steadyLive && !t.en && t.since && now - t.since < 1000;
    const interim = state.live.interim.filter((t) => !held(t));
    if (interim.length < state.live.interim.length) { clearTimeout(liveRender.t); liveRender.t = setTimeout(() => { if (state.live.on) liveRender(); }, 250); }
    const items = state.live.finals.filter((t) => now - t.at < LIVE_KEEP_MS).slice(-3)
      .concat(interim);
    const merged = [];
    for (const t of items) {
      const last = merged[merged.length - 1];
      if (last && last.spk === t.spk) { last.de += ' ' + t.text; last.en = [last.en, t.en].filter(Boolean).join(' '); }
      else merged.push({ spk: t.spk, de: t.text, en: t.en || '' });
    }
    const shown = merged.slice(-3);
    if (shown.some((t) => !t.en) && shown.length) {
      // English not ready yet: show an ellipsis for finished turns only.
      shown.forEach((t) => { if (!t.en) t.en = '…'; });
    }
    render(shown, '');
    steadyWidth(shown.length);
    clearTimeout(liveTimer);
    liveTimer = setTimeout(() => { if (state.live.on && !state.live.interim.length) { state.live.finals = []; render([], ''); steadyWidth(0); } }, LIVE_KEEP_MS);
  }

  let interimBusy = false, interimLast = 0;
  async function translateInterim() {
    const now = Date.now();
    if (interimBusy || now - interimLast < (settings.steadyLive ? 900 : 300)) return;
    interimBusy = true; interimLast = now;
    const snap = state.live.interim.map((t) => t.text);
    try {
      const res = await send({ type: 'translate-batch', texts: snap, free: true });
      if (res && res.ok && state.live.on && state.live.interim.length) {
        state.live.interim.forEach((t, i) => { if (snap[i] === t.text || !t.en) t.en = res.translations[i] || t.en; });
        liveRender();
      }
    } finally { interimBusy = false; }
    // Text may have changed while we waited: catch up once.
    if (state.live.on && state.live.interim.some((t, i) => t.text !== snap[i])) setTimeout(translateInterim, 150);
  }

  async function onAsr(msg) {
    if (!state.live.on || state.ad) return;
    if (msg.isFinal) { addDubWords(msg.words || []); noteHeard(msg); }
    const turns = turnsFromWords(msg.words, DC.cleanText(msg.transcript));
    if (!msg.isFinal) {
      // Keep any English we already have for the same text, then refresh it in the background.
      const old = state.live.interim;
      state.live.interim = turns.map((t, i) => ({ ...t, en: old[i] && old[i].spk === t.spk ? old[i].en : '' }));
      // Steady mode: a turn whose translation hasn't arrived yet waits (up to a second) so it appears whole.
      if (settings.steadyLive) state.live.interim.forEach((t, i) => { t.since = old[i] && old[i].spk === t.spk ? old[i].since || Date.now() : Date.now(); });
      liveRender();
      translateInterim();
      return;
    }
    const oldInterim = state.live.interim;
    state.live.interim = [];
    if (!turns.length) { liveRender(); return; }
    const now = Date.now();
    const added = [];
    turns.forEach((t, i) => {
      // Keep the English we showed while they were speaking until the better one arrives.
      const guess = oldInterim[i] && oldInterim[i].spk === t.spk ? oldInterim[i].en || '' : '';
      const prev = state.live.finals[state.live.finals.length - 1];
      // Same speaker continuing within 2 seconds: extend their line instead of starting a new one.
      if (prev && prev.spk === t.spk && now - prev.at < 2000 && !added.length) {
        prev.text += ' ' + t.text; prev.at = now; prev.en = [prev.en, guess].filter(Boolean).join(' '); added.push(prev);
      } else { const n = { spk: t.spk, text: t.text, en: guess, at: now }; state.live.finals.push(n); added.push(n); }
    });
    if (state.live.finals.length > 6) state.live.finals.splice(0, state.live.finals.length - 6);
    liveRender();
    const res = await send({ type: 'translate-batch', texts: added.map((t) => t.text), allowFallback: true });
    added.forEach((t, i) => { t.en = res && res.ok ? res.translations[i] : '\u2009'; }); // thin space: no '…' placeholder
    if (!(res && res.ok) && Date.now() - (state.live.errAt || 0) > 30000) {
      state.live.errAt = Date.now();
      setBadge(langName() + ' unavailable: ' + ((res && res.error) || 'no answer'), 6000);
    }
    liveRender();
  }

  function setLive(on) {
    state.live = { on, interim: [], finals: [] };
    state.heard = { words: [], conf: [], guess: 'de', pending: null };
    if (box) box.style.minWidth = '';
    clearTimeout(liveTimer);
    ensureOverlay();
    if (on) {
      state.status = 'live'; document.documentElement.classList.add('dc-active'); show('', '');
      startSampling();
      setBadge('Listening for German speech…', 4000);
    } else {
      stopSampling();
      saveDub(true);
      state.status = state.cues.length ? 'ready' : 'idle'; state.activeIndex = -2; show('', '');
      setBadge('Live listening stopped', 2500);
      applySettings();
      useCaptions();
    }
    renderNotice();
  }

  // ---------- Captions made from the audio, kept with video times ----------
  // Every finished line that live listening hears is stored with the video time it was spoken
  // at, per episode and audio language. Played again, the lines then show exactly when they
  // are spoken, like normal subtitles.

  function dubKey() { return state.videoId ? 'dub:' + state.videoId + ':' + (state.audioLang || '') : null; }
  function dubReady() { const d = dubT.key === dubKey() && dubT.data; return !!(d && d.complete && d.cues.length); }

  async function loadDub() {
    const key = dubKey();
    if (!key) return null;
    if (dubT.key === key && dubT.data) return dubT.data;
    const r = await new Promise((res) => chrome.storage.local.get(key, res));
    if (dubKey() !== key) return null;
    dubT.key = key;
    dubT.data = (r && r[key]) || { cues: [], ranges: [], complete: false };
    return dubT.data;
  }
  function dubData() {
    const key = dubKey();
    if (!key) return null;
    if (dubT.key !== key || !dubT.data) { dubT.key = key; dubT.data = { cues: [], ranges: [], complete: false }; }
    return dubT.data;
  }
  function saveDub(now) {
    clearTimeout(dubT.saveT);
    const go = () => { if (dubT.key && dubT.data && dubT.data.cues.length) chrome.storage.local.set({ [dubT.key]: dubT.data }); };
    if (now) go(); else dubT.saveT = setTimeout(go, 3000);
  }

  function startSampling() {
    hist.length = 0;
    clearInterval(sampleTimer);
    sampleTimer = setInterval(() => {
      const v = video();
      if (!v) return;
      const now = Date.now();
      const s = { w: now, t: vt(v), p: v.paused || v.readyState < 3 || v.seeking || !!state.ad, r: v.playbackRate || 1 };
      const prev = hist[hist.length - 1];
      hist.push(s);
      while (hist.length && hist[0].w < now - 90000) hist.shift();
      // Remember which stretches of the episode have been heard.
      const d = dubData();
      if (d && prev && !prev.p && !s.p && s.t > prev.t && s.t - prev.t < 3) {
        const last = d.ranges[d.ranges.length - 1];
        if (last && Math.abs(prev.t - last[1]) < 1.5) last[1] = Math.max(last[1], s.t);
        else d.ranges.push([prev.t, s.t]);
      }
    }, 100);
  }
  function stopSampling() { clearInterval(sampleTimer); sampleTimer = null; }

  // Wall-clock time -> video time. null while paused, buffering, or the picture is frozen
  // (an ad break, a seek), so stray audio isn't filed under the wrong moment.
  function videoTimeAt(w) {
    let i = hist.length - 1;
    while (i >= 0 && hist[i].w > w) i--;
    if (i < 0) return null;
    const s = hist[i], n = hist[i + 1];
    if (s.p) return null;
    if (n && n.t <= s.t && !n.p) return null;
    let t = s.t + (w - s.w) / 1000 * s.r;
    if (n && n.t >= s.t) t = Math.min(t, n.t);
    return t;
  }

  function addDubWords(words) {
    const d = dubData();
    if (!d) return;
    const ws = words.filter((w) => w.a).map((w) => ({ w: w.w, s: w.s, t: videoTimeAt(w.a), e: videoTimeAt(w.b) }))
      .filter((w) => w.t != null);
    if (!ws.length) return;
    const a = ws[0].t, b = Math.max(...ws.map((w) => w.e || w.t));
    // Heard this stretch before (e.g. rewound): the new words replace the old ones.
    d.cues = d.cues.filter((c) => c.end <= a + 0.05 || c.start >= b - 0.05);
    let cur = null;
    const prev = d.cues.filter((c) => c.start < a).pop();
    // A sentence that Deepgram split across two results continues the previous line.
    if (prev && prev.spk === ws[0].s && a - prev.end < 0.8 && !/[.!?…]$/.test(prev.text) && prev.text.length < 90) cur = prev;
    for (const w of ws) {
      const e = w.e != null && w.e > w.t ? w.e : w.t + 0.3;
      const brk = !cur || w.s !== cur.spk || w.t - cur.end > 0.8 || cur.text.length > 90 ||
        (/[.!?…]$/.test(cur.text) && cur.text.length >= 30);
      if (brk) { cur = { start: +w.t.toFixed(2), end: +e.toFixed(2), text: w.w, spk: w.s }; d.cues.push(cur); }
      else { cur.text += ' ' + w.w; cur.end = +e.toFixed(2); }
    }
    d.cues.sort((x, y) => x.start - y.start);
    saveDub();
  }

  // Turn stored lines into the caption format, holding each a little after it's spoken.
  function dubEvents(cues) {
    return { events: cues.map((c, i) => {
      const next = cues[i + 1] ? cues[i + 1].start : Infinity;
      const end = Math.min(Math.max(c.end + 0.5, c.start + 1.4), next);
      return { tStartMs: Math.round(c.start * 1000), dDurationMs: Math.round((end - c.start) * 1000), segs: [{ utf8: c.text }] };
    }) };
  }
  const inRanges = (t, ranges) => ranges.some(([a, b]) => t >= a - 0.5 && t <= b + 0.5);

  // Pick what to show: the episode's own German subtitles, the lines heard from the audio, or both
  // (heard lines where we have them, subtitles elsewhere).
  function useCaptions() {
    if (state.live.on) return;
    const d = dubT.key === dubKey() ? dubT.data : null;
    const subs = state.subs && state.subs.videoId === state.videoId ? state.subs : null;
    const heard = d && d.cues.length ? d.cues : null;
    renderNotice();
    if (!heard) { if (subs) onCaptions({ videoId: subs.videoId, isAuto: false, de: subs.de, en: subs.en, enSource: 'netflix', cc: subs.cc, lang: subs.lang }); return; }
    let events = dubEvents(heard).events;
    if (!d.complete && subs) {
      const keep = subs.de.events.filter((e) => !inRanges((e.tStartMs + e.dDurationMs / 2) / 1000, d.ranges));
      events = events.concat(keep).sort((x, y) => x.tStartMs - y.tStartMs);
    }
    onCaptions({ videoId: state.videoId, isAuto: false, de: { events }, en: null, quiet: true, cacheTag: ':dub' + events.length });
    setBadge(d.complete ? 'Captions from the German audio ✓' : 'Using the lines heard so far, Netflix subtitles elsewhere', 3500);
  }

  // ---------- Study tools: line navigation, replay, slow speed, transcript, pronunciation ----------
  function lastCueIndex(t) {
    const cues = state.cues;
    let lo = 0, hi = cues.length - 1, ans = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (cues[mid].start <= t + 0.05) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
    return ans;
  }

  function seekTo(t, play) {
    const v = video();
    if (!v) return;
    if (SITE === 'netflix') toMain('seek', { time: t }); else v.currentTime = Math.max(0, t);
    state.apDone = -1;
    if (play) playV(v);
  }

  function goLine(delta) {
    const v = video();
    if (!v || !state.cues.length) return;
    const i = lastCueIndex(ct(v));
    let j;
    if (delta < 0) j = i >= 0 && ct(v) - state.cues[i].start > 1.5 ? i : Math.max(0, i - 1);
    else j = Math.min(state.cues.length - 1, i + 1);
    seekTo(state.cues[j].start + (state.shift || 0), true);
  }

  function repeatLine() {
    const v = video();
    if (!v || !state.cues.length) return;
    const i = lastCueIndex(ct(v));
    if (i >= 0) seekTo(state.cues[i].start + (state.shift || 0), true);
  }

  function toggleSlow() {
    const v = video();
    if (!v) return;
    v.playbackRate = v.playbackRate === 1 ? 0.75 : 1;
    setBadge(v.playbackRate === 1 ? 'Normal speed' : 'Slow speed (0.75×)', 1800);
    syncToolButtons();
  }

  function toggleAutoPause() {
    chrome.storage.sync.set({ autoPause: !settings.autoPause });
    settings.autoPause = !settings.autoPause;
    state.apDone = -1;
    setBadge(settings.autoPause ? 'Auto-pause after each line: on' : 'Auto-pause: off', 1800);
    syncToolButtons();
  }

  const ICONS = {
    prev: 'M6 6h2v12H6zm3.5 6 8.5 6V6z',
    repeat: 'M12 5V1L7 6l5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6H4c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8z',
    next: 'M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z',
    auto: 'M6 19h4V5H6v14zm8-14v14h4V5h-4z',
    list: 'M3 13h2v-2H3v2zm0 4h2v-2H3v2zm0-8h2V7H3v2zm4 4h14v-2H7v2zm0 4h14v-2H7v2zM7 7v2h14V7H7z',
    speak: 'M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0 0 14 7.97v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z',
    star: 'M12 17.27 18.18 21l-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z',
    explain: 'M19 9l1.25-2.75L23 5l-2.75-1.25L19 1l-1.25 2.75L15 5l2.75 1.25L19 9zm-7.5.5L9 4 6.5 9.5 1 12l5.5 2.5L9 20l2.5-5.5L17 12l-5.5-2.5zM19 15l-1.25 2.75L15 19l2.75 1.25L19 23l1.25-2.75L23 19l-2.75-1.25L19 15z',
    bookmark: 'M17 3H7c-1.1 0-2 .9-2 2v16l7-3 7 3V5c0-1.1-.9-2-2-2z',
    close: 'M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z',
  };
  function icon(name) {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', ICONS[name]);
    svg.appendChild(path);
    return svg;
  }

  function buildTools() {
    const mk = (id, content, title, fn) => {
      const b = el('button', 'dc-tool', content, { title, 'aria-label': title, 'data-tool': id });
      b.addEventListener('click', (e) => { e.stopPropagation(); fn(); b.blur(); });
      return b;
    };
    const match = el('button', 'dc-match');
    match.style.display = 'none';
    match.addEventListener('click', (e) => { e.stopPropagation(); if (state.dub) { state.dub.closed = false; renderNotice(); } match.blur(); });
    return el('div', 'dc-tools', [
      match,
      mk('prev', icon('prev'), 'Previous line (A)', () => goLine(-1)),
      mk('repeat', icon('repeat'), 'Repeat this line (S)', repeatLine),
      mk('next', icon('next'), 'Next line (D)', () => goLine(1)),
      el('span', 'dc-tsep'),
      mk('slow', el('span', 'dc-tlabel', '0.75×'), 'Slow speed (Z)', toggleSlow),
      mk('auto', icon('auto'), 'Pause after each line (X)', toggleAutoPause),
      mk('list', icon('list'), 'Transcript (V)', () => togglePanel()),
      el('span', 'dc-tsep'),
      mk('explain', icon('explain'), 'Explain this line: idioms, slang, grammar (E)', explainCurrent),
      mk('save', icon('bookmark'), 'Save this line for review (B)', saveLine),
      mk('mode', el('span', 'dc-tlabel', 'DE+EN'), 'German, translation or both (T)', cycleShow),
      mk('lang', el('span', 'dc-tlabel', 'EN'), 'Translate into English or Arabic (R)', toggleLang),
    ]);
  }

  function syncToolButtons() {
    if (!tools) return;
    const v = video();
    tools.querySelector('[data-tool=slow]').classList.toggle('on', !!v && v.playbackRate !== 1);
    tools.querySelector('[data-tool=auto]').classList.toggle('on', !!settings.autoPause);
    tools.querySelector('[data-tool=list]').classList.toggle('on', panel && panel.style.display !== 'none');
  }

  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    if (!settings.enabled || !(state.cues.length || state.live.on)) return;
    const k = e.key.toLowerCase();
    const acts = { a: () => goLine(-1), d: () => goLine(1), s: repeatLine, z: toggleSlow, x: toggleAutoPause, v: () => togglePanel(), e: explainCurrent,
      g: () => nudge(-0.25), h: () => nudge(0.25), t: cycleShow, b: saveLine, r: toggleLang };
    if (!acts[k]) return;
    e.preventDefault();
    e.stopPropagation();
    acts[k]();
  }, true);

  // Transcript panel: every line of the video, click to jump, current line highlighted.
  let panelTimer = null;
  function togglePanel(open) {
    if (!ensureOverlay()) return;
    const want = open === undefined ? panel.style.display === 'none' : open;
    panel.style.display = want ? '' : 'none';
    root.classList.toggle('dc-panel-open', want);
    if (want) { buildPanel(); highlightPanel(state.activeIndex, true); }
    syncToolButtons();
  }

  function schedulePanel() {
    if (!panel || panel.style.display === 'none') return;
    clearTimeout(panelTimer);
    panelTimer = setTimeout(() => { buildPanel(); highlightPanel(state.activeIndex, true); }, 250);
  }

  function buildPanel() {
    panelList.textContent = '';
    const frag = document.createDocumentFragment();
    state.cues.forEach((c, i) => {
      const spk = c.spk != null ? ' dc-speaker-' + (c.spk % 4) : '';
      const mm = Math.floor(c.start / 60), ss = Math.floor(c.start % 60);
      const row = el('div', 'dc-prow' + spk, [
        el('button', 'dc-ptime', mm + ':' + String(ss).padStart(2, '0'), { title: 'Jump here', 'data-i': String(i) }),
        el('div', 'dc-pbody', [germanLine(c.text), c.en ? tr('div', 'dc-pen', c.en) : '']),
        el('button', 'dc-pspeak', icon('speak'), { title: 'Hear this line', 'data-i': String(i) }),
      ]);
      row.dataset.i = String(i);
      frag.append(row);
    });
    panelList.append(frag);
  }

  function highlightPanel(i, force) {
    if (!panel || panel.style.display === 'none') return;
    const prev = panelList.querySelector('.dc-prow.on');
    if (prev) prev.classList.remove('on');
    if (i < 0) return;
    const row = panelList.children[i];
    if (!row) return;
    row.classList.add('on');
    // Don't fight the reader: only follow along if they haven't scrolled in the last few seconds.
    if (force || Date.now() - (state.panelUserAt || 0) > 4000) row.scrollIntoView({ block: 'center' });
  }

  function onPanelPointer(e) {
    if (e.button !== 0) return;
    const t = e.target.closest('button');
    if (t && t.classList.contains('dc-ptime')) { seekTo(state.cues[Number(t.dataset.i)].start + (state.shift || 0), true); return; }
    if (t && t.classList.contains('dc-pspeak')) { speak(state.cues[Number(t.dataset.i)].text); return; }
    onWordClick(e);
  }

  // Pronunciation. Chrome loads its voice list late; speaking before it arrives makes Chrome
  // read German with the default English voice, which sounds wrong. So wait for the list and
  // always pick a German voice: Chrome's "Google Deutsch" first, then the Mac's German voices.
  function germanVoice() {
    const all = window.speechSynthesis ? speechSynthesis.getVoices() : [];
    const de = all.filter((v) => /^de([-_]|$)/i.test(v.lang));
    const pref = [/google deutsch/i, /^anna/i, /^helena|^petra|^markus|^yannick|^viktor/i];
    for (const re of pref) { const v = de.find((x) => re.test(x.name) && /de[-_]DE/i.test(x.lang)); if (v) return v; }
    return de.find((v) => /de[-_]DE/i.test(v.lang)) || de[0] || null;
  }

  function voicesReady() {
    if (!window.speechSynthesis) return Promise.resolve();
    if (speechSynthesis.getVoices().length) return Promise.resolve();
    return new Promise((res) => {
      const done = () => { speechSynthesis.removeEventListener('voiceschanged', done); res(); };
      speechSynthesis.addEventListener('voiceschanged', done);
      setTimeout(done, 1500);
    });
  }
  if (window.speechSynthesis) speechSynthesis.getVoices();

  async function speak(text, rate) {
    if (!window.speechSynthesis) { setBadge('This browser can\'t read text aloud', 3000); return; }
    const v = video();
    if (v && !v.paused) pauseV(v);
    await voicesReady();
    const voice = germanVoice();
    if (!voice) { setBadge('No German voice on this computer. Add one in System Settings › Accessibility › Spoken Content.', 7000); return; }
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.voice = voice;
    u.lang = voice.lang;
    u.rate = rate || 0.9;
    speechSynthesis.speak(u);
  }


  // ---------- AI sentence explainer (idioms, slang, grammar) ----------
  function currentLineText() {
    if (state.live.on) {
      const f = state.live.finals.slice(-2).map((t) => t.text).join(' ');
      return { text: f || state.live.interim.map((t) => t.text).join(' '), context: '' };
    }
    const v = video();
    if (!v || !state.cues.length) return null;
    const i = state.activeIndex >= 0 ? state.activeIndex : lastCueIndex(ct(v));
    if (i < 0) return null;
    return { text: state.cues[i].text, context: contextAt(i) };
  }

  function contextAt(i) {
    const c = state.cues;
    return [c[i - 1] && c[i - 1].text, '[this line]', c[i + 1] && c[i + 1].text].filter(Boolean).join(' / ');
  }

  function contextFor(sentence) {
    const i = state.cues.findIndex((c) => c.text === sentence);
    return i >= 0 ? contextAt(i) : '';
  }

  function explainCurrent() {
    const line = currentLineText();
    if (!line || !line.text.trim()) { setBadge('No line to explain yet', 2000); return; }
    explain(line.text, line.context);
  }

  async function explain(sentence, context) {
    if (!ensureOverlay()) return;
    const v = video();
    const keepResume = resumeAfterPopup;
    resumeAfterPopup = false;
    closePopup();
    if (v && !v.paused) { pauseV(v); resumeAfterPopup = true; } else resumeAfterPopup = keepResume;

    const speakBtn = el('button', 'dc-pop-btn', icon('speak'), { title: 'Hear the sentence' });
    const closeBtn = el('button', 'dc-pop-btn', icon('close'), { title: 'Close (Esc)' });
    const body = el('div', 'dc-x-body', el('div', 'dc-x-loading', [el('span', 'dc-x-dot'), el('span', 'dc-x-dot'), el('span', 'dc-x-dot'), ' Explaining…']));
    popup = el('div', 'dc-popup dc-explain', [
      el('div', 'dc-pop-head', [el('div', 'dc-pop-title', [el('span', 'dc-x-label', [icon('explain'), 'Explain']), el('div', 'dc-x-sent', sentence)]), speakBtn, closeBtn]),
      body,
    ]);
    root.appendChild(popup);
    const rb = root.getBoundingClientRect();
    const bb = box.getBoundingClientRect();
    const w = Math.min(520, rb.width - 24);
    popup.style.width = w + 'px';
    popup.style.left = Math.max(12, (rb.width - w) / 2) + 'px';
    popup.style.bottom = Math.max(12, rb.bottom - (bb.height ? bb.top : rb.bottom - 80) + 12) + 'px';
    popup.style.maxHeight = Math.max(180, (bb.height ? bb.top : rb.bottom) - rb.top - 24) + 'px';
    closeBtn.addEventListener('click', closePopup);
    speakBtn.addEventListener('click', () => speak(sentence, 0.9));
    const thisPopup = popup;

    const res = await Promise.race([
      send({ type: 'explain', sentence, context, model: settings.llmModel }),
      new Promise((r) => setTimeout(() => r({ ok: false, error: 'Google’s free AI took too long. Press E to try again.' }), 70000)),
    ]);
    if (popup !== thisPopup) return;
    body.textContent = '';
    if (!res || !res.ok) {
      const err = (res && res.error) || 'no answer';
      if (err === 'no-key') {
        const b = el('button', 'dc-x-link', 'Open Settings');
        b.addEventListener('click', () => send({ type: 'open-options' }));
        body.append(el('div', 'dc-muted', 'Add your free Google AI key in Settings to use the explainer. '), b);
      } else if (err === 'rate-limited') body.append(el('div', 'dc-muted', 'Google\'s free AI is busy right now. Try again in a minute.'));
      else body.append(el('div', 'dc-muted', 'Could not explain this line: ' + err));
      return;
    }
    const d = res.data || {};
    if (d.translation) body.append(tr('div', 'dc-x-tr', d.translation));
    if (d.literal) body.append(el('div', 'dc-x-lit', [el('span', 'dc-muted', 'Word for word: '), tr('span', '', d.literal)]));
    const section = (title, items, fn) => {
      if (!Array.isArray(items) || !items.length) return;
      body.append(el('div', 'dc-x-h', title), el('div', 'dc-x-list', items.map(fn)));
    };
    section('Idioms and expressions', d.phrases, (p) => el('div', 'dc-x-item', [
      el('div', '', [el('b', 'dc-x-de', p.de || ''), ' = ', tr('span', 'dc-x-en', p.en || '')]),
      p.note ? tr('div', 'dc-x-note', p.note) : '',
    ]));
    section('Grammar', d.grammar, (g) => el('div', 'dc-x-item', [tr('b', 'dc-x-gp', g.point || ''), g.note ? tr('div', 'dc-x-note', g.note) : '']));
    section('Useful words', d.words, (x) => el('span', 'dc-x-chip', [el('b', '', x.de || ''), ' ', tr('span', '', x.en || '')]));
    if (!body.childNodes.length) body.append(el('div', 'dc-muted', 'Nothing special in this line.'));
  }

  // ---------- Word popup ----------
  let resumeAfterPopup = false;

  function closePopup() {
    hidePeek();
    if (popup) { if (popup.dcSpan) popup.dcSpan.classList.remove('dc-sel'); popup.remove(); popup = null; }
    if (resumeAfterPopup) { const v = video(); if (v) playV(v); resumeAfterPopup = false; }
  }


  async function onWordClick(e) {
    const span = e.target.closest('.dc-word');
    if (!span) return;
    const word = DC.normalizeWord(span.textContent);
    if (!word) return;
    // Shift-click: flip the word between known and not known, without opening the card.
    if (e.shiftKey) {
      const k = wordKey(word);
      const now = statusOf(k);
      setWordStatus(k, now === 'k' ? 'n' : 'k');
      setBadge(now === 'k' ? '“' + word + '” marked as new' : '“' + word + '” marked as known', 1500);
      return;
    }
    const sentence = span.parentElement.textContent;
    const v = video();
    closePopup();
    if (settings.pauseOnClick && v && !v.paused) { pauseV(v); resumeAfterPopup = true; }

    const speakBtn = el('button', 'dc-pop-btn', icon('speak'), { title: 'Hear the word' });
    const saveBtn = el('button', 'dc-pop-btn', icon('star'), { title: 'Save to my word list' });
    const closeBtn = el('button', 'dc-pop-btn', icon('close'), { title: 'Close (Esc)' });
    const grammarEl = el('div', 'dc-pop-gram');
    const ctx = el('div', 'dc-pop-ctx', '…');
    const defs = el('div', 'dc-pop-defs', el('div', 'dc-muted', 'Looking up…'));
    const explainBtn = el('button', 'dc-pop-explain', [icon('explain'), 'Explain this sentence'], { title: 'Idioms, slang and grammar (E)' });
    const key = wordKey(word);
    const rank = rankOf(key);
    const freq = el('div', 'dc-pop-freq', rank ? [el('span', 'dc-freq-dot dc-freq-' + (rank <= 500 ? 3 : rank <= COMMON ? 2 : 1)), rank <= 500 ? 'Very common' : rank <= COMMON ? 'Common, worth learning' : 'Less common', el('span', 'dc-muted', ' · #' + rank + ' in film and TV')] : [el('span', 'dc-freq-dot dc-freq-0'), 'Rare word']);
    const seg = el('div', 'dc-seg', [['n', 'New'], ['l', 'Learning'], ['k', 'Known']].map(([v, label]) => el('button', 'dc-seg-btn', label, { 'data-st': v, title: v === 'k' ? 'Known (or Shift-click the word)' : '' })));
    const syncSeg = () => { const st = statusOf(key); seg.querySelectorAll('.dc-seg-btn').forEach((b) => b.classList.toggle('on', b.dataset.st === st)); };
    syncSeg();
    seg.addEventListener('click', async (ev) => { const b = ev.target.closest('.dc-seg-btn'); if (!b) return; ev.stopPropagation(); await setWordStatus(key, b.dataset.st); syncSeg(); });
    popup = el('div', 'dc-popup', [el('div', 'dc-pop-head', [el('div', 'dc-pop-title', [el('span', 'dc-pop-word', word), grammarEl]), speakBtn, saveBtn, closeBtn]), freq, seg, ctx, defs, explainBtn]);
    span.classList.add('dc-sel');
    popup.dcSpan = span;
    root.appendChild(popup);
    const box = root.getBoundingClientRect();
    const r = span.getBoundingClientRect();
    const left = Math.min(Math.max(8, r.left - box.left + r.width / 2 - 160), box.width - 328);
    popup.style.left = Math.max(8, left) + 'px';
    popup.style.bottom = (box.bottom - r.top + 10) + 'px';
    // Not enough room above the word (e.g. a line near the top of the transcript): open below it.
    if (popup.getBoundingClientRect().top < box.top + 4) { popup.style.bottom = 'auto'; popup.style.top = (r.bottom - box.top + 10) + 'px'; }
    closeBtn.addEventListener('click', closePopup);
    speakBtn.addEventListener('click', () => speak(word, 0.85));
    explainBtn.addEventListener('click', (ev) => { ev.stopPropagation(); explain(sentence, contextFor(sentence)); });
    const thisPopup = popup;

    const res = await send({ type: 'lookup', word, sentence });
    if (popup !== thisPopup) return;
    if (res && res.grammar) grammarEl.textContent = res.grammar;
    ctx.textContent = '';
    if (res && res.translation) {
      ctx.append(tr('b', '', res.translation), ' ',
        el('span', 'dc-muted', 'in this sentence' + (res.translationSource ? ' · ' + res.translationSource : '')));
    } else if (!(res && res.entries && res.entries.length)) ctx.append(el('span', 'dc-muted', 'No translation available'));
    // Inflected forms (Kraftwerks, ging) rank by their base word (Kraftwerk, gehen).
    const lemmaRank = res && res.entries ? Math.min(...res.entries.map((en) => rankOf(String(en.lemma || '').toLowerCase()) || 1e9)) : 1e9;
    if (lemmaRank < 1e9 && (!rank || lemmaRank < rank)) {
      const lr = lemmaRank, base = res.entries.find((en) => rankOf(String(en.lemma || '').toLowerCase()) === lr).lemma;
      freq.textContent = '';
      freq.append(el('span', 'dc-freq-dot dc-freq-' + (lr <= 500 ? 3 : lr <= COMMON ? 2 : 1)), lr <= 500 ? 'Very common' : lr <= COMMON ? 'Common, worth learning' : 'Less common', el('span', 'dc-muted', ' · ' + base + ' is #' + lr + ' in film and TV'));
    }
    defs.textContent = '';
    if (res && res.entries && res.entries.length) {
      for (const en of res.entries) {
        const pos = el('div', 'dc-pos', en.partOfSpeech);
        if (en.lemma && en.lemma !== word) pos.append(' · ', el('i', '', en.lemma));
        defs.append(pos, el('ol', '', en.definitions.map((d, k) => {
          const li = res.lang && res.lang !== 'en' ? tr('li', '', d) : el('li', '', d);
          if (en.original && en.original[k] && en.original[k] !== d) li.title = en.original[k];
          return li;
        })));
      }
    } else defs.append(el('div', 'dc-muted', 'No dictionary entry found.'));

    saveBtn.addEventListener('click', async () => {
      saveBtn.classList.add('on');
      saveBtn.title = 'Saved';
      if (statusOf(key) === 'n') { await setWordStatus(key, 'l'); syncSeg(); }
      await send({ type: 'save-word', entry: { word, translation: (res && res.translation) || '', sentence, videoId: state.videoId, url: lineUrl(v ? vt(v) : 0), t: v ? vt(v) : 0, at: Date.now() } });
    });
  }

  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && popup) closePopup(); }, true);
  document.addEventListener('click', (e) => { if (popup && root && !root.contains(e.target)) closePopup(); }, true);

  // ---------- Smoother captions ----------
  // Caption look: size (fontSize), height on screen (capPos: % of the player from the bottom,
  // 0 = automatic) and background (capBg). The card can also be dragged up or down.
  const CARD_BG = { none: 'rgba(0, 0, 0, 0)', light: 'rgba(12, 12, 14, .3)', dark: 'rgba(12, 12, 14, .74)' };
  function applyLook() {
    if (!root) return;
    root.style.setProperty('--dc-card', CARD_BG[settings.capBg] || CARD_BG.dark);
    for (const k of ['none', 'light']) root.classList.toggle('dc-bg-' + k, settings.capBg === k);
    root.classList.toggle('dc-pos-set', settings.capPos > 0);
    root.style.setProperty('--dc-pos', (settings.capPos || 0) + '%');
    const m = tools && tools.querySelector('[data-tool=mode] .dc-tlabel');
    if (m) {
      const tl = (settings.targetLang || 'en').toUpperCase();
      m.textContent = settings.showDe && settings.showEn ? 'DE+' + tl : settings.showDe ? 'DE' : settings.showEn ? tl : 'Off';
    }
    const lb = tools && tools.querySelector('[data-tool=lang] .dc-tlabel');
    if (lb) { const ar = settings.targetLang === 'ar'; lb.textContent = ar ? 'عربي' : 'EN'; lb.lang = ar ? 'ar' : 'en'; }
  }

  function startDrag(e) {
    // No text selection or native drag while moving the card (those cancel the pointer).
    e.preventDefault();
    const rb = root.getBoundingClientRect(), bb = box.getBoundingClientRect();
    const y0 = e.clientY, from = rb.bottom - bb.bottom, id = e.pointerId;
    try { box.setPointerCapture(id); } catch (_) { /* ignore */ }
    let moved = false;
    const move = (ev) => {
      const dy = ev.clientY - y0;
      if (!moved && Math.abs(dy) < 5) return;
      moved = true;
      ev.preventDefault();
      root.classList.add('dc-dragging');
      settings.capPos = Math.round(Math.min(88, Math.max(1, (from - dy) / rb.height * 100)) * 10) / 10;
      applyLook();
    };
    let done = false;
    const up = () => {
      if (done) return;
      done = true;
      window.removeEventListener('pointermove', move, true);
      for (const t of ['pointerup', 'pointercancel']) window.removeEventListener(t, up, true);
      box.removeEventListener('lostpointercapture', up);
      try { box.releasePointerCapture(id); } catch (_) { /* ignore */ }
      root.classList.remove('dc-dragging');
      if (moved) {
        // The button is let go over the video: don't let that count as a click (it would pause or play).
        const eat = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
        window.addEventListener('click', eat, { capture: true, once: true });
        setTimeout(() => window.removeEventListener('click', eat, true), 400);
        chrome.storage.sync.set({ capPos: settings.capPos }); setBadge('Caption position saved · double-click the card to reset', 2500); }
    };
    window.addEventListener('pointermove', move, true);
    for (const t of ['pointerup', 'pointercancel']) window.addEventListener(t, up, true);
    box.addEventListener('lostpointercapture', up);
  }
  function resetPosition() {
    if (!settings.capPos) return;
    settings.capPos = 0;
    applyLook();
    chrome.storage.sync.set({ capPos: 0 });
    setBadge('Caption position reset', 1500);
  }

  // German only, translation only, or both (T).
  // Switch the translation between English and Arabic (shared with the menu's "Translate into").
  function toggleLang() {
    const next = settings.targetLang === 'ar' ? 'en' : 'ar';
    chrome.storage.sync.set({ targetLang: next });
    setBadge(next === 'ar' ? 'Translating into Arabic · العربية' : 'Translating into English', 2000);
  }

  function cycleShow() {
    const order = [[true, true], [true, false], [false, true]];
    const cur = order.findIndex(([d, t]) => d === !!settings.showDe && t === !!settings.showEn);
    const [d, t] = order[(cur + 1) % order.length];
    settings.showDe = d; settings.showEn = t;
    chrome.storage.sync.set({ showDe: d, showEn: t });
    applySettings();
    setBadge(d && t ? 'German + ' + langName() : d ? 'German only' : langName() + ' only', 1500);
  }

  // Caption timing nudge: G = earlier, H = later, a quarter second each. Remembered per show.
  function nudge(d) {
    if (state.live.on) { setBadge('Live captions follow the audio; timing can’t be moved', 2000); return; }
    let s = Math.round(((state.shift || 0) + d) * 100) / 100;
    if (Math.abs(s) < 0.01) s = 0;
    state.shift = Math.max(-10, Math.min(10, s));
    state.activeIndex = -2;
    setBadge(state.shift === 0 ? 'Caption timing: as published' : 'Captions ' + Math.abs(state.shift).toFixed(2) + ' s ' + (state.shift > 0 ? 'later' : 'earlier') + ' (G / H)', 1800);
    saveShow();
  }

  // While the size slider moves and no line is on screen (between lines, or paused), show a
  // sample line so the change is visible.
  function previewCaption() {
    if (box.childNodes.length && box.style.visibility !== 'hidden') return;
    const c = state.cues[state.activeIndex >= 0 ? state.activeIndex : 0];
    render([{ de: c ? c.text : 'So sehen die Untertitel aus.', en: c ? c.en || '' : 'This is how the captions look.' }], '');
    clearTimeout(previewCaption.t);
    previewCaption.t = setTimeout(() => { state.activeIndex = -2; if (state.live.on || !state.cues.length) render([], ''); }, 2500);
  }

  // ---------- Per-show memory ----------
  // The last German / translation choice, translation language and timing nudge are kept per show
  // (Netflix series or film, YouTube channel) and come back the next time it plays.
  const SHOW_KEYS = ['showDe', 'showEn', 'targetLang'];
  function onMeta(msg) {
    if (!state.videoId || msg.videoId !== state.videoId) return;
    if (msg.audioLang != null && SITE === 'youtube') {
      if (msg.audioLang !== state.ytAudio) { audioSwitched(state.ytAudio, msg.audioLang); state.ytAudio = msg.audioLang; }
    }
    const show = String(msg.show || '').trim();
    if (!show) return;
    const key = (SITE === 'netflix' ? 'nf:' : SITE === 'generic' ? location.host + ':' : 'yt:') + show.toLowerCase();
    if (key === state.showKey) return;
    state.showName = show;
    applyShow(key);
  }
  async function applyShow(key) {
    state.showKey = key;
    const { showPrefs = {} } = await chrome.storage.local.get('showPrefs');
    if (state.showKey !== key) return;
    const p = showPrefs[key];
    state.shift = (p && p.shift) || 0;
    state.activeIndex = -2;
    if (!p) return;
    const diff = {};
    for (const k of SHOW_KEYS) if (p[k] !== undefined && p[k] !== settings[k]) diff[k] = p[k];
    if (!Object.keys(diff).length) return;
    state.applyingShow = true;
    await chrome.storage.sync.set(diff);
    setTimeout(() => { state.applyingShow = false; }, 300);
    setBadge('Using your last settings for ' + state.showName, 2500);
  }
  async function saveShow() {
    const key = state.showKey;
    if (!key) return;
    const { showPrefs = {} } = await chrome.storage.local.get('showPrefs');
    const p = { at: Date.now(), shift: state.shift || 0, name: state.showName };
    for (const k of SHOW_KEYS) p[k] = settings[k];
    showPrefs[key] = p;
    const keys = Object.keys(showPrefs).sort((a, b) => (showPrefs[b].at || 0) - (showPrefs[a].at || 0));
    for (const k of keys.slice(300)) delete showPrefs[k];
    chrome.storage.local.set({ showPrefs });
  }

  // ---------- Save this line (B) ----------
  function lineUrl(t) {
    const s = Math.max(0, Math.floor(t - 1));
    if (SITE === 'netflix') return 'https://www.netflix.com/watch/' + String(state.videoId || '').replace(/^nf:/, '') + '?t=' + s;
    if (SITE === 'generic') { try { const u = new URL(location.href); u.searchParams.set('t', s); return u.href; } catch (_) { return location.href; } }
    return 'https://www.youtube.com/watch?v=' + state.videoId + '&t=' + s + 's';
  }
  async function saveLine() {
    const v = video();
    let de = '', en = '', t = v ? vt(v) : 0;
    if (state.live.on) {
      const f = state.live.finals[state.live.finals.length - 1];
      if (f) { de = f.text; en = (f.en || '').trim(); t = Math.max(0, t - 3); }
    } else if (v && state.cues.length) {
      const i = state.activeIndex >= 0 ? state.activeIndex : lastCueIndex(ct(v));
      if (i >= 0) { de = state.cues[i].text; en = state.cues[i].en || ''; t = state.cues[i].start + (state.shift || 0); }
    }
    if (!de) { setBadge('No line to save yet', 1500); return; }
    const entry = { de, en, lang: settings.targetLang, videoId: state.videoId, title: state.title || document.title, show: state.showName || '', site: SITE, t, url: lineUrl(t), at: Date.now() };
    const { savedLines = [] } = await chrome.storage.local.get('savedLines');
    if (savedLines.some((l) => l.videoId === entry.videoId && l.de === de)) { setBadge('This line is already saved', 1500); return; }
    savedLines.unshift(entry);
    await chrome.storage.local.set({ savedLines: savedLines.slice(0, 1000) });
    const b = tools && tools.querySelector('[data-tool=save]');
    if (b) { b.classList.add('on'); setTimeout(() => b.classList.remove('on'), 900); }
    setBadge('Line saved for review (' + savedLines.length + ' saved)', 1800);
  }

  // ---------- Audio language changes ----------
  const langNames = (() => { try { return new Intl.DisplayNames(['en'], { type: 'language' }); } catch (_) { return null; } })();
  function nameOf(code) { try { return (langNames && langNames.of(code)) || code; } catch (_) { return code; } }
  function audioSwitched(prev, next) {
    if (!prev || !next || prev === next) return;
    const de = /^de\b/.test(next);
    setBadge(de ? 'Audio switched to German: captions follow it' : 'Audio switched to ' + nameOf(next) + ': the German captions won’t match what you hear', 4500);
    if (de && SITE === 'youtube') window.postMessage({ source: FROM_CONTENT, type: 'reload' }, location.origin);
  }

  // Live listen: notice when the audio stops sounding German (a scene in English, the original
  // language of a dub, music), from the words heard and how sure the speech service is.
  const DE_WORDS = new Set('der die das und ist nicht ich du sie wir ihr es ein eine einen dem den des zu mit auf für wie noch auch aber mal ja nein doch schon hier dann wenn weil oder sich mir mich dir dich uns kein keine bin bist sind habe hast hat haben wird werden kann muss gibt geht jetzt nur sehr gut'.split(' '));
  const EN_WORDS = new Set('the and is are you it to of that this what have with for not on be do we they he she my your me know just like can would there yeah okay oh but get going don\'t it\'s i\'m that\'s'.split(' '));
  function noteHeard(msg) {
    const h = state.heard || (state.heard = { words: [], conf: [], guess: 'de', pending: null });
    const ws = (msg.transcript || '').toLowerCase().split(/[^\p{L}']+/u).filter(Boolean);
    if (!ws.length) return;
    h.words.push(...ws); if (h.words.length > 40) h.words.splice(0, h.words.length - 40);
    if (typeof msg.confidence === 'number') { h.conf.push(msg.confidence); if (h.conf.length > 6) h.conf.shift(); }
    let de = 0, en = 0;
    for (const w of h.words) { if (DE_WORDS.has(w)) de++; if (EN_WORDS.has(w)) en++; }
    const conf = h.conf.length >= 4 ? h.conf.reduce((a, b) => a + b, 0) / h.conf.length : 1;
    let guess = 'de';
    if (h.words.length >= 10 && en >= 4 && en > de * 1.5) guess = 'en';
    else if (conf < 0.5 && de < 3) guess = 'other';
    // Two results in a row before changing our mind, so one odd line doesn't flip it.
    if (guess === h.guess) { h.pending = null; return; }
    if (h.pending !== guess) { h.pending = guess; return; }
    h.guess = guess; h.pending = null;
    setBadge(guess === 'de' ? 'German speech again' : guess === 'en' ? 'This part sounds like English, not German' : 'This part doesn’t sound German', 4000);
  }

  // Steady live captions: keep the card from jumping in width while words are still coming in.
  function steadyWidth(n) {
    if (!box) return;
    if (!settings.steadyLive || !n) { box.style.minWidth = ''; state.live.minW = 0; return; }
    const w = box.getBoundingClientRect().width;
    state.live.minW = Math.max(state.live.minW || 0, w);
    box.style.minWidth = Math.round(state.live.minW) + 'px';
  }

  // ---------- Status light: live, loading, on, paused ----------
  function buildStatePill() {
    const n = el('div', 'dc-state', [el('i', 'dc-sdot'), el('span', 'dc-slabel')]);
    n.style.display = 'none';
    return n;
  }
  function currentState() {
    if (!settings.enabled || state.ad) return null;
    const v = video();
    if (state.live.on) {
      const g = state.heard && state.heard.guess;
      return g && g !== 'de' ? ['warn', g === 'en' ? 'Live · sounds like English' : 'Live · not German?'] : ['live', 'Live listening'];
    }
    if (state.status === 'loading') return ['load', 'Loading captions'];
    if (state.status === 'ready') {
      const c = state.activeIndex >= 0 && state.cues[state.activeIndex];
      if (c && settings.showEn && !c.en) return ['load', 'Translating'];
      if (SITE === 'netflix' && state.audioLang && !/^de\b/.test(state.audioLang)) return ['warn', 'Audio isn’t German'];
      return v && v.paused ? ['paused', 'Paused'] : ['on', 'On' + (state.shift ? ' · ' + (state.shift > 0 ? '+' : '') + state.shift.toFixed(2) + ' s' : '')];
    }
    if (state.status === 'no-german') return ['off', 'No German captions'];
    if (state.status === 'error') return ['err', 'Problem: ' + (state.message || 'see the menu')];
    return null;
  }
  setInterval(() => {
    if (!stateEl || !stateEl.isConnected) return;
    const st = currentState();
    if (!st) { stateEl.style.display = 'none'; return; }
    stateEl.style.display = '';
    const label = st[1];
    if (stateEl.dataset.kind !== st[0]) {
      stateEl.dataset.kind = st[0];
      // Show the words for a few seconds after a change, then shrink to a dot (hover shows them).
      stateEl.classList.add('dc-state-open');
      clearTimeout(stateEl.t);
      stateEl.t = setTimeout(() => stateEl.classList.remove('dc-state-open'), 3000);
    }
    stateEl.className = 'dc-state dc-st-' + st[0] + (stateEl.classList.contains('dc-state-open') ? ' dc-state-open' : '');
    stateEl.querySelector('.dc-slabel').textContent = label;
    stateEl.title = label;
  }, 400);

  // ---------- Hover a word for a quick meaning ----------
  const peekCache = new Map();
  let peekT = null, peekEl = null;
  function hidePeek() { clearTimeout(peekT); if (peekEl) { peekEl.remove(); peekEl = null; } }
  function onPeekOver(e) {
    const span = e.target.closest('.dc-word');
    if (!span || !settings.hoverPeek || popup) return;
    if (peekEl && peekEl.dcSpan === span) return;
    hidePeek();
    prefetchLine(span.parentElement);
    peekT = setTimeout(() => showPeek(span), 250);
  }
  function onPeekOut(e) {
    const span = e.target.closest('.dc-word');
    if (span && e.relatedTarget && span.contains(e.relatedTarget)) return;
    hidePeek();
  }
  // First hover on a line: fetch the meanings of all its words in one request.
  const linePending = new Map();
  function prefetchLine(line) {
    if (!line) return null;
    const sentence = line.textContent;
    const lang = settings.targetLang;
    const k = lang + '|' + sentence;
    if (linePending.has(k)) return linePending.get(k);
    const words = [...line.querySelectorAll('.dc-word')].map((w) => DC.normalizeWord(w.textContent)).filter(Boolean);
    const p = send({ type: 'quick-words', words, sentence }).then((res) => {
      if (res && res.ok && res.lang === lang) for (const w in res.map) peekCache.set(w + '|' + lang, { translation: res.map[w] });
      return res;
    });
    linePending.set(k, p);
    if (linePending.size > 50) linePending.delete(linePending.keys().next().value);
    return p;
  }

  async function showPeek(span) {
    if (!span.isConnected || popup) return;
    const word = DC.normalizeWord(span.textContent);
    if (!word) return;
    const lang = settings.targetLang;
    const key = word.toLowerCase() + '|' + lang;
    peekEl = el('div', 'dc-peek', el('span', 'dc-muted', '…'));
    peekEl.dcSpan = span;
    root.appendChild(peekEl);
    const place = () => {
      if (!peekEl) return;
      const rb = root.getBoundingClientRect(), r = span.getBoundingClientRect();
      peekEl.style.left = Math.max(6, Math.min(rb.width - peekEl.offsetWidth - 6, r.left - rb.left + r.width / 2 - peekEl.offsetWidth / 2)) + 'px';
      peekEl.style.bottom = (rb.bottom - r.top + 6) + 'px';
    };
    place();
    const me = peekEl;
    let res = peekCache.get(key);
    if (!res) { await prefetchLine(span.parentElement); res = peekCache.get(key); }
    if (!res) {
      res = await send({ type: 'lookup', quick: true, word, sentence: span.parentElement ? span.parentElement.textContent : '' });
      if (res && (res.translation || res.grammar)) peekCache.set(key, res);
    }
    if (peekEl !== me) return;
    me.textContent = '';
    if (res && res.translation) me.append(tr('b', '', res.translation));
    if (res && res.grammar) me.append(el('span', 'dc-peek-g', res.grammar));
    if (!me.childNodes.length) me.append(el('span', 'dc-muted', 'Click for the dictionary'));
    place();
  }

  // While Claude is developing the extension (unpacked install), the background page reloads the
  // extension when its files change; open video tabs ping it so that check keeps running.
  setInterval(async () => {
    if (!(chrome.runtime && chrome.runtime.id)) return;
    const stamp = await send({ type: 'dev-check' });
    if (stamp) document.documentElement.dataset.dcBuild = stamp; // which build this tab runs, for testing
  }, 4000);

  // ---------- Any video site (Disney+, Prime Video, Hulu, Crunchyroll, Max, ARD, ZDF, ...) ----------
  // On sites without their own script, src/universal-inject.js passes along every subtitle file the
  // player downloads or lists (HLS/DASH playlists, playback JSON), and <video> text tracks are read
  // here. The longest real German track becomes the captions; a track in the translation language
  // (English or Arabic) is used as a human translation. No German anywhere: Live listen.
  const G = { active: false, v: null, vAt: 0, host: null, tracks: new Map(), session: 0, sessionAt: 0, candidates: [], chosen: null,
    sentAt: 0, sentCount: 0, noGermanShown: false, playedAt: 0, base: '', ttSeen: new WeakSet() };

  function gBase() { return 'g:' + location.host + location.pathname.replace(/\/$/, '') + (/[?&](v|id|video|episode|vid)=/.test(location.search) ? location.search : ''); }

  // The biggest visible video in this frame (looks inside open shadow roots too).
  function gFindVideo() {
    const list = [...document.querySelectorAll('video')];
    if (!list.length) document.querySelectorAll('*').forEach((n) => { if (n.shadowRoot) list.push(...n.shadowRoot.querySelectorAll('video')); });
    let best = null, area = 0;
    for (const v of list) {
      const r = v.getBoundingClientRect();
      const a = r.width * r.height;
      if (r.width >= 200 && r.height >= 110 && a > area) { best = v; area = a; }
    }
    return best;
  }
  function gVideo() {
    if (G.v && G.v.isConnected && Date.now() - G.vAt < 1000) return G.v;
    G.vAt = Date.now();
    const v = gFindVideo();
    if (v) G.v = v;
    else if (G.v && !G.v.isConnected) G.v = null;
    return G.v;
  }
  // Where the overlay lives: the player box around the video (the outermost element that is
  // still the size of the video), or the fullscreen element when that is deeper.
  function gPlayer() {
    const v = gVideo();
    if (!v) return null;
    const vr = v.getBoundingClientRect();
    let host = v.parentElement;
    if (!host) return null;
    for (let n = host.parentElement; n && n !== document.body && n !== document.documentElement; n = n.parentElement) {
      const r = n.getBoundingClientRect();
      if (Math.abs(r.width - vr.width) > 6 || Math.abs(r.height - vr.height) > 6) break;
      host = n;
    }
    const fs = document.fullscreenElement || document.webkitFullscreenElement;
    if (fs && fs !== v && fs.contains(v) && !fs.contains(host)) host = fs;
    if (host instanceof ShadowRoot || !(host instanceof Element)) return null;
    if (host !== G.host) {
      G.host = host;
      if (host !== fs && getComputedStyle(host).position === 'static') host.style.position = 'relative';
    }
    return host;
  }
  document.addEventListener('fullscreenchange', () => { if (SITE === 'generic' && root) { G.host = null; ensureOverlay(); } });

  // ----- Parsing subtitle files into the shared {events} shape -----
  function gParse(text) {
    const head = text.slice(0, 600);
    if (/<tt[\s>:]/.test(text.slice(0, 3000))) return dfxpToEvents(text);
    if (/^\uFEFF?\s*\[Script Info\]/i.test(head) || /\n\[Events\]/i.test(text)) return gAss(text);
    // SRT is VTT with commas in the times.
    return DC.vttToEvents(text.replace(/(\d\d:\d\d:\d\d),(\d{3})/g, '$1.$2').replace(/(^|\n)(\d\d?:\d\d)[.,](\d{3}) -->/g, '$1$2.$3 -->'));
  }
  // ASS/SSA (Crunchyroll): dialogue lines only; positioned lines and sign/song styles are on-screen text.
  function gAss(text) {
    const events = [];
    let fmt = null;
    const t = (s) => { const p = s.trim().split(':').map(Number); return p[0] * 3600 + p[1] * 60 + p[2]; };
    for (const line of text.replace(/\r/g, '').split('\n')) {
      if (/^Format:/i.test(line) && fmt === null && /Text\s*$/.test(line)) { fmt = line.slice(7).split(',').map((s) => s.trim().toLowerCase()); continue; }
      if (!/^Dialogue:/i.test(line)) continue;
      const f = fmt || ['layer', 'start', 'end', 'style', 'name', 'marginl', 'marginr', 'marginv', 'effect', 'text'];
      const parts = line.slice(9).split(',');
      const row = {};
      f.forEach((k, i) => { row[k] = i === f.length - 1 ? parts.slice(i).join(',') : (parts[i] || '').trim(); });
      const raw = row.text || '';
      if (/\\(pos|move|org|clip|p[1-9])\b/.test(raw) || /sign|song|title|karaoke|kfx|^op|^ed|insert|note/i.test(row.style || '')) continue;
      const body = raw.replace(/\{[^}]*\}/g, '').replace(/\\[Nn]/g, '\n').replace(/\\h/g, ' ').split('\n').map((l) => l.trim()).filter(Boolean).join('\n');
      const s = t(row.start || '0:0:0'), e = t(row.end || '0:0:0');
      if (body && e > s) events.push({ tStartMs: Math.round(s * 1000), dDurationMs: Math.round((e - s) * 1000), segs: [{ utf8: body }] });
    }
    return { events };
  }
  // Pieces of a track overlap (a line crossing two HLS segments comes twice); keep one of each,
  // in time order. Broadcast subtitles (ARD/ZDF EBU-TT) can start at 10:00:00: move them to 0.
  function gTidy(events) {
    const seen = new Set();
    const out = [];
    for (const e of events.sort((a, b) => a.tStartMs - b.tStartMs)) {
      const text = e.segs.map((s) => s.utf8).join('').replace(/\[[^\]]*\]|\([^)]*\)/g, '').replace(/^[-–]\s*$/gm, '').trim();
      if (!text) continue;
      const k = Math.round(e.tStartMs / 200) + '|' + text;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ tStartMs: e.tStartMs, dDurationMs: e.dDurationMs, segs: [{ utf8: text }] });
    }
    const v = gVideo();
    const dur = v && isFinite(v.duration) ? v.duration : 0;
    if (out.length && out[0].tStartMs >= 9 * 3600e3 && (!dur || dur * 1000 < out[0].tStartMs)) {
      const shift = Math.floor(out[0].tStartMs / 3600e3) * 3600e3;
      out.forEach((e) => { e.tStartMs -= shift; });
    }
    return out;
  }

  // ----- Which language is a track really in? -----
  const G_DE = new Set('der das und ist nicht ich du sie wir ihr es ein eine einen dem den des zu mit auf für von sich auch ja nein noch schon aber wenn dann mir mich dich dir hier wie doch mal nur kann wird sind bin hast habe hat war oder als bei nach aus warum jetzt gut wer wieder sehr kein keine nichts danke bitte euch uns meine mein deine dein sein ihre immer heute los weiß'.split(' '));
  const G_EN = new Set('the and is you to of that it what we he she they this not have are for on with do don\'t can just know my your me be at all no yes there here right okay oh how why who about out up get go come going like will would one'.split(' '));
  function gDetect(events) {
    let de = 0, en = 0, n = 0, ar = 0, chars = 0;
    for (const e of events.slice(0, 400)) {
      const t = e.segs[0].utf8;
      ar += (t.match(/[\u0600-\u06FF]/g) || []).length; chars += t.length;
      for (const w of t.toLowerCase().split(/[^a-zäöüß']+/)) { if (!w) continue; n++; if (G_DE.has(w)) de++; if (G_EN.has(w)) en++; }
    }
    if (chars && ar / chars > 0.3) return 'ar';
    if (n < 15) return '';
    if (de / n > 0.1 && de > en * 1.4) return 'de';
    if (en / n > 0.1 && en > de * 1.4) return 'en';
    return 'other';
  }

  function gAddTrack(key, events, meta) {
    events = gTidy(events);
    if (!events.length) return;
    const prev = G.tracks.get(key);
    if (prev && prev.events.length === events.length) return;
    const lang = gDetect(events) || meta.lang || '';
    G.tracks.set(key, { key, events, lang, metaLang: meta.lang || '', label: meta.label || '', forced: !!meta.forced, cc: !!meta.cc,
      session: meta.session != null ? meta.session : G.session, page: meta.page || (location.pathname + location.search), at: Date.now(), kind: meta.kind || '' });
    gSchedule();
  }

  // Text tracks on the <video> itself (players built on <track> or hls.js/shaka native rendering).
  function gReadTextTracks() {
    const v = gVideo();
    if (!v) return;
    const tt = v.textTracks;
    for (let i = 0; i < tt.length; i++) {
      const t = tt[i];
      if (t.kind !== 'subtitles' && t.kind !== 'captions') continue;
      const lab = (t.language || '') + ' ' + (t.label || '');
      const lang = /deutsch|german|(^|[^a-z])(de|deu|ger)([-_][a-z]{2,4})?($|[^a-z])/i.test(lab) ? 'de'
        : new RegExp('(^|[^a-z])' + settings.targetLang + '([-_][a-z]{2,4})?($|[^a-z])|' + (settings.targetLang === 'ar' ? 'arab' : 'english'), 'i').test(lab) ? settings.targetLang : '';
      // A disabled track has no cues; 'hidden' loads them without drawing anything.
      if (t.mode === 'disabled' && (lang || tt.length <= 2) && !G.ttSeen.has(t)) { G.ttSeen.add(t); try { t.mode = 'hidden'; } catch (_) { /* ignore */ } }
      if (!t.cues || !t.cues.length) {
        const el = [...v.querySelectorAll('track')].find((x) => x.track === t);
        if (el && el.src && el.readyState === 3) toMain('generic-fetch', { url: el.src, lang, label: t.label });
        continue;
      }
      const events = [];
      for (const c of t.cues) {
        const text = c.text != null ? c.text.replace(/<[^>]+>/g, '') : '';
        if (text && c.endTime > c.startTime) events.push({ tStartMs: Math.round(c.startTime * 1000), dDurationMs: Math.round((c.endTime - c.startTime) * 1000), segs: [{ utf8: DC.decodeEntities(text) }] });
      }
      gAddTrack('tt:' + i + ':' + lab, events, { lang, label: t.label || t.language, kind: 'texttrack' });
    }
  }

  // ----- Choosing tracks and showing them -----
  let gT = null;
  function gSchedule() { clearTimeout(gT); gT = setTimeout(gChoose, 300); }
  function gScore(t) { return t.events.length * (t.forced ? 0.1 : 1) * (t.cc ? 1.1 : 1) * (t.events.length < 25 ? 0.3 : 1); }
  function gHash(s) { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return (h >>> 0).toString(36); }

  function gChoose() {
    if (!G.active) return;
    const pageNow = location.pathname + location.search;
    // Tracks for what's playing now: the newest playlist/playback data, or this page.
    const all = [...G.tracks.values()].filter((t) => t.session === G.session || (t.kind === 'texttrack' && t.page === pageNow) || (!G.session && t.page === pageNow));
    const isDe = (t) => t.lang === 'de' || (!t.lang && t.metaLang === 'de');
    const de = all.filter(isDe).sort((a, b) => gScore(b) - gScore(a))[0];
    if (!de) { gNoGerman(all); return; }
    const tl = settings.targetLang;
    const tr = all.filter((t) => !t.forced && (t.lang === tl || (!t.lang && t.metaLang === tl) || (t.lang === 'other' && t.metaLang === tl))).sort((a, b) => b.events.length - a.events.length)[0];
    const id = G.base + '#' + gHash(de.events.slice(0, 5).map((e) => e.segs[0].utf8).join('|'));
    const changed = !G.chosen || G.chosen.de !== de.key || state.videoId !== id;
    // A track that is still arriving piece by piece: update now and then, not on every piece.
    const grown = G.chosen && de.events.length > G.sentCount * 1.15 && Date.now() - G.sentAt > 15000;
    const enChanged = G.chosen && (tr ? tr.key + tr.events.length : '') !== G.chosen.en;
    if (!changed && !grown && !enChanged) return;
    if (state.live.on) return;
    G.chosen = { de: de.key, en: tr ? tr.key + tr.events.length : '' };
    G.sentAt = Date.now(); G.sentCount = de.events.length;
    if (state.videoId !== id) resetForVideo(id);
    state.title = document.title;
    state.subs = { videoId: id, de: { events: de.events }, en: tr ? { events: tr.events } : null, cc: de.cc, lang: tl, generic: true };
    G.noGermanShown = false;
    loadDub().then(() => {
      if (state.videoId !== id) return;
      const d = dubT.key === dubKey() ? dubT.data : null;
      if (d && d.cues.length) { useCaptions(); return; }
      onCaptions({ videoId: id, isAuto: false, de: state.subs.de, en: state.subs.en, enSource: tr ? 'site' : '', lang: tl,
        quiet: !changed, cacheTag: ':g' + de.events.length });
    });
  }

  // Nothing German: say so once the video has really been playing, and point to Live listen.
  function gNoGerman(all) {
    if (state.live.on || G.chosen && state.status === 'ready') return;
    const v = gVideo();
    if (!v || !G.playedAt || Date.now() - G.playedAt < 6000) return;
    if (state.videoId !== G.base) resetForVideo(G.base);
    state.title = document.title;
    loadDub().then(() => {
      const d = dubT.key === dubKey() ? dubT.data : null;
      if (d && d.cues.length) { state.subs = null; useCaptions(); return; }
      if (G.noGermanShown) return;
      G.noGermanShown = true;
      const others = [...new Set(all.concat(G.candidates).map((t) => t.label || t.lang || t.metaLang).filter(Boolean))].slice(0, 4);
      state.status = 'no-german';
      state.message = 'No German subtitles on this video. Press ' + LIVE_KEY + ' for Live listen.';
      ensureOverlay();
      show('', '');
      applySettings();
      setBadge('No German subtitles found here' + (others.length ? ' (only ' + others.join(', ') + ')' : '') + '. Press ' + LIVE_KEY + ' to caption the German audio (Live listen).', 9000);
    });
  }

  function gTick() {
    const v = gVideo();
    if (!v) return;
    if (!G.active) {
      G.active = true;
      G.base = gBase();
      state.videoId = G.base;
      toMain('generic-hello');
      postConfig();
      ensureOverlay();
    }
    if (!v.paused && !v.muted) G.playedAt = G.playedAt || Date.now();
    // A different page in a single-page site: start over.
    const base = gBase();
    if (base !== G.base) { G.base = base; G.chosen = null; G.playedAt = 0; G.noGermanShown = false; resetForVideo(base); state.status = 'idle'; applySettings(); }
    gReadTextTracks();
    if (!G.chosen || state.status !== 'ready') gChoose();
    if (root && root.parentElement !== gPlayer()) ensureOverlay();
  }

  if (SITE === 'generic') {
    window.addEventListener('message', (ev) => {
      if (ev.source !== window || !ev.data || ev.data.source !== FROM_MAIN) return;
      const m = ev.data;
      if (m.type === 'sub-session') {
        if (m.session > G.session) { G.session = m.session; G.sessionAt = Date.now(); G.candidates = []; gSchedule(); }
      } else if (m.type === 'sub-candidates') {
        if (m.session === G.session) G.candidates = m.list || [];
      } else if (m.type === 'sub-file') {
        let events;
        try { events = gParse(m.text).events; } catch (_) { return; }
        gAddTrack(m.key, events, { ...m.meta, session: m.session, page: m.page });
      }
    });
    setInterval(gTick, 1000);
    gTick();
  }

  // ---------- Messaging ----------
  function send(msg) {
    return new Promise((resolve) => {
      try { chrome.runtime.sendMessage(msg, (r) => { void chrome.runtime.lastError; resolve(r); }); }
      catch (_) { resolve(null); }
    });
  }

  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    // Other sites: only the frame showing the video answers (pages can have several frames).
    if (SITE === 'generic' && !G.active) return;
    if (msg.type === 'status') {
      reply({ videoId: state.videoId, title: state.title, status: state.status, message: state.message,
        isAuto: state.isAuto, cueCount: state.cues.length, englishSource: state.englishSource, live: state.live.on, dub: state.dub && !state.live.on && !dubReady() ? state.dub.original || 'original' : null, dubReady: dubReady() });
    } else if (msg.type === 'preview') {
      // Popup slider moving: show the new size or height on the captions right away.
      if (['fontSize', 'capPos'].includes(msg.key)) {
        settings[msg.key] = msg.value;
        ensureOverlay();
        applySettings();
        if (msg.key === 'fontSize') previewCaption();
      }
    } else if (msg.type === 'asr') onAsr(msg);
    else if (msg.type === 'live') setLive(msg.on);
    else if (msg.type === 'live-error') { setLive(false); setBadge('Live listening: ' + msg.message, 7000); }
    else if (msg.type === 'reload') window.postMessage({ source: FROM_CONTENT, type: 'reload' }, location.origin);
    else if (msg.type === 'bt-ready') {
      // The free translator was just set up (here or in another tab): translate again with it.
      if (state.cues.length && !state.live.on) window.postMessage({ source: FROM_CONTENT, type: 'reload' }, location.origin);
    }
  });

  chrome.storage.sync.get(DEFAULTS, (s) => { settings = { ...DEFAULTS, ...s }; applySettings(); recolorWords(); postConfig(); });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.wordStatus) { wordStatus = changes.wordStatus.newValue || {}; recolorWords(); return; }
    if (area !== 'sync') return;
    if (changes.hoverPeek || changes.steadyLive) { for (const k of Object.keys(changes)) settings[k] = changes[k].newValue; return; }
    if (changes.wordColors || changes.knownTop) { for (const k of Object.keys(changes)) settings[k] = changes[k].newValue; recolorWords(); return; }
    const prevTranslator = settings.translator;
    for (const k of Object.keys(changes)) settings[k] = changes[k].newValue;
    state.activeIndex = -2;
    applySettings();
    if ((changes.smartSpeakers || changes.llmModel) && state.videoId) window.postMessage({ source: FROM_CONTENT, type: 'reload' }, location.origin);
    if (changes.translator && prevTranslator !== settings.translator) window.postMessage({ source: FROM_CONTENT, type: 'reload' }, location.origin);
    if (SHOW_KEYS.some((k) => changes[k]) && !state.applyingShow) saveShow();
    // New translation language: drop the old translations and fetch everything again.
    if (changes.targetLang) {
      closePopup();
      state.cues.forEach((c) => { c.en = ''; c.enParts = null; });
      state.live.finals.forEach((t) => { t.en = ''; });
      if (state.smart) state.smart.chunks.forEach((c) => { if (c.units) c.units.forEach((u) => { u.en = ''; }); });
      state.activeIndex = -2;
      schedulePanel();
      postConfig();
      window.postMessage({ source: FROM_CONTENT, type: 'reload' }, location.origin);
    }
  });

  // Content scripts load after the page; ask the main-world script to (re)send data.
  window.postMessage({ source: FROM_CONTENT, type: 'reload' }, location.origin);
})();
