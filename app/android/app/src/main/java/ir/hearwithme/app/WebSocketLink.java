package ir.hearwithme.app;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.Map;

import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;

/**
 * A WebSocket client, only as much of one as {@link RelayUplink} needs: binary and
 * text out, short text in. Android ships no WebSocket of its own, and
 * this project carries no libraries.
 *
 * Plain Java on purpose (no Android classes), so app/test-uplink.mjs can run it on a
 * desktop JDK against a real server and a bad network.
 */
final class WebSocketLink {

    interface Receiver {
        void onText(String text);
        /** Any frame at all, pongs included: the other end is there. */
        void onAlive();
        void onClosed();
    }

    /** The server answered the handshake with something other than a WebSocket. */
    static final class Refused extends IOException {
        private static final long serialVersionUID = 1L;
        final int status;
        Refused(int status) { super("handshake refused: " + status); this.status = status; }
    }

    private static final int MAX_MESSAGE = 64 * 1024;
    // Small, so that audio waits in RelayUplink, where it can be thrown away
    // once it is too late to play, and not in the kernel, where it cannot.
    private static final int SEND_BUFFER = 32 * 1024;

    private final Socket socket;
    private final OutputStream out;
    private final DataInputStream in;
    private final SecureRandom random = new SecureRandom();
    private volatile boolean closed = false;

    private WebSocketLink(Socket socket, OutputStream out, DataInputStream in) {
        this.socket = socket;
        this.out = out;
        this.in = in;
    }

    static WebSocketLink open(URI uri, Map<String, String> headers, int timeoutMs, final Receiver receiver) throws IOException {
        boolean secure = "wss".equals(uri.getScheme());
        String host = uri.getHost();
        int port = uri.getPort() != -1 ? uri.getPort() : secure ? 443 : 80;

        Socket plain = new Socket();
        Socket socket = plain;
        try {
            plain.setTcpNoDelay(true);
            plain.setSendBufferSize(SEND_BUFFER);
            plain.connect(new InetSocketAddress(host, port), timeoutMs);
            plain.setSoTimeout(timeoutMs); // for the handshake only
            if (secure) {
                SSLSocket tls = (SSLSocket) ((SSLSocketFactory) SSLSocketFactory.getDefault()).createSocket(plain, host, port, true);
                // A bare SSLSocket checks the certificate but not whose it is.
                SSLParameters parameters = tls.getSSLParameters();
                parameters.setEndpointIdentificationAlgorithm("HTTPS");
                tls.setSSLParameters(parameters);
                tls.startHandshake();
                socket = tls;
            }
            OutputStream out = socket.getOutputStream();
            DataInputStream in = new DataInputStream(new BufferedInputStream(socket.getInputStream(), 4096));
            handshake(uri, host, port, secure, headers, out, in);
            socket.setSoTimeout(0);

            final WebSocketLink link = new WebSocketLink(socket, out, in);
            Thread reader = new Thread(() -> link.readLoop(receiver), "hwm-uplink-reader");
            reader.setDaemon(true);
            reader.start();
            return link;
        } catch (IOException | RuntimeException e) {
            try { socket.close(); } catch (IOException ignored) { }
            try { plain.close(); } catch (IOException ignored) { }
            throw e;
        }
    }

    private static void handshake(URI uri, String host, int port, boolean secure, Map<String, String> headers,
                                  OutputStream out, DataInputStream in) throws IOException {
        byte[] nonce = new byte[16];
        new SecureRandom().nextBytes(nonce);
        StringBuilder request = new StringBuilder();
        request.append("GET ").append(uri.getRawPath());
        if (uri.getRawQuery() != null) request.append('?').append(uri.getRawQuery());
        request.append(" HTTP/1.1\r\nHost: ").append(host);
        if (port != (secure ? 443 : 80)) request.append(':').append(port);
        request.append("\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ")
            .append(base64(nonce)).append("\r\n");
        for (Map.Entry<String, String> h : headers.entrySet()) {
            request.append(h.getKey()).append(": ").append(h.getValue()).append("\r\n");
        }
        request.append("\r\n");
        out.write(request.toString().getBytes(StandardCharsets.US_ASCII));
        out.flush();

        String status = readLine(in);
        String[] parts = status.split(" ");
        int code = 0;
        try { code = parts.length > 1 ? Integer.parseInt(parts[1]) : 0; } catch (NumberFormatException ignored) { }
        if (code != 101) throw new Refused(code);
        while (!readLine(in).isEmpty()) { /* nothing in the headers matters to us */ }
    }

