// The page inside the Android app, hosting. The app itself is played by a fake
// bridge in the browser: it answers like SystemAudioPlugin.java and feeds the
// room's relay the way CaptureService.java does, so everything on this side of
// the bridge is real.
//
//   npm install --no-save playwright
//   node test-native-host.js
import { chromium } from 'playwright';
import net from 'node:net';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
let failures = 0;
const check = (label, ok, detail) => {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}: ${label}${ok || detail === undefined ? '' : `: got ${JSON.stringify(detail)}`}`);
};
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const until = async (test, ms = 6000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await test()) return true;
  return false;
};

// Runs in the page before anything else. The phone's own state lives in the test
// (through `phoneState`), because a real capture outlives the page.
function fakeApp() {
  const listeners = {};
  const say = (event, data) => (listeners[event] || []).forEach((f) => f(data));
  window.__say = say;
  const plugin = {
    addListener(event, f) { (listeners[event] = listeners[event] || []).push(f); return Promise.resolve({ remove() {} }); },
    async isAvailable() { return window.phoneState('read'); },
    async startCapture(args) {
      const refusal = await window.phoneState('start', args);
      if (refusal) throw Object.assign(new Error(refusal), { code: refusal });
      setInterval(() => say('level', { level: 0.4 }), 100);
      return { started: true };
    },
    async stopCapture() { await window.phoneState('stop'); say('captureState', { state: 'stopped', detail: 'stopped-by-user' }); },
    async setQuality(args) { await window.phoneState('quality', args); },
    async notify() {}, async keepListening() {}, async requestAlertPermission() {}, async setUploading() {},
  };
  window.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android', registerPlugin: () => plugin, Plugins: { SystemAudio: plugin } };
}

const port = await new Promise((resolve) => { const p = net.createServer(); p.listen(0, () => { const n = p.address().port; p.close(() => resolve(n)); }); });
const base = `http://127.0.0.1:${port}`;
const server = spawn(process.execPath, ['server.js'], { cwd: HERE, env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'ignore', 'inherit'] });
const browser = await chromium.launch({ ...(process.env.PW_CHANNEL ? { channel: process.env.PW_CHANNEL } : {}), args: ['--autoplay-policy=no-user-gesture-required'] });

