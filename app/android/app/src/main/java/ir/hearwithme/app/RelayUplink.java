package ir.hearwithme.app;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Map;

/**
 * Getting the phone's sound to the room's relay over a network that keeps failing.
 *
 * It used to be one POST per quarter second. Two could be under way at a time, so any
 * round trip over half a second (a weak signal, a VPN, a radio dozing with the screen
 * off) fell behind for good, and a POST that failed was a hole in the song. Now:
 *
 *   socket: one long WebSocket. The round trip stops mattering, and what the server
 *           has not confirmed is sent again after a reconnect.
 *   post:   where a WebSocket cannot be had. One request at a time carrying everything
 *           recorded since the last one, so a slow network means bigger requests, not
 *           a longer queue; a failed one is retried.
 *
 * Audio that is too late to play is dropped here, on the phone, before it costs data.
 *
 * Plain Java on purpose; app/test-uplink.mjs runs it on a desktop JDK.
 */
final class RelayUplink {

    interface Events {
        /** The link went down, or came back. */
        void onLink(boolean up);
        /** The room is gone, or this phone is not its host any more. */
        void onRefused(int status);
    }

    // The last moments of sound, kept even while nobody listens: whoever arrives
    // first gets this much at once and starts with something in hand.
    private static final long KEEP_MS = 3800;
    private static final long TOO_LATE_MS = 5000;      // older than this is not worth sending
    private static final int MAX_IN_FLIGHT = 12;       // chunks, about 3 s
    private static final long UNANSWERED_MS = 6000;    // nothing confirmed for this long: a dead link
    private static final long PING_EVERY_MS = 15000;
    private static final int CONNECT_TIMEOUT_MS = 8000;
    private static final long POST_FOR_MS = 60000;     // then see whether a socket works by now
    private static final long PROBE_EVERY_MS = 1000;   // post mode, nobody listening: how we learn that someone is
    private static final int MAX_POST_BYTES = 200 * 1024;

    private static final class Chunk {
        final byte[] audio;
        final long at;
        int seq = -1;
        Chunk(byte[] audio, long at) { this.audio = audio; this.at = at; }
    }

    private final String origin;
    private final String path;
    private final String clientId;
    private final String secret;
    private final Events events;
    private final long generation;

    private final Object lock = new Object();
    // All guarded by `lock`.
    private final ArrayDeque<Chunk> recent = new ArrayDeque<>();
    private final ArrayDeque<Chunk> outbox = new ArrayDeque<>();
    private final ArrayDeque<Chunk> unconfirmed = new ArrayDeque<>();
    private int nextSeq = 0;
    private int listeners = 0;
    private WebSocketLink link = null;
    private long heardAt = 0;
    private long postingSince = -1;    // when the sound now under way in a POST was recorded
    private boolean closed = false;

    private boolean reportedUp = true;
    private Thread sender;

    RelayUplink(String origin, String roomId, String clientId, String secret, long generation, Events events) {
        this.origin = origin;
        this.path = "/api/rooms/" + roomId;
        this.clientId = clientId;
        this.secret = secret;
        this.generation = generation;
        this.events = events;
    }

    // Not the wall clock: that one jumps when the phone corrects its time.
    private static long now() { return System.nanoTime() / 1_000_000L; }

    void start() {
        sender = new Thread(this::run, "hwm-uplink");
        sender.start();
    }

    /** A piece of encoded audio, from the capture thread. Never blocks on the network. */
    void offer(byte[] audio) {
        WebSocketLink stuck = null;
        synchronized (lock) {
            if (closed) return;
            long now = now();
            Chunk chunk = new Chunk(audio, now);
            recent.add(chunk);
            while (!recent.isEmpty() && now - recent.peek().at > KEEP_MS) recent.poll();
            if (listeners > 0) outbox.add(chunk);
            dropLate(outbox, now);
            // A send can hang for minutes on a network that vanished. This thread
            // is the one that keeps running, so it is the one that notices.
            if (link != null && !unconfirmed.isEmpty() && now - Math.max(unconfirmed.peek().at, heardAt) > UNANSWERED_MS) stuck = link;
            lock.notifyAll();
        }
        if (stuck != null) stuck.abort();
    }

    /** `ended`: the share is over, not only this link; the room is told at once. */
    void close(boolean ended) {
        final WebSocketLink last;
        synchronized (lock) {
            if (closed) return;
            closed = true;
            last = link;
            lock.notifyAll();
        }
        if (last == null && !ended) return;
        Thread goodbye = new Thread(() -> {
            boolean told = false;
            if (last != null) {
                try {
                    if (ended) { last.sendText("stopped"); told = true; }
                    Thread.sleep(300);
                } catch (IOException | InterruptedException ignored) { }
                last.abort();
            }
            // Three tries: the network this ends on may be the one that ended it.
            for (int i = 0; ended && !told && i < 3; i++) {
                int status = request("/sharing", "application/json",
                    ("{\"clientId\":\"" + clientId + "\",\"secret\":\"" + secret + "\",\"action\":\"stop\"}").getBytes(StandardCharsets.UTF_8), null);
                told = status > 0 && status < 500 && status != 429;
                if (!told) try { Thread.sleep(2000); } catch (InterruptedException e) { return; }
            }
        }, "hwm-uplink-close");
        goodbye.setDaemon(true);
        goodbye.start();
    }

