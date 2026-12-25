// The end of a listen. The person who received the link is the next person
// who sends one, so the card says what they can play from where they are.

import { show } from './dom.js';
import { canCaptureSystemAudio } from './platform.js';
import { formatClock } from './format.js';

export function createEndCard({ ui }) {
  return {
    // Only worth showing after a real listen: a guest who heard nothing has
    // nothing to remember.
    show(ms, hostName) {
      ui.endDuration.textContent = `${formatClock(ms)} با هم شنیدید`;
      // Says what this person can do next from where they are sitting, not
      // where the host was, which the page never really knows.
      ui.endTitle.textContent = hostName
        ? `این رو ${hostName} برات پخش می‌کرد. تو هم می‌تونی برای یکی پخش کنی.`
        : 'تو هم می‌تونی برای یکی پخش کنی.';
      if (canCaptureSystemAudio) {
        ui.endSub.textContent = 'هرچی روی همین کامپیوتر گوش می‌دی رو با یه لینک برای هرکی خواستی پخش کن.';
        ui.hostFromPhoneLink.textContent = 'ساخت اتاق خودم';
      } else {
        ui.endSub.textContent = 'روی کامپیوترت هرچی گوش می‌دی رو پخش کن، یا همین الان یه فایل از گوشیت.';
        ui.hostFromPhoneLink.textContent = 'پخش یه فایل از گوشیم';
      }
      show(ui.endCard, true);
    },
    hide() { show(ui.endCard, false); },
  };
}
