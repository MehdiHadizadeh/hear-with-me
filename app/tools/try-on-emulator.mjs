// Opens a built app on a running emulator and reads what is on its screen: on
// a good network, on one that answers nothing, and after "try again". The first
// page of the app is native code and a bundled file, which no browser test sees.
//
//   node app/tools/try-on-emulator.mjs new.apk [older.apk]
//
// Used by .github/workflows/app-opens.yml. Linux only: the network is silenced
// with iptables, which the emulator's traffic passes through on its way out.
import { execFileSync } from 'node:child_process';
import dns from 'node:dns/promises';
import fs from 'node:fs';

const APP = 'ir.hearwithme.app';
const SITE = 'hearwithme.ir';
const [apk, older] = process.argv.slice(2);
const SHOTS = 'shots';
fs.mkdirSync(SHOTS, { recursive: true });

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const adb = (...args) => execFileSync('adb', args, { maxBuffer: 64 * 1024 * 1024 });
const quietly = (run) => { try { return run(); } catch (e) { return null; } };

let failed = 0;
const check = (label, ok, detail) => {
  if (!ok) failed++;
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : ` (on screen: ${detail || 'nothing'})`}`);
};

const addresses = await dns.resolve4(SITE);
const silence = (on) => addresses.forEach((ip) => execFileSync('sudo', ['iptables', on ? '-I' : '-D', 'OUTPUT', '-d', ip, '-j', 'DROP']));

// Every text on screen, with where it is.
function screen() {
  const xml = quietly(() => {
    adb('shell', 'uiautomator', 'dump', '/sdcard/ui.xml');
    return adb('exec-out', 'cat', '/sdcard/ui.xml').toString('utf8');
  }) || '';
  return [...xml.matchAll(/<node [^>]*>/g)].map(([node]) => {
    const of = (name) => (node.match(new RegExp(` ${name}="([^"]*)"`)) || [])[1] || '';
    const [x1, y1, x2, y2] = (of('bounds').match(/\d+/g) || [0, 0, 0, 0]).map(Number);
    return { text: of('text') || of('content-desc'), x: (x1 + x2) / 2, y: (y1 + y2) / 2 };
  }).filter((n) => n.text.trim());
}
const words = (nodes) => nodes.map((n) => n.text).join(' | ').slice(0, 400);
const shot = (name) => quietly(() => fs.writeFileSync(`${SHOTS}/${name}.png`, adb('exec-out', 'screencap', '-p')));

async function waitFor(text, ms) {
  const until = Date.now() + ms;
  let nodes = [];
  do {
    nodes = screen();
    const hit = nodes.find((n) => n.text.includes(text));
    if (hit) return { hit, nodes };
    await sleep(700);
  } while (Date.now() < until);
  return { hit: null, nodes };
}
const tap = ({ x, y }) => adb('shell', 'input', 'tap', String(Math.round(x)), String(Math.round(y)));

function install(file) {
  quietly(() => adb('uninstall', APP));
  adb('install', '-g', file);
}
function start() {
  adb('shell', 'am', 'force-stop', APP);
  adb('shell', 'pm', 'clear', APP);
  adb('shell', 'am', 'start', '-n', `${APP}/.MainActivity`);
}

// A freshly started emulator is busy for a while, and says that its own launcher
// "isn't responding" on top of whatever is open.
adb('shell', 'settings', 'put', 'global', 'hide_error_dialogs', '1');
for (let i = 0; i < 12; i++) {
  const nodes = screen();
  const wait = nodes.find((n) => n.text === 'Wait');
  if (wait) tap(wait);
  else if (nodes.length && i > 2) break;
  await sleep(5000);
}
console.log(`the emulator is ready: ${words(screen()).slice(0, 120)}`);
console.log(`web view: ${(quietly(() => adb('shell', 'dumpsys', 'webviewupdate').toString()) || '').match(/Current WebView package[^\n]*/)?.[0] || 'unknown'}`);

if (older) {
  console.log('\nthe version before, on a network that answers nothing (for comparison)');
  install(older);
  silence(true);
  start();
  await sleep(25000);
  shot('0-before-silent');
  console.log(`  on screen after 25 s: ${words(screen()) || 'nothing'}`);
  silence(false);
  start();
  const there = await waitFor('صدای گوشیت رو', 40000);
  console.log(`  on a good network, it knows that it is in the app: ${!!there.hit}`);
}

install(apk);

console.log('\na good network');
start();
const good = await waitFor('ساخت اتاق', 40000);
shot('1-good');
check('the site opens', !!good.hit, words(good.nodes));
// Only said when the page has found the app's own half: the bridge is there. The
// words come with the scripts, a moment after the page.
const inApp = await waitFor('صدای گوشیت رو', 20000);
check('and knows that it is in the app', !!inApp.hit, words(inApp.nodes));
if (good.hit) {
  tap(inApp.nodes.find((n) => n.text.trim() === 'ساخت اتاق') || good.hit);
  const room = await waitFor('فرستادن لینک دعوت', 30000);
  shot('2-room');
  check('a room can be made', !!room.hit, words(room.nodes));
  check("with the button for the phone's own sound", room.nodes.some((n) => n.text.includes('پخش صدای گوشی')), words(room.nodes));
}

console.log('\na network that answers nothing');
silence(true);
start();
const opening = await waitFor('در حال باز کردن', 12000);
shot('3-opening');
check('the app says that it is opening', !!opening.hit, words(opening.nodes));
const gaveUp = await waitFor('نرسیدیم', 35000);
shot('4-gave-up');
check('and then that it could not', !!gaveUp.hit, words(gaveUp.nodes));
silence(false);
const again = gaveUp.nodes.find((n) => n.text.includes('دوباره امتحان کن') && !n.text.includes('VPN'));
if (again) tap(again);
const back = await waitFor('ساخت اتاق', 40000);
shot('5-again');
check('"try again" opens the site', !!again && !!back.hit, words(back.nodes));

console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
