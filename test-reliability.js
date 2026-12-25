// What happens to the sound, and to the room, when the network misbehaves.
// Everything here broke for real people first. No browser.
//
//   node test-reliability.js
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Room } from './lib/room.js';
import { createRelay, PLAYER_BLOCK_BYTES, spareFor } from './public/shared/relay-framing.js';
import { createBitrateLadder } from './public/shared/bitrate-ladder.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
let passed = 0;
let failed = 0;
function check(label, ok, detail) {
  if (ok) { passed++; console.log(`  ok   ${label}`); return; }
  failed++;
  console.log(`  FAIL ${label}${detail === undefined ? '' : `: got ${JSON.stringify(detail)}`}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One ADTS frame (AAC LC, 48kHz, stereo) whose payload is a marker byte.
function adts(marker) {
  const f = new Uint8Array(27).fill(marker);
  f.set([0xff, 0xf1, 0x4c, 0x80, 27 >> 3, ((27 & 7) << 5) | 0x1f, 0xfc]);
  return f;
}
const markers = (bytes) => { const out = []; for (let i = 7; i < bytes.length; i += 27) out.push(bytes[i]); return out; };
const listener = () => { const got = []; return { got, write: (b) => got.push(...markers(b)), end() { this.ended = true; } }; };

async function testRelayGaps() {
  console.log('\nthe relay, when chunks go missing');
  const relay = createRelay({ spareMs: 20, blockBytes: 0, maxGapMs: 150 });
  relay.setFormat('aac');
  const guest = listener();
  relay.addListener(guest);
  relay.push(1, 0, adts(0));
  relay.push(1, 2, adts(2));
  check('a chunk that arrives early waits for the one before it', String(guest.got) === '0', guest.got);
  relay.push(1, 1, adts(1));
  check('and both play in order once it comes', String(guest.got) === '0,1,2', guest.got);
  relay.push(1, 4, adts(4)); // 3 never comes
  await sleep(170);
  relay.push(1, 5, adts(5));
  check('a chunk lost for good is a short gap, not a long silence', String(guest.got) === '0,1,2,4,5', guest.got);
  check('one that turns up after that is dropped, not played late', relay.push(1, 3, adts(3)) === 'duplicate' && String(guest.got) === '0,1,2,4,5', guest.got);

  const woken = createRelay({ spareMs: 20, blockBytes: 0 });
  woken.setFormat('aac');
  const other = listener();
  woken.addListener(other);
  woken.push(1, 900, adts(9));
  check('a server that restarted mid-share picks up where the host is', String(other.got) === '9', other.got);

  const quiet = createRelay({ spareMs: 20, blockBytes: 0 });
  quiet.setFormat('aac');
  quiet.push(1, 0, adts(1));
  await sleep(260);
  const late = listener();
  quiet.addListener(late);
  check('someone who joins after a pause is not played the old last moment', late.got.length === 0, late.got);
  quiet.push(1, 1, adts(2));
  check('they start with what comes next', String(late.got) === '2', late.got);

  check('a phone host gives listeners more in hand than a computer', spareFor('app') > spareFor('tab'), [spareFor('app'), spareFor('tab')]);

  // At 128 kbps: twelve frames of 341 bytes are a quarter second.
  const quarter = (bytes) => { const out = new Uint8Array(12 * bytes); for (let i = 0; i < 12; i++) out.set([0xff, 0xf1, 0x4c, 0x80, bytes >> 3, ((bytes & 7) << 5) | 0x1f, 0xfc], i * bytes); return out; };
  const start = (bytes) => {
    const r = createRelay();
    r.setFormat('aac');
    let first = 0;
    r.addListener({ write(b) { first = first || b.length; }, end() {} });
    let chunks = 0;
    while (!first && chunks < 60) r.push(1, chunks++, quarter(bytes));
    return { first, seconds: (chunks * 256) / 1000, cushionMs: r.cushionMs };
  };
  const full = start(341);
  check("nobody starts with less than their player's first block and a second more", full.first >= PLAYER_BLOCK_BYTES + 15000 && full.seconds < 3.4, full);
  const thin = start(170);
  check('a thinner stream has longer blocks, and a longer start', thin.first >= PLAYER_BLOCK_BYTES + 7000 && thin.cushionMs > full.cushionMs + 1500, thin);
}

function testLadder() {
  console.log('\nthe bitrate ladder');
  const ladder = createBitrateLadder(128000);
  let t = 0;
  const run = (behind, ms) => { const said = []; for (const end = t + ms; t < end; t += 250) { const b = ladder.note(behind, t); if (b) said.push(b); } return said; };
  check('one late moment changes nothing', run(2500, 1000).length === 0);
  run(0, 1000);
  check('falling behind steps down', String(run(3000, 2000)) === '96000', ladder.bitrate);
  check('and goes no lower than the last step', run(3000, 60000).length === 2 && ladder.bitrate === 48000, ladder.bitrate);
  check('a clean minute steps back up, once', String(run(0, 61000)) === '64000', ladder.bitrate);
  run(3000, 2000);
  check('a step up that failed is not tried again so soon', ladder.bitrate === 48000 && run(0, 61000).length === 0 && run(0, 61000).length === 1, ladder.bitrate);
  check("the host's own choice is the ceiling", createBitrateLadder(64000).bitrate === 64000);
  const windows = createBitrateLadder(128000, [128000, 96000]);
  let at = 1000;
  let lowest = windows.bitrate;
  for (; at < 60000; at += 250) lowest = Math.min(lowest, windows.note(9000, at) || windows.bitrate);
  check('an encoder is never asked for a rate it cannot make', lowest === 96000 && createBitrateLadder(64000, [128000, 96000]).bitrate === 96000, [lowest, windows.bitrate]);
}

const connection = () => ({ events: [], send(event, data) { this.events.push({ event, data }); }, end() { this.ended = true; }, saw(e) { return this.events.some((x) => x.event === e); } });

async function testRoomPresence() {
  console.log('\nwho is still here');
  let closed = 0;
  const make = () => new Room('ABCDEF', { graceMs: 80, hostGraceMs: 80, onClosed: () => { closed++; } });
  const seat = (room, id) => { const c = connection(); room.join(id, `s-${id}`, c); return c; };

  let room = make();
  seat(room, 'host');
  let guest = seat(room, 'guest');
  room.setSharing(true, { relayFormat: 'aac', source: 'app', direct: false });
  room.lastUploadAt = Date.now();
  room.leave('host');
  check('a host who leaves on purpose closes the room, audio or not', guest.saw('room-closed') && closed === 1);

  room = make();
  let host = seat(room, 'host');
  room.setSharing(true, { relayFormat: 'aac', source: 'app', direct: false });
  room.lastUploadAt = Date.now();
  room.markDisconnected('host', host);
  check('a phone host whose page sleeps still reads as here', room.roster()[0].connected === true);
  await sleep(120);
  check('and keeps the room while the sound arrives', closed === 1 && room.has('host'));
  room.lastUploadAt = 0;
  await sleep(120);
  check('but not once the sound stops', closed === 2);

  room = make();
  host = seat(room, 'host');
  guest = seat(room, 'guest');
  room.setSharing(true, { relayFormat: 'aac', source: 'tab' });
  const stream = { clientId: 'guest', write() {}, end() { this.ended = true; } };
  room.relay.addListener(stream);
  room.markDisconnected('guest', guest);
  await sleep(120);
  check('a guest with the screen off, still listening, stays on the list', room.has('guest') && room.roster()[1].connected);
  room.kick('guest');
  check('and can be removed, which ends their sound', stream.ended === true && !room.has('guest'));

  room = make();
  host = seat(room, 'host');
  guest = seat(room, 'guest');
  room.updateSettings({ locked: true });
  room.markDisconnected('guest', guest);
  await sleep(120);
  check('a locked room lets back in whoever only lost their connection', !room.has('guest') && room.refuseReason('guest', 's-guest') === null, room.refuseReason('guest', 's-guest'));
  check('but not with a wrong secret', room.refuseReason('guest', 'nope') === 'room-locked');
  check('and not a stranger', room.refuseReason('new', 's-new') === 'room-locked');

  guest = seat(room, 'guest');
  room.markDisconnected('guest', guest);
  check('the room is not handed to someone who is not there', room.transferHostTo('guest') === 'target-not-connected' && room.isHost('host'));
  room.close('done');
}

// A module the room page needs and does not name up front costs everyone a round trip.
function testPreloads() {
  console.log('\nthe room page names its modules up front');
  const read = (f) => fs.readFileSync(path.join(HERE, 'public', f), 'utf8');
  const needed = new Set();
  (function walk(file) {
    if (needed.has(file)) return;
    needed.add(file);
    for (const [, from] of read(file).matchAll(/^import\s[^'"]*?from\s+'([^']+)'/gm)) walk(path.posix.join(path.posix.dirname(file), from));
  }('app.js'));
  const named = new Set([...read('room.html').matchAll(/rel="modulepreload" href="\/([^"]+)"/g)].map((m) => m[1]));
  check('none is missing', [...needed].every((f) => named.has(f)), [...needed].filter((f) => !named.has(f)));
  check('none is left over', [...named].every((f) => needed.has(f)), [...named].filter((f) => !needed.has(f)));
}

// The landing page shows the room's shape before the room's page is there. Two
// copies that differ would make the page jump between them.
function testRoomShape() {
  console.log("\nthe room's shape");
  const shape = (f) => (fs.readFileSync(path.join(HERE, 'public', f), 'utf8').match(/<main class="skeleton"[\s\S]*?<\/main>/) || [''])[0].replace(/^\s+/gm, '');
  check('is the same on the landing page and in the room', shape('room.html') !== '' && shape('room.html') === shape('index.html'));
}

// The browser's own modules, with the few globals they touch.
async function testBrowserSide() {
  console.log("\nthe page's sockets");
  const sockets = [];
  class FakeSocket extends EventTarget {
    static OPEN = 1;
    constructor(url) { super(); this.url = url; this.readyState = 0; this.sent = []; sockets.push(this); }
    send(d) { this.sent.push(d); }
    open() { this.readyState = 1; this.dispatchEvent(new Event('open')); }
    say(data) { this.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(data) })); }
    close() { if (this.readyState === 3) return; this.readyState = 3; setTimeout(() => this.dispatchEvent(new Event('close')), 0); }
  }
  let online = true;
  globalThis.WebSocket = FakeSocket;
  globalThis.window = new EventTarget();
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: 'visible', querySelector: () => ({ content: 'ws' }) });
  Object.defineProperty(globalThis, 'navigator', { value: { get onLine() { return online; } }, configurable: true });
  const { createRelayUplink } = await import('./public/js/relay-uplink.js');
  const { createRoomEvents } = await import('./public/js/room-events.js');

  let posts = 0;
  let underWay = 0;
  let most = 0;
  const api = {
    feedUrl: () => 'feed',
    socketUrl: () => 'room',
    uploadRelayChunk: async () => { posts++; underWay++; most = Math.max(most, underWay); await sleep(300); underWay--; return { status: 200 }; },
  };
  const chunk = new Uint8Array(4);

  const feed = createRelayUplink({ api, transport: 'ws' });
  feed.send(1, 0, chunk);
  sockets.at(-1).open();
  feed.send(1, 1, chunk);
  const first = sockets.at(-1);
  first.say({ ack: 1 });
  check('sound goes out over one socket, not in requests', first.sent.length === 2 && posts === 0, [first.sent.length, posts]);
  first.close();
  await sleep(10);
  const second = sockets.at(-1);
  second.open();
  check('after a drop, only what was never confirmed is sent again', second !== first && second.sent.length === 1 && new DataView(second.sent[0].buffer).getUint32(8) === 0, second.sent.length);
  // Offline for a moment: every opening fails at once.
  second.close();
  online = false;
  const before = sockets.length;
  for (let i = 2; i < 12; i++) { await sleep(20); feed.send(1, i, chunk); const s = sockets.at(-1); if (s.readyState === 0) s.close(); }
  check('a dead network is not hammered, and does not mean "no sockets here"', sockets.length - before <= 2 && posts === 0, [sockets.length - before, posts]);
  online = true;
  feed.rest();

  const poster = createRelayUplink({ api, transport: 'sse' });
  for (let i = 0; i < 40; i++) poster.send(1, i, chunk);
  check('requests are never piled up on a slow network', most <= 8, most);
  check('and it knows how far behind it is', poster.behindMs() >= 0 && poster.behindMs() < 1000, poster.behindMs());
  poster.rest();

  const events = createRoomEvents(api);
  let errors = 0;
  events.onError(() => { errors++; });
  sockets.at(-1).open();
  check('a page that is in the room has not given up', !events.gaveUp);
  sockets.at(-1).close();
  await sleep(10);
  check('one drop is only a reconnect', errors === 1 && !events.gaveUp);
  window.dispatchEvent(new Event('online'));
  sockets.at(-1).close();
  await sleep(10);
  window.dispatchEvent(new Event('online'));
  sockets.at(-1).open();
  const live = sockets.at(-1);
  document.dispatchEvent(new Event('visibilitychange'));
  check('coming back to the page tests the socket at once', live.sent.at(-1) === 'ping', live.sent);
  events.close();

  const refused = createRoomEvents(api);
  refused.onError(() => {});
  sockets.at(-1).open();
  const opened = sockets.length;
  sockets.at(-1).close();
  for (let i = 0; i < 60 && sockets.length === opened; i++) await sleep(50); // it tries again after a second
  sockets.at(-1).close(); // the reconnect is refused: the room is gone
  await sleep(10);
  check('a room that refuses the way back gets asked why', refused.gaveUp);
  refused.close();
}

async function testBadRequests() {
  console.log('\nnobody can take the server down with one request');
  const port = await new Promise((resolve) => { const p = net.createServer(); p.listen(0, () => { const n = p.address().port; p.close(() => resolve(n)); }); });
  const server = spawn(process.execPath, ['server.js'], { cwd: HERE, env: { ...process.env, PORT: String(port) }, stdio: 'ignore' });
  let gone = false;
  server.on('exit', () => { gone = true; });
  const post = (p, body) => fetch(`http://127.0.0.1:${port}${p}`, { method: 'POST', body: JSON.stringify(body) }).then((r) => r.status, () => 0);
  try {
    for (let i = 0; i < 40; i++) { try { await fetch(`http://127.0.0.1:${port}/`); break; } catch (e) { await sleep(100); } }
    const { roomId } = await (await fetch(`http://127.0.0.1:${port}/api/rooms`, { method: 'POST' })).json();
    const me = { clientId: 'h', secret: 's' };
    const stream = http.get(`http://127.0.0.1:${port}/api/rooms/${roomId}/events?clientId=h&secret=s`);
    stream.on('error', () => {});
    await sleep(150);
    const evil = { toString: 1 };
    check('a counter with an object for a name', await post('/api/metrics', { event: evil }) === 200);
    check('a name that is an object', await post(`/api/rooms/${roomId}/name`, { ...me, name: evil }) === 200);
    check('a track label that is an object', await post(`/api/rooms/${roomId}/now-playing`, { ...me, text: evil }) === 200);
    check('a relay format called "constructor"', await post(`/api/rooms/${roomId}/sharing`, { ...me, action: 'start', relayFormat: 'constructor' }) === 200);
    const page = await fetch(`http://127.0.0.1:${port}/r/${roomId}`);
    check('pages cannot be framed', /frame-ancestors 'none'/.test(page.headers.get('content-security-policy')));
    check('the server and its room are still there', !gone && (await fetch(`http://127.0.0.1:${port}/api/rooms/${roomId}`)).status === 200);
    stream.destroy();
  } finally { server.kill(); }
}

await testRelayGaps();
testLadder();
testPreloads();
testRoomShape();
await testRoomPresence();
await testBadRequests();
await testBrowserSide();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
