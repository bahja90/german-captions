// Runs in YouTube's own page context (MAIN world).
// Job: find the German caption track for the current video, let the YouTube
// player request it (so the request carries YouTube's own tokens), then fetch
// the German track plus YouTube's machine English version as JSON and hand
// both to the content script via window.postMessage.
(() => {
  if (window.__dualCaptionsInjected) return;
  window.__dualCaptionsInjected = true;

  const FROM_MAIN = 'dual-captions:main';
  const FROM_CONTENT = 'dual-captions:content';
  const origFetch = window.fetch;
  const origOpen = XMLHttpRequest.prototype.open;

  let lastTimedtext = null;
  let waiters = [];

  function noteUrl(raw) {
    try {
      const u = new URL(String(raw), location.origin);
      if (!u.pathname.includes('/api/timedtext')) return;
      lastTimedtext = u;
      const pending = waiters;
      waiters = [];
      pending.forEach((fn) => fn(u));
    } catch (_) { /* ignore */ }
  }

  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    noteUrl(url);
    return origOpen.call(this, method, url, ...rest);
  };
  window.fetch = function (input, init) {
    try {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input && input.url;
      if (url) noteUrl(url);
    } catch (_) { /* ignore */ }
    return origFetch.apply(this, arguments);
  };

  function post(msg) {
    window.postMessage({ source: FROM_MAIN, ...msg }, location.origin);
  }

  function waitForTimedtext(videoId, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (lastTimedtext && lastTimedtext.searchParams.get('v') === videoId) return resolve(lastTimedtext);
      const timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
      const check = (u) => {
        if (u.searchParams.get('v') === videoId) { clearTimeout(timer); resolve(u); }
        else waiters.push(check);
      };
      waiters.push(check);
    });
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function currentUrlVideoId() {
    const u = new URL(location.href);
    if (u.pathname === '/watch') return u.searchParams.get('v');
    const m = u.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]{6,})/);
    return m ? m[1] : null;
  }

  async function getPlayerFor(videoId) {
    for (let i = 0; i < 40; i++) {
      const player = document.getElementById('movie_player');
      const resp = player && player.getPlayerResponse && player.getPlayerResponse();
      if (resp && resp.videoDetails && resp.videoDetails.videoId === videoId) return { player, resp };
      await sleep(250);
    }
    return null;
  }

  async function fetchJson(url) {
    const r = await origFetch(url.toString(), { credentials: 'include' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const text = await r.text();
    if (!text.trim()) throw new Error('empty response');
    return JSON.parse(text);
  }

  let loading = null;
  let loadedFor = null;
  let target = 'en'; // translation language chosen in the extension (en | ar)

  async function load(force) {
    const videoId = currentUrlVideoId();
    if (!videoId) { post({ type: 'no-video' }); return; }
    if (loading === videoId) return;
    if (!force && loadedFor === videoId) return;
    loading = videoId;
    try {
      const found = await getPlayerFor(videoId);
      if (!found) { post({ type: 'error', videoId, message: 'YouTube player not found' }); return; }
      const { player, resp } = found;
      const tracks = (resp.captions && resp.captions.playerCaptionsTracklistRenderer &&
        resp.captions.playerCaptionsTracklistRenderer.captionTracks) || [];
      const german = tracks.filter((t) => (t.languageCode || '').toLowerCase().startsWith('de'));
      const track = german.find((t) => t.kind !== 'asr') || german[0];
      post({
        type: 'video', videoId, title: resp.videoDetails.title,
        hasGerman: !!track, isAuto: !!(track && track.kind === 'asr'),
        trackLanguages: tracks.map((t) => t.languageCode + (t.kind === 'asr' ? ' (auto)' : '')),
      });
      if (!track) { loadedFor = videoId; return; }

      // YouTube only serves captions to requests that carry a token the player adds
      // during real playback, so wait until the actual video (not an ad) is playing.
      post({ type: 'waiting', videoId });
      while (!(player.getPlayerState() === 1 && !player.classList.contains('ad-showing'))) {
        if (currentUrlVideoId() !== videoId) return;
        await sleep(500);
      }

      // Ask the player to load the German track so it makes a signed request we can reuse.
      // If German is already the active track the player won't ask again, so switch
      // captions off and back on to force a fresh request.
      let base;
      try {
        if (player.loadModule) player.loadModule('captions');
        await sleep(150);
        const list = (player.getOption && player.getOption('captions', 'tracklist')) || [];
        const opt = list.find((o) => o.languageCode === track.languageCode && (o.kind || '') === (track.kind || '')) ||
          { languageCode: track.languageCode };
        for (let attempt = 0; attempt < 3 && !base; attempt++) {
          const wait = waitForTimedtext(videoId, 3000);
          player.setOption('captions', 'track', {});
          await sleep(200);
          player.setOption('captions', 'track', opt);
          base = await wait.catch(() => null);
        }
        if (!base) throw new Error('no request');
      } catch (_) {
        throw new Error('YouTube did not load the German captions. Try turning CC on once, or reload the page.');
      }

      const deUrl = new URL(base.toString());
      deUrl.searchParams.set('fmt', 'json3');
      deUrl.searchParams.set('lang', track.languageCode);
      deUrl.searchParams.delete('tlang');
      if (track.kind) deUrl.searchParams.set('kind', track.kind); else deUrl.searchParams.delete('kind');
      const enUrl = new URL(deUrl.toString());
      const lang = target;
      enUrl.searchParams.set('tlang', lang);

      const [de, en] = await Promise.all([
        fetchJson(deUrl),
        fetchJson(enUrl).catch(() => null),
      ]);
      loadedFor = videoId;
      post({ type: 'captions', videoId, isAuto: track.kind === 'asr', de, en, lang });
    } catch (e) {
      post({ type: 'error', videoId, message: String(e && e.message || e) });
    } finally {
      if (loading === videoId) loading = null;
    }
  }

  document.addEventListener('yt-navigate-finish', () => load(false));
  window.addEventListener('message', (ev) => {
    if (ev.source !== window || !ev.data || ev.data.source !== FROM_CONTENT) return;
    if (ev.data.type === 'reload') load(true);
    else if (ev.data.type === 'config' && ev.data.lang && ev.data.lang !== target) { target = ev.data.lang; if (loadedFor) load(true); }
  });
  // Which show (channel) this is and which audio track plays, for per-show settings and for
  // noticing a switch to another audio language on videos with several audio tracks.
  setInterval(() => {
    try {
      const p = document.getElementById('movie_player');
      if (!p || !p.getVideoData) return;
      const d = p.getVideoData() || {};
      if (!d.video_id) return;
      let audioLang = null;
      const all = p.getAvailableAudioTracks ? p.getAvailableAudioTracks() || [] : [];
      if (all.length > 1 && p.getAudioTrack) {
        const a = p.getAudioTrack();
        const id = a && (a.id || (a.getId && a.getId()) || '');
        audioLang = String(id || '').split('.')[0].toLowerCase() || null;
      }
      post({ type: 'meta', videoId: d.video_id, show: d.author || '', audioLang });
    } catch (_) { /* ignore */ }
  }, 2000);
  // Safety net for navigations that don't fire the event.
  setInterval(() => {
    const id = currentUrlVideoId();
    if (id && id !== loadedFor && id !== loading) load(false);
  }, 1500);
})();
