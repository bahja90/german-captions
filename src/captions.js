// Pure caption helpers: turn YouTube json3 caption data into timed cues.
// No browser APIs here, so the same file runs in tests under Node.
(function (root) {
  const SENTENCE_END = /[.!?…]["»”']?$/;

  function cleanText(s) {
    return String(s || '').replace(/​/g, '').replace(/\s+/g, ' ').trim();
  }

  // Hand-made tracks: every event with text is already one caption line.
  function manualCues(json) {
    const cues = [];
    for (const e of (json && json.events) || []) {
      if (!e.segs) continue;
      const text = cleanText(e.segs.map((s) => s.utf8).join(''));
      if (!text) continue;
      const start = (e.tStartMs || 0) / 1000;
      const end = start + (e.dDurationMs || 2000) / 1000;
      cues.push({ start, end, text });
    }
    cues.sort((a, b) => a.start - b.start);
    // Keep cues from overlapping so only one shows at a time.
    for (let i = 0; i < cues.length - 1; i++) {
      if (cues[i].end > cues[i + 1].start) cues[i].end = Math.max(cues[i].start + 0.3, cues[i + 1].start);
    }
    return cues;
  }

  // Auto-generated tracks come as a rolling stream of single words.
  function asrWords(json) {
    const words = [];
    for (const e of (json && json.events) || []) {
      if (!e.segs) continue;
      for (const s of e.segs) {
        const parts = cleanText(s.utf8).split(' ').filter(Boolean);
        const t = ((e.tStartMs || 0) + (s.tOffsetMs || 0)) / 1000;
        for (const p of parts) words.push({ text: p, start: t });
      }
    }
    words.sort((a, b) => a.start - b.start);
    return words;
  }

  // Group a word stream into readable lines: break on sentence ends, on pauses,
  // or when a line gets too long.
  function groupWords(words, opts) {
    const o = Object.assign({ pause: 0.8, maxWords: 14, minWords: 3, hang: 1.5 }, opts || {});
    const cues = [];
    let cur = [];
    const flush = () => { if (cur.length) cues.push(cur); cur = []; };
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      const prev = cur[cur.length - 1];
      if (prev && w.start - prev.start > o.pause && cur.length >= o.minWords) flush();
      else if (prev && w.start - prev.start > o.pause * 3) flush();
      cur.push(w);
      if (SENTENCE_END.test(w.text) || cur.length >= o.maxWords) flush();
    }
    flush();
    return cues.map((ws, i) => {
      const next = cues[i + 1];
      const last = ws[ws.length - 1].start;
      const end = next ? Math.min(next[0].start, last + o.hang) : last + o.hang;
      return { start: ws[0].start, end: Math.max(end, last + 0.4), text: ws.map((w) => w.text).join(' ') };
    });
  }

  // Auto-captions: YouTube already breaks the speech into short lines (one json3
  // event each, usually at a pause or speaker change). Use those lines as cues
  // instead of re-grouping the word stream, which glued different speakers together
  // and showed words before they were spoken. A long gap inside a line also splits it.
  function asrCues(json, opts) {
    const o = Object.assign({ gap: 0.7, maxWords: 14, hang: 1.2, lead: 0.1 }, opts || {});
    const lines = [];
    for (const e of (json && json.events) || []) {
      if (!e.segs || e.aAppend) continue;
      const words = [];
      for (const s of e.segs) {
        const t = ((e.tStartMs || 0) + (s.tOffsetMs || 0)) / 1000;
        for (const w of cleanText(s.utf8).split(' ').filter(Boolean)) words.push({ text: w, start: t });
      }
      if (!words.length) continue;
      let cur = [];
      const flush = () => { if (cur.length) lines.push(cur); cur = []; };
      for (const w of words) {
        const prev = cur[cur.length - 1];
        if (prev && (w.start - prev.start > o.gap || cur.length >= o.maxWords)) flush();
        cur.push(w);
      }
      flush();
    }
    lines.sort((a, b) => a[0].start - b[0].start);
    return lines.map((ws, i) => {
      const next = lines[i + 1];
      const start = Math.max(0, ws[0].start - o.lead);
      let end = ws[ws.length - 1].start + o.hang;
      if (next) end = Math.min(end, next[0].start - o.lead);
      return { start, end: Math.max(end, start + 0.4), text: ws.map((w) => w.text).join(' ') };
    });
  }

  // ---------- Speaker structure (AI step) ----------
  // YouTube's auto-captions have no punctuation and no speaker information, and a speaker
  // change often happens in the middle of a caption line with no pause at all. The only
  // way to find turns is to read the meaning (questions/answers, replies), so a language
  // model restructures the text and this code puts the result back on the video's timeline.

  // Every spoken word with its time, plus line numbers for the prompt.
  function asrLineList(json) {
    const lines = [];
    for (const e of (json && json.events) || []) {
      if (!e.segs || e.aAppend) continue;
      const words = [];
      for (const sg of e.segs) {
        const t = ((e.tStartMs || 0) + (sg.tOffsetMs || 0)) / 1000;
        for (const w of cleanText(sg.utf8).split(' ').filter(Boolean)) words.push({ text: w, start: t });
      }
      if (words.length) lines.push(words);
    }
    lines.sort((a, b) => a[0].start - b[0].start);
    return lines;
  }

  const SYSTEM_PROMPT = [
    'You restructure auto-generated German captions of a video (a film or series scene, interview, podcast or similar).',
    'The captions have no punctuation, are cut into arbitrary lines, and several people may speak.',
    '',
    'Rewrite the transcript as a list of speaker turns:',
    '- Keep every spoken word, in the original order. Only add punctuation and capitalization, and fix an obvious single-word recognition error (for example "Kameleon" to "Chamäleon"). Never add, remove, translate or summarize words.',
    '- Start a new turn whenever the speaker changes. Decide from the meaning: a question followed by its answer, a reply, a greeting, who is being addressed, an exclamation or short interjection ("Ja.", "Was?", "Okay.") that comes from someone else, a narrator or announcer versus a character. A pause marker such as "(pause 1.2s)" is a hint, not proof: speakers often change with no pause at all, and one person also pauses mid-speech.',
    '- A speaker change can happen in the middle of a line. Split there.',
    '- Label speakers with small integers (1, 2, 3...). The same voice keeps the same number throughout. Use the speaker hints from earlier turns, if given, to stay consistent. Use 0 only for an off-screen narrator or announcer.',
    '- If it is a monologue, use one speaker. If you are unsure whether the speaker changed, do not split.',
    '',
    'Answer with JSON only, no other text: {"turns":[{"s":1,"t":"First speaker\'s text."},{"s":2,"t":"Second speaker\'s reply."}]}',
  ].join('\n');

  // lines: array of word arrays (from asrLineList); [from, to) is the slice to send.
  function buildChunkPrompt(lines, from, to, prevTurns) {
    const out = [];
    if (prevTurns && prevTurns.length) {
      out.push('Earlier turns, already done (do not repeat them; keep the speaker numbers consistent):');
      for (const t of prevTurns.slice(-4)) out.push('  speaker ' + t.s + ': ' + t.t);
      out.push('');
    }
    out.push('Transcript to restructure:');
    let prevEnd = null;
    for (let i = from; i < Math.min(to, lines.length); i++) {
      const ws = lines[i];
      if (prevEnd != null && ws[0].start - prevEnd >= 0.6) out.push('(pause ' + (ws[0].start - prevEnd).toFixed(1) + 's)');
      out.push(ws.map((w) => w.text).join(' '));
      prevEnd = ws[ws.length - 1].start + 0.4;
    }
    return { system: SYSTEM_PROMPT, user: out.join('\n') };
  }

  // Pull the turns out of the model's reply, tolerating extra text or code fences.
  function parseTurns(text) {
    const s = String(text || '');
    const a = s.indexOf('{'), b = s.lastIndexOf('}');
    if (a < 0 || b <= a) return null;
    let j;
    try { j = JSON.parse(s.slice(a, b + 1)); } catch (_) { return null; }
    if (!j || !Array.isArray(j.turns)) return null;
    const turns = j.turns
      .map((t) => ({ s: Number.isFinite(Number(t.s)) ? Number(t.s) : 1, t: cleanText(t.t) }))
      .filter((t) => t.t);
    return turns.length ? turns : null;
  }

  function normToken(w) {
    return String(w).toLowerCase().replace(/ß/g, 'ss').replace(/[^\p{L}\p{N}]+/gu, '');
  }

  // Same word, allowing the small fixes the model makes to recognition errors
  // ("totf" → "tot", "aufus" → "auf", "mehalten" → "festhalten" doesn't count).
  function sameWord(a, b) {
    if (!a || !b) return false;
    if (a === b) return true;
    const short = a.length <= b.length ? a : b, long = a.length <= b.length ? b : a;
    if (short.length >= 3 && long.startsWith(short) && long.length - short.length <= 2) return true;
    if (short.length < 4 || long.length - short.length > 1) return false;
    // One letter changed, added or removed.
    let i = 0;
    while (i < short.length && short[i] === long[i]) i++;
    const restS = short.slice(i + (short.length === long.length ? 1 : 0));
    return restS === long.slice(i + 1);
  }

  // Put the model's words back on the video's timeline. The model may change a word or
  // drop one, so words are matched with a longest-common-subsequence (allowing small
  // spelling fixes). A word that still doesn't match stays next to its matched neighbour
  // in the same turn: right after the word before it, or just before the word after it at
  // the start of a turn. (Spreading them evenly over a long pause put the last word of a
  // sentence seconds later, on its own.)
  function alignTurns(words, turns) {
    const out = [];
    turns.forEach((t, ti) => { for (const w of t.t.split(' ').filter(Boolean)) out.push({ text: w, spk: t.s, turn: ti }); });
    const a = words.map((w) => normToken(w.text));
    const b = out.map((w) => normToken(w.text));
    const n = a.length, m = b.length;
    const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i][j] = sameWord(a[i], b[j]) ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    const time = new Array(m).fill(null);
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (sameWord(a[i], b[j]) && dp[i][j] === dp[i + 1][j + 1] + 1) { time[j] = words[i].start; i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
      else j++;
    }
    const STEP = 0.25; // about one short word
    let k = 0;
    while (k < m) {
      if (time[k] != null) { k++; continue; }
      let e = k;
      while (e < m && time[e] == null) e++;
      const before = k > 0 ? time[k - 1] : null;
      const after = e < m ? time[e] : null;
      for (let x = k; x < e; x++) {
        const sameTurnAsBefore = before != null && out[x].turn === out[k - 1].turn;
        let t;
        if (sameTurnAsBefore || after == null) t = (before != null ? before : (words.length ? words[0].start : 0)) + STEP * (x - k + 1);
        else t = after - STEP * (e - x);
        if (after != null) t = Math.min(t, after);
        if (before != null) t = Math.max(t, before);
        time[x] = t;
      }
      k = e;
    }
    out.forEach((w, x) => { w.start = Math.max(time[x], x > 0 ? out[x - 1].start : 0); });
    return out;
  }

  // Where to cut the transcript into chunks for the model: about every 40 lines, but at the
  // longest pause nearby, so a sentence isn't split between two chunks (the model would end
  // the first part with a full stop and the last words would show up on their own).
  function chunkBounds(lines, size = 40, spread = 10) {
    const bounds = [0];
    let s = 0;
    while (lines.length - s > size + spread) {
      let best = s + size, bestGap = -1;
      for (let e = s + size - spread; e <= s + size + spread; e++) {
        const prev = lines[e - 1];
        const gap = lines[e][0].start - prev[prev.length - 1].start;
        if (gap > bestGap) { bestGap = gap; best = e; }
      }
      bounds.push(best);
      s = best;
    }
    bounds.push(lines.length);
    return bounds;
  }

  // Cut the aligned words into caption-sized units: never across a speaker change,
  // after a finished sentence, or when a unit gets long.
  // Turn aligned words into caption units. Work sentence by sentence: a sentence that fits on
  // screen stays one unit even if the speaker pauses in the middle (no "Das habe ich kommen" /
  // "sehen." splits). Long sentences are cut at a comma or dash near the middle, else at maxWords.
  // Every unit carries its sentence (sid, sentence) so the English can be the whole sentence.
  function unitsFromAligned(words, opts) {
    const o = Object.assign({ fit: 16, maxWords: 14, lead: 0.1, hang: 1.4, longGap: 4.0 }, opts || {});
    // 1. Sentences: split on speaker change, sentence-ending punctuation, or a very long silence.
    const sentences = [];
    let cur = [];
    const flush = () => { if (cur.length) sentences.push(cur); cur = []; };
    for (const w of words) {
      const prev = cur[cur.length - 1];
      if (prev && (prev.spk !== w.spk || w.start - prev.start > o.longGap)) flush();
      cur.push(w);
      if (/[.!?…]["»“”')]*$/.test(w.text) && !/^\.\.\.$/.test(w.text)) flush();
    }
    flush();
    // 2. Cut long sentences into readable parts.
    const cut = (ws) => {
      if (ws.length <= o.fit) return [ws];
      let best = -1, bestScore = Infinity;
      for (let k = 3; k <= ws.length - 3; k++) {
        if (!/[,;:–—-]$/.test(ws[k - 1].text) && !/^[–—-]$/.test(ws[k].text)) continue;
        const score = Math.abs(k - ws.length / 2) + (k > o.fit || ws.length - k > o.fit ? 20 : 0);
        if (score < bestScore) { bestScore = score; best = k; }
      }
      if (best < 0 || bestScore >= 20) best = Math.min(o.maxWords, Math.ceil(ws.length / Math.ceil(ws.length / o.maxWords)));
      return cut(ws.slice(0, best)).concat(cut(ws.slice(best)));
    };
    const units = [];
    sentences.forEach((sw, sid) => {
      const sentence = sw.map((w) => w.text).join(' ');
      for (const g of cut(sw)) units.push({ g, sid, sentence });
    });
    // 3. Times: parts of one sentence follow each other with no blank gap.
    return units.map((u, i) => {
      const next = units[i + 1];
      const start = Math.max(0, u.g[0].start - o.lead);
      let end;
      if (next && next.sid === u.sid) end = next.g[0].start - o.lead;
      else {
        end = u.g[u.g.length - 1].start + o.hang;
        if (next) end = Math.min(end, next.g[0].start - o.lead);
      }
      return { start, end: Math.max(end, start + 0.5), text: u.g.map((w) => w.text).join(' '), spk: u.g[0].spk, sid: u.sid, sentence: u.sentence };
    });
  }

  function cuesFromJson3(json, isAuto) {
    return isAuto ? asrCues(json) : manualCues(json);
  }

  // Attach YouTube's machine English to German cues by time overlap.
  function alignEnglish(deCues, enJson) {
    const en = manualCues(enJson);
    return deCues.map((c) => {
      const mid = (c.start + c.end) / 2;
      const hits = en.filter((e) => (e.start < c.end && e.end > c.start));
      if (!hits.length) return '';
      // Prefer events that contain the cue's midpoint, else take all overlaps.
      const best = hits.filter((e) => e.start <= mid && e.end >= mid);
      return cleanText((best.length ? best : hits).map((e) => e.text).join(' '));
    });
  }

  // Split a caption line into speaker turns. Subtitles mark a new speaker with a
  // leading dash ("- Ja. - Nein.") and auto-captions with ">>". A dash in the middle
  // of a sentence ("Das ist - wie soll ich sagen - schwierig") is not a new speaker,
  // so a dash only counts at the start or right after the end of a sentence.
  function splitSpeakers(text) {
    const t = cleanText(text);
    if (!t) return [];
    const re = /(^|\s)[-–—](?=\s|[\p{L}"„«»“])|>>/gu;
    const parts = [];
    let last = 0, m;
    while ((m = re.exec(t))) {
      const isDash = m[0] !== '>>';
      const before = t.slice(last, m.index).trim();
      if (isDash && before && !/[.!?…"»“”)]$/.test(before)) continue;
      if (before) parts.push(before);
      last = m.index + m[0].length;
    }
    const rest = t.slice(last).trim();
    if (rest) parts.push(rest);
    return parts.length ? parts : [t];
  }

  // Binary search for the cue active at time t (seconds).
  function findCue(cues, t) {
    let lo = 0, hi = cues.length - 1, ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (cues[mid].start <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1;
    }
    if (ans >= 0 && t < cues[ans].end) return ans;
    return -1;
  }

  // Strip punctuation around a token to get the word to look up.
  function normalizeWord(token) {
    return String(token || '').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  }

  // Split a line into word and non-word pieces, keeping spacing.
  function tokenize(text) {
    const out = [];
    const re = /([\p{L}\p{N}][\p{L}\p{N}'’\-]*)|([^\p{L}\p{N}]+)/gu;
    let m;
    while ((m = re.exec(text))) out.push({ text: m[0], word: !!m[1] });
    return out;
  }


  // ---------- Netflix subtitle files ----------
  function decodeEntities(t) {
    return t.replace(/&lrm;|&rlm;|‎|‏/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n));
  }

  function vttTime(s) {
    const p = s.trim().split(':').map(Number);
    return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1];
  }

  // WebVTT -> the same {events} shape as YouTube's json3, so the rest of the pipeline is shared.
  function vttToEvents(text) {
    const events = [];
    const blocks = String(text || '').replace(/\r/g, '').split(/\n{2,}/);
    for (const b of blocks) {
      const lines = b.split('\n');
      const ti = lines.findIndex((l) => l.includes('-->'));
      if (ti < 0) continue;
      const [a, z] = lines[ti].split('-->');
      const start = vttTime(a), end = vttTime(z.trim().split(/\s+/)[0]);
      const body = lines.slice(ti + 1).map((l) => decodeEntities(l.replace(/<[^>]+>/g, ''))).filter((l) => l.trim());
      if (!body.length || !(end > start)) continue;
      events.push({ tStartMs: Math.round(start * 1000), dDurationMs: Math.round((end - start) * 1000), segs: [{ utf8: body.join('\n') }] });
    }
    return { events };
  }

  // TTML/DFXP times: "123456789t" (ticks) or "00:01:02.345".
  function ttmlTime(v, tickRate) {
    if (!v) return 0;
    if (/t$/.test(v)) return parseInt(v, 10) / (tickRate || 10000000);
    if (/ms$/.test(v)) return parseFloat(v) / 1000;
    if (/s$/.test(v)) return parseFloat(v);
    return vttTime(v.replace(/[.,](\d+)$/, '.$1'));
  }

  const api = { vttToEvents, ttmlTime, decodeEntities, cleanText, splitSpeakers, asrCues, asrLineList, buildChunkPrompt, parseTurns, alignTurns, chunkBounds, sameWord, unitsFromAligned, normToken, SYSTEM_PROMPT, manualCues, asrWords, groupWords, cuesFromJson3, alignEnglish, findCue, normalizeWord, tokenize };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DualCaptions = api;
})(typeof self !== 'undefined' ? self : this);
