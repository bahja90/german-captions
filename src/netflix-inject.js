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

  function post(msg) { window.postMessage({ source: FROM_MAIN, ...msg }, location.origin); }
  function currentId() { const m = location.pathname.match(/^\/watch\/(\d+)/); return m ? m[1] : null; }
  function entry(id) { if (!files.has(id)) files.set(id, {}); return files.get(id); }

  function onSubtitleFile(text) {
    const lang = ((text.match(/<tt\b[^>]*\bxml:lang="([^"]+)"/) || [])[1] || '').toLowerCase();
    const key = /^de\b/.test(lang) ? 'de' : /^en\b/.test(lang) ? 'en' : null;
    if (!key) return;
    const id = (text.match(/nttm:movieID="(\d+)"/) || [])[1] || currentId();
    if (!id) return;
    // With subtitles "Off", Netflix still downloads the forced-narrative file (signs and title
    // cards only). Skip it: it isn't the dialogue.
    const type = (text.match(/nttm:textType="([^"]+)"/) || [])[1] || '';
    const lines = (text.match(/<p\b/g) || []).length;
    if (/forced/i.test(type) || lines < 25) return;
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

  function pickTrack(list, lang) {
    const ok = list.filter((t) => new RegExp('^' + lang + '\\b', 'i').test(t.bcp47 || '') && !t.isForcedNarrative && !t.isNoneTrack && !t.isImageBased);
    ok.sort((a, b) => (a.trackType === 'PRIMARY' ? 0 : 1) - (b.trackType === 'PRIMARY' ? 0 : 1));
    return ok[0] || null;
  }

  let announced = null, tried = null;
  function announce(force) {
    const id = currentId();
    if (!id) { if (announced) post({ type: 'no-video' }); announced = null; return; }
    const e = files.get(id) || {};
    if (e.de && (e.en || tried === id)) {
      if (announced === id && !force) return;
      announced = id;
      post({ type: 'video', videoId: 'nf:' + id, title: document.title, hasGerman: true, site: 'netflix' });
      post({ type: 'netflix-ttml', videoId: 'nf:' + id, text: e.de, enText: e.en || null });
      return;
    }
    if (tried !== id) requestTracks(id);
  }

  // Ask the player for the German (and Netflix's own English) subtitles, then put the
  // viewer's own subtitle choice back.
  async function requestTracks(id) {
    if (busy) return;
    const p = player();
    const v = document.querySelector('video');
    if (!p || !v || v.readyState < 2) return;
    let list = [];
    try { list = p.getTimedTextTrackList() || []; } catch (_) { return; }
    if (!list.length) return;
    const de = pickTrack(list, 'de');
    if (!de) {
      tried = id;
      if (announced !== id) { announced = id; post({ type: 'video', videoId: 'nf:' + id, title: document.title, hasGerman: false, site: 'netflix' }); }
      return;
    }
    busy = id;
    post({ type: 'video', videoId: 'nf:' + id, title: document.title, hasGerman: true, site: 'netflix' });
    const before = p.getTimedTextTrack();
    const e = entry(id);
    for (const [lang, track] of [['de', de], ['en', pickTrack(list, 'en')]]) {
      if (!track || e[lang]) continue;
      try { await p.setTimedTextTrack(track); } catch (_) { /* ignore */ }
      for (let i = 0; i < 32 && !e[lang]; i++) await new Promise((r) => setTimeout(r, 250));
    }
    if (before) { try { await p.setTimedTextTrack(before); } catch (_) { /* ignore */ } }
    busy = null;
    tried = id;
    if (!e.de) { post({ type: 'error', message: 'Netflix did not send the German subtitles. Turn on German subtitles in Netflix once, then reload.' }); return; }
    announce();
  }

  window.addEventListener('message', (ev) => {
    if (ev.source !== window || !ev.data || ev.data.source !== FROM_CONTENT) return;
    const m = ev.data;
    if (m.type === 'reload') announce(true);
    else if (m.type === 'seek') { const p = player(); if (p) p.seek(Math.max(0, Math.round(m.time * 1000))); }
    else if (m.type === 'pause') { const p = player(); if (p) p.pause(); }
    else if (m.type === 'play') { const p = player(); if (p) p.play(); }
  });

  // Netflix is a single-page app: watch for moving to another title or episode.
  let lastPath = location.pathname;
  setInterval(() => {
    if (location.pathname !== lastPath) { lastPath = location.pathname; announced = null; }
    announce();
  }, 1000);
})();
