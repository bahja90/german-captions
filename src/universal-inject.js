// Runs in the page's own context (MAIN world) on every site except YouTube and Netflix, which
// have their own scripts. Job: notice subtitle files the video player downloads and hand them
// to the content script, so German captions appear on any video site (Disney+, Prime Video,
// Hulu, Crunchyroll, Max, ARD/ZDF, Vimeo, plain <video> pages...).
//
// Where subtitles come from:
//  - Subtitle files themselves (.vtt, .srt, .ttml/.dfxp, .ass) fetched by the player.
//  - HLS master playlists (.m3u8): the SUBTITLES tracks are listed for every language, so the
//    German (and translation-language) track is fetched in full, even if the player shows none.
//  - DASH manifests (.mpd) with whole-file text tracks.
//  - Playback JSON (Prime Video, Crunchyroll, Hulu, ...): any object that points at a subtitle
//    file and says which language it is.
// The content script parses the files, checks they are really German, and draws the captions.
(() => {
  if (window.__dualCaptionsUniversal) return;
  window.__dualCaptionsUniversal = true;

  const FROM_MAIN = 'dual-captions:main';
  const FROM_CONTENT = 'dual-captions:content';
  const origFetch = window.fetch;
  const XHR = XMLHttpRequest.prototype;
  const origOpen = XHR.open, origSend = XHR.send;

  const SUB_EXT = /\.(vtt|webvtt|srt|ttml2?|dfxp|ass|ssa)(\?|#|$)/i;
  const XML_EXT = /\.xml(\?|#|$)/i;
  const M3U8 = /\.m3u8?(\?|#|$)/i;
  const MPD = /\.mpd(\?|#|$)/i;
  const MEDIA_SEG = /\.(ts|m4s|mp4|m4a|m4v|aac|webm|cmf[av]|jpg|png|key)(\?|#|$)/i;
  // JSON worth reading for subtitle links (reading every JSON response would waste time).
  const PLAYBACK_JSON = /play|manifest|stream|video|episode|movie|subtit|caption|media|asset|vod|watch|content|title|program|sendung|beitrag|player|config/i;

  let target = 'en';       // translation language, sent by the content script
  let session = 0;         // goes up when a new video's manifest or playback data arrives
  let lastMaster = '';
  const files = new Map(); // key -> {key, url, parts: Map(url -> text), meta, session, page, at}
  const seenUrls = new Set();
  const candidates = [];   // subtitle links found in manifests/JSON, not fetched yet
  let listening = false;   // content script has said hello (it is injected when a video appears)

  // '*' because some player frames have an opaque origin; only this same window receives it.
  function post(msg) { try { window.postMessage({ source: FROM_MAIN, ...msg }, '*'); } catch (_) { /* ignore */ } }
  function abs(u, base) { try { return new URL(u, base || location.href).href; } catch (_) { return null; } }
  function page() { return location.pathname + location.search; }

  // ---------- Language from labels ("de-DE", "Deutsch", "German [CC]", "ger") ----------
  function langOf(s) {
    s = String(s || '').toLowerCase();
    if (!s) return '';
    if (/deutsch|german|allemand|alemán|tedesco/.test(s) || /(^|[^a-z])(de|deu|ger)([-_][a-z]{2,4})?($|[^a-z])/.test(s)) return 'de';
    if (/english|anglais|inglés|englisch/.test(s) || /(^|[^a-z])(en|eng)([-_][a-z]{2,4})?($|[^a-z])/.test(s)) return 'en';
    if (/arabic|arabe|árabe|arabisch|عرب/.test(s) || /(^|[^a-z])(ar|ara)([-_][a-z]{2,4})?($|[^a-z])/.test(s)) return 'ar';
    const m = s.match(/^([a-z]{2,3})([-_][a-z]{2,4})?$/);
    return m ? m[1] : '';
  }
  const isForced = (s) => /forced|narrative|signs|songs|erzwungen/i.test(String(s || ''));
  const wanted = (lang) => lang === 'de' || lang === target;

  // ---------- Captured files ----------
  // Pieces of one track (HLS/DASH segments) share a key: the URL with numbers blanked out.
  function trackKey(url) {
    try { const u = new URL(url); return u.host + u.pathname.replace(/\d+/g, '#'); } catch (_) { return url; }
  }
  function addFile(url, text, meta) {
    if (!text || text.length < 20) return;
    const key = meta.key || trackKey(url);
    let f = files.get(key);
    if (!f) {
      f = { key, url, parts: new Map(), meta: {}, session, page: page(), at: Date.now() };
      files.set(key, f);
      if (files.size > 60) files.delete(files.keys().next().value);
    }
    Object.assign(f.meta, Object.fromEntries(Object.entries(meta).filter(([, v]) => v != null && v !== '')));
    if (f.parts.has(url) && f.parts.get(url) === text) return;
    f.parts.set(url, text);
    if (f.parts.size > 4000) f.parts.delete(f.parts.keys().next().value);
    f.at = Date.now();
    schedule(f.key);
  }
  const dirty = new Set();
  let flushT = null;
  function schedule(key) { dirty.add(key); clearTimeout(flushT); flushT = setTimeout(flush, 400); }
  function flush() {
    if (!listening) return;
    for (const key of dirty) { const f = files.get(key); if (f) sendFile(f); }
    dirty.clear();
  }
  function sendFile(f) {
    post({ type: 'sub-file', key: f.key, url: f.url, text: [...f.parts.values()].join('\n\n'), pieces: f.parts.size,
      meta: f.meta, session: f.session, page: f.page, at: f.at });
  }

  function looksLikeSubs(text) {
    const head = text.slice(0, 600);
    if (/^\uFEFF?WEBVTT/.test(head)) return 'vtt';
    if (/<tt[\s>:]/.test(head) || /<tt\b/.test(text.slice(0, 3000))) return 'ttml';
    if (/^\uFEFF?\s*\[Script Info\]/i.test(head)) return 'ass';
    if (/^\uFEFF?\s*\d+\s*\r?\n\d\d:\d\d:\d\d[,.]\d+\s*-->/.test(head)) return 'srt';
    return '';
  }

  // ---------- HLS ----------
  function attrs(line) {
    const out = {};
    line.replace(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g, (_, k, v) => { out[k] = v.replace(/^"|"$/g, ''); return ''; });
    return out;
  }
  function onM3u8(url, text) {
    if (!/#EXTM3U/.test(text)) return;
    if (/#EXT-X-MEDIA:[^\n]*TYPE=SUBTITLES/.test(text)) {
      if (url !== lastMaster) { lastMaster = url; session++; post({ type: 'sub-session', session, page: page() }); }
      for (const line of text.split(/\r?\n/)) {
        if (!/^#EXT-X-MEDIA:/.test(line)) continue;
        const a = attrs(line.slice(13));
        if (a.TYPE !== 'SUBTITLES' || !a.URI) continue;
        const lang = langOf(a.LANGUAGE) || langOf(a.NAME);
        addCandidate({ url: abs(a.URI, url), kind: 'hls', lang, label: a.NAME || a.LANGUAGE || '', forced: a.FORCED === 'YES' || isForced(a.NAME),
          cc: /public\.accessibility/.test(a.CHARACTERISTICS || '') || /\b(cc|sdh)\b/i.test(a.NAME || '') });
      }
    }
  }
  async function fetchHls(c) {
    const r = await origFetch(c.url, { credentials: 'include' });
    const text = await r.text();
    if (!/#EXTM3U/.test(text)) return;
    const live = !/#EXT-X-ENDLIST/.test(text);
    const segs = text.split(/\r?\n/).filter((l) => l && !l.startsWith('#')).map((l) => abs(l, r.url || c.url)).filter(Boolean);
    if (!segs.length || segs.length > 5000) return;
    // Text segments, not fMP4 (IMSC in MP4 can't be read here).
    if (segs.some((s) => /\.(m4s|mp4|cmft)(\?|$)/i.test(s))) return;
    const meta = { key: 'hls:' + c.url, lang: c.lang, label: c.label, forced: c.forced, cc: c.cc, kind: 'hls', total: segs.length, live };
    // A single file (one long .vtt) or many small segments; fetch a few at a time.
    let i = 0;
    const worker = async () => {
      while (i < segs.length) {
        const u = segs[i++];
        try { const t = await (await origFetch(u, { credentials: 'include' })).text(); seenUrls.add(u); addFile(u, t, meta); } catch (_) { /* skip piece */ }
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, segs.length) }, worker));
  }

  // ---------- DASH (whole-file text tracks only) ----------
  function onMpd(url, text) {
    if (!/<MPD[\s>]/.test(text)) return;
    const sets = text.match(/<AdaptationSet[\s\S]*?<\/AdaptationSet>/g) || [];
    const found = [];
    for (const s of sets) {
      const open = s.slice(0, s.indexOf('>') + 1);
      if (!/contentType="text"|mimeType="(text\/vtt|application\/ttml\+xml|text\/srt)"/.test(s)) continue;
      const base = (s.match(/<BaseURL>([^<]+)<\/BaseURL>/) || [])[1];
      if (!base || /SegmentTemplate|SegmentList/.test(s)) continue;
      const lang = langOf((open.match(/lang="([^"]+)"/) || [])[1]) || langOf((open.match(/label="([^"]+)"/) || [])[1]);
      const label = (s.match(/<Label[^>]*>([^<]+)<\/Label>/) || [])[1] || (open.match(/lang="([^"]+)"/) || [])[1] || '';
      found.push({ url: abs(base.trim(), url), kind: 'file', lang, label, forced: /forced/i.test(s), cc: /caption|sdh/i.test(s) });
    }
    if (found.length && url !== lastMaster) { lastMaster = url; session++; post({ type: 'sub-session', session, page: page() }); }
    found.forEach(addCandidate);
  }

  // ---------- Playback JSON ----------
  const URL_KEYS = /^(url|uri|href|src|source|location|file|path|link|vtt|srt|ttml|dfxp|webvtt|captionUrl|subtitleUrl)$/i;
  const LANG_KEYS = ['languageCode', 'language', 'lang', 'locale', 'srclang', 'langCode', 'language_code', 'iso', 'code', 'label', 'displayName', 'name', 'title'];
  function scanJson(root) {
    let nodes = 0;
    const found = [];
    const walk = (o, keyPath, depth, parentKey) => {
      if (!o || typeof o !== 'object' || depth > 10 || ++nodes > 30000) return;
      if (Array.isArray(o)) { for (const v of o) walk(v, keyPath, depth + 1, parentKey); return; }
      const subtitleContext = /subtit|caption|timedtext|texttrack|transcript|untertitel|\bcc\b/i.test(keyPath);
      for (const [k, v] of Object.entries(o)) {
        if (typeof v !== 'string' || v.length > 2000 || !URL_KEYS.test(k)) continue;
        if (!/^(https?:)?\/\//.test(v) && !v.startsWith('/')) continue;
        const fmt = String(o.format || o.type || o.mimeType || o.mime_type || o.codec || '');
        if (!(SUB_EXT.test(v) || /vtt|srt|ttml|dfxp|ass\b|ssa/i.test(fmt) || (subtitleContext && !MEDIA_SEG.test(v) && !M3U8.test(v) && !MPD.test(v)))) continue;
        let label = '', lang = '';
        for (const lk of LANG_KEYS) if (typeof o[lk] === 'string' && o[lk]) { label = label || o[lk]; lang = lang || langOf(o[lk]); }
        if (!lang && parentKey) lang = langOf(parentKey);          // { subtitles: { "de-DE": { url } } }
        if (!lang) lang = langOf((v.match(/[\/_.-]([a-z]{2,3}(?:[-_][A-Za-z]{2,4})?)\.(vtt|srt|ttml2?|dfxp|ass|xml)/) || [])[1]);
        const all = JSON.stringify(o).slice(0, 400);
        found.push({ url: abs(v), kind: 'file', lang, label: label || parentKey || '', forced: isForced(all) || o.forced === true || o.isForced === true,
          cc: /sdh|\bcc\b|closed|hearing|hoh/i.test(all) });
      }
      for (const [k, v] of Object.entries(o)) if (v && typeof v === 'object') walk(v, keyPath + '.' + k, depth + 1, k);
    };
    walk(root, '', 0, '');
    // New subtitle links mean a new video (the same links again are just a refresh).
    if (found.some(isNew)) { session++; post({ type: 'sub-session', session, page: page() }); }
    found.forEach(addCandidate);
  }

  // ---------- Fetching found links ----------
  let unknownFetched = 0;
  function isNew(c) { return c.url && !candidates.some((x) => x.url === c.url); }
  function addCandidate(c) {
    if (!isNew(c)) return;
    c.session = session;
    candidates.push(c);
    if (candidates.length > 300) candidates.shift();
    post({ type: 'sub-candidates', session, list: candidates.filter((x) => x.session === session).map(({ lang, label, forced, cc }) => ({ lang, label, forced, cc })) });
    maybeFetch(c);
  }
  function maybeFetch(c) {
    if (c.fetched || seenUrls.has(c.url)) return;
    if (!wanted(c.lang)) {
      if (c.lang || unknownFetched >= 6) return; // another language, or too many unlabeled
      unknownFetched++;
    }
    c.fetched = true;
    if (c.kind === 'hls') { fetchHls(c).catch(() => {}); return; }
    origFetch(c.url, { credentials: c.url.startsWith(location.origin) ? 'include' : 'omit' })
      .then((r) => r.text())
      .then((t) => { seenUrls.add(c.url); if (looksLikeSubs(t)) addFile(c.url, t, { key: 'file:' + c.url, lang: c.lang, label: c.label, forced: c.forced, cc: c.cc, kind: 'file' }); })
      .catch(() => {});
  }

  // ---------- Looking at what the page downloads ----------
  function inspect(url, text, type) {
    try {
      if (!url || typeof text !== 'string' || !text) return;
      if (M3U8.test(url) || /mpegurl/i.test(type) || text.startsWith('#EXTM3U')) { onM3u8(url, text); return; }
      if (MPD.test(url) || /dash\+xml/i.test(type)) { onMpd(url, text); return; }
      const fmt = looksLikeSubs(text);
      if (fmt) {
        if (seenUrls.has(url) && !files.has(trackKey(url))) return; // already captured through a playlist
        addFile(url, text, { lang: langOf((url.match(/[\/_.=-]([a-z]{2,3}(?:[-_][A-Za-z]{2,4})?)[\/_.]/i) || [])[1]) || '', kind: 'tap', label: '' });
        return;
      }
      if (/json/i.test(type) || /^\s*[[{]/.test(text.slice(0, 2))) {
        if (text.length > 4e6 || !/subtit|caption|timedtext|texttrack|\.vtt|\.srt|\.ttml|\.dfxp|\.ass|untertitel/i.test(text)) return;
        scanJson(JSON.parse(text));
      }
    } catch (_) { /* never break the page */ }
  }
  function interesting(url, type) {
    if (!url || /^(data|blob):/.test(url) || MEDIA_SEG.test(url)) return false;
    if (SUB_EXT.test(url) || XML_EXT.test(url) || M3U8.test(url) || MPD.test(url)) return true;
    if (/vtt|ttml|srt|mpegurl|dash\+xml|subrip/i.test(type || '')) return true;
    if (/json/i.test(type || '')) return PLAYBACK_JSON.test(url) || !!document.querySelector('video');
    return false;
  }

  window.fetch = function (input, init) {
    const p = origFetch.apply(this, arguments);
    try {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input && input.url;
      if (url && !MEDIA_SEG.test(url) && !/^(data|blob):/.test(url)) {
        p.then((r) => {
          try {
            const type = r.headers.get('content-type') || '';
            const len = Number(r.headers.get('content-length')) || 0;
            if (!r.ok || len > 4e6 || /video|audio|image|font|octet-stream.*mp4/i.test(type) || !interesting(abs(url) || url, type)) return;
            r.clone().text().then((t) => inspect(r.url || abs(url), t, type)).catch(() => {});
          } catch (_) { /* ignore */ }
        }, () => {});
      }
    } catch (_) { /* ignore */ }
    return p;
  };
  XHR.open = function (method, url) {
    try { this.__dcUrl = abs(url); } catch (_) { /* ignore */ }
    return origOpen.apply(this, arguments);
  };
  XHR.send = function () {
    try {
      const url = this.__dcUrl;
      if (url && !MEDIA_SEG.test(url) && !/^(data|blob):/.test(url)) {
        this.addEventListener('load', () => {
          try {
            const type = this.getResponseHeader('content-type') || '';
            if (this.status >= 400 || !interesting(this.responseURL || url, type)) return;
            let text = null;
            const rt = this.responseType;
            if (rt === '' || rt === 'text') text = this.responseText;
            else if (rt === 'json' && this.response) { if (SUB_EXT.test(url)) return; scanJson(this.response); return; }
            else if (rt === 'arraybuffer' && this.response && this.response.byteLength < 4e6) text = new TextDecoder().decode(this.response);
            if (text) inspect(this.responseURL || url, text, type);
          } catch (_) { /* ignore */ }
        });
      }
    } catch (_) { /* ignore */ }
    return origSend.apply(this, arguments);
  };

  // ---------- Talking to the content script ----------
  window.addEventListener('message', (ev) => {
    if (ev.source !== window || !ev.data || ev.data.source !== FROM_CONTENT) return;
    const m = ev.data;
    if (m.type === 'config' && m.lang) {
      const changed = m.lang !== target;
      target = m.lang;
      if (changed) candidates.filter((c) => c.session === session).forEach(maybeFetch);
    } else if (m.type === 'reload' || m.type === 'generic-hello') {
      listening = true;
      post({ type: 'sub-session', session, page: page() });
      post({ type: 'sub-candidates', session, list: candidates.filter((x) => x.session === session).map(({ lang, label, forced, cc }) => ({ lang, label, forced, cc })) });
      for (const f of files.values()) sendFile(f);
    } else if (m.type === 'generic-fetch' && m.url) {
      // The content script found a <track src> it could not read itself.
      if (!seenUrls.has(m.url)) origFetch(m.url).then((r) => r.text()).then((t) => { seenUrls.add(m.url); addFile(m.url, t, { key: 'file:' + m.url, lang: m.lang || '', label: m.label || '', kind: 'track' }); }).catch(() => {});
    }
  });
})();
