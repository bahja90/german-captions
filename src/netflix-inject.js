// Runs in Netflix's own page context (MAIN world), from document_start.
// Job: get Netflix's German subtitle file. Netflix downloads a subtitle file (TTML/IMSC)
// when a subtitle track is chosen, so we listen to its downloads, and if German hasn't
// been downloaded yet we switch the player to German for a moment and back again.
// Also seeks / pauses through Netflix's own player API, because setting
// video.currentTime directly crashes the Netflix player.
(() => {
  if (window.__dualCaptionsNetflix) return;
  window.__dualCaptionsNetflix = true;

  const FROM_MAIN = 'dual-captions:main';
  const FROM_CONTENT = 'dual-captions:content';
  const files = new Map(); // movieId -> { de, en } subtitle files (TTML text)
  let busy = null;          // movieId we are currently fetching tracks for
  let pending = null;       // 'de' | 'decc' | 'en' | 'ar': the track we just asked the player for
  let target = 'en';        // translation language chosen in the extension: Netflix's own subtitles in it are used

  function post(msg) { window.postMessage({ source: FROM_MAIN, ...msg }, location.origin); }
  function currentId() { const m = location.pathname.match(/^\/watch\/(\d+)/); return m ? m[1] : null; }
  function entry(id) { if (!files.has(id)) files.set(id, {}); return files.get(id); }

  // Which kind of German file is this? 'decc' = closed captions (written from the German
  // audio, so they match a German dub word for word), 'de' = normal subtitles (on a dubbed
  // show these are translated from the ORIGINAL language and say something different).
  function deKind() {
    if (pending === 'de' || pending === 'decc') return pending;
    const p = player();
    let t = null;
    try { t = p && p.getTimedTextTrack(); } catch (_) { /* ignore */ }
    return t && /^de\b/i.test(t.bcp47 || '') && isCC(t) ? 'decc' : 'de';
  }

  function onSubtitleFile(text) {
    const lang = ((text.match(/<tt\b[^>]*\bxml:lang="([^"]+)"/) || [])[1] || '').toLowerCase();
    let key = /^de\b/.test(lang) ? 'de' : /^en\b/.test(lang) ? 'en' : /^ar\b/.test(lang) ? 'ar' : null;
    if (!key) return;
    const id = (text.match(/nttm:movieID="(\d+)"/) || [])[1] || currentId();
    if (!id) return;
    // With subtitles "Off", Netflix still downloads the forced-narrative file (signs and title
    // cards only). Skip it: it isn't the dialogue.
    const type = (text.match(/nttm:textType="([^"]+)"/) || [])[1] || '';
    const lines = (text.match(/<p\b/g) || []).length;
    if (/forced/i.test(type) || lines < 25) return;
    if (key === 'de') key = /cc|caption|sdh/i.test(type) ? 'decc' : deKind();
    const e = entry(id);
    if (e[key]) return;
    e[key] = text;
    if (id === currentId() && busy !== id) announce();
  }

  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function () {
    this.addEventListener('load', () => {
      try {
        if (this.responseType !== '' && this.responseType !== 'text') return;
        const t = this.responseText;
        if (t && t.length > 200 && t.slice(0, 300).includes('<tt')) onSubtitleFile(t);
      } catch (_) { /* ignore */ }
    });
    return origSend.apply(this, arguments);
  };
  const origFetch = window.fetch;
  window.fetch = function () {
    return origFetch.apply(this, arguments).then((r) => {
      try {
        const u = r.url || '';
        if (/nflxvideo\.net/.test(u) && /xml|ttml|text/i.test(r.headers.get('content-type') || '')) {
          r.clone().text().then((t) => { if (t.slice(0, 300).includes('<tt')) onSubtitleFile(t); }).catch(() => {});
        }
      } catch (_) { /* ignore */ }
      return r;
    });
  };

  // Netflix player API.
  function player() {
    try {
      const vp = window.netflix.appContext.state.playerApp.getAPI().videoPlayer;
      const ids = vp.getAllPlayerSessionIds();
      const sid = ids.find((s) => s.startsWith('watch')) || ids[0];
      return sid ? vp.getVideoPlayerBySessionId(sid) : null;
    } catch (_) { return null; }
  }

  function isCC(t) { return t.rawTrackType === 'CLOSEDCAPTIONS' || t.trackType === 'ASSISTIVE'; }

  function pickTrack(list, lang, cc) {
    const ok = list.filter((t) => new RegExp('^' + lang + '\\b', 'i').test(t.bcp47 || '') && !t.isForcedNarrative && !t.isNoneTrack && !t.isImageBased);
    if (cc === true) return ok.find(isCC) || null;
    if (cc === false) return ok.find((t) => !isCC(t)) || null;
    ok.sort((a, b) => (a.trackType === 'PRIMARY' ? 0 : 1) - (b.trackType === 'PRIMARY' ? 0 : 1));
    return ok[0] || null;
  }

  // What the viewer hears. A German dub of a show made in another language has
  // isNative=false; the original language track has isNative=true.
  function audioInfo(p) {
    try {
      const a = p.getAudioTrack();
      const orig = (p.getAudioTrackList() || []).find((t) => t.isNative);
      return {
        lang: (a && a.bcp47 || '').toLowerCase(),
        dub: !!(a && /^de\b/i.test(a.bcp47 || '') && orig && !/^de\b/i.test(orig.bcp47 || '')),
        original: orig ? String(orig.displayName || orig.bcp47).replace(/\s*\[[^\]]*\]/g, '') : '',
      };
    } catch (_) { return { lang: '', dub: false, original: '' }; }
  }

  let announced = null, tried = null;
  // Decide which German file fits what the viewer hears, and hand it to the overlay.
  // announced = "<movieId>|<file kind>|<audio language>" so switching the audio re-runs this.
  function announce(force) {
    const id = currentId();
    if (!id) { if (announced) post({ type: 'no-video' }); announced = null; return; }
    const p = player();
    if (!p) return;
    let list = [];
    try { list = p.getTimedTextTrackList() || []; } catch (_) { /* ignore */ }
    if (!list.length) return;
    const audio = audioInfo(p);
    const germanAudio = /^de\b/.test(audio.lang);
    // With German audio, closed captions are a transcript of what is said: use them if they exist.
    const wantCC = germanAudio && !!pickTrack(list, 'de', true);
    const deKey = wantCC ? 'decc' : 'de';
    const e = files.get(id) || {};
    const key = id + '|' + deKey + '|' + audio.lang + '|' + target;
    if (e[deKey] && (e[target] || tried === key)) {
      if (announced === key && !force) return;
      announced = key;
      // Normal German subtitles on a German dub: they are translated from the original language
      // and won't match the German voices. Tell the overlay so it can say so.
      const dub = audio.dub && deKey === 'de' ? { original: audio.original } : null;
      post({ type: 'video', videoId: 'nf:' + id, title: document.title, hasGerman: true, site: 'netflix', audioLang: audioInfo(player() || {}).lang });
      post({ type: 'netflix-ttml', videoId: 'nf:' + id, text: e[deKey], enText: e[target] || null, lang: target, dubMismatch: dub, cc: deKey === 'decc', audioLang: audio.lang, dub: audio.dub });
      return;
    }
    if (tried !== key) requestTracks(id, key, wantCC);
  }

  // Ask the player for the German (and Netflix's own English or Arabic) subtitles, then put the
  // viewer's own subtitle choice back.
  async function requestTracks(id, key, wantCC) {
    if (busy) return;
    const p = player();
    const v = document.querySelector('video');
    if (!p || !v || v.readyState < 2) return;
    let list = [];
    try { list = p.getTimedTextTrackList() || []; } catch (_) { return; }
    if (!list.length) return;
    const de = wantCC ? pickTrack(list, 'de', true) : (pickTrack(list, 'de', false) || pickTrack(list, 'de'));
    const deKey = wantCC ? 'decc' : 'de';
    if (!de) {
      tried = key;
      if (announced !== key) { announced = key; post({ type: 'video', videoId: 'nf:' + id, title: document.title, hasGerman: false, site: 'netflix', audioLang: audioInfo(player() || {}).lang }); }
      return;
    }
    busy = id;
    post({ type: 'video', videoId: 'nf:' + id, title: document.title, hasGerman: true, site: 'netflix', audioLang: audioInfo(player() || {}).lang });
    const before = p.getTimedTextTrack();
    const e = entry(id);
    for (const [k, track] of [[deKey, de], [target, pickTrack(list, target, false) || pickTrack(list, target)]]) {
      if (!track || e[k]) continue;
      pending = k;
      try { await p.setTimedTextTrack(track); } catch (_) { /* ignore */ }
      for (let i = 0; i < 32 && !e[k]; i++) await new Promise((r) => setTimeout(r, 250));
      pending = null;
    }
    if (before) { try { await p.setTimedTextTrack(before); } catch (_) { /* ignore */ } }
    busy = null;
    tried = key;
    if (!e[deKey]) { post({ type: 'error', message: 'Netflix did not send the German subtitles. Turn on German subtitles in Netflix once, then reload.' }); return; }
    announce();
  }

  window.addEventListener('message', (ev) => {
    if (ev.source !== window || !ev.data || ev.data.source !== FROM_CONTENT) return;
    const m = ev.data;
    if (m.type === 'reload') announce(true);
    else if (m.type === 'config' && m.lang && m.lang !== target) { target = m.lang; announce(true); }
    else if (m.type === 'seek') { const p = player(); if (p) p.seek(Math.max(0, Math.round(m.time * 1000))); }
    else if (m.type === 'pause') { const p = player(); if (p) p.pause(); }
    else if (m.type === 'play') { const p = player(); if (p) p.play(); }
  });

  // Ads (Netflix's plan with ads): ad breaks are spliced into the same video, so both the
  // <video> clock and the player's getCurrentTime() include them. Only getSegmentTime() counts
  // the episode itself (Netflix's own subtitles and seek() use it). We send the gap between the
  // two clocks so captions follow the episode, and flag ads so the overlay hides meanwhile.
  // Ad signals: Netflix's ad labels on the page, or the video moving while the episode clock stands still.
  function episodeMs(p) {
    try { return typeof p.getSegmentTime === 'function' ? p.getSegmentTime() : p.getCurrentTime(); } catch (_) { return null; }
  }
  const AD_SEL = '.watch-video--ad-playing, .ad-badge, [data-uia="ad-badge"], [data-uia="ad-countdown"], ' +
    '[data-uia="ad-timer"], [data-uia="ad-banner"], [data-uia="ads-info-container"], [data-uia="ads-info-text"], [data-uia*="ad-break"]';
  function visible(el) {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.05;
  }
  let adOn = false, lastCt = null, lastVt = null, stuck = 0;
  let offset = 0;
  const gaps = [];
  setInterval(() => {
    let dom = false;
    try { dom = [...document.querySelectorAll(AD_SEL)].some(visible); } catch (_) { /* ignore */ }
    const v = document.querySelector('video');
    const p = player();
    if (v && p && !v.paused && !v.seeking) {
      const ct = episodeMs(p);
      if (ct != null && lastCt != null && lastVt != null) {
        const dv = v.currentTime - lastVt, dc = (ct - lastCt) / 1000;
        stuck = Math.abs(dv) > 0.15 && Math.abs(dc) < 0.01 ? stuck + 1 : 0;
      }
      lastCt = ct; lastVt = v.currentTime;
    } else { stuck = 0; lastCt = lastVt = null; }
    const on = dom || stuck >= 3;
    if (on !== adOn) { adOn = on; post({ type: 'ad', on }); gaps.length = 0; }
    if (v && p && !on && !v.seeking) {
      const ct = episodeMs(p);
      if (ct != null) {
        gaps.push(v.currentTime - ct / 1000);
        if (gaps.length > 5) gaps.shift();
        // The episode clock updates a few times a second, so small gaps are just that lag.
        const med = [...gaps].sort((a, b) => a - b)[gaps.length >> 1];
        const next = gaps.length >= 3 && Math.abs(med) > 1 ? Math.round(med * 10) / 10 : (gaps.length >= 3 ? 0 : offset);
        if (Math.abs(next - offset) >= 0.3) { offset = next; post({ type: 'clock', offset }); }
      }
    }
  }, 300);

  // The show's name (series or film), for per-show settings. Read from the player's metadata,
  // else from the title shown with the player controls; remembered once found.
  const shows = new Map();
  function showName(id) {
    if (shows.get(id)) return shows.get(id);
    let name = '';
    try {
      const md = window.netflix.appContext.state.playerApp.getState().videoPlayer.videoMetadata[id];
      const v = md && (md._metadata && md._metadata.video || md.getMetadata && md.getMetadata()._metadata.video);
      if (v && v.title) name = String(v.title);
    } catch (_) { /* ignore */ }
    if (!name) {
      const t = document.querySelector('[data-uia="video-title"]');
      const h = t && t.querySelector('h4');
      name = ((h || t) && (h || t).textContent || '').trim();
    }
    if (name) shows.set(id, name);
    return name;
  }
  setInterval(() => {
    const id = currentId();
    if (!id) return;
    const show = showName(id);
    if (show) post({ type: 'meta', videoId: 'nf:' + id, show });
  }, 2000);

  // Netflix is a single-page app: watch for moving to another title or episode.
  let lastPath = location.pathname;
  setInterval(() => {
    if (location.pathname !== lastPath) { lastPath = location.pathname; announced = null; offset = 0; gaps.length = 0; }
    announce();
  }, 1000);
})();