    int listeners() { synchronized (lock) { return listeners; } }

    /** How old the oldest sound is that the server does not have yet. */
    long behindMs() {
        synchronized (lock) {
            if (listeners <= 0) return 0;
            long now = now();
            long oldest = postingSince >= 0 ? postingSince : now;
            if (!unconfirmed.isEmpty()) oldest = Math.min(oldest, unconfirmed.peek().at);
            if (!outbox.isEmpty()) oldest = Math.min(oldest, outbox.peek().at);
            return now - oldest;
        }
    }

    /** The phone moved to another network: what is open belongs to the old one. */
    void redial() {
        WebSocketLink old;
        synchronized (lock) { old = link; }
        if (old != null) old.abort();
    }

    private static void dropLate(ArrayDeque<Chunk> queue, long now) {
        while (!queue.isEmpty() && now - queue.peek().at > TOO_LATE_MS) queue.poll();
    }

    // Someone started listening: hand over the last few seconds first, then live.
    private void setListeners(int count) {
        synchronized (lock) {
            if (listeners <= 0 && count > 0) {
                outbox.clear();
                for (Chunk c : recent) if (c.seq < 0) outbox.add(c);
            }
            if (count <= 0) outbox.clear();
            listeners = count;
            lock.notifyAll();
        }
    }

    private void report(boolean up) {
        if (up == reportedUp) return;
        reportedUp = up;
        events.onLink(up);
    }

    // -- the sender ------------------------------------------------------------

    private void run() {
        int failures = 0;
        while (!isClosed()) {
            try {
                socketSession();
                failures = 0; // it worked for a while; whatever ended it, try again at once
            } catch (WebSocketLink.Refused e) {
                // Not a socket server, or not our room. A POST gets the real answer.
                if (!postFor(POST_FOR_MS)) return;
                continue;
            } catch (IOException e) {
                failures++;
            }
            if (isClosed()) return;
            report(false);
            if (failures >= 2) {
                // Some networks let requests through and nothing longer than that.
                if (!postFor(POST_FOR_MS)) return;
                failures = 1;
            } else if (failures > 0) {
                pause(500);
            }
        }
    }

    private boolean isClosed() { synchronized (lock) { return closed; } }

    private void pause(long ms) {
        long until = now() + ms;
        synchronized (lock) {
            while (!closed && now() < until) {
                try { lock.wait(Math.max(1, until - now())); } catch (InterruptedException e) { return; }
            }
        }
    }

    // Throws only if the socket never opened; returns once one that did is over.
    private void socketSession() throws IOException {
        Map<String, String> headers = new HashMap<>();
        headers.put("X-HWM-Client", clientId);
        headers.put("X-HWM-Secret", secret);
        URI uri = URI.create(origin.replaceFirst("^http", "ws") + path + "/feed");
        final boolean[] gone = new boolean[1]; // guarded by `lock`; may be set before open() even returns
        WebSocketLink opened = WebSocketLink.open(uri, headers, CONNECT_TIMEOUT_MS, new WebSocketLink.Receiver() {
            @Override public void onAlive() { synchronized (lock) { heardAt = now(); } }
            @Override public void onText(String text) { answer(text); }
            @Override public void onClosed() { synchronized (lock) { gone[0] = true; lock.notifyAll(); } }
        });
        synchronized (lock) {
            if (closed) { opened.abort(); return; }
            link = opened;
            heardAt = now();
            // What the last link never confirmed goes first, under the same
            // numbers: the server drops whatever it had after all.
            dropLate(unconfirmed, now());
            for (Iterator<Chunk> it = unconfirmed.descendingIterator(); it.hasNext();) outbox.addFirst(it.next());
            unconfirmed.clear();
        }
        report(true);
        long pingedAt = now();
        try {
            for (;;) {
                Chunk next = null;
                boolean ping = false;
                synchronized (lock) {
                    while (next == null && !ping) {
                        if (closed) return;
                        if (gone[0]) return;
                        long now = now();
                        if (now - pingedAt >= PING_EVERY_MS) { ping = true; break; }
                        if (pingedAt > heardAt && now - pingedAt > UNANSWERED_MS) return;
                        dropLate(outbox, now);
                        if (!outbox.isEmpty() && unconfirmed.size() < MAX_IN_FLIGHT) {
                            next = outbox.poll();
                            if (next.seq < 0) next.seq = nextSeq++;
                            unconfirmed.add(next);
                        } else {
                            try { lock.wait(1000); } catch (InterruptedException e) { return; }
                        }
                    }
                }
                // As a message, not a protocol ping: the server answers this one without
                // being woken, and counts it as the phone still being there.
                if (ping) { opened.sendText("ping"); pingedAt = now(); continue; }
                ByteBuffer message = ByteBuffer.allocate(12 + next.audio.length);
                message.putDouble(generation).putInt(next.seq).put(next.audio);
                opened.sendBinary(message.array());
            }
        } catch (IOException e) {
            // The link died under a send: the caller opens another.
        } finally {
            synchronized (lock) { link = null; }
            if (!isClosed()) opened.abort();
        }
    }

