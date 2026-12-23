// Service worker: translation (DeepL), dictionary lookups (Wiktionary),
// saved words, and starting/stopping live speech-to-text.

// secrets.js: API keys in the extension's own IndexedDB (never readable by web pages or
// content scripts). captions.js: the fixed speaker-structure prompt, so pages can't swap it.
importScripts('secrets.js', 'captions.js');

const SYNC_DEFAULTS = { targetLang: 'en', enabled: true, showDe: true, showEn: true, pauseOnClick: true, fontSize: 22, translator: 'auto', smartSpeakers: true, llmModel: 'gemini-3.5-flash', wordColors: true, knownTop: 0 };

// Translation language: German captions are translated into English or Arabic.
const LANGS = {
  en: { name: 'English', deepl: 'EN-US', google: 'en' },
  ar: { name: 'Arabic', deepl: 'AR', google: 'ar' },
};
async function targetLang() {
  const { targetLang: t = 'en' } = await chrome.storage.sync.get('targetLang');
  return LANGS[t] ? t : 'en';
}
// Cache keys for English stay as they were, so existing caches keep working.
function langKey(key, lang) { return key && lang !== 'en' ? key + ':' + lang : key; }

async function getKeys() {
  const { deeplKey = '', deepgramKey = '' } = await ZZSecrets.get(['deeplKey', 'deepgramKey']);
  return { deeplKey: deeplKey.trim(), deepgramKey: deepgramKey.trim() };
}

// ---------- DeepL ----------
function deeplEndpoint(key) {
  return key.endsWith(':fx') ? 'https://api-free.deepl.com/v2/translate' : 'https://api.deepl.com/v2/translate';
}

async function deeplTranslate(texts, key, context, lang = 'en', source = 'DE') {
  const out = [];
  for (let i = 0; i < texts.length; i += 50) {
    const chunk = texts.slice(i, i + 50);
    const body = { text: chunk, source_lang: source, target_lang: LANGS[lang].deepl };
    if (context) body.context = context;
    const r = await fetch(deeplEndpoint(key), {
      method: 'POST',
      headers: { 'Authorization': 'DeepL-Auth-Key ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (r.status === 403) throw new Error('invalid API key');
    if (r.status === 456) throw new Error('monthly quota used up');
    if (r.status === 429) throw new Error('too many requests, try again shortly');
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    out.push(...j.translations.map((t) => t.text));
  }
  return out;
}

// Free fallback for single words when no DeepL key is set (unofficial endpoint, fine for personal use).
// Free Google Translate endpoint (no key). Google blocks a network for a while when it sees
// too many requests, so lines are sent in batches and we back off once blocked.
let googleBlockedUntil = 0;
const GOOGLE_BLOCKED = 'Google Translate is pausing free requests from your network for a while';

async function googlePost(text, lang = 'en', source = 'de') {
  if (Date.now() < googleBlockedUntil) throw new Error(GOOGLE_BLOCKED);
  const r = await fetch('https://translate.googleapis.com/translate_a/single?client=gtx&sl=' + source + '&tl=' + LANGS[lang].google + '&dt=t', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' },
    body: 'q=' + encodeURIComponent(text),
  });
  let j = null;
  if (r.ok) { try { j = await r.json(); } catch (_) { j = null; } }
  if (!j) {
    if (r.status === 429 || r.status === 403 || r.ok) { googleBlockedUntil = Date.now() + 10 * 60000; throw new Error(GOOGLE_BLOCKED); }
    throw new Error('Google Translate HTTP ' + r.status);
  }
  return (j[0] || []).map((p) => p[0]).join('');
}

async function googleTranslateWord(word, lang) { return googlePost(word, lang); }

// Translate many lines: join them with newlines, ~3500 characters per request.
async function googleMany(texts, lang = 'en', source = 'de') {
  const out = new Array(texts.length).fill('');
  const chunks = [];
  let cur = [];
  let len = 0;
  texts.forEach((t, i) => {
    const clean = String(t || '').replace(/\s*\n\s*/g, ' ').trim();
    if (cur.length && len + clean.length > 3500) { chunks.push(cur); cur = []; len = 0; }
    cur.push({ i, t: clean });
    len += clean.length + 1;
  });
  if (cur.length) chunks.push(cur);
  let failures = 0, lastErr = null;
  for (const ch of chunks) {
    try {
      const parts = (await googlePost(ch.map((x) => x.t).join('\n'), lang, source)).split('\n');
      if (parts.length === ch.length) ch.forEach((x, k) => { out[x.i] = parts[k].trim(); });
      else for (const x of ch) out[x.i] = x.t ? await googlePost(x.t, lang, source) : '';
    } catch (e) {
      failures++; lastErr = e;
      if (e.message === GOOGLE_BLOCKED) break;
    }
  }
  if (failures && out.every((t) => !t)) throw lastErr;
  return out;
}

// Chrome's built-in translator: free, no key, runs on this computer (Chrome 138+). It lives in
// the offscreen document because service workers can't use it. Each language pair is
// downloaded once after a click in src/setup.html; until then it answers 'not-set-up'.
async function builtinMany(texts, lang = 'en', source = 'de') {
  await ensureOffscreen();
  const r = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'bt-translate', texts, src: source, tgt: LANGS[lang].google });
  if (!r || !r.ok) throw new Error((r && r.error) || 'built-in translator did not answer');
  return r.t;
}

