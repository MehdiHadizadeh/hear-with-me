// Who we are inside one room.
//
// A public id plus a secret that proves POSTs are really ours — the id alone
// travels in signaling messages, so it proves nothing. Kept in sessionStorage
// (per tab, cleared when the tab closes) so reloading resumes the same
// membership instead of abandoning it, which for a host means not losing the
// room to a guest.

const randomId = () => (crypto.randomUUID
  ? crypto.randomUUID()
  : `${Date.now()}-${Math.random()}-${Math.random()}`);

const keyFor = (roomId) => `hwm-identity:${roomId}`;

export function loadIdentity(roomId) {
  const key = keyFor(roomId);
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) || 'null');
    if (saved && saved.clientId && saved.secret) return saved;
  } catch (e) { /* unusable storage; fall through to a fresh identity */ }

  const fresh = { clientId: randomId(), secret: randomId() };
  keepIdentity(roomId, fresh);
  return fresh;
}

// Also for the Android app, whose capture outlives the page: when the page had
// to be made again, the app still knows who was hosting.
export function keepIdentity(roomId, { clientId, secret }) {
  try { sessionStorage.setItem(keyFor(roomId), JSON.stringify({ clientId, secret })); } catch (e) { /* private mode */ }
}

// The room this tab hosts, so the page can hold the host's places while it
// loads (the first script in room.html reads it).
export function rememberRole(roomId, hosting) {
  try {
    if (hosting) sessionStorage.setItem('hwm-hosting', roomId);
    else sessionStorage.removeItem('hwm-hosting');
  } catch (e) { /* private mode: the guest's places, then */ }
}

// When the landing page put the room's shape up, so that the room's own page
// carries on from there instead of starting the wait over.
export function rememberWait() {
  try { sessionStorage.setItem('hwm-waiting-since', String(Date.now())); } catch (e) { /* private mode */ }
}
