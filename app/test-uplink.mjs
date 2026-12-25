// The phone's uplink (RelayUplink.java, WebSocketLink.java) on a desktop JDK, against
// a real server, through networks that behave like a phone's: slow round trips, radios
// that doze, connections that die. What comes out is what a listener would hear.
//
//   node test-uplink.mjs                                     the Node server (posts)
//   BASE=http://127.0.0.1:8787 node test-uplink.mjs          `wrangler dev` (the feed)
//
// Needs `javac` 11 or later on the PATH. Takes about 45 seconds; the networks run
// side by side.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const JAVA = path.join(HERE, 'android/app/src/main/java/ir/hearwithme/app');
const SECONDS = Number(process.env.SECONDS || 35);
const FRAME_MS = 1024 / 48;
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

// `limit`: how much silence, in ms, a listener may hear over the whole run.
const NETWORKS = [
  { name: 'good Wi-Fi', rtt: 40, jitter: 20, limit: 0 },
  { name: '4G through a VPN', rtt: 350, jitter: 200, limit: 0 },
  { name: 'weak signal', rtt: 700, jitter: 500, limit: 400 },
  { name: 'dozing radio', rtt: 100, jitter: 60, freezeEvery: 5000, freeze: 900, limit: 400 },
  { name: 'dropped every 9 s', rtt: 150, jitter: 60, killEvery: 9000, limit: 1500 },
  // Less than the song needs at 128 kbps, so only the bitrate ladder saves this one.
  { name: 'thin: 100 kbit/s', rtt: 200, jitter: 80, kbps: 100, limit: 4500 },
];

const freePort = () => new Promise((resolve) => {
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
});

// A TCP hop with a phone's manners. Bytes stay in order, as TCP keeps them.
function network({ rtt, jitter, freezeEvery, freeze, killEvery, kbps }, target) {
  const sockets = new Set();
  const born = Date.now();
  const delay = () => {
    let ms = rtt / 2 + Math.random() * jitter / 2;
    if (freezeEvery) { const into = (Date.now() - born) % freezeEvery; if (into < freeze) ms += freeze - into; }
    return ms;
  };
  const pipe = (from, to) => {
    let last = 0;
    let free = 0; // when the radio is done with what it was given so far
    const line = []; // two timers a fraction of a millisecond apart can fire in either order
    from.on('data', (data) => {
      if (kbps) free = Math.max(free, Date.now()) + data.length * 8 / kbps;
      const at = Math.max(last, Math.max(free, Date.now()) + delay());
      last = at;
      line.push(data);
      setTimeout(() => { const next = line.shift(); if (!to.destroyed) to.write(next); }, at - Date.now());
    });
    from.on('close', () => setTimeout(() => to.destroy(), rtt / 2));
    from.on('error', () => {});
  };
  const server = net.createServer((phone) => {
    const upstream = net.connect(target.port, target.host);
    phone.setNoDelay(true);
    upstream.setNoDelay(true);
    sockets.add(phone);
    phone.on('close', () => sockets.delete(phone));
    pipe(phone, upstream);
    pipe(upstream, phone);
  });
  const killer = killEvery && setInterval(() => { for (const s of sockets) s.destroy(); }, killEvery);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    port: server.address().port,
    close() { clearInterval(killer); server.close(); for (const s of sockets) s.destroy(); },
  })));
}

// Plays what arrives the way Chrome does: nothing of a 32 KB block before all of it is
// there, silence when it runs dry, and on again once there is something to play.
const BLOCK = 32 * 1024;
function player() {
  const heard = { frames: [], silentMs: 0, stalls: 0, longestMs: 0, cushionMs: null };
  let arriving = [];
  let arrived = 0;
  let buffer = Buffer.alloc(0);
  let hand = 0;
  let at = null;
  let dryAt = null;
  return {
    heard,
    data(bytes) {
      arriving.push(bytes);
      arrived += bytes.length;
      if (arrived < BLOCK) return;
      const all = Buffer.concat(arriving);
      const whole = all.length - all.length % BLOCK;
      arriving = [all.subarray(whole)];
      arrived = all.length - whole;
      this.play(all.subarray(0, whole));
    },
    play(bytes) {
      const now = performance.now();
      if (at !== null && dryAt === null) {
        hand -= now - at;
        if (hand < 0) { dryAt = now + hand; hand = 0; }
      }
      at = now;
      buffer = Buffer.concat([buffer, bytes]);
      for (;;) {
        if (buffer.length < 7) break;
        const length = (buffer[3] & 3) << 11 | buffer[4] << 3 | buffer[5] >> 5;
        if (buffer.length < length) break;
        const f = buffer.subarray(0, length);
        if (f[0] !== 0xff || f[1] !== 0xf1) throw new Error('the stream lost its framing');
        heard.frames.push(f[7] << 21 | f[8] << 14 | f[9] << 7 | f[10]);
        hand += FRAME_MS;
        buffer = buffer.subarray(length);
      }
      if (heard.cushionMs === null) heard.cushionMs = Math.round(hand);
      if (dryAt !== null && hand >= 300) {
        heard.stalls++;
        heard.silentMs += now - dryAt;
        heard.longestMs = Math.max(heard.longestMs, now - dryAt);
        dryAt = null;
      }
    },
  };
}

