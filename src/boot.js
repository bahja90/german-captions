// Tiny watcher on every site except YouTube and Netflix. When a real video shows up in this
// frame (big enough, not a muted background loop), it asks the extension to load the caption
// overlay here. Pages without videos never load the rest of the extension.
(() => {
  if (window.__dualCaptionsBoot) return;
  window.__dualCaptionsBoot = true;
  let done = false;

  function qualifies(v) {
    const r = v.getBoundingClientRect();
    if (r.width < 300 || r.height < 160) return false;
    // A muted, looping clip is decoration; a real video plays with sound or has subtitle tracks.
    return (!v.muted && v.readyState > 0) || v.textTracks.length > 0 || (!v.paused && !v.loop && v.duration > 60);
  }
  function check() {
    if (done) return;
    for (const v of document.querySelectorAll('video')) {
      if (!qualifies(v)) continue;
      done = true;
      clearInterval(timer);
      try { chrome.runtime.sendMessage({ type: 'generic-inject' }, () => void chrome.runtime.lastError); } catch (_) { /* extension reloaded */ }
      return;
    }
  }
  // Media events don't bubble, but they can be caught on the way down.
  ['play', 'playing', 'loadedmetadata', 'volumechange'].forEach((t) => document.addEventListener(t, (e) => { if (e.target instanceof HTMLVideoElement) check(); }, true));
  const timer = setInterval(check, 2000);
  check();
})();
