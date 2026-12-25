package ir.hearwithme.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioPlaybackCaptureConfiguration;
import android.media.AudioRecord;
import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaFormat;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.Process;
import android.os.SystemClock;

import androidx.annotation.RequiresApi;
import androidx.core.app.NotificationCompat;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;

/**
 * The phone as a host: capturing what other apps play and feeding the room's
 * screen-off relay with it, exactly as a desktop browser host does.
 *
 *   AudioPlaybackCapture → PCM 48kHz stereo → MediaCodec AAC-LC → ADTS frames
 *   → {@link RelayUplink}, a quarter second at a time
 *
 * ADTS because every phone plays an ADTS stream and a listener can start at any
 * frame (see public/shared/relay-framing.js on the web side).
 *
 * What the page is told, through {@link Listener#onState}:
 *   capturing            sound is being read (also: it came back after "silent")
 *   failed               it never started
 *   silent               nothing but silence for a while
 *   link up | down       the sound does, or does not, get out of the phone
 *   stopped <why>        it is over: stopped-by-user, projection-ended, room-gone,
 *                        read-error or destroyed
 */
public class CaptureService extends Service {

    public interface Listener {
        void onLevel(float level);
        void onState(String state, String detail);
    }

    /** Who is sharing, and where: a page that was reloaded picks its room up from this. */
    static final class Host {
        final String origin;
        final String roomId;
        final String clientId;
        final String secret;
        Host(String origin, String roomId, String clientId, String secret) {
            this.origin = origin;
            this.roomId = roomId;
            this.clientId = clientId;
            this.secret = secret;
        }
    }

    static volatile Listener listener;
    static volatile Host host;                      // null while nothing is shared
    static volatile int wantedBitrate = 128000;     // the host's own choice; the network may allow less

    static final String ACTION_STOP = "ir.hearwithme.app.STOP_CAPTURE";
    static final String EXTRA_RESULT_CODE = "resultCode";
    static final String EXTRA_RESULT_DATA = "resultData";
    static final String EXTRA_ORIGIN = "origin";
    static final String EXTRA_ROOM = "roomId";
    static final String EXTRA_CLIENT = "clientId";
    static final String EXTRA_SECRET = "secret";

    private static final String CHANNEL = "capture";
    private static final int NOTIFICATION_ID = 7001;
    private static final int SAMPLE_RATE = 48000;
    private static final int CHANNELS = 2;
    private static final int BYTES_PER_SECOND = SAMPLE_RATE * CHANNELS * 2;
    private static final int FRAMES_PER_UPLOAD = 12;      // 12 × 21.3ms ≈ a quarter second
    private static final float SILENCE = 0.01f;           // about -40 dBFS
    private static final long SILENT_AFTER_MS = 6000;
    private static final long LEVEL_EVERY_MS = 100;
    private static final long LINK_DOWN_AFTER_MS = 4000;  // listeners have about this much in hand; a shorter break is nobody's business

    private final Handler main = new Handler(Looper.getMainLooper());
    // Everything below belongs to the main thread; a Session has threads of its own.
    private Session session;
    private boolean linkDown = false;
    private final Runnable sayLinkDown = () -> showLink(true);
    private PowerManager.WakeLock wakeLock;
    private WifiManager.WifiLock wifiLock;
    private ConnectivityManager.NetworkCallback networkWatch;

