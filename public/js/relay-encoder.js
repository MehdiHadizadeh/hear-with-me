// The host's half of the screen-off path: encoding the shared sound and sending
// it to the server, but only while someone is listening that way.
//
// AAC first. Every phone plays an AAC stream in a plain <audio> element,
// iPhones included, and a listener can join it at any frame — so one format
// serves everyone. WebCodecs encodes it where the browser allows (desktop
// Chrome and Edge do); MediaRecorder's WebM/Opus is the fallback, which
// iPhones cannot play.
//
// Uploads are triggered by the encoder's own output, never by a timer: the
// host's tab is almost always in the background (they are looking at the
// music), and browsers slow background timers to a crawl.

import { createBitrateLadder, STEPS } from '../shared/bitrate-ladder.js';
import { createRelayUplink } from './relay-uplink.js';

const MAX_BITRATE = 128000;    // AAC has nothing to gain above this here
const AAC = { codec: 'mp4a.40.2', bitrate: MAX_BITRATE, aac: { format: 'adts' } };
const WEBM_MIME = 'audio/webm;codecs=opus';
const WEBM_TIMESLICE_MS = 250;
const UPLOAD_EVERY_MS = 250;   // of audio, not of wall clock
const LINGER_MS = 15000;       // a guest reloading should not start everything over
const RESTART_MS = 1000;       // after an encoder failed
const KEEP_MS = 3800;          // of sound encoded while nobody listens, for whoever comes first

// Decided once per page: the format this browser can produce, and the bitrates.
// Asked for one by one, because they differ: the encoder in Windows, which
// Chrome and Edge use there, makes nothing under 96 kbps.
export async function pickRelayEncoding() {
  try {
    if (typeof AudioEncoder !== 'undefined' && typeof MediaStreamTrackProcessor !== 'undefined') {
      const able = await Promise.all(STEPS.map((bitrate) => AudioEncoder
        .isConfigSupported({ ...AAC, bitrate, sampleRate: 48000, numberOfChannels: 2 })
        .then((r) => r.supported, () => false)));
      const bitrates = STEPS.filter((b, i) => able[i]);
      if (bitrates.length) return { format: 'aac', bitrates };
    }
  } catch (e) { /* fall through */ }
  if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(WEBM_MIME)) return { format: 'webm', bitrates: STEPS };
  return { format: null, bitrates: STEPS };
}

const concat = (parts) => {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};

// One AAC encoding run over one track. Stops when told to or when the track
// ends; `onFailed` when it is the encoder that gave up.
function aacRun(track, upload, firstBitrate, onFailed) {
  const own = track.clone(); // the reader takes ownership of what it reads
  const reader = new MediaStreamTrackProcessor({ track: own }).readable.getReader();
  let encoder = null;
  let config = null;
  let bitrate = firstBitrate;
  let running = true;
  let batch = [];
  let batchMs = 0;
  let frameMs = 1024 / 48;

  function flush() {
    if (!batch.length) return;
    upload(concat(batch));
    batch = [];
    batchMs = 0;
  }

  async function configure(data) {
    const channels = Math.min(2, data.numberOfChannels);
    if (channels !== data.numberOfChannels) throw new Error('more than two channels');
    frameMs = (1024 / data.sampleRate) * 1000;
    encoder = new AudioEncoder({
      output(chunk) {
        const bytes = new Uint8Array(chunk.byteLength);
        chunk.copyTo(bytes);
        batch.push(bytes);
        batchMs += frameMs;
        if (batchMs >= UPLOAD_EVERY_MS) flush();
      },
      error() { if (running) { stop(); onFailed(); } },
    });
    const plain = { ...AAC, bitrate, sampleRate: data.sampleRate, numberOfChannels: channels };
    // A steady byte rate keeps a phone's player from sitting seconds behind,
    // waiting for its read buffer to fill during a quiet passage.
    const constant = { ...plain, bitrateMode: 'constant' };
    config = (await AudioEncoder.isConfigSupported(constant)).supported ? constant : plain;
    encoder.configure({ ...config, bitrate });
  }

  (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done || !running) { if (value) value.close(); break; }
        if (!encoder) await configure(value);
        if (encoder.state === 'configured') encoder.encode(value);
        value.close();
      }
    } catch (e) { /* track ended or encoder refused: the run is over */ }
    stop();
  })();

  function stop() {
    if (!running) return;
    running = false;
    try { reader.cancel(); } catch (e) { /* done */ }
    own.stop();
    if (encoder && encoder.state === 'configured') {
      encoder.flush().then(flush, () => {}).finally(() => { try { encoder.close(); } catch (e) { /* closed */ } });
    }
  }
  return {
    stop,
    // Every ADTS frame stands on its own, so listeners play straight across.
    setBitrate(next) {
      bitrate = next;
      if (config && encoder.state === 'configured') encoder.configure({ ...config, bitrate });
    },
  };
}