    // { "listeners": 2 } when that changes, { "ack": 41, "listeners": 2 } per chunk.
    private void answer(String text) {
        int ack = number(text, "\"ack\"", -1);
        if (ack >= 0) {
            synchronized (lock) {
                // One by one: the server can take in neighbours in either order.
                for (Iterator<Chunk> it = unconfirmed.iterator(); it.hasNext();) if (it.next().seq == ack) { it.remove(); break; }
                lock.notifyAll();
            }
        }
        int count = number(text, "\"listeners\"", -1);
        if (count >= 0) setListeners(count);
    }

    // Two known keys with small numbers; no need for a JSON parser.
    static int number(String json, String key, int otherwise) {
        int at = json.indexOf(key);
        if (at < 0) return otherwise;
        int i = json.indexOf(':', at);
        if (i < 0) return otherwise;
        i++;
        while (i < json.length() && json.charAt(i) == ' ') i++;
        int end = i;
        while (end < json.length() && Character.isDigit(json.charAt(end))) end++;
        try { return end > i ? Integer.parseInt(json.substring(i, end)) : otherwise; } catch (NumberFormatException e) { return otherwise; }
    }

    // -- without a socket --------------------------------------------------------

    // Returns false when there is nothing left to do here: closed, or refused.
    private boolean postFor(long ms) {
        long until = now() + ms;
        while (now() < until) {
            List<Chunk> batch = new ArrayList<>();
            int size = 0;
            synchronized (lock) {
                if (closed) return false;
                // Whether the dead socket delivered these is not known, and a
                // moment of the song twice is worse than a moment missing.
                unconfirmed.clear();
                dropLate(outbox, now());
                if (outbox.isEmpty()) {
                    try { lock.wait(listeners > 0 ? 250 : PROBE_EVERY_MS); } catch (InterruptedException e) { return false; }
                    if (closed) return false;
                }
                while (listeners > 0 && !outbox.isEmpty() && size + outbox.peek().audio.length <= MAX_POST_BYTES) {
                    Chunk c = outbox.poll();
                    size += c.audio.length;
                    batch.add(c);
                }
                if (batch.isEmpty() && listeners > 0) continue;
            }
            ByteArrayOutputStream body = new ByteArrayOutputStream(size);
            for (Chunk c : batch) body.write(c.audio, 0, c.audio.length);
            int seq;
            synchronized (lock) { seq = nextSeq++; }
            long firstAt = batch.isEmpty() ? now() : batch.get(0).at;
            synchronized (lock) { postingSince = batch.isEmpty() ? -1 : firstAt; }
            for (;;) {
                int status = post(seq, body.toByteArray());
                if (isClosed()) return false;
                if (status == 403 || status == 404) { events.onRefused(status); return false; }
                if (status >= 200 && status < 300) { report(true); break; }
                // 409: the page has not said "sharing" yet. The number was not used.
                if (status == 409) { synchronized (lock) { nextSeq = seq; } pause(250); break; }
                report(false);
                if (now() - firstAt > TOO_LATE_MS) break;
                pause(300);
            }
            synchronized (lock) { postingSince = -1; }
        }
        return !isClosed();
    }

    private int post(int seq, byte[] audio) {
        String[] answer = new String[1];
        int status = request("/relay?gen=" + generation + "&seq=" + seq, "application/octet-stream", audio, answer);
        if (status >= 200 && status < 300) setListeners(Math.max(0, number(answer[0], "\"listeners\"", 0)));
        return status;
    }

    // The status, or 0 when nothing came back at all.
    private int request(String action, String type, byte[] payload, String[] answer) {
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL(origin + path + action).openConnection();
            connection.setRequestMethod("POST");
            connection.setDoOutput(true);
            connection.setConnectTimeout(CONNECT_TIMEOUT_MS);
            connection.setReadTimeout(CONNECT_TIMEOUT_MS);
            connection.setFixedLengthStreamingMode(payload.length);
            connection.setRequestProperty("Content-Type", type);
            connection.setRequestProperty("X-HWM-Client", clientId);
            connection.setRequestProperty("X-HWM-Secret", secret);
            try (OutputStream body = connection.getOutputStream()) { body.write(payload); }
            int status = connection.getResponseCode();
            InputStream in = status < 400 ? connection.getInputStream() : connection.getErrorStream();
            ByteArrayOutputStream text = new ByteArrayOutputStream();
            if (in != null) {
                int b;
                while ((b = in.read()) != -1 && text.size() < 512) text.write(b);
                in.close();
            }
            if (answer != null) answer[0] = text.toString("UTF-8");
            connection = null; // finished cleanly: leave it to be reused
            return status;
        } catch (IOException | RuntimeException e) {
            return 0;
        } finally {
            if (connection != null) connection.disconnect();
        }
    }
}