try {
  await until(() => fetch(base).then(() => true, () => false));

  let capture = null;       // what the phone is sharing, or null
  let refuseWith = null;    // how it answers the next start
  let quality = null;
  let oneApp = false;       // whether this app can ask for one app instead of the whole screen
  const phone = async (page) => {
    await page.exposeFunction('phoneState', (what, args) => {
      if (what === 'start') { if (refuseWith) { const r = refuseWith; refuseWith = null; return r; } capture = args; return null; }
      if (what === 'stop') { capture = null; return null; }
      if (what === 'quality') { quality = args.bitrate; return null; }
      return { available: true, sdk: 36, ...(oneApp ? { oneApp } : {}), capturing: !!capture, ...(capture ? { roomId: capture.roomId, clientId: capture.clientId, secret: capture.secret } : {}) };
    });
    await page.addInitScript(fakeApp);
  };
  // The capture keeps posting whatever the page does; that is what keeps the room.
  const silence = Buffer.alloc(27);
  Buffer.from([0xff, 0xf1, 0x4c, 0x80, 27 >> 3, ((27 & 7) << 5) | 0x1f, 0xfc]).copy(silence);
  let seq = 0;
  const generation = Date.now();
  setInterval(() => {
    if (!capture) return;
    fetch(`${base}/api/rooms/${capture.roomId}/relay?gen=${generation}&seq=${seq++}`, { method: 'POST', headers: { 'X-HWM-Client': capture.clientId, 'X-HWM-Secret': capture.secret }, body: silence }).catch(() => {});
  }, 250).unref();

  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await phone(page);
  await page.goto(base);
  check('nothing to go back to while nothing plays', await page.locator('#resume').isHidden());
  await page.click('#createBtn');
  await page.waitForURL(/\/r\//);
  const roomUrl = page.url();
  const code = roomUrl.split('/').pop();
  const live = () => page.locator('#stopShareBtn').isVisible();
  const roomSays = async () => (await (await fetch(`${base}/api/rooms/${code}`)).json()).isSharing;
  await page.waitForSelector('#startShareBtn', { state: 'visible' });

  refuseWith = 'denied';
  await page.click('#startShareBtn');
  await until(async () => /اجازه داده نشد/.test(await page.textContent('#hostTitle')));
  check('a refused permission is explained, and nothing claims to be live', /اجازه داده نشد/.test(await page.textContent('#hostTitle')) && !(await live()));
  refuseWith = 'failed';
  await page.click('#startShareBtn');
  check('a capture that could not start is not called a refusal', await until(async () => /شروع نشد/.test(await page.textContent('#hostTitle'))));

  await page.click('#startShareBtn');
  check('sharing starts', await until(live) && !!capture && capture.roomId === code);
  check('and the room knows', await until(roomSays));

  await page.evaluate(() => window.__say('captureState', { state: 'link', detail: 'down' }));
  check('no way out for the sound: the host is told', await until(async () => /نمی‌رسه/.test(await page.textContent('#hostTitle')) && /اینترنت/.test(await page.textContent('#hostStatus'))));
  check('and the strip shows a gap', await until(async () => (await page.locator('#hostMeter span.gap').count()) > 0));
  await page.evaluate(() => window.__say('captureState', { state: 'link', detail: 'up' }));
  check('and the message goes once it is back', await until(async () => /زنده/.test(await page.textContent('#hostTitle'))));
  check('while the gap stays where it was', (await page.locator('#hostMeter span.gap').count()) > 0);

  await page.locator('#roomSettings summary').click();
  check('an app from before one-app sharing is not offered it', await page.locator('#oneAppRow').isHidden() && !capture.oneApp);
  await page.locator('.segments label', { has: page.locator('input[name="quality"][value="low"]') }).click();
  check('the quality choice reaches the phone', await until(() => quality === 64000), quality);

  await page.reload();
  check('a reload mid-share comes back live', await until(live) && !!capture && await roomSays());

  // The page's process died: a new page, with none of the old one's memory.
  await page.close();
  const next = await (await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })).newPage();
  next.on('pageerror', (e) => errors.push(e.message));
  oneApp = true;
  await phone(next);
  await next.goto(base);
  check('a new page offers the way back to the running share', await until(() => next.locator('#resume').isVisible()) && (await next.textContent('#resumeCode')) === code);
  await next.click('#resumeLink');
  check('and is the same host again, still live', await until(() => next.locator('#stopShareBtn').isVisible()) && await roomSays());

  capture = null; // Android ended it, as some phones do when the screen locks
  await next.evaluate(() => window.__say('captureState', { state: 'stopped', detail: 'projection-ended' }));
  check('a share the phone ended says why', await until(async () => /اندروید/.test(await next.textContent('#noticeText'))) && await next.locator('#startShareBtn').isVisible());
  check('and the room stops waiting for it', await until(async () => !(await roomSays())));

  // Notifications stay on screen only while one app is captured, not all of it.
  await next.locator('#roomSettings summary').click();
  check('the way to keep notifications is offered, and off', await until(() => next.locator('#oneAppRow').isVisible()) && !(await next.isChecked('#oneAppToggle')));
  await next.click('#oneAppToggle');
  await next.click('#startShareBtn');
  check('and is asked of the phone', await until(() => !!capture && capture.oneApp === true), capture);
  check('direct only is not offered for what only the server can carry', await until(() => next.locator('#directOnlyRow').isHidden()));
  await next.click('#stopShareBtn');
  await until(() => !capture);
  await next.reload();
  check('the choice is remembered', await until(() => next.locator('#oneAppToggle').isChecked()));
  check('no errors on the page', errors.length === 0, errors);
} catch (e) {
  failures++;
  console.error(e);
} finally {
  await browser.close();
  server.kill();
}
console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
