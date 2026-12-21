// Offscreen document: captures the tab's audio, keeps it audible, and streams
// it to Deepgram for live German speech-to-text. It also runs Chrome's built-in translator.
let stream = null, playCtx = null, capCtx = null, node = null, socket = null, stopping = false;
// Wall-clock time (ms) of the first audio sent to Deepgram: Deepgram's word times count from
// there, so word time + t0 = when it was heard. The page maps that to a video time.
let t0 = 0;

function report(type, data) {
  chrome.runtime.sendMessage({ type, ...data }).catch(() => {});
}

async function start(streamId, key) {
  await stop();
  stopping = false;
  stream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
    video: false,
  });
  // Capturing a tab mutes it; route the audio back to the speakers (normal quality).
  playCtx = new AudioContext();
  playCtx.createMediaStreamSource(stream).connect(playCtx.destination);

  // A second 16 kHz context feeds the speech service with raw PCM in 100 ms blocks.
  capCtx = new AudioContext({ sampleRate: 16000 });
  await capCtx.audioWorklet.addModule('pcm-worklet.js');
  node = new AudioWorkletNode(capCtx, 'pcm-sender');
  capCtx.createMediaStreamSource(stream).connect(node);

  const params = new URLSearchParams({
    model: 'nova-3', language: 'de', smart_format: 'true', punctuate: 'true',
    encoding: 'linear16', sample_rate: '16000', channels: '1',
    interim_results: 'true', no_delay: 'true', endpointing: '300', utterance_end_ms: '1000', diarize: 'true',
  });
  socket = new WebSocket('wss://api.deepgram.com/v1/listen?' + params, ['token', key]);
  socket.binaryType = 'arraybuffer';
  let opened = false;
  socket.onopen = () => {
    opened = true;
    t0 = 0;
    node.port.onmessage = (e) => {
      if (!socket || socket.readyState !== 1) return;
      if (!t0) t0 = Date.now() - 50; // this block holds the last 50 ms of audio
      socket.send(e.data);
    };
  };
  socket.onmessage = (ev) => {
    let j; try { j = JSON.parse(ev.data); } catch (_) { return; }
    if (j.type !== 'Results') return;
    const alt = j.channel && j.channel.alternatives && j.channel.alternatives[0];
    if (!alt) return;
    const words = (alt.words || []).map((w) => ({ w: w.punctuated_word || w.word, s: w.speaker == null ? 0 : w.speaker,
      a: Math.round(t0 + w.start * 1000), b: Math.round(t0 + w.end * 1000) }));
    report('asr-result', { transcript: alt.transcript || '', isFinal: !!j.is_final, words, confidence: alt.confidence });
  };
  socket.onerror = () => {};
  socket.onclose = (ev) => {
    if (stopping) return;
    const why = !opened || ev.code === 1008 || ev.code === 4001
      ? 'Deepgram refused the connection (check your API key)'
      : 'connection closed (' + ev.code + ')';
    report('asr-error', { message: why });
    stop();
  };
}

async function stop() {
  stopping = true;
  try { if (node) node.port.onmessage = null; } catch (_) {}
  try { if (socket && socket.readyState === 1) socket.send(JSON.stringify({ type: 'CloseStream' })); } catch (_) {}
  try { if (socket) socket.close(); } catch (_) {}
  try { if (stream) stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
  try { if (capCtx) await capCtx.close(); } catch (_) {}
  try { if (playCtx) await playCtx.close(); } catch (_) {}
  stream = playCtx = capCtx = node = socket = null;
}

// ---------- Chrome's built-in translator (free, runs on this computer, no key) ----------
// The language model downloads once per language pair, and Chrome only allows that download
// right after a click in one of the extension's own pages (src/setup.html). After that this
// document can translate without any click.
const translators = new Map();
function getTranslator(src, tgt) {
  const k = src + '>' + tgt;
  if (!translators.has(k)) {
    translators.set(k, (async () => {
      if (!('Translator' in self)) throw new Error('unsupported');
      const a = await Translator.availability({ sourceLanguage: src, targetLanguage: tgt });
      if (a === 'unavailable') throw new Error('unsupported');
      if (a !== 'available') throw new Error('not-set-up');
      return Translator.create({ sourceLanguage: src, targetLanguage: tgt });
    })().catch((e) => { translators.delete(k); throw e; }));
  }
  return translators.get(k);
}

async function builtinTranslate(texts, src, tgt) {
  const tr = await getTranslator(src, tgt);
  const out = new Array(texts.length).fill('');
  let next = 0;
  // A few lines at a time: each line takes a few milliseconds on the computer's own model.
  const worker = async () => {
    while (next < texts.length) {
      const i = next++;
      const t = String(texts[i] || '').replace(/\s*\n\s*/g, ' ').trim();
      if (t) out[i] = await tr.translate(t);
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  return out;
}

async function builtinStatus(pairs) {
  if (!('Translator' in self)) return { supported: false };
  const out = {};
  for (const [src, tgt] of pairs) {
    try { out[src + '>' + tgt] = await Translator.availability({ sourceLanguage: src, targetLanguage: tgt }); }
    catch (_) { out[src + '>' + tgt] = 'unavailable'; }
  }
  return { supported: true, pairs: out };
}

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg.target !== 'offscreen') return;
  if (msg.type === 'start') start(msg.streamId, msg.key).catch((e) => report('asr-error', { message: String(e.message || e) }));
  else if (msg.type === 'stop') stop();
  else if (msg.type === 'bt-translate') {
    builtinTranslate(msg.texts || [], msg.src, msg.tgt).then((t) => reply({ ok: true, t }), (e) => reply({ ok: false, error: String(e && e.message || e) }));
    return true;
  } else if (msg.type === 'bt-status') {
    builtinStatus(msg.pairs || []).then(reply, () => reply({ supported: false }));
    return true;
  }
});
