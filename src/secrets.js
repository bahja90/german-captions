// API keys live here, in the extension's own IndexedDB, and never in chrome.storage.
// Why: content scripts run inside every website's page process and can read
// chrome.storage.local. If a site ever broke out of its sandbox (a browser exploit), it could
// read anything stored there. The extension's IndexedDB belongs to the chrome-extension://
// origin, which only the extension's own pages and service worker can open.
// Loaded by the service worker (importScripts) and by the Settings page.
(function (root) {
  const DB = 'zweizeile-secrets', STORE = 'kv';
  const NAMES = ['deeplKey', 'deepgramKey', 'anthropicKey', 'geminiKey'];
  let dbP = null;

  function open() {
    if (!dbP) {
      dbP = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(STORE);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => { dbP = null; reject(req.error); };
      });
    }
    return dbP;
  }

  function tx(mode, fn) {
    return open().then((db) => new Promise((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      const out = fn(t.objectStore(STORE));
      t.oncomplete = () => resolve(out);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    }));
  }

  // Keys saved by versions before 0.9.1 sit in chrome.storage.local: move them here once.
  let migrated = null;
  function migrate() {
    if (!migrated) {
      migrated = (async () => {
        const old = await chrome.storage.local.get(NAMES);
        const found = NAMES.filter((n) => typeof old[n] === 'string');
        if (!found.length) return;
        const have = await rawGet(found);
        const move = {};
        for (const n of found) if (!have[n] && old[n].trim()) move[n] = old[n].trim();
        if (Object.keys(move).length) await rawSet(move);
        await chrome.storage.local.remove(found);
      })().catch((e) => { migrated = null; throw e; });
    }
    return migrated;
  }

  function rawGet(names) {
    const out = {};
    return tx('readonly', (s) => {
      for (const n of names) { const r = s.get(n); r.onsuccess = () => { out[n] = typeof r.result === 'string' ? r.result : ''; }; }
      return out;
    });
  }
  function rawSet(obj) {
    return tx('readwrite', (s) => {
      for (const [k, v] of Object.entries(obj)) {
        if (!NAMES.includes(k)) continue;
        const val = String(v || '').trim();
        if (val) s.put(val, k); else s.delete(k);
      }
    });
  }

  root.ZZSecrets = {
    NAMES,
    async get(names = NAMES) { await migrate(); return rawGet(names); },
    async set(obj) { await migrate(); return rawSet(obj); },
  };
})(typeof self !== 'undefined' ? self : this);