async function scenario(net_, base, classes) {
  const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  const { roomId } = await post('/api/rooms', {});
  const room = `/api/rooms/${roomId}`;
  const hang = [];
  const join = (clientId) => new Promise((resolve, reject) => {
    const q = `${room}/events?clientId=${clientId}&secret=s-${clientId}`;
    if (process.env.BASE) {
      const ws = new WebSocket(`${base.replace('http', 'ws')}${q}`);
      ws.onmessage = () => resolve();
      ws.onerror = () => reject(new Error('join failed'));
      hang.push(() => ws.close());
    } else {
      const req = http.get(base + q, (res) => { res.once('data', () => resolve()); res.on('error', () => {}); });
      req.on('error', () => {});
      hang.push(() => req.destroy());
    }
  });
  await join('phone');
  await join('guest');

  const target = new URL(base);
  const hop = await network(net_, { host: target.hostname, port: Number(target.port) });
  const java = spawn('java', ['-cp', classes, process.env.HARNESS || 'ir.hearwithme.app.UplinkHarness',
    `http://127.0.0.1:${hop.port}`, roomId, 'phone', 's-phone', String(SECONDS)], { stdio: ['ignore', 'pipe', 'inherit'] });
  let log = '';
  java.stdout.on('data', (d) => { log += d; });
  // As in the app: the capture is running before the page has said so.
  await sleep(600);
  await post(`${room}/sharing`, { clientId: 'phone', secret: 's-phone', action: 'start', relayFormat: 'aac', source: 'app', direct: false });
  await sleep(4500); // nobody listens yet, as when a host waits for someone to open the link
  const { token } = await post(`${room}/relay-token`, { clientId: 'guest', secret: 's-guest' });
  const askedAt = performance.now();
  const p = player();
  let firstMs = null;
  let ended = false;
  const stream = http.get(`${base}${room}/relay?t=${token}`, (res) => {
    res.on('data', (d) => { if (!ended) p.data(d); if (firstMs === null && p.heard.cushionMs !== null) firstMs = Math.round(performance.now() - askedAt); });
    res.on('error', () => {});
  });
  stream.on('error', () => {});
  await new Promise((r) => { java.on('exit', r); });
  ended = true;
  stream.destroy();
  hop.close();
  for (const f of hang) f();

  const { frames } = p.heard;
  let missing = 0;
  let twice = 0;
  for (let i = 1; i < frames.length; i++) {
    const step = frames[i] - frames[i - 1];
    if (step > 1) missing += step - 1;
    if (step < 1) twice++;
  }
  return {
    name: net_.name,
    limit: net_.limit,
    firstMs,
    cushionMs: p.heard.cushionMs,
    playedSec: +(frames.length * FRAME_MS / 1000).toFixed(1),
    stalls: p.heard.stalls,
    silentMs: Math.round(p.heard.silentMs),
    longestMs: Math.round(p.heard.longestMs),
    missingMs: Math.round(missing * FRAME_MS),
    twice,
    refused: /refused/.test(log),
    bitrates: [128000, ...[...log.matchAll(/bitrate (\d+)/g)].map((m) => Number(m[1]))].map((b) => b / 1000).join(' > '),
  };
}

const classes = process.env.CLASSES || fs.mkdtempSync(path.join(os.tmpdir(), 'hwm-uplink-'));
let server = null;
let failures = 0;
try {
  if (!process.env.CLASSES) {
    execFileSync('javac', ['-d', classes, path.join(JAVA, 'WebSocketLink.java'), path.join(JAVA, 'RelayUplink.java'), path.join(JAVA, 'BitrateLadder.java'), path.join(HERE, 'test/UplinkHarness.java')], { stdio: 'inherit' });
  }
  let base = process.env.BASE;
  if (!base) {
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    server = spawn(process.execPath, ['server.js'], { cwd: process.env.SERVER_DIR || path.join(HERE, '..'), env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'ignore', 'inherit'] });
  }
  for (let i = 0; ; i++) { try { await fetch(base); break; } catch (e) { if (i > 50) throw e; await sleep(200); } }

  const results = await Promise.all(NETWORKS.map((n) => scenario(n, base, classes)));
  for (const { limit, ...r } of results) {
    const ok = !r.refused && r.playedSec > (SECONDS - 5) * 0.8 && r.silentMs <= limit && r.twice === 0;
    if (!ok) failures++;
    console.log(`${ok ? 'PASS' : 'FAIL'}: ${r.name.padEnd(18)} ${JSON.stringify(r)}`);
  }
} finally {
  if (server) server.kill();
  if (!process.env.CLASSES) fs.rmSync(classes, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
