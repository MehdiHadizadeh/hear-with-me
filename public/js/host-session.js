// The host's half of a room: getting a sound, proving it is a sound, and
// answering every guest.
//
// One RTCPeerConnection per guest, because each guest negotiates its own path
// and may ask for its own bitrate. The sound itself is one stream that all of
// those senders share — and that the screen-off encoder reads from too.
//
// Where the sound comes from:
//   tab/screen — getDisplayMedia, desktop Chrome and Edge. Anything playing.
//   file       — a file on this device, played through Web Audio. The one way
//                a phone can host: no phone browser hands out another app's
//                sound.
// The host's own microphone mixes into either — or goes out alone, so the host
// can say hello before anything is picked.

import { BITRATES } from './audio-quality.js';
import { setStage, show } from './dom.js';
import { faDigits } from './format.js';
import { canCaptureNativeAudio, canCaptureSystemAudio, canShareFile, nativeAudio } from './platform.js';
import { createRelayEncoder, pickRelayEncoding } from './relay-encoder.js';

// Capture defaults are tuned for speech: automatic gain control rides the
// level up and down through a track's own dynamics, and echo cancellation and
// noise suppression chew into music. We want the tab's audio untouched.
const MUSIC_AUDIO = {
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
  channelCount: 2,
  sampleRate: 48000,
};

const DEAD_STATES = ['failed', 'closed'];
const ALIVE_STATES = ['new', 'connecting', 'connected'];

// "Live" is only said once the meter has heard something. A share with the
// audio switch left off looks exactly like a working one until a guest
// complains — this is where it gets caught instead.
const SIGNAL_THRESHOLD = 0.02;  // about -34 dBFS
const SIGNAL_CHECK_MS = 6000;
const SIGNAL_POLL_MS = 200;
const QUIET_AFTER_MS = 20000;   // live, and nothing has played for this long
const QUIET_POLL_MS = 1000;

const TELL_AGAIN_MS = 1000;     // the room missed the news: again, and slower each time
const TELL_AGAIN_MAX_MS = 8000;

const NAME_DEBOUNCE_MS = 600;
const LABEL_DEBOUNCE_MS = 1000; // guests read this one as it changes: whole words, not letters
const EXPLAINED_MS = 12000;

const AudioCtx = window.AudioContext || window.webkitAudioContext;