function webmRun(stream, upload, bitrate) {
  const recorder = new MediaRecorder(new MediaStream(stream.getAudioTracks()), {
    mimeType: WEBM_MIME,
    audioBitsPerSecond: bitrate,
    audioBitrateMode: 'constant', // same reason as the AAC path
  });
  recorder.ondataavailable = async (e) => {
    if (e.data && e.data.size) upload(new Uint8Array(await e.data.arrayBuffer()));
  };
  recorder.start(WEBM_TIMESLICE_MS);
  return {
    setBitrate() {}, // a recorder keeps the rate it started with
    stop() {
      recorder.ondataavailable = null; // its last chunk belongs to nobody now
      if (recorder.state !== 'inactive') recorder.stop();
    },
  };
}

export function createRelayEncoder({ api, format, bitrates = STEPS }) {
  let stream = null;
  let demand = 0;
  let run = null;
  let sending = false;     // someone listens, or did a moment ago
  let recent = [];         // what was encoded for nobody: [{ bytes, at }]
  let lingerTimer = null;
  let lastGeneration = 0;
  let deliver = () => {};  // the current run's way out
  const uplink = createRelayUplink({ api });
  let ladder = createBitrateLadder(MAX_BITRATE, bitrates);
  // Encoding costs a computer next to nothing, and a listener's player wants
  // seconds of sound before it makes any. With the last ones at hand, the first
  // to arrive does not wait for them to be recorded. (A WebM recording is of no
  // use from its middle, so that one starts when it is asked for.)
  const alwaysOn = format === 'aac';

  function start() {
    if (!format || run || !stream || !stream.getAudioTracks().length) return;
    // A generation is the encoder's start time and only ever grows, so the
    // server can tell a straggling chunk from a successor.
    const generation = Math.max(Date.now(), lastGeneration + 1);
    lastGeneration = generation;
    let seq = 0;
    const send = ({ bytes, at }) => uplink.send(generation, seq++, bytes, at);
    recent = [];
    deliver = () => { recent.forEach(send); recent = []; };
    const encoded = (bytes) => {
      if (lastGeneration !== generation && !sending) return;
      const at = Date.now();
      if (!sending) {
        recent.push({ bytes, at });
        while (at - recent[0].at > KEEP_MS) recent.shift();
        return;
      }
      send({ bytes, at });
      const next = ladder.note(uplink.behindMs());
      if (next && run) run.setBitrate(next);
    };
    try {
      run = format === 'aac'
        ? aacRun(stream.getAudioTracks()[0], encoded, ladder.bitrate, () => {
          // The sound is still there; only its encoder is not. Try another.
          run = null;
          setTimeout(reconcile, RESTART_MS);
        })
        : webmRun(stream, encoded, ladder.bitrate);
    } catch (e) {
      run = null;
    }
  }

  function stop() {
    if (run) run.stop();
    run = null;
    recent = [];
  }

  function rest() {
    clearTimeout(lingerTimer);
    sending = false;
    uplink.rest();
    if (!alwaysOn) stop();
  }

  function reconcile() {
    clearTimeout(lingerTimer);
    if (!stream) { stop(); rest(); return; }
    if (demand > 0) {
      const first = !sending;
      sending = true;
      start();
      if (first) deliver();
      return;
    }
    if (alwaysOn) start();
    if (sending) lingerTimer = setTimeout(rest, LINGER_MS);
  }

  return {
    format,
    get running() { return !!run; },

    setDemand(count) { demand = count || 0; reconcile(); },

    // The host's own choice of quality is the ceiling here too.
    setQuality(bitrate) {
      ladder = createBitrateLadder(Math.min(MAX_BITRATE, bitrate), bitrates);
      if (run) run.setBitrate(ladder.bitrate);
    },

    // A new source means a new encoder run. For AAC the listeners do not
    // notice; for WebM the server restarts them on the new file header.
    setStream(next) {
      stop();
      stream = next;
      reconcile();
    },
  };
}
