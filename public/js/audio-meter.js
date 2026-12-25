// The sound strip: the last quarter minute of sound, read from the sound.
//
// Every bar is a quarter second, the newest at the right. What was sent stays
// where it was sent, so a break is still on screen after it is over, which is
// the moment anyone looks. The upper half of a bar is the sound itself. The
// lower half is the other end of the line: it has its colour only while the
// sound is reaching someone (setHeard), and a bar during which it could not get
// through is a gap (setBroken).
//
// It works for every source and needs no metadata and no permissions. A flat
// strip is the one honest signal that no sound is arriving, which is why its
// heights are never made up.

const STEP_MS = 250;
const FLOOR = 0.04;       // bars never collapse to nothing, or the row disappears
const GAP_HEIGHT = 0.16;  // low, but not to be mistaken for silence
const RANGE_DB = 42;      // a level this far below full scale shows as nothing
const SHAPE = 1.5;        // loud music sits in the middle of the strip, not against its edge
const PEAK_OVER_RMS = 1.6; // the app reports peaks; about what music's stand above its loudness
const LEVEL_WINDOW = 32768; // two thirds of a second at 48kHz
const DRAW_WINDOW = 2048;

let audioCtx = null;

function getAudioContext() {
  if (!audioCtx) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    audioCtx = new Ctx();
  }
  // Browsers start the context suspended until a user gesture; every caller
  // here runs off a click, so this resolves in practice.
  if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  return audioCtx;
}

// A suspended AudioContext only resumes from inside a user-gesture handler.
// Ours is created in ontrack, which is not one, so on mobile the strip would
// sit flat forever without this.
export function resumeAudio() {
  if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
}

function heightOf(loudness) {
  if (loudness <= 0) return FLOOR;
  const db = 20 * Math.log10(loudness);
  return Math.max(FLOOR, Math.min(1, Math.max(0, (db + RANGE_DB) / RANGE_DB) ** SHAPE));
}

export function createLevelMeter(container, barCount = 60) {
  const bars = [];
  for (let i = 0; i < barCount; i++) bars.push(container.appendChild(document.createElement('span')));
  const newest = bars[barCount - 1];

  let source = null;
  let analyser = null;
  // A second, much longer window just for reading the level: polling a few
  // times a second misses nothing, not even a short sound between two polls.
  let levelAnalyser = null;
  let samples = null;
  let frame = null;
  let ticker = null;
  let lastTick = 0;
  let fedLevel = null;  // a level from outside (the Android app's capture), 0..1
  let loudest = 0;      // since the last step
  let heard = true;
  let broken = false;
  let brokeNow = false; // at any moment since the last step, however short
  const past = [];      // [{ height, look }], oldest first, one per finished bar

  const look = () => (brokeNow ? 'gap' : heard ? '' : 'unheard');
  const height = () => (brokeNow ? GAP_HEIGHT : heightOf(loudest));

  function paint(bar, tall, className) {
    bar.style.transform = `scaleY(${tall.toFixed(3)})`;
    if (bar.className !== className) bar.className = className;
  }

  function loudnessNow() {
    if (!analyser) return (fedLevel || 0) / PEAK_OVER_RMS;
    analyser.getFloatTimeDomainData(samples);
    let sum = 0;
    for (const v of samples) sum += v * v;
    return Math.sqrt(sum / samples.length);
  }

  // Only the newest bar moves with the sound.
  function draw() {
    frame = requestAnimationFrame(draw);
    loudest = Math.max(loudest, loudnessNow());
    paint(newest, height(), look());
  }

  function step() {
    const now = Date.now();
    // A hidden tab's timers run once a second and its frames not at all: the
    // bars that were missed get the level there is.
    const steps = Math.min(barCount, Math.max(1, Math.round((now - lastTick) / STEP_MS)));
    lastTick = now;
    loudest = Math.max(loudest, loudnessNow());
    const entry = { height: height(), look: look() };
    for (let i = 0; i < steps; i++) past.push(entry);
    while (past.length > barCount - 1) past.shift();
    loudest = 0;
    brokeNow = broken;
    const offset = barCount - 1 - past.length;
    past.forEach((p, i) => paint(bars[offset + i], p.height, p.look));
  }

  function run() {
    container.classList.remove('idle');
    if (!ticker) { lastTick = Date.now(); ticker = setInterval(step, STEP_MS); }
    if (!frame) draw();
  }

  function letGo() {
    if (source) { try { source.disconnect(); } catch (e) { /* already gone */ } source = null; }
    analyser = null;
    levelAnalyser = null;
    samples = null;
    fedLevel = null;
  }

  const meter = {
    // Another stream continues the same strip.
    attach(stream) {
      letGo();
      if (!stream || stream.getAudioTracks().length === 0) return;
      const ctx = getAudioContext();
      if (!ctx) return; // no Web Audio here; the rest of the app still works
      try {
        source = ctx.createMediaStreamSource(stream);
        analyser = ctx.createAnalyser();
        analyser.fftSize = DRAW_WINDOW;
        samples = new Float32Array(DRAW_WINDOW);
        source.connect(analyser); // analyser only: nothing is routed to output
        levelAnalyser = ctx.createAnalyser();
        levelAnalyser.fftSize = LEVEL_WINDOW;
        source.connect(levelAnalyser);
        broken = false;
        run();
      } catch (e) {
        meter.stop();
      }
    },

    isRunning() { return !!source; },

    // The app's native capture reports a level a few times a second instead.
    feed(level) {
      if (analyser) return;
      fedLevel = Math.max(0, Math.min(1, level));
      run();
    },

    // Whether anyone hears what is sent.
    setHeard(on) { heard = on; },

    // The sound is not getting through: what is drawn now is a gap. Only once
    // there has been sound: waiting for the first of it is not a break.
    setBroken(on) {
      if (on && !ticker) return;
      broken = on;
      brokeNow = brokeNow || on;
    },

    // The loudest sample right now, 0..1. Read directly rather than from the
    // drawing loop, because animation frames stop on a hidden tab and the
    // host's tab is usually hidden behind the music.
    // `instant` reads the short window, for something drawn every frame.
    level(instant = false) {
      const reader = (!instant && levelAnalyser) || analyser;
      if (!reader) return fedLevel || 0;
      const wave = new Uint8Array(reader.fftSize);
      reader.getByteTimeDomainData(wave);
      let peak = 0;
      for (const v of wave) peak = Math.max(peak, Math.abs(v - 128));
      return peak / 128;
    },

    // Out of sight: nothing to draw, and nothing is known about this time.
    rest() {
      letGo();
      cancelAnimationFrame(frame);
      clearInterval(ticker);
      frame = null;
      ticker = null;
    },

    // The connection dropped and is being tried again: the strip goes on, and
    // the time without sound is part of it.
    drop() { letGo(); meter.setBroken(true); },

    stop() {
      cancelAnimationFrame(frame);
      clearInterval(ticker);
      frame = null;
      ticker = null;
      letGo();
      broken = false;
      brokeNow = false;
      loudest = 0;
      past.length = 0;
      container.classList.add('idle');
      for (const bar of bars) paint(bar, FLOOR, 'blank');
    },
  };

  for (const bar of bars) paint(bar, FLOOR, 'blank');
  return meter;
}