    @Override
    public IBinder onBind(Intent intent) { return null; }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null || ACTION_STOP.equals(intent.getAction())) {
            shutDown("stopped-by-user");
            return START_NOT_STICKY;
        }

        Host asked = new Host(intent.getStringExtra(EXTRA_ORIGIN), intent.getStringExtra(EXTRA_ROOM),
            intent.getStringExtra(EXTRA_CLIENT), intent.getStringExtra(EXTRA_SECRET));
        if (session != null) {
            // Asked for again, with a fresh permission: this one replaces it.
            session.end(!asked.roomId.equals(session.host.roomId));
            session = null;
        }
        try {
            // The foreground service has to exist, with the projection type, before
            // the projection may be taken (Android 14+).
            enterForeground();
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) throw new IllegalStateException("Android 10 or later");
            MediaProjectionManager manager = (MediaProjectionManager) getSystemService(Context.MEDIA_PROJECTION_SERVICE);
            Intent data = intent.getParcelableExtra(EXTRA_RESULT_DATA);
            MediaProjection projection = manager.getMediaProjection(intent.getIntExtra(EXTRA_RESULT_CODE, 0), data);
            Session fresh = new Session(asked, projection);
            fresh.start();
            session = fresh;
            holdAwake();
            watchNetwork();
            host = asked;
            linkDown = false;
            emitState("capturing", "");
        } catch (Exception e) {
            emitState("failed", e.getClass().getSimpleName() + ": " + e.getMessage());
            shutDown("failed");
        }
        return START_NOT_STICKY;
    }

    private void enterForeground() {
        Notification notification = buildNotification();
        if (Build.VERSION.SDK_INT < 29) { startForeground(NOTIFICATION_ID, notification); return; }
        int projection = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION;
        if (Build.VERSION.SDK_INT >= 30) {
            try {
                startForeground(NOTIFICATION_ID, notification, projection | ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
                return;
            } catch (RuntimeException e) {
                // Some phones refuse the microphone type to an app that is no longer
                // in front. The projection alone still carries the capture.
            }
        }
        startForeground(NOTIFICATION_ID, notification, projection);
    }

    // -- one share, from permission to the end -----------------------------------

    /**
     * Owns the recorder, the encoder and the uplink. Once its thread runs, that thread
     * is the one that lets the first two go, so nothing is released under a read.
     */
    @RequiresApi(Build.VERSION_CODES.Q)
    private final class Session {
        final Host host;
        private final MediaProjection projection;
        private final MediaProjection.Callback onProjectionStop = new MediaProjection.Callback() {
            // The system ended it, or the person did, from the status bar.
            @Override public void onStop() { endedItself("projection-ended"); }
        };
        private final RelayUplink uplink;
        private volatile AudioRecord record;
        private MediaCodec codec;
        private BitrateLadder ladder;
        private int ceiling;
        private volatile boolean over = false;

        // Encoded frames on their way to being a quarter second.
        private final ByteArrayOutputStream batch = new ByteArrayOutputStream();
        private int framesInBatch = 0;
        private final MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
        private long presentationUs = 0;

        Session(Host host, MediaProjection projection) {
            this.host = host;
            this.projection = projection;
            this.uplink = new RelayUplink(host.origin, host.roomId, host.clientId, host.secret, System.currentTimeMillis(),
                new RelayUplink.Events() {
                    @Override public void onLink(boolean up) { main.post(() -> { if (isCurrent()) linkChanged(up); }); }
                    @Override public void onRefused(int status) { endedItself("room-gone"); }
                });
        }

        private boolean isCurrent() { return session == this && !over; }

        private void endedItself(String why) { main.post(() -> { if (isCurrent()) shutDown(why); }); }

        void start() throws IOException {
            // Required before capturing on Android 14+.
            projection.registerCallback(onProjectionStop, main);
            try {
                record = newRecorder();
                ceiling = wantedBitrate;
                ladder = new BitrateLadder(ceiling);
                codec = newEncoder(ladder.bitrate());
                record.startRecording();
                if (record.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) throw new IllegalStateException("the recorder did not start");
            } catch (IOException | RuntimeException e) {
                release();
                letProjectionGo();
                throw e;
            }
            uplink.start();
            new Thread(this::run, "hwm-capture").start();
        }

        /** `tellRoom`: nothing follows this share, so the guests should hear that it is over. */
        void end(boolean tellRoom) {
            if (over) return;
            over = true;
            uplink.close(tellRoom);
            // Wakes the capture thread if it is waiting for sound.
            AudioRecord reading = record;
            if (reading != null) try { reading.stop(); } catch (RuntimeException ignored) { }
            letProjectionGo();
        }

        private void letProjectionGo() {
            projection.unregisterCallback(onProjectionStop);
            try { projection.stop(); } catch (RuntimeException ignored) { }
        }

        private AudioRecord newRecorder() {
            AudioPlaybackCaptureConfiguration config = new AudioPlaybackCaptureConfiguration.Builder(projection)
                .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
                .addMatchingUsage(AudioAttributes.USAGE_GAME)
                .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN)
                .build();
            AudioFormat format = new AudioFormat.Builder()
                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .setSampleRate(SAMPLE_RATE)
                .setChannelMask(AudioFormat.CHANNEL_IN_STEREO)
                .build();
            int least = AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_STEREO, AudioFormat.ENCODING_PCM_16BIT);
            return new AudioRecord.Builder()
                .setAudioFormat(format)
                // A whole second: a phone with the screen off can leave this app
                // without a processor for longer than a small buffer lasts, and
                // what does not fit is a hole in the song.
                .setBufferSizeInBytes(Math.max(least * 2, BYTES_PER_SECOND))
                .setAudioPlaybackCaptureConfig(config)
                .build();
        }

        private MediaCodec newEncoder(int bitrate) throws IOException {
            MediaFormat aac = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_AAC, SAMPLE_RATE, CHANNELS);
            aac.setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC);
            aac.setInteger(MediaFormat.KEY_BIT_RATE, bitrate);
            aac.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 16384);
            MediaCodec fresh = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_AAC);
            try {
                fresh.configure(aac, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
                fresh.start();
                return fresh;
            } catch (RuntimeException e) {
                fresh.release();
                throw e;
            }
        }

        private void run() {
            Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO);
            try {
                loop();
            } catch (RuntimeException e) {
                // A codec or recorder that died mid-share (MediaCodec.CodecException
                // and friends): the share is over, the app is not.
                endedItself("read-error");
            } finally {
                release();
            }
        }

        private void release() {
            if (record != null) {
                try { record.stop(); } catch (RuntimeException ignored) { }
                record.release();
                record = null;
            }
            if (codec != null) {
                try { codec.stop(); } catch (RuntimeException ignored) { }
                codec.release();
                codec = null;
            }
        }

        private void loop() {
            byte[] pcm = new byte[4096];
            float windowPeak = 0;
            long lastLevelAt = 0;
            long loudAt = SystemClock.elapsedRealtime();
            boolean reportedSilent = false;

            while (!over) {
                int read = record.read(pcm, 0, pcm.length);
                if (over) return;
                // The recorder died (ERROR_DEAD_OBJECT and friends). Looping on it
                // would spin a core until the battery is flat.
                if (read < 0) { endedItself("read-error"); return; }
                if (read == 0) continue;

                // The level, read from the real samples: the page draws its meter
                // from this and decides "no sound" from it.
                float peak = 0;
                for (int i = 0; i + 1 < read; i += 2) {
                    short sample = (short) ((pcm[i] & 0xff) | (pcm[i + 1] << 8));
                    float v = Math.abs(sample) / 32768f;
                    if (v > peak) peak = v;
                }
                windowPeak = Math.max(windowPeak, peak);
                long now = SystemClock.elapsedRealtime();
                if (now - lastLevelAt >= LEVEL_EVERY_MS) {
                    Listener l = listener;
                    if (l != null) l.onLevel(windowPeak);
                    windowPeak = 0;
                    lastLevelAt = now;
                }
                if (peak > SILENCE) {
                    loudAt = now;
                    if (reportedSilent) { reportedSilent = false; emitState("capturing", ""); }
                } else if (!reportedSilent && now - loudAt > SILENT_AFTER_MS) {
                    // Usually an app that does not allow its sound to be shared.
                    reportedSilent = true;
                    emitState("silent", "");
                }

                int offset = 0;
                while (offset < read && !over) {
                    int index = codec.dequeueInputBuffer(10000);
                    if (index < 0) {
                        // The encoder is behind (a throttled CPU, screen off). Let it
                        // empty its output and try again: dropping this audio would
                        // cut a piece out of the song, which guests hear as a skip.
                        drain(0);
                        continue;
                    }
                    ByteBuffer in = codec.getInputBuffer(index);
                    if (in == null) break;
                    in.clear();
                    int length = Math.min(in.remaining(), read - offset);
                    in.put(pcm, offset, length);
                    codec.queueInputBuffer(index, 0, length, presentationUs, 0);
                    presentationUs += length * 1_000_000L / BYTES_PER_SECOND;
                    offset += length;
                }
                drain(0);
                keepBitrate(now);
            }
        }

        // The host's choice, or what the network allows of it.
        private void keepBitrate(long now) {
            int before = ladder.bitrate();
            if (wantedBitrate != ceiling) {
                ceiling = wantedBitrate;
                ladder = new BitrateLadder(ceiling);
            } else if (ladder.note(uplink.behindMs(), now) == 0) {
                return;
            }
            if (ladder.bitrate() == before) return;
            // An encoder keeps the bitrate it was made with, so this makes another.
            // The new one first: without it the old one simply goes on.
            MediaCodec fresh;
            try { fresh = newEncoder(ladder.bitrate()); } catch (IOException | RuntimeException e) { return; }
            finishEncoder();
            codec = fresh;
        }

        // Lets the encoder hand over what it still holds, then lets it go.
        private void finishEncoder() {
            try {
                int index = codec.dequeueInputBuffer(20000);
                if (index >= 0) {
                    codec.queueInputBuffer(index, 0, 0, presentationUs, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                    long until = SystemClock.elapsedRealtime() + 200;
                    while (!drain(10000) && SystemClock.elapsedRealtime() < until) { /* until its last frame */ }
                }
                codec.stop();
            } catch (RuntimeException ignored) { /* it is going away either way */ }
            codec.release();
        }

        // Takes what the encoder has ready. True once it has given its last frame.
        private boolean drain(long waitUs) {
            for (;;) {
                int out = codec.dequeueOutputBuffer(info, waitUs);
                if (out == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED || out == MediaCodec.INFO_OUTPUT_BUFFERS_CHANGED) continue;
                if (out < 0) return false;
                boolean last = (info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0;
                if ((info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) == 0 && info.size > 0) {
                    ByteBuffer encoded = codec.getOutputBuffer(out);
                    if (encoded != null) {
                        byte[] frame = new byte[info.size + 7];
                        writeAdtsHeader(frame, frame.length);
                        encoded.position(info.offset);
                        encoded.get(frame, 7, info.size);
                        batch.write(frame, 0, frame.length);
                        if (++framesInBatch >= FRAMES_PER_UPLOAD) {
                            uplink.offer(batch.toByteArray());
                            batch.reset();
                            framesInBatch = 0;
                        }
                    }
                }
                codec.releaseOutputBuffer(out, false);
                if (last) return true;
            }
        }
    }

    // ADTS: MPEG-4 AAC-LC, 48kHz (index 3), two channels, no CRC.
    private static void writeAdtsHeader(byte[] packet, int length) {
        int profile = 2;     // AAC LC
        int frequency = 3;   // 48000
        int channels = 2;
        packet[0] = (byte) 0xFF;
        packet[1] = (byte) 0xF1;
        packet[2] = (byte) (((profile - 1) << 6) + (frequency << 2) + (channels >> 2));
        packet[3] = (byte) (((channels & 3) << 6) + (length >> 11));
        packet[4] = (byte) ((length & 0x7FF) >> 3);
        packet[5] = (byte) (((length & 7) << 5) + 0x1F);
        packet[6] = (byte) 0xFC;
    }

    // -- the phone around it -------------------------------------------------------

    private void linkChanged(boolean up) {
        main.removeCallbacks(sayLinkDown);
        if (!up) main.postDelayed(sayLinkDown, LINK_DOWN_AFTER_MS);
        else if (linkDown) showLink(false);
    }

    // The host is usually looking at the app they share from, not at the page, so
    // the notification says it too.
    private void showLink(boolean down) {
        if (session == null) return;
        linkDown = down;
        emitState("link", down ? "down" : "up");
        ((NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE)).notify(NOTIFICATION_ID, buildNotification());
    }

    private void holdAwake() {
        if (wakeLock == null) {
            wakeLock = ((PowerManager) getSystemService(Context.POWER_SERVICE)).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "hearwithme:capture");
            wakeLock.setReferenceCounted(false);
        }
        wakeLock.acquire(6 * 60 * 60 * 1000L);
        if (wifiLock != null) return;
        // With the screen off the Wi-Fi radio otherwise dozes between packets.
        // HIGH_PERF is the one that holds with the screen off; from Android 14 the
        // system quietly gives LOW_LATENCY for it, which does not. There, the
        // uplink and the listeners' cushion are what ride out the doze.
        try {
            WifiManager wifi = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wifi == null) return;
            wifiLock = wifi.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "hearwithme:capture");
            wifiLock.setReferenceCounted(false);
            wifiLock.acquire();
        } catch (RuntimeException ignored) { /* a phone without Wi-Fi, or not allowed: carry on */ }
    }

    // Walking out of the Wi-Fi's reach leaves a connection that looks open and
    // carries nothing. Android knows the moment it moves to another network.
    private void watchNetwork() {
        if (networkWatch != null) return;
        ConnectivityManager networks = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
        ConnectivityManager.NetworkCallback watch = new ConnectivityManager.NetworkCallback() {
            private Network current;
            @Override public void onAvailable(Network network) {
                main.post(() -> {
                    boolean moved = current != null && !current.equals(network);
                    current = network;
                    if (moved && session != null) session.uplink.redial();
                });
            }
        };
        try {
            networks.registerDefaultNetworkCallback(watch);
            networkWatch = watch;
        } catch (RuntimeException ignored) { /* the uplink notices by itself, a few seconds later */ }
    }

    private void emitState(String state, String detail) {
        Listener l = listener;
        if (l != null) l.onState(state, detail);
    }

    private void shutDown(String reason) {
        Session ended = session;
        session = null;
        host = null;
        main.removeCallbacks(sayLinkDown);
        if (ended != null) {
            ended.end(!"room-gone".equals(reason));
            emitState("stopped", reason);
            if (!"stopped-by-user".equals(reason)) sayItEnded(reason);
        }
        if (networkWatch != null) {
            try { ((ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE)).unregisterNetworkCallback(networkWatch); } catch (RuntimeException ignored) { }
            networkWatch = null;
        }
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        if (wifiLock != null) {
            try { if (wifiLock.isHeld()) wifiLock.release(); } catch (RuntimeException ignored) { }
            wifiLock = null;
        }
        stopForeground(STOP_FOREGROUND_REMOVE);
        stopSelf();
    }

    // The host is somewhere else when a share ends by itself, and the music on
    // their own phone goes on as if nothing happened.
    private void sayItEnded(String reason) {
        String why = "room-gone".equals(reason)
            ? "ارتباط با اتاق از دست رفت."
            : "projection-ended".equals(reason) ? "اندروید پخش صدا رو قطع کرد." : "گوشی دیگه صدا نداد.";
        RoomNews.post(this, "پخش برای اتاق قطع شد", why + " برای شروع دوباره بزن.", "ended");
    }

    @Override
    public void onDestroy() {
        shutDown("destroyed");
        super.onDestroy();
    }

    private Notification buildNotification() {
        NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26 && manager.getNotificationChannel(CHANNEL) == null) {
            NotificationChannel channel = new NotificationChannel(CHANNEL, "پخش برای اتاق", NotificationManager.IMPORTANCE_LOW);
            channel.setDescription("وقتی صدای گوشی رو برای یه اتاق پخش می‌کنی");
            manager.createNotificationChannel(channel);
        }
        PendingIntent open = PendingIntent.getActivity(this, 0,
            new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE);
        PendingIntent stop = PendingIntent.getService(this, 1,
            new Intent(this, CaptureService.class).setAction(ACTION_STOP), PendingIntent.FLAG_IMMUTABLE);
        return new NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_wave)
            .setContentTitle(linkDown ? "صدا به مهمان‌ها نمی‌رسه" : "داری پخش می‌کنی")
            .setContentText(linkDown
                ? "اینترنت گوشی قطع یا ضعیفه. خودمون دوباره وصل می‌شیم."
                : "هرچی رو گوشیت پخش بشه، مهمان‌های اتاق می‌شنون.")
            .setContentIntent(open)
            .addAction(0, "توقف پخش", stop)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .build();
    }
}