export function createHostSession({
  ui, api, quality, meter, timer, rtcConfig, stats, prefs, notices, report, onQualityChange = () => {},
}) {
  const peers = new Map(); // guestClientId -> RTCPeerConnection
  let base = null;      // { stream, kind, stop(), element? } — the sound picked to share
  let voice = null;     // { stream } — the host's microphone, while it is on
  let mixer = null;     // { ctx } while base and voice are mixed into one
  let outgoing = null;  // the stream guests get: base, voice, or the two mixed
  let signalTimer = null;
  let voiceTurn = 0;    // counts the microphone switch, so a slow "on" cannot outlive an "off"
  let onAir = null;     // what the room should believe is being shared, or null
  let telling = 0;

  // The encoder exists once we know what this browser can encode; demand
  // that arrives before then is kept and handed over.
  const relayEncodingReady = pickRelayEncoding();
  let relay = null;
  let relayDemand = 0;
  let quiet = false;     // live, but nothing has played for a while
  relayEncodingReady.then(({ format, bitrates }) => {
    relay = createRelayEncoder({ api, format, bitrates });
    relay.setQuality(BITRATES[quality.quality]);
    relay.setStream(outgoing);
    relay.setDemand(relayDemand);
  });
  const relayStream = (stream) => { if (relay) relay.setStream(stream); };

  // The Android app shares what other apps play natively: no stream reaches
  // this page at all, only a level to draw. Guests hear it through the relay.
  let nativeShare = false;
  const NATIVE_SHARE = { relayFormat: 'aac', source: 'app', direct: false };

  const isSharing = () => outgoing !== null || nativeShare;

  // Why the phone stopped sharing by itself. The host was in another app when
  // it happened, so the reason waits here until it is read.
  const NATIVE_ENDINGS = {
    'projection-ended': 'اندروید پخش صدا رو قطع کرد. بعضی گوشی‌ها با قفل شدن صفحه این کار رو می‌کنن؛ یه اپ ضبط صفحه هم همین‌طور. دوباره شروعش کن و صفحه رو قفل نکن.',
    'room-gone': 'ارتباط با اتاق از دست رفت و پخش متوقف شد. صفحه رو دوباره باز کن.',
    'read-error': 'گوشی دیگه صدا نداد و پخش متوقف شد. دوباره شروعش کن.',
    error: 'گوشی نتونست صدا رو بگیره. یه بار دیگه امتحان کن.',
  };

  if (canCaptureNativeAudio) {
    nativeAudio.addListener('level', ({ level }) => { if (nativeShare) meter.feed(level); });
    nativeAudio.addListener('captureState', ({ state, detail }) => {
      if (!nativeShare) return;
      if (state === 'stopped') {
        stopSharing();
        if (NATIVE_ENDINGS[detail]) notices.showError(NATIVE_ENDINGS[detail]);
      } else if (state === 'link') sayLink(detail === 'up');
      // 0.7.1 and older say only this, and go on.
      else if (state === 'error') notices.showError(NATIVE_ENDINGS.error);
    });
  }

  // The phone has sound and cannot get it out.
  let linkDown = false;
  function sayLink(up) {
    linkDown = !up;
    meter.setBroken(linkDown);
    if (ui.hostStage.dataset.state !== 'live') return; // still being checked
    if (up) { goLive(); return; }
    ui.hostStage.dataset.link = 'down';
    ui.hostTitle.textContent = 'صدا به مهمان‌ها نمی‌رسه';
    ui.hostStatus.textContent = 'اینترنت گوشی قطع یا ضعیفه. خودمون دوباره وصل می‌شیم.';
  }

  async function startNativeShare() {
    const oneApp = ui.oneAppToggle.checked;
    ui.hostStatus.textContent = oneApp
      ? 'توی پنجره‌ی اندروید «یک برنامه» رو بزن و اپی رو انتخاب کن که آهنگ توشه.'
      : 'اندروید چند تا اجازه می‌خواد. آخرش «شروع» رو بزن.';
    try {
      await nativeAudio.startCapture({
        origin: window.location.origin,
        roomId: api.roomId,
        ...api.nativeCredentials(),
        bitrate: Math.min(128000, BITRATES[quality.quality]),
        oneApp,
      });
    } catch (e) {
      const [title, sub] = {
        unsupported: ['این اندروید صدای اپ‌ها رو نمی‌ده', 'از اندروید ۱۰ به بعد می‌شه. با همین گوشی می‌تونی یه فایل صوتی پخش کنی.'],
        failed: ['پخش شروع نشد', NATIVE_ENDINGS.error],
      }[e && e.code] || ['اجازه داده نشد', 'برای پخش صدای گوشی، اندروید باید اجازه‌ی ضبط صدا و صفحه رو بده. فقط صدا فرستاده می‌شه، نه تصویر.'];
      setStage(ui.hostStage, 'error');
      ui.hostTitle.textContent = title;
      ui.hostStatus.textContent = sub;
      return;
    }
    takeNativeShare(0);
    fillLabel('');
    announce(NATIVE_SHARE);
  }

  function takeNativeShare(elapsedMs) {
    nativeShare = true;
    base = { kind: 'app', stop: () => nativeAudio.stopCapture().catch(() => {}) };
    showSharingControls(true);
    timer.start(elapsedMs);
    startSignalCheck();
  }

  // -- keeping the room's idea of the share true --------------------------------

  // A request that gets lost here leaves the host "live" in a room that says
  // nothing is playing, or guests waiting on sound that ended. So it is told
  // until it hears, or until there is something newer to tell.
  async function tell(on, details) {
    const turn = ++telling;
    for (let wait = TELL_AGAIN_MS; turn === telling; wait = Math.min(wait * 2, TELL_AGAIN_MAX_MS)) {
      const res = await api.setSharing(on, details);
      if (res && res.status !== 429 && res.status < 500) return;
      await new Promise((r) => { setTimeout(r, wait); });
    }
  }
  const announce = (details) => { onAir = details; return tell(true, details); };

  // The room just told us what it believes. After a reload mid-share it still
  // says "sharing", and guests sit waiting for a page that no longer has a sound
  // to give. On a phone the sound may be going out all the same: the capture is
  // the app's, not the page's.
  async function reconcile({ isSharing: roomSays, sharingElapsedMs }) {
    if (onAir) { if (!roomSays) tell(true, onAir); return; }
    if (canCaptureNativeAudio && !isSharing()) {
      const phone = await nativeAudio.isAvailable().catch(() => ({}));
      if (phone.capturing && !isSharing()) {
        // Older apps do not say which room; they can only have been in this one.
        if (roomSays && (!phone.roomId || phone.roomId === api.roomId)) {
          onAir = NATIVE_SHARE;
          takeNativeShare(sharingElapsedMs || 0);
          return;
        }
        nativeAudio.stopCapture().catch(() => {});
      }
    }
    if (roomSays && !isSharing()) tell(false);
  }

  // -- getting a sound -------------------------------------------------------

  // Hands back { stream, kind, stop }, or null having already explained on the
  // stage what went wrong.
  async function captureScreenAudio() {
    let stream;
    // Keep this page in front once the picker closes, so the host watches the
    // signal check instead of being thrown into the music tab mid-way.
    const controller = typeof CaptureController !== 'undefined' ? new CaptureController() : undefined;
    const ask = (audio) => navigator.mediaDevices.getDisplayMedia({
      video: true, audio, ...(controller ? { controller } : {}),
    });
    try {
      stream = await ask(MUSIC_AUDIO);
    } catch (e) {
      if (e && e.name === 'NotAllowedError') return refuse();
      try {
        // Some browsers reject the constrained form outright; plain audio is
        // still far better than no sharing at all.
        stream = await ask(true);
      } catch (e2) {
        return refuse();
      }
    }
    try { if (controller && controller.setFocusBehavior) controller.setFocusBehavior('no-focus-change'); } catch (e) { /* too late or unsupported */ }

    // We only want audio — the browser forces a video track through this API
    // even for tab/audio-only sharing, so we drop it immediately.
    const video = stream.getVideoTracks()[0];
    const surface = video && video.getSettings ? video.getSettings().displaySurface : '';
    stream.getVideoTracks().forEach((t) => t.stop());
    const audioTracks = stream.getAudioTracks();
    if (audioTracks.length === 0) {
      if (!isSharing()) setStage(ui.hostStage, 'error');
      ui.hostTitle.textContent = isSharing() ? 'هنوز داری همون قبلی رو پخش می‌کنی' : 'این منبع صدا نداشت';
      ui.hostStatus.textContent = 'کلید صدا تو پنجره‌ی انتخاب روشن نبود. دوباره امتحان کن و این بار «Share tab audio» یا «Share system audio» رو روشن کن.';
      return null;
    }
    const tracks = new MediaStream(audioTracks);
    return {
      stream: tracks,
      kind: surface === 'browser' ? 'tab' : 'screen',
      stop: () => tracks.getTracks().forEach((t) => t.stop()),
    };

    function refuse() {
      if (!isSharing()) setStage(ui.hostStage, 'error');
      if (!isSharing()) {
        ui.hostTitle.textContent = 'دسترسی به صدا داده نشد';
        ui.hostStatus.textContent = 'یا پنجره‌ی انتخاب رو بستی، یا این مرورگر این کار رو بلد نیست. پخش صدای تب فقط از Chrome یا Edge روی کامپیوتر ممکنه.';
      }
      return null;
    }
  }

  // A file from this device, played through Web Audio so it becomes a stream.
  // The host hears it too: they are its player.
  async function captureFile(file) {
    if (!file || !canShareFile) return null;
    const ctx = new AudioCtx();
    const element = new Audio();
    element.src = URL.createObjectURL(file);
    element.preload = 'auto';
    const source = ctx.createMediaElementSource(element);
    const dest = ctx.createMediaStreamDestination();
    source.connect(dest);
    source.connect(ctx.destination);
    try {
      await ctx.resume();
      await element.play();
    } catch (e) {
      ctx.close();
      setStage(ui.hostStage, 'error');
      ui.hostTitle.textContent = 'این فایل پخش نشد';
      ui.hostStatus.textContent = 'شاید قالبش رو این مرورگر نمی‌شناسه. یه فایل mp3 یا m4a امتحان کن.';
      return null;
    }
    const name = file.name.replace(/\.[a-z0-9]{2,5}$/i, '');
    element.addEventListener('ended', () => {
      ui.hostStatus.textContent = 'فایل تموم شد. یه فایل دیگه انتخاب کن یا دوباره پخشش کن.';
      ui.filePlayBtn.textContent = 'پخش دوباره';
    });
    return {
      stream: dest.stream,
      kind: 'file',
      name,
      element,
      stop: () => {
        element.pause();
        URL.revokeObjectURL(element.src);
        ctx.close();
      },
    };
  }

  // -- what guests receive ---------------------------------------------------

  // Re-points every guest at a new stream without tearing anything down:
  // from the guest's side the sound simply changes.
  async function setOutgoing(stream) {
    outgoing = stream;
    const track = stream.getAudioTracks()[0];
    await Promise.all([...peers.values()].map(async (pc) => {
      const sender = pc.getSenders().find((s) => s.track && s.track.kind === 'audio');
      if (sender && sender.replaceTrack) await sender.replaceTrack(track).catch(() => {});
    }));
    relayStream(stream);
    meter.attach(stream);
  }

  // Whatever is on — the picked sound, the voice, or both — as one stream.
  async function refreshOutgoing() {
    const previousMixer = mixer;
    mixer = null;
    let stream = null;
    if (base && voice) {
      const ctx = new AudioCtx();
      const dest = ctx.createMediaStreamDestination();
      ctx.createMediaStreamSource(base.stream).connect(dest);
      ctx.createMediaStreamSource(voice.stream).connect(dest);
      await ctx.resume().catch(() => {});
      mixer = { ctx };
      stream = dest.stream;
    } else if (base) {
      stream = base.stream;
    } else if (voice) {
      stream = voice.stream;
    }
    if (stream) await setOutgoing(stream);
    if (previousMixer) previousMixer.ctx.close();
  }

  function dropVoice() {
    if (voice) voice.stream.getTracks().forEach((t) => t.stop());
    voice = null;
    ui.micToggle.checked = false;
  }

  async function setVoice(on) {
    const turn = ++voiceTurn;
    if (!on) {
      if (!voice) return;
      dropVoice();
      // Talking was all there was: switching it off is stopping.
      if (base) await refreshOutgoing();
      else stopSharing();
      updateMicLabel();
      return;
    }
    if (voice) return;
    let stream;
    try {
      // Speech settings are right here: this is a voice, not the music.
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch (e) {
      if (turn !== voiceTurn) return;
      ui.micToggle.checked = false;
      notices.showError('دسترسی به میکروفون داده نشد. اجازه‌ی میکروفون رو تو تنظیمات مرورگر بده.');
      return;
    }
    // Switched off, or the room left, while the browser was still asking: a
    // microphone must never be on with its switch off.
    if (turn !== voiceTurn) { stream.getTracks().forEach((t) => t.stop()); return; }
    voice = { stream };
    const alreadyOn = isSharing();
    await refreshOutgoing();
    // Nothing picked yet: the voice goes out on its own.
    if (!alreadyOn) await goOnAir('mic');
    updateMicLabel();
  }

  function updateMicLabel() {
    const [name, hint] = base
      ? ['صدای خودم هم پخش بشه', 'با هدفون، وگرنه مهمان‌ها اکو می‌شنون.']
      : voice
        ? ['میکروفون روشنه', 'مهمان‌ها صدات رو می‌شنون. هر وقت خواستی آهنگ رو هم انتخاب کن.']
        : ['با میکروفون حرف بزنم', ''];
    ui.micText.textContent = name;
    ui.micHint.textContent = hint;
  }

  // -- the signal check ------------------------------------------------------

  function startSignalCheck() {
    clearInterval(signalTimer);
    const started = Date.now();
    let warned = false;
    setStage(ui.hostStage, 'connecting');
    ui.hostTitle.textContent = 'داریم گوش می‌دیم...';
    ui.hostStatus.textContent = 'چند ثانیه صبر کن تا مطمئن شیم صدا میاد.';
    signalTimer = setInterval(() => {
      if (!isSharing()) { clearInterval(signalTimer); return; }
      if (meter.level() > SIGNAL_THRESHOLD) {
        clearInterval(signalTimer);
        goLive();
        watchForQuiet();
        return;
      }
      if (!warned && Date.now() - started > SIGNAL_CHECK_MS) {
        warned = true;
        report('share-silent');
        setStage(ui.hostStage, 'error');
        ui.hostTitle.textContent = 'صدایی نمیاد';
        ui.hostStatus.textContent = !base && voice
          ? 'میکروفون صدایی نمی‌گیره. یه چیزی بگو؛ اگه باز هم نیومد، اجازه‌ی میکروفون رو چک کن.'
          : base && base.kind === 'file'
          ? 'فایل پخش نمی‌شه یا خیلی آرومه.'
          : base && base.kind === 'app'
          ? 'یا الان چیزی پخش نمی‌شه، یا اون اپ اجازه نمی‌ده صداش گرفته بشه. Spotify و SoundCloud روی گوشی این‌طورین؛ آهنگ‌هاشون رو از کامپیوتر پخش کن.'
          : 'یا کلید صدا تو پنجره‌ی انتخاب روشن نبود، یا تو اون تب الان چیزی پخش نمی‌شه. یه آهنگ پخش کن؛ اگه باز هم نیومد، «تعویض منبع صدا» رو بزن.';
        // Keep listening: the moment something plays, this turns live.
      }
    }, SIGNAL_POLL_MS);
  }

  // A song that ended, a paused player, a call that stopped the music: guests
  // hear nothing, and the host's page went on saying "live".
  function watchForQuiet() {
    let loudAt = Date.now();
    signalTimer = setInterval(() => {
      if (!isSharing()) { clearInterval(signalTimer); return; }
      countHeard();
      if (meter.level() > SIGNAL_THRESHOLD) {
        loudAt = Date.now();
        if (quiet) goLive();
      } else if (!quiet && !linkDown && Date.now() - loudAt > QUIET_AFTER_MS) {
        quiet = true;
        ui.hostTitle.textContent = 'زنده، ولی ساکت';
        ui.hostStatus.textContent = 'الان چیزی پخش نمی‌شه. آهنگ رو که بزنی، مهمان‌ها دوباره می‌شنون.';
      }
    }, QUIET_POLL_MS);
  }

  // How many are hearing this right now, by either path: being in the room is
  // not the same thing.
  let heardBy = 0;
  const hearing = () => [...peers.values()].filter((pc) => pc.connectionState === 'connected').length + relayDemand;
  const heardText = () => (heardBy === 0 ? 'هنوز کسی گوش نمی‌ده. لینک رو بفرست.'
    : heardBy === 1 ? 'یک نفر داره می‌شنوه.' : `${faDigits(heardBy)} نفر دارن می‌شنون.`);
  // The two halves of the strip are explained during the first share, until the
  // lower one has had its colour for a moment; after that it speaks for itself.
  let explaining = !prefs.sharedBefore();
  function explainStrip() {
    if (!explaining) return;
    show(ui.hostMeterHint, true, '');
    if (heardBy === 0) return;
    explaining = false;
    setTimeout(() => show(ui.hostMeterHint, false), EXPLAINED_MS);
  }
  function countHeard() {
    const now = hearing();
    meter.setHeard(now > 0);
    if (now === heardBy) return;
    heardBy = now;
    explainStrip();
    if (base && ui.hostStage.dataset.state === 'live' && !quiet && !linkDown) ui.hostStatus.textContent = heardText();
  }

  function goLive() {
    quiet = false;
    delete ui.hostStage.dataset.link;
    countHeard();
    explainStrip();
    prefs.setSharedBefore();
    setStage(ui.hostStage, 'live');
    ui.hostTitle.textContent = base ? 'زنده: داری پخش می‌کنی' : 'زنده: صدات می‌ره';
    ui.hostStatus.textContent = base
      ? heardText()
      : 'مهمان‌ها صدات رو می‌شنون. آهنگ رو که انتخاب کنی، با صدات قاطی می‌شه.';
    if (linkDown) sayLink(false);
  }

  // -- starting and stopping ---------------------------------------------------

  function showSharingControls(sharing) {
    // Until a sound is picked — talking or not — picking one is the point.
    const picking = !base && !nativeShare;
    show(ui.startShareBtn, picking && canCaptureSystemAudio);
    show(ui.fileShareLabel, picking && canShareFile, 'flex');
    // Natively there is nothing to switch to and no stream to mix into: the
    // phone shares whatever plays, whichever app plays it.
    show(ui.switchSourceBtn, !!base && !nativeShare);
    show(ui.stopShareBtn, sharing);
    ui.stopShareBtn.classList.toggle('is-alone', !base || nativeShare);
    // Read before starting; in the way of everything else after.
    show(ui.hostPlatformNote, !sharing && !!ui.hostPlatformNote.textContent);
    show(ui.hostLiveBox, sharing);
    show(ui.nowPlayingField, sharing, 'flex');
    show(ui.micRow, !nativeShare && !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia), 'flex');
    show(ui.hostRehearsal, picking && canCaptureSystemAudio && !canCaptureNativeAudio);
    show(ui.fileControls, !!base && base.kind === 'file', 'flex');
    // What the phone's apps play has no other way out than the server.
    show(ui.directOnlyRow, !nativeShare, 'flex');
    updateMicLabel();
  }

  // Telling the room something is on, the first time anything is.
  async function goOnAir(kind) {
    showSharingControls(true);
    timer.start(0);
    stats.start();
    startSignalCheck();
    const { format: relayFormat } = await relayEncodingReady;
    if (isSharing()) await announce({ relayFormat, source: kind });
  }

  async function begin(source) {
    // Already talking: the sound joins the voice, and nobody reconnects.
    if (isSharing()) { await replaceBase(source); return; }
    base = source;
    // The user can also stop it from the browser's own sharing bar.
    source.stream.getAudioTracks()[0].addEventListener('ended', () => { if (base === source) stopSharing(); });

    await refreshOutgoing();
    fillLabel(source.name || '');
    ui.filePlayBtn.textContent = 'مکث';
    ui.fileName.textContent = source.name || '';
    await goOnAir(source.kind);
    // A file names itself; a tab does not.
    if (source.name && base === source) api.setNowPlaying(source.name);
  }

  async function startSharing() {
    if (canCaptureNativeAudio) {
      // The app's capture posts to the relay itself; the page's own voice
      // stream cannot ride along with it.
      if (voice) {
        await setVoice(false);
        notices.showInfo('میکروفون خاموش شد؛ حالا صدای گوشی پخش می‌شه.');
      }
      await startNativeShare();
      return;
    }
    ui.hostStatus.textContent = 'منتظر انتخاب تب...';
    const source = await captureScreenAudio();
    if (source) await begin(source);
  }

  // Moving from one tab to another used to mean stopping and starting, which
  // tore down every peer connection and made each guest reconnect. Replacing
  // the sender's track keeps the same connections and the same session.
  async function switchSource() {
    if (!isSharing()) return;
    if (base && base.kind === 'file') { ui.fileInput.click(); return; }
    const source = await captureScreenAudio();
    if (source) await replaceBase(source);
  }

  async function replaceBase(source) {
    const previous = base;
    base = source;
    source.stream.getAudioTracks()[0].addEventListener('ended', () => { if (base === source) stopSharing(); });
    await refreshOutgoing();
    if (previous) previous.stop();
    showSharingControls(true);
    ui.fileName.textContent = source.name || '';
    ui.filePlayBtn.textContent = 'مکث';
    if (source.name) { fillLabel(source.name); api.setNowPlaying(source.name); }
    startSignalCheck();
    notices.showInfo(previous ? 'منبع صدا عوض شد. مهمان‌ها قطع نشدن.' : 'آهنگ هم اضافه شد. مهمان‌ها قطع نشدن.');
  }

  // Drops the capture and every connection without touching the UI, so both
  // "stop sharing" and "you are not the host any more" can reuse it.
  function teardownMedia() {
    clearInterval(signalTimer);
    voiceTurn++;
    onAir = null;
    telling++;
    dropVoice();
    if (mixer) { mixer.ctx.close(); mixer = null; }
    if (base) base.stop();
    base = null;
    nativeShare = false;
    linkDown = false;
    delete ui.hostStage.dataset.link;
    outgoing = null;
    relayStream(null);
    for (const pc of peers.values()) pc.close();
    peers.clear();
    meter.stop();
    timer.stop();
    stats.stop();
  }

  function stopSharing() {
    if (!isSharing()) return;
    teardownMedia();
    showSharingControls(false);
    setStage(ui.hostStage, 'idle');
    ui.hostTitle.textContent = 'تو میزبان این اتاقی';
    ui.hostStatus.textContent = 'پخش متوقف شد. هر وقت خواستی دوباره شروع کن.';
    tell(false);
  }

  // -- signaling -----------------------------------------------------------

  async function handleOffer(guestId, offerSdp) {
    // Not sharing, or sharing natively (relay only): nothing to answer with.
    if (!outgoing) return;

    const existing = peers.get(guestId);
    if (existing) existing.close();

    const pc = new RTCPeerConnection(await rtcConfig);
    peers.set(guestId, pc);
    outgoing.getTracks().forEach((track) => pc.addTrack(track, outgoing));

    pc.onicecandidate = (e) => { if (e.candidate) api.signal(guestId, 'ice', e.candidate); };
    // Now that a guest leaving the room no longer closes their connection, the
    // connection itself has to say when it is really finished.
    pc.onconnectionstatechange = () => {
      if (peers.get(guestId) !== pc) return;
      if (DEAD_STATES.includes(pc.connectionState)) {
        pc.close();
        peers.delete(guestId);
      }
    };

    // An offer is another browser's text: one that does not parse costs that
    // guest their connection, never the host's page.
    try {
      await pc.setRemoteDescription({ type: 'offer', sdp: offerSdp });
      const answer = await pc.createAnswer();
      answer.sdp = quality.tuneOpus(answer.sdp);
      await pc.setLocalDescription(answer);
      // The answer first: candidates are already on their way, and mean nothing
      // to the guest without it.
      api.signal(guestId, 'answer', answer.sdp);
      await quality.applyTo(pc, guestId);
    } catch (e) {
      pc.close();
      if (peers.get(guestId) === pc) peers.delete(guestId);
    }
  }

  function handleIce(guestId, candidate) {
    const pc = peers.get(guestId);
    if (pc && candidate) pc.addIceCandidate(candidate).catch(() => {});
  }

  // A guest asking to be sent less.
  function handleQualityRequest(guestId, cap) {
    if (!quality.rememberCap(guestId, cap)) return;
    const pc = peers.get(guestId);
    if (pc) quality.applyTo(pc, guestId);
  }

  function handlePeerLeft(guestId, force) {
    const pc = peers.get(guestId);
    if (!pc) return;
    // Membership is tracked over the event stream, but the audio does not
    // travel over it. A phone whose screen locks drops its stream within
    // seconds while the media path keeps playing perfectly — and closing the
    // connection here is what actually cut the audio a few seconds after the
    // screen went off. The connection's own state is the authority on whether
    // it is dead, unless we removed them on purpose (`force`).
    if (!force && ALIVE_STATES.includes(pc.connectionState)) return;
    pc.close();
    peers.delete(guestId);
    quality.forget(guestId);
  }

  // -- host-only controls --------------------------------------------------

  // What is playing keeps itself, the way the name does: a moment after the
  // typing stops, or as soon as the field is left.
  let labelTimer = null;
  let labelSent = '';
  function fillLabel(text) {
    clearTimeout(labelTimer);
    ui.nowPlayingInput.value = text;
    labelSent = text;
  }
  async function sendLabel() {
    clearTimeout(labelTimer);
    const text = ui.nowPlayingInput.value.trim();
    // Hiding the field takes the focus from it: that is not someone leaving it.
    if (text === labelSent || !isSharing()) return;
    labelSent = text;
    if (!(await api.setNowPlaying(text)) && labelSent === text) labelSent = null; // lost: the next one may be the same
  }

  function pushSettings() {
    api.updateSettings({
      locked: ui.lockToggle.checked,
      closeOnHostLeave: !ui.handOverToggle.checked,
      relayAllowed: !ui.directOnlyToggle.checked,
    });
  }

  ui.startShareBtn.addEventListener('click', startSharing);
  ui.switchSourceBtn.addEventListener('click', switchSource);
  ui.stopShareBtn.addEventListener('click', stopSharing);
  ui.nowPlayingInput.addEventListener('input', () => {
    clearTimeout(labelTimer);
    labelTimer = setTimeout(sendLabel, LABEL_DEBOUNCE_MS);
  });
  ui.nowPlayingInput.addEventListener('blur', sendLabel);
  ui.nowPlayingInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') sendLabel(); });
  ui.lockToggle.addEventListener('change', pushSettings);
  ui.handOverToggle.addEventListener('change', pushSettings);
  ui.directOnlyToggle.addEventListener('change', pushSettings);
  ui.micToggle.addEventListener('change', () => setVoice(ui.micToggle.checked));

  ui.fileInput.addEventListener('change', async () => {
    const file = ui.fileInput.files && ui.fileInput.files[0];
    ui.fileInput.value = ''; // the same file again must fire `change` again
    if (!file) return;
    const source = await captureFile(file);
    if (!source) return;
    if (base) await replaceBase(source);
    else await begin(source);
  });

  ui.filePlayBtn.addEventListener('click', () => {
    if (!base || !base.element) return;
    const el = base.element;
    if (el.paused || el.ended) {
      if (el.ended) el.currentTime = 0;
      el.play().catch(() => {});
      ui.filePlayBtn.textContent = 'مکث';
    } else {
      el.pause();
      ui.filePlayBtn.textContent = 'ادامه';
    }
  });

  // The host's name goes into the link preview, so it is asked for next to
  // the invite rather than tucked away.
  let nameTimer = null;
  ui.hostNameInput.value = prefs.name();
  ui.hostNameInput.addEventListener('input', () => {
    prefs.setName(ui.hostNameInput.value);
    clearTimeout(nameTimer);
    nameTimer = setTimeout(() => api.setName(ui.hostNameInput.value), NAME_DEBOUNCE_MS);
  });

  // What an app plays goes out through the server, which carries 128 at most.
  const QUALITY_HINTS = {
    high: canCaptureNativeAudio
      ? 'صدای اپ‌ها حداکثر با ۱۲۸ کیلوبیت می‌ره، فایل با ۲۵۶.'
      : '۲۵۶ کیلوبیت. به مهمانی که با گوشی گوش می‌ده حداکثر ۱۲۸ می‌رسه.',
    normal: '۱۲۸ کیلوبیت.',
    low: '۶۴ کیلوبیت، برای وقتی که اینترنت تو یا مهمان ضعیفه.',
  };
  const showQuality = () => { ui.quality.value = quality.quality; ui.qualityHint.textContent = QUALITY_HINTS[quality.quality]; };
  showQuality();
  ui.quality.onChange(() => {
    quality.quality = ui.quality.value;
    showQuality();
    onQualityChange(quality.quality); // remembered for the next room
    if (relay) relay.setQuality(BITRATES[quality.quality]);
    if (nativeShare && nativeAudio.setQuality) nativeAudio.setQuality({ bitrate: Math.min(128000, BITRATES[quality.quality]) }).catch(() => {});
    for (const [guestId, pc] of peers) quality.applyTo(pc, guestId);
  });

  // The rehearsal opens by itself the first time; after a share has worked
  // once, it waits behind its summary line.
  ui.hostRehearsal.open = !prefs.sharedBefore();

  // Android hides notifications from a capture of the whole screen, and not from
  // a capture of one app; the sound is that of every app either way. An app
  // older than this cannot ask for it and does not say it can.
  if (canCaptureNativeAudio) {
    ui.oneAppToggle.checked = prefs.oneApp();
    ui.oneAppToggle.addEventListener('change', () => prefs.setOneApp(ui.oneAppToggle.checked));
    nativeAudio.isAvailable().then(({ oneApp }) => {
      show(ui.oneAppRow, !!oneApp, 'flex');
      if (!oneApp) ui.oneAppToggle.checked = false;
    }, () => {});
  }

  // A phone can only play a file of its own into the room; say so plainly
  // instead of offering a button that fails after a permission prompt.
  if (canCaptureNativeAudio) {
    ui.startShareBtn.textContent = 'پخش صدای گوشی';
    ui.fileShareText.textContent = 'یا یه فایل صوتی از گوشی';
    ui.hostPlatformNote.textContent = 'صدای تلگرام، مرورگر و بیشتر اپ‌ها پخش می‌شه. Spotify و SoundCloud روی گوشی اجازه نمی‌دن؛ برای اونا همین اتاق رو روی کامپیوتر باز کن. فقط صدا فرستاده می‌شه، نه تصویر.';
  } else if (!canCaptureSystemAudio) {
    ui.fileShareLabel.classList.replace('btn-secondary', 'btn-primary');
    ui.fileShareText.textContent = 'یه فایل صوتی از گوشیت پخش کن';
    ui.hostPlatformNote.textContent = 'مرورگر گوشی صدای اپ‌های دیگه رو نمی‌ده. برای پخش هرچی گوش می‌دی، همین اتاق رو روی کامپیوتر باز کن.';
  }
  showSharingControls(false);

  return {
    peers,
    isSharing,
    handleOffer,
    handleIce,
    handleQualityRequest,
    handlePeerLeft,
    handleRelayDemand(count) {
      relayDemand = count || 0;
      if (relay) relay.setDemand(relayDemand);
      if (isSharing()) countHeard();
    },
    reconcile,

    applySettings(settings) {
      if (!settings) return;
      ui.lockToggle.checked = !!settings.locked;
      if (typeof settings.closeOnHostLeave === 'boolean') ui.handOverToggle.checked = !settings.closeOnHostLeave;
      if (typeof settings.relayAllowed === 'boolean') ui.directOnlyToggle.checked = !settings.relayAllowed;
    },

    // Our own name, once the room knows us: the link preview uses it.
    announceName() {
      if (ui.hostNameInput.value) api.setName(ui.hostNameInput.value);
    },

    // Taking the room over, from a hand-over or the previous host leaving.
    activate({ fresh = false } = {}) {
      if (!fresh) return;
      setStage(ui.hostStage, 'idle');
      ui.hostTitle.textContent = 'حالا تو میزبانی';
      ui.hostStatus.textContent = 'هنوز چیزی پخش نمی‌شه.';
      showSharingControls(false);
    },

    // Handing it to someone else: the media goes, the UI resets, and whoever
    // owns the page turns us back into a listener.
    deactivate() {
      teardownMedia();
      showSharingControls(false);
    },

    endRoom() { teardownMedia(); },
  };
}
