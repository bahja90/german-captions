# Security rules for Zweizeile

Every change to this extension follows these rules. Review new code against them before it merges.

## Trust boundaries

- **Web pages are hostile.** Anything that comes from a site (subtitle files, page titles, URLs,
  `window.postMessage`) is untrusted data. The main-world scripts (`inject.js`, `netflix-inject.js`,
  `universal-inject.js`) run inside the page and can be imitated by it.
- **Content scripts are semi-trusted.** They run in the site's process. A browser exploit on that site
  could send any message a content script can, and read anything a content script can.
- **Trusted:** the service worker, the offscreen document and the extension's own pages.

## Rules

1. **Secrets never go in `chrome.storage`.** API keys live in the extension's own IndexedDB through
   `src/secrets.js`. Content scripts can read `chrome.storage.local` and `sync`; they can't open the
   extension origin's IndexedDB. Never send a key to a content script or a page.
2. **The service worker checks every message.** Check the sender (`EXTENSION_ONLY`, `OFFSCREEN_ONLY`
   in `background.js`), check types, and cap list sizes and string lengths. Prompts for paid AI APIs are
   built in the service worker, never taken from a message. Model names must match `MODEL_RE`.
3. **No HTML from data.** Build DOM with `createElement` / `textContent`. No `innerHTML`,
   `insertAdjacentHTML`, `document.write`, `eval`, `new Function` or string timers.
4. **Links:** only `http:` and `https:` URLs from saved data become `href`s, always with
   `rel="noopener noreferrer"` and `target="_blank"`.
5. **CSV exports** prefix cells that start with `= + - @` (or a tab or carriage return) with `'`
   so spreadsheets don't run them as formulas.
6. **`postMessage`:** listeners check `ev.source` (and `ev.data.source`); senders pass
   `location.origin` as the target unless the receiver's origin can't be known.
7. **Extension pages** keep the strict CSP in `manifest.json` (`script-src 'self'`, no inline script,
   no remote code). No CDN scripts, ever: Chrome Web Store policy forbids remote code too.
8. **Permissions:** ask only for what a feature needs. `<all_urls>` exists for "any video site"
   support; don't add new powerful permissions without a reason written in the PR.
9. **Dependencies:** none today. If one is ever added, pin the version, commit the lockfile, and check
   it for known vulnerabilities before merging.

## Paid features (when they come)

A browser extension runs on the user's computer, so any check done only inside the extension can be
patched out. Subscriptions must be enforced on a server: the paid services (translation, AI, speech)
go through a backend that verifies the Stripe subscription on every request, with short-lived tokens
and per-account rate limits. Never ship a paid API key inside the extension.

## Reporting

Report a security problem privately to the repository owner rather than in a public issue.