// Which pairs the current language needs: German → it, and English → it for dictionary meanings.
function builtinPairs(lang) { return lang === 'en' ? [['de', 'en']] : [['de', LANGS[lang].google], ['en', LANGS[lang].google]]; }

// { supported, ready }: ready = German → target language works without a click.
async function builtinStatus(lang) {
  try {
    await ensureOffscreen();
    const r = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'bt-status', pairs: builtinPairs(lang) });
    if (!r || !r.supported) return { supported: false, ready: false };
    const de = r.pairs['de>' + LANGS[lang].google];
    return { supported: de !== 'unavailable', ready: de === 'available' };
  } catch (_) { return { supported: false, ready: false }; }
}

// Subtitle translation with the free Gemini key: 80 lines per request, answered as a JSON list.
const LLM_LANG = { en: 'natural, idiomatic English', ar: 'natural Arabic (clear Modern Standard Arabic, as in professional Arabic subtitles)' };
function translatePrompt(lang, from = 'German') {
  const name = LANGS[lang].name;
  return 'You translate ' + from + ' film and TV subtitles into ' + LLM_LANG[lang] + ' subtitles. ' +
    'You get a JSON array of ' + from + ' lines in order. Use the neighbouring lines for context, but translate each line on its own. ' +
    'Reply with JSON only: {"t": [...]} with exactly one ' + name + ' string per input line, in the same order.';
}

async function llmTranslate(texts, lang = 'en', from = 'German') {
  const model = await pickModel('gemini-3.5-flash-lite');
  if (!model) throw new Error('no-key');
  const out = [];
  for (let i = 0; i < texts.length; i += 80) {
    const part = texts.slice(i, i + 80);
    const raw = await llmText({ system: translatePrompt(lang, from), user: JSON.stringify(part), model });
    const m = raw.match(/\{[\s\S]*\}/);
    const t = (JSON.parse(m ? m[0] : raw).t || []).map((x) => String(x || ''));
    if (t.length !== part.length) throw new Error('translation came back with the wrong number of lines');
    out.push(...t);
  }
  return out;
}

// Per-video translation cache so rewatching costs nothing.
async function cachedBatch(cacheKey, texts, key, lang) {
  if (cacheKey) {
    const hit = (await chrome.storage.local.get(cacheKey))[cacheKey];
    if (hit && hit.n === texts.length && hit.first === texts[0]) return hit.t;
  }
  const t = await deeplTranslate(texts, key, null, lang);
  if (cacheKey) {
    await chrome.storage.local.set({ [cacheKey]: { n: texts.length, first: texts[0], t, at: Date.now() } });
    pruneCache();
  }
  return t;
}

async function pruneCache() {
  const all = await chrome.storage.local.get(null);
  const entries = Object.entries(all).filter(([k]) => k.startsWith('v:') || k.startsWith('s:') || k.startsWith('gv:')).sort((a, b) => b[1].at - a[1].at);
  const drop = entries.slice(600).map(([k]) => k);
  if (drop.length) await chrome.storage.local.remove(drop);
}

// ---------- Claude (speaker structure) ----------
async function claudeText({ system, user, model }) {
  const { anthropicKey = '' } = await ZZSecrets.get(['anthropicKey']);
  const key = anthropicKey.trim();
  if (!key) throw new Error('no-key');
  const body = { model, max_tokens: 4096, temperature: 0, system, messages: [{ role: 'user', content: user }] };
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify(body),
    });
    if (r.ok) {
      const j = await r.json();
      return (j.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
    }
    let detail = '';
    try { detail = (await r.json()).error.message || ''; } catch (_) { /* ignore */ }
    // Some models don't accept a temperature setting: retry once without it.
    if (r.status === 400 && attempt === 0 && /temperature/i.test(detail)) { delete body.temperature; continue; }
    if (r.status === 401) throw new Error('invalid Anthropic API key');
    if (r.status === 403) throw new Error('Anthropic key not allowed to use this model');
    if (r.status === 404) throw new Error('model not found: ' + model);
    if (r.status === 429) throw new Error('rate limit or no credit left on the Anthropic account');
    throw new Error('Anthropic error ' + r.status + (detail ? ': ' + detail : ''));
  }
  throw new Error('Anthropic request failed');
}

