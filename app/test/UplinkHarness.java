package ir.hearwithme.app;

/**
 * Drives RelayUplink the way CaptureService does, without a phone: a quarter second of
 * AAC-shaped frames, in real time. Each frame carries its own number where the audio
 * would be, so the other end can tell exactly what went missing. See ../test-uplink.mjs.
 */
public final class UplinkHarness {
    private static final int FRAMES = 12;

    static byte[] chunk(int firstFrame, int bitrate) {
        int bytes = bitrate * 1024 / 48000 / 8;
        byte[] out = new byte[FRAMES * bytes];
        for (int f = 0; f < FRAMES; f++) {
            int at = f * bytes;
            out[at] = (byte) 0xFF;
            out[at + 1] = (byte) 0xF1;
            out[at + 2] = 0x4C;
            out[at + 3] = (byte) (0x80 | bytes >> 11);
            out[at + 4] = (byte) (bytes >> 3);
            out[at + 5] = (byte) (((bytes & 7) << 5) + 0x1F);
            out[at + 6] = (byte) 0xFC;
            int n = firstFrame + f;
            // Seven bits a byte, so a number can never look like a frame header.
            for (int i = 0; i < 4; i++) out[at + 7 + i] = (byte) (n >> (21 - 7 * i) & 0x7F);
        }
        return out;
    }

    public static void main(String[] a) throws Exception {
        long seconds = Long.parseLong(a[4]);
        RelayUplink uplink = new RelayUplink(a[0], a[1], a[2], a[3], System.currentTimeMillis(), new RelayUplink.Events() {
            @Override public void onLink(boolean up) { System.out.println(up ? "link up" : "link down"); }
            @Override public void onRefused(int status) { System.out.println("refused " + status); }
        });
        uplink.start();
        BitrateLadder ladder = new BitrateLadder(128000);
        long start = System.nanoTime();
        for (int i = 0; ; i++) {
            long due = start + (long) (i * FRAMES * 1024 / 48.0 * 1_000_000);
            long wait = due - System.nanoTime();
            if (wait > 0) Thread.sleep(wait / 1_000_000, (int) (wait % 1_000_000));
            if (System.nanoTime() - start > seconds * 1_000_000_000L) break;
            uplink.offer(chunk(i * FRAMES, ladder.bitrate()));
            int changed = ladder.note(uplink.behindMs(), System.nanoTime() / 1_000_000L);
            if (changed > 0) System.out.println("bitrate " + changed);
        }
        uplink.close(true);
        Thread.sleep(600);
        System.exit(0);
    }
}
