// Fewer bits when the host's network cannot carry the sound, more again when
// it can. A thinner song beats one with holes in it.
//
// The Android app has the same rules in BitrateLadder.java.

export const STEPS = [128000, 96000, 64000, 48000];
const BEHIND_MS = 2000;       // the oldest unsent sound is this old: not keeping up
const SUSTAINED_MS = 1500;    // and has been for this long: not one late packet
const SETTLE_MS = 8000;       // after a step down, give it time to work before the next
const CLEAN_MS = 60000;       // this long without falling behind: try one step up
const MAX_CLEAN_MS = 15 * 60000;

// `offered`: the steps this encoder can make, highest first. Not every one can
// make them all, and one asked for a rate it does not know stops for good.
export function createBitrateLadder(ceiling = STEPS[0], offered = STEPS) {
  let steps = offered.filter((b) => b <= ceiling);
  if (!steps.length) steps = offered.slice(-1);
  let at = 0;
  let changedAt = -Infinity;
  let steppedUp = false;
  let behindSince = null;
  let cleanSince = null;
  let cleanNeeded = CLEAN_MS;

  return {
    get bitrate() { return steps[at]; },

    // How old the oldest sound still on this side is. Returns the bitrate to
    // use from now on, or null while nothing changes.
    note(behindMs, now = Date.now()) {
      if (behindMs < BEHIND_MS) {
        behindSince = null;
        if (cleanSince === null) cleanSince = now;
        if (at === 0 || now - cleanSince < cleanNeeded) return null;
        at--;
        steppedUp = true;
        changedAt = now;
        cleanSince = now;
        return steps[at];
      }
      cleanSince = null;
      if (behindSince === null) behindSince = now;
      const settling = !steppedUp && now - changedAt < SETTLE_MS;
      if (now - behindSince < SUSTAINED_MS || settling || at === steps.length - 1) return null;
      // The step up is what did it: wait longer before trying that again.
      if (steppedUp) cleanNeeded = Math.min(cleanNeeded * 2, MAX_CLEAN_MS);
      steppedUp = false;
      at++;
      changedAt = now;
      behindSince = null;
      return steps[at];
    },
  };
}