// Google AI Studio keys are free (no card). Free-tier models are rate limited, so a 429
// is reported as 'rate-limited' and the caller waits and tries again.
async function geminiText({ system, user, model }) {
  const { geminiKey = '' } = await ZZSecrets.get(['geminiKey']);
  const key = geminiKey.trim();
  if (!key) throw new Error('no-key');
  // Google's free models sometimes answer "high demand" (503). Try the chosen model, then the
  // other free ones, before telling the caller to wait.
  // Gemini 2.5 models only work for keys that used them before, so new keys need the 3.x names.
  if (/^gemini-2\./.test(model)) model = 'gemini-3.5-flash-lite';
  const models = [model, 'gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'].filter((m, i, a) => a.indexOf(m) === i);
  let lastBusy = false;
  for (const m of models) {
    // A model that hangs (it happens on busy free tiers) must not freeze the explainer: give each
    // try 12 seconds, then move on to the next free model.
    let r;
    try {
      r = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(m) + ':generateContent', {
      signal: AbortSignal.timeout(12000),
      method: 'POST',
      headers: { 'x-goog-api-key': key, 'content-type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: user }] }],
        generationConfig: { temperature: 0, maxOutputTokens: 8192, responseMimeType: 'application/json' },
      }),
      });
    } catch (e) { lastBusy = true; continue; }
    if (r.ok) {
      const j = await r.json();
      const text = ((j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [])
        .map((p) => p.text || '').join('');
      if (text) return text;
      lastBusy = true;
      continue;
    }
    let detail = '';
    try { detail = (await r.json()).error.message || ''; } catch (_) { /* ignore */ }
    if (r.status === 429 || r.status === 500 || r.status === 503 || r.status === 504) { lastBusy = true; continue; }
    if (r.status === 400 && /api key/i.test(detail)) throw new Error('invalid Google API key');
    if (r.status === 403) throw new Error('Google key not allowed (' + detail.slice(0, 80) + ')');
    if (r.status === 404) { if (m === models[models.length - 1] && !lastBusy) throw new Error('model not found: ' + m); continue; }
    throw new Error('Google error ' + r.status + (detail ? ': ' + detail.slice(0, 120) : ''));
  }
  throw new Error('rate-limited');
}

async function llmText(args) {
  return args.model.startsWith('gemini') ? geminiText(args) : claudeText(args);
}

// Use whichever provider has a key if the chosen one has none. Returns null when no key at all.
async function pickModel(model) {
  const { anthropicKey = '', geminiKey = '' } = await ZZSecrets.get(['anthropicKey', 'geminiKey']);
  if (model.startsWith('claude') && !anthropicKey.trim()) return geminiKey.trim() ? 'gemini-3.5-flash' : null;
  if (model.startsWith('gemini') && !geminiKey.trim()) return anthropicKey.trim() ? 'claude-haiku-5-5' : null;
  return model;
}

function hashText(t) {
  let h = 5381;
  for (let i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36) + t.length;
}

const EXPLAIN_PROMPT_EN = `You are a friendly German teacher helping an English speaker who is learning German by watching videos.
Explain the German sentence you are given. Reply with JSON only, in this exact shape:
{"translation":"natural English translation",
 "literal":"word-for-word English, only if it differs a lot from the natural one, else empty",
 "phrases":[{"de":"idiom, slang or fixed expression as it appears","en":"meaning","note":"short usage note (register, when people say it)"}],
 "grammar":[{"point":"short name, e.g. Perfekt with sein","note":"one or two plain sentences on how it works in this sentence"}],
 "words":[{"de":"tricky word","en":"meaning in this sentence"}]}
Rules: keep every note short and concrete. At most 3 phrases, 3 grammar points and 4 words. Use empty arrays when nothing fits.
Speech-recognition captions may lack punctuation or contain small errors; explain the most likely intended sentence and do not comment on the errors.`;

// Same shape for Arabic speakers: German stays German, everything explained is in Arabic.
const EXPLAIN_PROMPT_AR = `You are a friendly German teacher helping an Arabic speaker who is learning German by watching videos.
Explain the German sentence you are given. Write every explanation in clear Modern Standard Arabic; keep German words and phrases in German.
Reply with JSON only, in this exact shape:
{"translation":"natural Arabic translation",
 "literal":"word-for-word Arabic, only if it differs a lot from the natural one, else empty",
 "phrases":[{"de":"idiom, slang or fixed expression as it appears","en":"its meaning in Arabic","note":"short usage note in Arabic (register, when people say it)"}],
 "grammar":[{"point":"short name in Arabic, with the German term in brackets, e.g. الماضي التام (Perfekt mit sein)","note":"one or two plain sentences in Arabic on how it works in this sentence"}],
 "words":[{"de":"tricky word","en":"its meaning in Arabic in this sentence"}]}
Rules: keep every note short and concrete. At most 3 phrases, 3 grammar points and 4 words. Use empty arrays when nothing fits.
Speech-recognition captions may lack punctuation or contain small errors; explain the most likely intended sentence and do not comment on the errors.`;

async function cachedClaude(cacheKey, args) {
  const key = 's:' + cacheKey + ':' + args.model;
  const hit = (await chrome.storage.local.get(key))[key];
  if (hit && hit.text) return hit.text;
  const text = await llmText(args);
  await chrome.storage.local.set({ [key]: { text, at: Date.now() } });
  pruneCache();
  return text;
}

// ---------- Wiktionary ----------
const FORM_OF = /\b(form|inflection|participle|preterite|plural|singular|genitive|dative|accusative|nominative|comparative|superlative|imperative|subjunctive|diminutive) of\b/i;

