package ir.hearwithme.app;

/**
 * Fewer bits when the phone's network cannot carry the sound, more again when it can.
 * The rules are those of public/shared/bitrate-ladder.js; keep the two alike.
 *
 * Plain Java on purpose; app/test-uplink.mjs runs it on a desktop JDK.
 */
final class BitrateLadder {

    private static final int[] STEPS = { 128000, 96000, 64000, 48000 };
    private static final long BEHIND_MS = 2000;       // the oldest unsent sound is this old: not keeping up
    private static final long SUSTAINED_MS = 1500;    // and has been for this long: not one late packet
    private static final long SETTLE_MS = 8000;       // after a step down, give it time to work before the next
    private static final long CLEAN_MS = 60000;       // this long without falling behind: try one step up
    private static final long MAX_CLEAN_MS = 15 * 60000;

    private final int first;    // the highest step the host's own choice allows
    private int at = 0;
    private long changedAt = Long.MIN_VALUE / 2;
    private boolean steppedUp = false;
    private long behindSince = -1;
    private long cleanSince = -1;
    private long cleanNeeded = CLEAN_MS;

    BitrateLadder(int ceiling) {
        while (at < STEPS.length - 1 && STEPS[at] > ceiling) at++;
        first = at;
    }

    int bitrate() { return STEPS[at]; }

    /**
     * How old the oldest sound still on the phone is. Returns the bitrate to use from
     * now on, or 0 while nothing changes.
     */
    int note(long behindMs, long now) {
        if (behindMs < BEHIND_MS) {
            behindSince = -1;
            if (cleanSince < 0) cleanSince = now;
            if (at == first || now - cleanSince < cleanNeeded) return 0;
            at--;
            steppedUp = true;
            changedAt = now;
            cleanSince = now;
            return bitrate();
        }
        cleanSince = -1;
        if (behindSince < 0) behindSince = now;
        boolean settling = !steppedUp && now - changedAt < SETTLE_MS;
        if (now - behindSince < SUSTAINED_MS || settling || at == STEPS.length - 1) return 0;
        // The step up is what did it: wait longer before trying that again.
        if (steppedUp) cleanNeeded = Math.min(cleanNeeded * 2, MAX_CLEAN_MS);
        steppedUp = false;
        at++;
        changedAt = now;
        behindSince = -1;
        return bitrate();
    }
}
