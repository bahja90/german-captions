// Spaced repetition for saved words (a simplified SM-2, like Anki's default).
// Each saved word carries: due (ms), ivl (days), ease, reps, lapses. Old entries without them are "new".
(function (root) {
  const DAY = 86400000;
  const MIN = 60000;

  function isNew(w) { return !w.reps && !w.lapses && !w.ivl; }

  function isDue(w, now) { return (w.due == null ? (w.at || 0) : w.due) <= now; }

  // What each answer would do, so the buttons can show "1 min", "3 d" and so on.
  function schedule(w, grade, now) {
    const ease = w.ease || 2.5;
    const ivl = w.ivl || 0;
    const reps = w.reps || 0;
    const out = { ...w };
    if (grade === 'again') {
      out.reps = 0; out.ivl = 0; out.lapses = (w.lapses || 0) + 1;
      out.ease = Math.max(1.3, ease - 0.2);
      out.due = now + MIN;
    } else if (grade === 'good') {
      out.ivl = reps === 0 ? 1 : reps === 1 ? 3 : Math.max(ivl + 1, Math.round(ivl * ease));
      out.reps = reps + 1; out.ease = ease;
      out.due = now + out.ivl * DAY;
    } else {
      out.ivl = reps === 0 ? 4 : Math.max(ivl + 2, Math.round(ivl * ease * 1.3));
      out.reps = reps + 1; out.ease = Math.min(3.5, ease + 0.15);
      out.due = now + out.ivl * DAY;
    }
    out.last = now;
    if (isNew(w)) out.first = now;
    return out;
  }

  function label(w, grade, now) {
    const ms = schedule(w, grade, now).due - now;
    if (ms < 3600000) return Math.max(1, Math.round(ms / MIN)) + ' min';
    const d = Math.round(ms / DAY);
    if (d < 30) return d + ' d';
    if (d < 365) return Math.round(d / 30) + ' mo';
    return (d / 365).toFixed(1) + ' y';
  }

  // How many new words may still start today (default 20 a day).
  function newLeft(words, now, perDay) {
    const d = new Date(now); d.setHours(0, 0, 0, 0);
    const started = words.filter((w) => w.first && w.first >= d.getTime()).length;
    return Math.max(0, (perDay == null ? 20 : perDay) - started);
  }

  // Due reviews first (oldest due first), then up to newLimit new words (oldest saved first).
  function queue(words, now, newLimit) {
    if (newLimit == null) newLimit = newLeft(words, now);
    const due = words.filter((w) => !isNew(w) && isDue(w, now)).sort((a, b) => a.due - b.due);
    const fresh = words.filter(isNew).sort((a, b) => (a.at || 0) - (b.at || 0)).slice(0, newLimit);
    return due.concat(fresh);
  }

  function dueCount(words, now, newLimit) { return queue(words, now, newLimit).length; }

  const api = { newLeft, schedule, label, queue, dueCount, isNew, isDue, DAY, MIN };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DCSrs = api;
})(typeof self !== 'undefined' ? self : this);