// Wiktionary definitions can carry inline <style> blocks (template CSS): drop those with their text.
function stripHtml(html) {
  return String(html || '').replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, '').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
}

async function wiktionaryRaw(title) {
  const r = await fetch('https://en.wiktionary.org/api/rest_v1/page/definition/' + encodeURIComponent(title));
  if (!r.ok) return null;
  const j = await r.json();
  return j.de && j.de.length ? j.de : null;
}

function toEntries(sections, lemma) {
  return sections.map((s) => ({
    partOfSpeech: s.partOfSpeech,
    lemma,
    definitions: (s.definitions || []).map((d) => stripHtml(d.definition)).filter(Boolean).slice(0, 4),
    raw: s.definitions || [],
  })).filter((e) => e.definitions.length);
}

// "past participle of erwarten": the base word sits in a form-of-definition-link span.
// Skip namespaced links such as Appendix:Glossary.
function lemmaFromDefinition(html) {
  const block = html.match(/form-of-definition-link[\s\S]*?href="(?:[^"]*\/wiki\/|\.\/)([^"#?]+)/);
  if (block && !block[1].includes(':')) return decodeURIComponent(block[1]).replace(/_/g, ' ');
  for (const m of html.matchAll(/href="(?:[^"]*\/wiki\/|\.\/)([^"#?]+)/g)) {
    if (!m[1].includes(':')) return decodeURIComponent(m[1]).replace(/_/g, ' ');
  }
  return null;
}

async function wiktionaryLookup(word) {
  const variants = [word];
  const lower = word.toLowerCase();
  const cap = lower.charAt(0).toUpperCase() + lower.slice(1);
  if (lower !== word) variants.push(lower);
  if (cap !== word) variants.push(cap);
  for (const v of variants) {
    const sections = await wiktionaryRaw(v).catch(() => null);
    if (!sections) continue;
    let entries = toEntries(sections, v);
    // If this is only an inflected form ("ging" = preterite of "gehen"), add the base word's meaning.
    const lemmas = new Set();
    for (const e of entries) {
      for (const d of e.raw) {
        if (!FORM_OF.test(stripHtml(d.definition))) continue;
        const lemma = lemmaFromDefinition(String(d.definition));
        if (lemma) lemmas.add(lemma);
      }
    }
    for (const lemma of [...lemmas].slice(0, 2)) {
      if (lemma === v) continue;
      const ls = await wiktionaryRaw(lemma).catch(() => null);
      if (ls) entries = entries.concat(toEntries(ls, lemma));
    }
    return entries.slice(0, 5).map(({ raw, ...e }) => e);
  }
  return [];
}

const ARTICLE = { m: 'der', f: 'die', n: 'das' };

function plainText(html) {
  return String(html).replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, '').replace(/<[^>]+>/g, '').replace(/&#160;|&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/\s+/g, ' ').trim();
}

// "Haus n (strong, genitive Hauses, plural Häuser, diminutive …)" -> "das Haus · gen. Hauses · pl. Häuser"
async function grammarLine(word) {
  try {
    const url = 'https://en.wiktionary.org/w/api.php?action=parse&page=' + encodeURIComponent(word) +
      '&prop=text&format=json&formatversion=2&disabletoc=1&disableeditsection=1';
    const r = await fetch(url);
    if (!r.ok) return '';
    const html = (await r.json()).parse.text;
    const a = html.search(/id="German"/);
    if (a < 0) return '';
    const m = html.slice(a).match(/class="headword-line"[\s\S]*?<\/p>/);
    if (!m) return '';
    let t = plainText(m[0].replace(/^class="headword-line">/, ''));
    t = t.replace(/, diminutive.*?(\)|$)/, ')').replace(/\(strong, /, '(').replace(/\(strong\)/, '').replace(/\(weak, /, '(weak, ');
    const g = t.match(/^(\S+)\s+([mfn])(?:-p)?\b\s*(?:\((.*)\))?/);
    if (g) {
      const detail = (g[3] || '').replace(/genitive/g, 'gen.').replace(/plural/g, 'pl.').replace(/,\s*/g, ' · ');
      return (ARTICLE[g[2]] + ' ' + g[1] + (detail ? ' · ' + detail : '')).slice(0, 140);
    }
    // An inflected form's page ("strong nominative masculine singular of stolz") has no useful
    // grammar line of its own: show nothing rather than the inflection label.
    if (/\b(nominative|accusative|dative|genitive|strong|weak|mixed)\b[^()]*\b(masculine|feminine|neuter|singular|plural)\b/i.test(t) && !/\(/.test(t.split(' ')[1] || '(')) return '';
    const v = t.match(/^(\S+)\s*\((.*)\)/); // verbs and adjectives
    if (v) return (v[1] + ' · ' + v[2].replace(/third-person singular present/g, 'er/sie/es').replace(/past tense/g, 'Prät.').replace(/past participle/g, 'Part. II')
      .replace(/auxiliary/g, 'Hilfsverb').replace(/comparative/g, 'Komp.').replace(/superlative/g, 'Sup.').replace(/,\s*/g, ' · ')).slice(0, 160);
    return '';
  } catch (_) { return ''; }
}

const quickCache = new Map();
async function lookup(word, sentence, quick) {
  const { deeplKey } = await getKeys();
  const lang = await targetLang();
  const translationP = (async () => {
    if (deeplKey) {
      try { return { text: (await deeplTranslate([word], deeplKey, sentence, lang))[0], source: 'DeepL' }; } catch (_) { /* fall through */ }
    }
    try { return { text: (await builtinMany([word], lang))[0], source: 'Chrome' }; } catch (_) { /* fall through */ }
    try { return { text: await googleTranslateWord(word, lang), source: 'Google' }; } catch (_) { /* fall through */ }
    // Google blocked: the free Google AI key can still translate one word.
    try { return { text: (await llmTranslate([word], lang))[0], source: 'Google AI' }; } catch (_) { return null; }
  })();
  // Hover card: only the meaning, as fast as possible (cached per word and language).
  if (quick) {
    const k = lang + '|' + word.toLowerCase();
    if (!quickCache.has(k)) { const tr = await translationP; if (tr && tr.text) quickCache.set(k, tr.text); return { translation: tr && tr.text, lang }; }
    return { translation: quickCache.get(k), lang };
  }
  const [tr, entries] = await Promise.all([translationP, wiktionaryLookup(word).catch(() => [])]);
  const base = entries.map((e) => e.lemma).find((l) => l && l.toLowerCase() !== word.toLowerCase()) || (entries[0] && entries[0].lemma) || word;
  const [grammar] = await Promise.all([grammarLine(base), lang !== 'en' ? translateDefinitions(entries, lang) : null]);
  return { translation: tr && tr.text, translationSource: tr && tr.source, entries, grammar, lang };
}

// The dictionary (Wiktionary) is in English. For other languages, translate the meanings and
// keep the English original next to each one (shown on hover) in case the translation is off.
const defCache = new Map();
async function translateDefinitions(entries, lang) {
  const all = entries.flatMap((e) => e.definitions);
  const todo = [...new Set(all.filter((d) => !defCache.has(lang + '|' + d)))];
  if (todo.length) {
    const { deeplKey } = await getKeys();
    let t = null;
    if (deeplKey) { try { t = await deeplTranslate(todo, deeplKey, null, lang, 'EN'); } catch (_) { t = null; } }
    if (!t) { try { t = await builtinMany(todo, lang, 'en'); } catch (_) { t = null; } }
    if (!t) { try { t = await googleMany(todo, lang, 'en'); } catch (_) { t = null; } }
    if (!t || !t.every(Boolean)) { try { t = await llmTranslate(todo, lang, 'English dictionary'); } catch (_) { /* keep English */ } }
    if (t) todo.forEach((d, i) => { if (t[i]) defCache.set(lang + '|' + d, t[i]); });
    if (defCache.size > 3000) defCache.clear();
  }
  for (const e of entries) {
    e.original = e.definitions;
    e.definitions = e.definitions.map((d) => defCache.get(lang + '|' + d) || d);
  }
}

// ---------- Live speech-to-text ----------
let liveTabId = null;

let offscreenP = null;
async function ensureOffscreen() {
  const existing = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (existing.length) return;
  // Several translation requests can arrive at once: create the document only once.
  if (!offscreenP) {
    offscreenP = chrome.offscreen.createDocument({
      url: 'src/offscreen.html',
      reasons: ['USER_MEDIA'],
      justification: 'Capture tab audio to transcribe German speech into captions, and translate captions with Chrome\'s built-in translator',
    }).finally(() => { offscreenP = null; });
  }
  await offscreenP;
}

async function startLive(tabId, streamId) {
  const { deepgramKey } = await getKeys();
  if (!deepgramKey) return { ok: false, error: 'Add a Deepgram API key in Settings first.' };
  if (liveTabId !== null) await stopLive();
  await ensureOffscreen();
  liveTabId = tabId;
  await chrome.storage.session.set({ liveTabId });
  chrome.tabs.sendMessage(tabId, { type: 'live', on: true }).catch(() => {});
  chrome.runtime.sendMessage({ target: 'offscreen', type: 'start', streamId, key: deepgramKey }).catch(() => {});
  return { ok: true };
}

async function stopLive() {
  const tabId = liveTabId;
  liveTabId = null;
  await chrome.storage.session.set({ liveTabId: null });
  chrome.runtime.sendMessage({ target: 'offscreen', type: 'stop' }).catch(() => {});
  if (tabId !== null) chrome.tabs.sendMessage(tabId, { type: 'live', on: false }).catch(() => {});
  return { ok: true };
}

// Keyboard shortcut (Alt+Shift+L): start or stop Live listen on the current tab. A shortcut
// counts as the user invoking the extension, so tab capture is allowed without the menu.
chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command !== 'toggle-live' || !tab || tab.id == null) return;
  if (liveTabId === null) liveTabId = (await chrome.storage.session.get('liveTabId')).liveTabId ?? null;
  if (liveTabId === tab.id) { await stopLive(); return; }
  try {
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    const r = await startLive(tab.id, streamId);
    if (!r.ok) chrome.tabs.sendMessage(tab.id, { type: 'live-error', message: r.error }).catch(() => {});
  } catch (e) {
    chrome.tabs.sendMessage(tab.id, { type: 'live-error', message: 'Could not capture this tab: ' + (e && e.message || e) }).catch(() => {});
  }
});

// ---------- Developer auto-reload ----------
// Only for an unpacked install (the one Claude updates on Mohamed's Mac): when dev-stamp.txt
// changes on disk, reload the extension, then reload open YouTube and Netflix video tabs so they
// run the new version. Store installs never do this.
let devBusy = false;
async function devCheck() {
  if (devBusy) return;
  devBusy = true;
  try {
    const self = await chrome.management.getSelf();
    if (self.installType !== 'development') return;
    const r = await fetch(chrome.runtime.getURL('dev-stamp.txt'), { cache: 'no-store' });
    if (!r.ok) return;
    const stamp = (await r.text()).trim();
    const { devStamp } = await chrome.storage.session.get('devStamp');
    if (!devStamp) { await chrome.storage.session.set({ devStamp: stamp }); return; }
    if (devStamp !== stamp) {
      await chrome.storage.local.set({ devReloadTabs: true });
      chrome.runtime.reload();
    }
  } catch (_) { /* file missing or not readable: nothing to do */ } finally { devBusy = false; }
}
chrome.runtime.onInstalled.addListener(async () => {
  const { devReloadTabs } = await chrome.storage.local.get('devReloadTabs');
  if (!devReloadTabs) return;
  await chrome.storage.local.remove('devReloadTabs');
  const tabs = await chrome.tabs.query({ url: ['https://www.youtube.com/watch*', 'https://www.netflix.com/watch/*'] });
  for (const t of tabs) chrome.tabs.reload(t.id).catch(() => {});
  // Video tabs on other sites where the overlay was loaded.
  const { devTabs = [] } = await chrome.storage.local.get('devTabs');
  await chrome.storage.local.remove('devTabs');
  for (const d of devTabs) {
    // Only if the tab still shows the same site.
    chrome.tabs.get(d.id).then((t) => { if (t && t.url && new URL(t.url).host === d.host) chrome.tabs.reload(d.id); }).catch(() => {});
  }
});
chrome.alarms && chrome.alarms.create('dev-check', { periodInMinutes: 0.5 });
chrome.alarms && chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'dev-check') devCheck(); });

