// Offscreen document: captures the tab's audio, keeps it audible, and streams
// it to Deepgram for live German speech-to-text.
let stream = null, playCtx = null, capCtx = null, node = null, socket = null, stopping = false;
// Wall-clock time (ms) of the first audio sent to Deepgram: Deepgram's word times count from
// there, so word time + t0 = when it was heard. The page maps that to a video time.
let t0 = 0;

function report(type, data) {
  chrome.runtime.sendMessage({ type, ...data }).catch(() => {});
}

async function start(streamId, key, silent) {
  await stop();
  stopping = false;
  stream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
    video: false,
  });
  // Capturing a tab mutes it; route the audio back to the speakers (normal quality).
  // When preparing an episode (played fast in the background) keep it silent instead.
  if (!silent) {
    playCtx = new AudioContext();
    playCtx.createMediaStreamSource(stream).connect(playCtx.destination);
  }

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
    report('asr-result', { transcript: alt.transcript || '', isFinal: !!j.is_final, words });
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

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.target !== 'offscreen') return;
  if (msg.type === 'start') start(msg.streamId, msg.key, !!msg.silent).catch((e) => report('asr-error', { message: String(e.message || e) }));
  else if (msg.type === 'stop') stop();
});
