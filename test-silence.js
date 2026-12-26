// A network that filters the site does not refuse it, it says nothing, and a
// browser waits minutes for an answer. The app opened on a blank screen that
// way (0.8.2, December 2026). This is about what is on screen meanwhile, in the
// app's first page and in the site, with a server that goes quiet on request.
//
//   npm install --no-save playwright && npx playwright install chromium
//   node test-silence.js
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = 4930;
const GIVE_UP_MS = 20000; // sw.js, index.html, room.html and app/www/offline.html
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

let failed = 0;
const check = (label, ok, detail) => {
  if (!ok) failed++;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${ok || detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`);
};

// The site behind a wire that can go quiet: all of it, or its scripts only.
let nextPort = PORT + 1;
async function site() {
  const wire = { quiet: false, holdScripts: null, url: `http://127.0.0.1:${nextPort}/` };
  await new Promise((up) => {
    http.createServer(async (req, res) => {
      if (wire.quiet) return;
      if (wire.holdScripts && req.url !== '/sw.js' && req.url.endsWith('.js')) await wire.holdScripts;
      const onward = http.request({ port: PORT, path: req.url, method: req.method, headers: req.headers }, (answer) => {
        res.writeHead(answer.statusCode, answer.headers);
        answer.pipe(res);
      });
      onward.on('error', () => res.destroy());
      req.pipe(onward);
    }).listen(nextPort++, '127.0.0.1', up);
  });
  return wire;
}

// The page the app carries with it, asking for that site.
async function appPage(target) {
  const port = nextPort++;
  const html = fs.readFileSync(path.join(HERE, 'app/www/offline.html'), 'utf8').split('https://hearwithme.ir/').join(target);
  await new Promise((up) => {
    http.createServer((req, res) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(html); }).listen(port, '127.0.0.1', up);
  });
  return `http://127.0.0.1:${port}/offline.html`;
}

const server = spawn(process.execPath, ['server.js'], { cwd: HERE, env: { ...process.env, PORT: String(PORT) }, stdio: 'ignore' });
await sleep(800);
const browser = await chromium.launch();
const newPage = async () => (await browser.newContext()).newPage();
const shows = (page, selector) => page.waitForSelector(selector, { state: 'visible', timeout: 10000 }).then(() => true, () => false);
const never = new Promise(() => {});

try {
  await Promise.all([
    (async () => {
      const wire = await site();
      wire.quiet = true;
      const page = await newPage();
      page.goto(await appPage(wire.url)).catch(() => {});
      await sleep(GIVE_UP_MS + 2500);
      check('the app says that the site did not open', (await page.textContent('#title')).includes('نرسیدیم'), await page.textContent('#title'));
      wire.quiet = false;
      await page.click('#again');
      check('and opens it on the next try', await shows(page, '#createBtn'));
    })(),
    (async () => {
      const wire = await site();
      const page = await newPage();
      await page.goto(await appPage(wire.url)).catch(() => {});
      check('on a good network the app goes straight to the site', await shows(page, '#createBtn'));
      // Capacitor brings the same page back when the site answers with an error.
      const again = await newPage();
      const url = await appPage('http://127.0.0.1:1/');
      await again.goto(url).catch(() => {});
      await sleep(1000);
      await again.goto(url).catch(() => {});
      check('sent back with an error, it says so and does not try for ever', (await again.textContent('#title')).includes('نرسیدیم'));
    })(),
    (async () => {
      const wire = await site();
      const page = await newPage();
      await page.goto(wire.url);
      await page.evaluate(() => navigator.serviceWorker.ready);
      await sleep(1500);
      wire.quiet = true;
      await page.goto(wire.url, { timeout: GIVE_UP_MS + 8000 }).catch(() => {});
      check('the site has a page for it too', await page.isVisible('#again') && (await page.textContent('#title')).includes('نرسیدیم'));
      wire.quiet = false;
      await page.click('#again');
      check('and opens on the next try', await shows(page, '#createBtn'));
    })(),
    (async () => {
      const wire = await site();
      let come;
      wire.holdScripts = new Promise((r) => { come = r; });
      const page = await newPage();
      page.goto(wire.url).catch(() => {});
      await shows(page, '#createBtn');
      await page.click('#createBtn', { noWaitAfter: true });
      check('a tap that comes before the scripts is answered', await page.getAttribute('#createBtn', 'aria-busy') === 'true');
      come();
      check('and makes the room when they are there', await shows(page, '#hostCard'));
    })(),
    (async () => {
      const wire = await site();
      wire.holdScripts = never;
      const { roomId } = await (await fetch(`http://127.0.0.1:${PORT}/api/rooms`, { method: 'POST' })).json();
      const landing = await newPage();
      const room = await newPage();
      landing.goto(wire.url).catch(() => {});
      room.goto(`${wire.url}r/${roomId}`).catch(() => {});
      await sleep(GIVE_UP_MS + 2500);
      check('scripts that never come are said out loud on the landing page', (await landing.textContent('#createError')).includes('باز نشد'));
      check('and in the room', (await room.textContent('#skeleton .slow-line')).includes('باز نشده'));
    })(),
  ]);
} finally {
  await browser.close();
  server.kill();
}
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