    private static String readLine(DataInputStream in) throws IOException {
        StringBuilder line = new StringBuilder();
        for (;;) {
            int b = in.read();
            if (b < 0) throw new EOFException();
            if (b == '\n') return line.toString();
            if (b != '\r') line.append((char) b);
            if (line.length() > 8192) throw new IOException("header line too long");
        }
    }

    // java.util.Base64 needs Android 8; this app runs from Android 7.
    private static String base64(byte[] data) {
        String alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        StringBuilder s = new StringBuilder();
        for (int i = 0; i < data.length; i += 3) {
            int n = (data[i] & 0xff) << 16 | (i + 1 < data.length ? (data[i + 1] & 0xff) << 8 : 0) | (i + 2 < data.length ? data[i + 2] & 0xff : 0);
            s.append(alphabet.charAt(n >> 18 & 63)).append(alphabet.charAt(n >> 12 & 63));
            s.append(i + 1 < data.length ? alphabet.charAt(n >> 6 & 63) : '=');
            s.append(i + 2 < data.length ? alphabet.charAt(n & 63) : '=');
        }
        return s.toString();
    }

    void sendBinary(byte[] payload) throws IOException { sendFrame(0x2, payload); }

    void sendText(String text) throws IOException { sendFrame(0x1, text.getBytes(StandardCharsets.UTF_8)); }

    private synchronized void sendFrame(int opcode, byte[] payload) throws IOException {
        if (closed) throw new IOException("closed");
        int n = payload.length;
        int head = n < 126 ? 2 : n < 65536 ? 4 : 10;
        byte[] frame = new byte[head + 4 + n];
        frame[0] = (byte) (0x80 | opcode);
        if (head == 2) {
            frame[1] = (byte) (0x80 | n);
        } else if (head == 4) {
            frame[1] = (byte) (0x80 | 126);
            frame[2] = (byte) (n >> 8);
            frame[3] = (byte) n;
        } else {
            frame[1] = (byte) (0x80 | 127);
            for (int i = 0; i < 8; i++) frame[2 + i] = (byte) ((long) n >> (56 - 8 * i));
        }
        // Everything a client sends has to be masked (RFC 6455, 5.3).
        byte[] mask = new byte[4];
        random.nextBytes(mask);
        System.arraycopy(mask, 0, frame, head, 4);
        for (int i = 0; i < n; i++) frame[head + 4 + i] = (byte) (payload[i] ^ mask[i & 3]);
        out.write(frame);
        out.flush();
    }

    private void readLoop(Receiver receiver) {
        ByteArrayOutputStream message = new ByteArrayOutputStream();
        try {
            while (!closed) {
                int first = in.readUnsignedByte();
                int second = in.readUnsignedByte();
                long length = second & 0x7f;
                if (length == 126) length = in.readUnsignedShort();
                else if (length == 127) length = in.readLong();
                if (length < 0 || length > MAX_MESSAGE || message.size() + length > MAX_MESSAGE) throw new IOException("message too large");
                byte[] payload = new byte[(int) length];
                in.readFully(payload);
                receiver.onAlive();
                switch (first & 0x0f) {
                    case 0x0: case 0x1: case 0x2:
                        message.write(payload, 0, payload.length);
                        if ((first & 0x80) != 0) {
                            String text = new String(message.toByteArray(), StandardCharsets.UTF_8);
                            message.reset();
                            receiver.onText(text);
                        }
                        break;
                    case 0x9: sendFrame(0xA, payload); break;
                    case 0x8: throw new EOFException();
                    default: break; // pong
                }
            }
        } catch (IOException | RuntimeException e) {
            // Whatever ended it, the uplink opens another.
        } finally {
            abort();
            receiver.onClosed();
        }
    }

    /** Drops the connection now; safe from any thread, also while a send is stuck. */
    void abort() {
        closed = true;
        try { socket.close(); } catch (IOException ignored) { }
    }
}
