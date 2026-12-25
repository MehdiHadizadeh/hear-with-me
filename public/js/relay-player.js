// The guest's half of the screen-off path: the host's sound as an endless
// HTTP stream in the page's own <audio> element.
//
// That element is the whole point. A phone treats a WebRTC stream as a call
// and suspends it the moment the screen locks; a media element fed over plain
// HTTP is music, which it lets play on — with lock-screen controls — because
// the browser's own network stack keeps fetching it, not the page's scripts.

const STALL_MS = 8000;     // no progress for this long: the stream is dead

// The audio in hand is what carries a listener over the network's bad
// seconds: the server hands every listener a cushion of it to start with.
// Catching up must not spend it. So a listener who is behind plays a touch
// faster (too little to hear) until only the cushion is left, and jumps only
// when far behind — to the cushion, never to the edge of what has arrived,
// where the next late packet would be another gap.
const DEFAULT_CUSHION_S = 3;
const EXTRA_S = 1;         // this much over the cushion: play faster
const FASTER = 1.03;
const JUMP_S = 8;          // this much over the cushion: skip ahead
// A network that ran us dry once will do it again; hold more from then on.
const CUSHION_PER_STALL_S = 1;
const MAX_CUSHION_S = 8;
// Chrome hands over what arrived in blocks of 32 KB, so what is in hand falls
// from a whole block to nearly nothing and jumps up again. A thinner stream has
// longer blocks; this much has to be left when the next one is due.
const SPARE_S = 1;
// Playback that falls behind the wall clock with nothing piling up here is
// late somewhere we cannot see. Starting again is the way back, and is
// itself a gap — so only once it is well past what a listener notices. (Audio
// lost on the way looks the same and costs no delay at all.)
const MAX_DRIFT_S = 12;

export function createRelayPlayer({ api, audio, onLive, onDropped, onRefused, onBlocked }) {
  let active = false;
  let watchdog = null;
  let progress = { time: 0, at: 0 };
  let liveAnnounced = false;
  let anchor = null;       // { wall, media } once playing: where "on time" is
  let cushion = DEFAULT_CUSHION_S;
  let edge = 0;            // how far the sound in hand goes
  let block = 0;           // by how much that last grew
  let run = 0;             // a start() that was overtaken by a later one must not finish

  function clearSource() {
    clearInterval(watchdog);
    if (audio.getAttribute('src')) {
      audio.removeAttribute('src');
      audio.load(); // actually drops the HTTP stream
    }
  }

  function drop() {
    if (!active) return;
    active = false;
    clearSource();
    onDropped();
  }

  // A stream that silently stops delivering never fires `error`, so watch the
  // clock. And one that fell behind (a stall, a slow phone) stays behind for
  // good unless something moves it forward.
  function watch() {
    clearInterval(watchdog);
    progress = { time: audio.currentTime, at: Date.now() };
    watchdog = setInterval(() => {
      // Paused (a lock-screen pause, say) is not falling behind.
      if (audio.paused) { progress.at = Date.now(); anchor = null; return; }
      if (audio.currentTime !== progress.time) {
        progress = { time: audio.currentTime, at: Date.now() };
      } else if (Date.now() - progress.at > STALL_MS) {
        drop();
        return;
      }
      const { buffered } = audio;
      if (buffered.length) {
        const now = buffered.end(buffered.length - 1);
        if (now > edge) { block = now - edge; edge = now; }
        const hold = Math.min(MAX_CUSHION_S, Math.max(cushion, block + SPARE_S));
        const spare = edge - audio.currentTime - hold;
        if (spare > JUMP_S) { audio.currentTime = edge - hold; anchor = null; }
        const rate = spare > EXTRA_S ? FASTER : spare <= 0 ? 1 : audio.playbackRate;
        if (audio.playbackRate !== rate) audio.playbackRate = rate;
      }
      if (!anchor) { anchor = { wall: Date.now(), media: audio.currentTime }; return; }
      const drift = (Date.now() - anchor.wall) / 1000 - (audio.currentTime - anchor.media);
      if (drift > MAX_DRIFT_S) player.start(); // quietly: the stage stays live
    }, 1000);
  }

  audio.addEventListener('waiting', () => {
    if (!active || !liveAnnounced) return;
    cushion = Math.min(MAX_CUSHION_S, cushion + CUSHION_PER_STALL_S);
    audio.playbackRate = 1;
  });
  audio.addEventListener('playing', () => {
    if (!active || liveAnnounced) return;
    liveAnnounced = true;
    onLive();
  });
  for (const evt of ['error', 'ended']) {
    audio.addEventListener(evt, () => { if (active) drop(); });
  }

  const player = {
    get active() { return active; },

    // Resolves to null once the stream is requested, or to the reason it was
    // refused (relay switched off by the host, nothing shared, offline).
    async start() {
      this.stop();
      const mine = ++run;
      const grant = await api.relayToken();
      if (mine !== run) return null;
      if (grant.error) { onRefused(grant.error); return grant.error; }
      active = true;
      liveAnnounced = false;
      anchor = null;
      edge = 0;
      block = 0;
      cushion = Math.max(cushion, (grant.cushionMs || 0) / 1000);
      audio.srcObject = null;
      // Declares this page a music player rather than a call (Safari 17+), so
      // locking the phone is not a reason to suspend it.
      try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (e) { /* older Safari */ }
      audio.src = api.relayUrl(grant.token);
      watch();
      // Only this refusal is answered by a tap. Anything else is a stream that
      // failed, which `error` and the watchdog above already deal with.
      audio.play().catch((e) => { if (mine === run && e && e.name === 'NotAllowedError') onBlocked(); });
      return null;
    },

    stop() {
      run++;
      active = false;
      liveAnnounced = false;
      clearSource();
    },
  };
  return player;
}

// A few milliseconds of silence. Playing it inside a tap is what lets the
// same <audio> element start on its own later — iPhones only allow that for
// an element that has already played once from a user gesture.
export const SILENCE = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=';