// ---------- Message router ----------
// Content scripts run inside web pages, so a page that breaks out of its sandbox could send
// anything a content script can. Treat their messages as untrusted: only extension pages may
// start or stop audio capture or broadcast to tabs, only the offscreen document may report
// speech results, and every size and model name is checked before it reaches a paid API.
const EXT_ORIGIN = chrome.runtime.getURL('');
const OFFSCREEN_URL = chrome.runtime.getURL('src/offscreen.html');
const EXTENSION_ONLY = new Set(['live-start', 'live-stop', 'live-state', 'bt-ready', 'bt-status']);
const OFFSCREEN_ONLY = new Set(['asr-result', 'asr-error']);
const MODEL_RE = /^(gemini|claude)-[a-z0-9.-]{1,40}$/;
const str = (v, max) => String(v == null ? '' : v).slice(0, max);
function strList(v, maxItems, maxLen) {
  if (!Array.isArray(v) || v.length > maxItems) return null;
  return v.map((x) => str(x, maxLen));
}
// Links saved with words and lines: web addresses only (never javascript: or data:).
function safeUrl(u) {
  try { const x = new URL(String(u || '')); return x.protocol === 'https:' || x.protocol === 'http:' ? x.href.slice(0, 2000) : ''; } catch (_) { return ''; }
}
function fromExtensionPage(sender) { return sender.id === chrome.runtime.id && typeof sender.url === 'string' && sender.url.startsWith(EXT_ORIGIN); }

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (!msg || typeof msg !== 'object' || msg.target === 'offscreen') return false;
  if (sender.id !== chrome.runtime.id) return false;
  if (EXTENSION_ONLY.has(msg.type) && !fromExtensionPage(sender)) return false;
  if (OFFSCREEN_ONLY.has(msg.type) && sender.url !== OFFSCREEN_URL) return false;
  (async () => {
    switch (msg.type) {
      case 'generic-inject': {
        // src/boot.js saw a real video on a site without its own script: load the overlay in that frame.
        if (!sender.tab || sender.tab.id == null) return false;
        const target = { tabId: sender.tab.id, frameIds: [sender.frameId || 0] };
        try {
          await chrome.scripting.insertCSS({ target, files: ['src/overlay.css', 'src/generic.css'] });
          await chrome.scripting.executeScript({ target, files: ['src/captions.js', 'src/freq-de.js', 'src/content.js'] });
          const { devTabs = [] } = await chrome.storage.local.get('devTabs');
          let host = '';
          try { host = new URL(sender.tab.url).host; } catch (_) { /* ignore */ }
          const list = devTabs.filter((d) => d.id !== sender.tab.id).concat({ id: sender.tab.id, host }).slice(-20);
          await chrome.storage.local.set({ devTabs: list });
          return true;
        } catch (e) { return false; }
      }
      case 'dev-check':
        devCheck();
        return (await chrome.storage.session.get('devStamp')).devStamp || null;
      case 'translate-batch': {
        msg.texts = strList(msg.texts, 5000, 1000);
        if (!msg.texts) return { ok: false, error: 'bad request' };
        msg.cacheKey = msg.cacheKey ? str(msg.cacheKey, 300) : '';
        const { deeplKey } = await getKeys();
        const lang = await targetLang();
        // Interim (still changing) text uses the free translator so it doesn't burn DeepL quota.
        if (msg.free) {
          try { return { ok: true, source: 'chrome', lang, translations: await builtinMany(msg.texts, lang) }; } catch (_) { /* next */ }
          try { return { ok: true, source: 'google', lang, translations: await googleMany(msg.texts, lang) }; }
          catch (e) { return { ok: false, error: e.message }; }
        }
        if (!deeplKey) {
          if (!msg.allowFallback) return { ok: false, error: 'no-key' };
          const cacheKey = langKey(msg.cacheKey && 'g' + msg.cacheKey, lang);
          let stale = null;
          if (cacheKey) {
            const hit = (await chrome.storage.local.get(cacheKey))[cacheKey];
            if (hit && hit.n === msg.texts.length && hit.first === msg.texts[0]) {
              // Chrome's translations are kept; older Google ones are only a fallback, so a
              // video translated before the free translator was set up gets upgraded.
              if (hit.src === 'chrome') return { ok: true, source: 'chrome', lang, translations: hit.t };
              stale = hit;
            }
          }
          let t = null, source = 'chrome', err = null, setup = false;
          // 1. Chrome's own translator (free, on this computer). 2. Free Google Translate. 3. Google AI key.
          try { t = await builtinMany(msg.texts, lang); } catch (e) { setup = e.message === 'not-set-up'; }
          if (!t && stale) return { ok: true, source: stale.src || 'google', lang, translations: stale.t, setup };
          if (!t) { source = 'google'; try { t = await googleMany(msg.texts, lang); } catch (e) { err = e; } }
          // Google blocked or failed: use the free Google AI (Gemini) key if there is one.
          if (!t) {
            try { t = await llmTranslate(msg.texts, lang); source = 'gemini'; } catch (e) { if (e.message !== 'no-key') err = new Error(err.message + '; Google AI: ' + e.message); }
          }
          if (!t) return { ok: false, error: err.message, setup };
          if (cacheKey && t.every(Boolean)) { await chrome.storage.local.set({ [cacheKey]: { n: msg.texts.length, first: msg.texts[0], t, src: source, at: Date.now() } }); }
          return { ok: true, source, lang, translations: t, setup };
        }
        try { return { ok: true, source: 'deepl', lang, translations: await cachedBatch(langKey(msg.cacheKey, lang), msg.texts, deeplKey, lang) }; }
        catch (e) { return { ok: false, error: e.message }; }
      }
      case 'llm-turns': {
        // Use whichever provider has a key if the chosen one has none.
        const { anthropicKey = '', geminiKey = '' } = await ZZSecrets.get(['anthropicKey', 'geminiKey']);
        // The prompt is fixed here, not taken from the page; only the caption text comes from it.
        let model = MODEL_RE.test(msg.model || '') ? msg.model : 'gemini-3.5-flash';
        const user = str(msg.user, 20000);
        if (!user) return { ok: false, error: 'empty' };
        if (model.startsWith('claude') && !anthropicKey.trim() && geminiKey.trim()) model = 'gemini-3.5-flash';
        else if (model.startsWith('gemini') && !geminiKey.trim() && anthropicKey.trim()) model = 'claude-haiku-5-5';
        try { return { ok: true, text: await cachedClaude(str(msg.cacheKey, 300) + ':' + hashText(user), { system: DualCaptions.SYSTEM_PROMPT, user, model }) }; }
        catch (e) { return { ok: false, error: e.message }; }
      }
      case 'explain': {
        const model = await pickModel(MODEL_RE.test(msg.model || '') ? msg.model : 'gemini-3.5-flash');
        if (!model) return { ok: false, error: 'no-key' };
        const sentence = String(msg.sentence || '').trim().slice(0, 600);
        if (!sentence) return { ok: false, error: 'empty' };
        const lang = await targetLang();
        const user = 'Sentence: ' + sentence + (msg.context ? '\nSurrounding lines (for context only): ' + String(msg.context).slice(0, 600) : '');
        try {
          const text = await cachedClaude(langKey('x:' + hashText(sentence), lang), { system: lang === 'ar' ? EXPLAIN_PROMPT_AR : EXPLAIN_PROMPT_EN, user, model });
          const m = text.match(/\{[\s\S]*\}/);
          return { ok: true, data: JSON.parse(m ? m[0] : text) };
        } catch (e) { return { ok: false, error: e.message }; }
      }
      case 'bt-status':
        return { ...(await builtinStatus(msg.lang || await targetLang())), deepl: !!(await getKeys()).deeplKey };
      case 'bt-ready': {
        // setup.html finished downloading a language: retranslate what's on screen in every tab.
        const tabs = await chrome.tabs.query({});
        for (const t of tabs) chrome.tabs.sendMessage(t.id, { type: 'bt-ready' }).catch(() => {});
        return { ok: true };
      }
      case 'has-deepl':
        return { yes: !!(await getKeys()).deeplKey };
      case 'open-setup':
        // On-video setup button when the frame can't show: Settings has the same one-click setup.
        chrome.tabs.create({ url: chrome.runtime.getURL('src/options.html#translation') });
        return { ok: true };
      case 'open-options':
        // Sent when a feature needs a key: open Settings with the keys section unfolded.
        chrome.tabs.create({ url: chrome.runtime.getURL('src/options.html#keys') });
        return { ok: true };
      case 'quick-words': {
        // Meanings of every word in a caption line at once, so hovering a word is instant.
        const lang = await targetLang();
        const { deeplKey } = await getKeys();
        msg.words = strList(msg.words, 200, 80);
        if (!msg.words) return { ok: false, error: 'bad request' };
        msg.sentence = str(msg.sentence, 1000);
        if (quickCache.size > 5000) quickCache.clear();
        const words = [...new Set(msg.words)].filter((w) => !quickCache.has(lang + '|' + w.toLowerCase()));
        let err = null;
        if (words.length) {
          let out = null;
          if (deeplKey) { try { out = await deeplTranslate(words, deeplKey, msg.sentence, lang); } catch (_) { /* next */ } }
          if (!out) { try { out = await builtinMany(words, lang); } catch (_) { /* next */ } }
          if (!out) { try { out = await googleMany(words, lang); } catch (e) { err = e.message; } }
          if (!out || out.every((t) => !t)) { try { out = await llmTranslate(words, lang); } catch (e) { err = e.message; } }
          if (out) words.forEach((w, i) => { if (out[i]) quickCache.set(lang + '|' + w.toLowerCase(), out[i]); });
        }
        const map = {};
        for (const w of msg.words) { const t = quickCache.get(lang + '|' + w.toLowerCase()); if (t) map[w.toLowerCase()] = t; }
        return { ok: true, lang, map, error: err };
      }
      case 'lookup': {
        const word = str(msg.word, 80).trim();
        if (!word) return { translation: '', entries: [] };
        return lookup(word, str(msg.sentence, 1000), !!msg.quick);
      }
      case 'save-word': {
        const e = msg.entry || {};
        const entry = { word: str(e.word, 80).trim(), translation: str(e.translation, 500), sentence: str(e.sentence, 1000),
          videoId: str(e.videoId, 300), url: safeUrl(e.url), t: Number(e.t) || 0, at: Number(e.at) || Date.now() };
        if (!entry.word) return { ok: false };
        const { savedWords = [] } = await chrome.storage.local.get('savedWords');
        if (!savedWords.some((w) => w.word === entry.word)) savedWords.unshift(entry);
        await chrome.storage.local.set({ savedWords: savedWords.slice(0, 2000) });
        return { ok: true };
      }
      case 'live-start':
        if (!Number.isInteger(msg.tabId) || typeof msg.streamId !== 'string') return { ok: false, error: 'bad request' };
        return startLive(msg.tabId, msg.streamId);
      case 'live-stop':
        return stopLive();
      case 'live-state': {
        if (liveTabId === null) liveTabId = (await chrome.storage.session.get('liveTabId')).liveTabId ?? null;
        return { liveTabId };
      }
      // From the offscreen document:
      case 'asr-result': {
        if (liveTabId === null) liveTabId = (await chrome.storage.session.get('liveTabId')).liveTabId ?? null;
        if (liveTabId !== null) chrome.tabs.sendMessage(liveTabId, { type: 'asr', transcript: msg.transcript, isFinal: msg.isFinal, words: msg.words, confidence: msg.confidence }).catch(() => {});
        return null;
      }
      case 'asr-error': {
        const tabId = liveTabId ?? (await chrome.storage.session.get('liveTabId')).liveTabId;
        liveTabId = null;
        await chrome.storage.session.set({ liveTabId: null });
        if (tabId != null) chrome.tabs.sendMessage(tabId, { type: 'live-error', message: msg.message }).catch(() => {});
        return null;
      }
      default:
        return null;
    }
  })().then(reply, (e) => reply({ ok: false, error: String(e && e.message || e) }));
  return true;
});

chrome.tabs.onRemoved.addListener((tabId) => { if (tabId === liveTabId) stopLive(); });

chrome.runtime.onInstalled.addListener(async (details) => {
  const cur = await chrome.storage.sync.get(null);
  await chrome.storage.sync.set({ ...SYNC_DEFAULTS, ...cur });
  if (details.reason === 'install') chrome.runtime.openOptionsPage();
});
