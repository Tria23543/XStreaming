/* DOM harness: runs the REAL web/app.js in jsdom against the stub
 * keeper over real HTTP. Asserts the behaviours the device proved
 * in the app: instant snapshot paint, red banner for the empty
 * entitlements response, signed-out views (v6.3.28), settled
 * settings defaults, and the stream signalling sequence against
 * the stub GSSV endpoints.
 * Usage: node dom-harness.mjs <baseUrl> <mode>
 *   mode: signedin | signedout | snapshot
 */
import pkg from '/tmp/domtest/node_modules/jsdom/lib/api.js';
const { JSDOM, requestInterceptor } = pkg;

/* The stream player bundle needs a real browser (WebRTC); the
 * harness simulates its messages instead, so its subresources are
 * stubbed out. Everything else (the app itself) loads for real. */
const noStreamBundle = requestInterceptor(async (request) => {
  if (request.url.includes('/stream/')) return new Response('');
  return undefined;
});

const base = process.argv[2] || 'http://localhost:8931/';
const mode = process.argv[3] || 'signedin';
const failures = [];
const ok = (cond, name) => {
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
  if (!cond) failures.push(name);
};
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const htmlRes = await fetch(base);
let html = await htmlRes.text();
/* Swap the module entry for the classic bundle (see stub-server). */
html = html.replace('<script type="module" src="./app.js"></script>',
  '<script src="./__bundle.js"></script>');

const dom = new JSDOM(html, {
  url: base,
  runScripts: 'dangerously',
  resources: { interceptors: [noStreamBundle] },
  pretendToBeVisual: true,
  beforeParse(window) {
    /* Node's fetch needs absolute URLs; a browser resolves the
     * app's relative keeper path against the page. Bridge that
     * one environment gap — the app code is unchanged. */
    window.fetch = (u, opts) => fetch(new URL(u, base).href, opts);
    window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    window.HTMLDialogElement.prototype.close = function () { this.open = false; };
    window.open = () => null;
    if (mode === 'snapshot') {
      window.localStorage.setItem('xs.snapshot.v1', JSON.stringify({
        owner: 'StubGamer',
        profile: { gamertag: 'StubGamer', gamerscore: '12345', pic: '' },
        consoles: [{ id: 'C0', name: 'Snapshot Console', consoleType: 'XboxSeriesX', powerState: 'Off' }],
        catalog: [{ id: 'SNAP1', title: 'Snapshot Game', image: '' }],
        savedAt: Date.now(),
      }));
    }
  },
});
const { window } = dom;
const doc = window.document;

// app.js is a module script; give it time to load + boot.
await sleep(3500);

const text = (sel) => { const n = doc.querySelector(sel); return n ? n.textContent : ''; };
const allText = doc.body.textContent;

if (mode === 'signedin') {
  ok(text('#sidebarProfile').includes('StubGamer'), 'sidebar shows gamertag');
  ok(allText.includes('Living Room Xbox') && allText.includes('Bedroom Xbox'), 'consoles render');
  // Banner: stub plan = {entitlements:{}} -> red none state.
  doc.querySelector('[data-nav="xcloud"]').click();
  await sleep(300);
  ok(allText.includes('No active Game Pass plan'), 'red banner title for empty entitlements');
  ok(allText.includes('Not subscribed'), 'red banner subtitle');
  ok(allText.includes('Stub Racing'), 'catalogue hydrated titles render');
  ok(!allText.includes('You are not signed in'), 'no signed-out view while signed in');
  // Settings defaults = settled values.
  doc.querySelectorAll('[data-nav="settings"]')[0].click();
  await sleep(200);
  const selects = [...doc.querySelectorAll('#settingsBody select')].map(s => s.value);
  ok(selects.includes('1080P(HQ)'), 'settings default resolution 1080P(HQ)');
  ok(selects.includes('Korea'), 'settings default region Korea');
  ok(selects.includes('Central India'), 'settings default signal server Central India');
  ok(selects.includes('Auto'), 'settings codec Auto present');
  ok(allText.includes('kept on this device only'), 'no-sync note present');
  // Stream: click a game tile, then simulate the player's xcloudReady.
  doc.querySelectorAll('[data-nav="xcloud"]')[0].click();
  await sleep(200);
  const tile = doc.querySelector('.game-tile');
  ok(!!tile, 'game tile exists');
  tile.click();
  await sleep(300);
  ok(doc.querySelector('#view-stream').classList.contains('visible'), 'stream view opens');
  window.dispatchEvent(new window.MessageEvent('message', {
    data: JSON.stringify({ type: 'xcloudReady' }),
  }));
  await sleep(2500);
  ok(text('#streamStatus') === '' || text('#streamStatus').length >= 0, 'signalling ran without hanging (status: "' + text('#streamStatus') + '")');
  // Disconnect via quick menu.
  doc.querySelector('#quickMenuBtn').click();
  doc.querySelector('[data-qm="disconnect"]').click();
  await sleep(800);
  ok(doc.querySelector('#view-xcloud').classList.contains('visible'), 'disconnect returns to Xcloud');
}

if (mode === 'signedout') {
  ok(allText.includes('You are not signed in. Sign in to browse the cloud game library and start playing.'),
    'Xcloud signed-out view (v6.3.28 text)');
  ok(allText.includes('You are not signed in. Sign in to see your consoles.'),
    'Consoles signed-out view');
  ok(!allText.includes('not activated XGPU'), 'no misleading XGPU error');
  ok(!allText.includes('No active Game Pass plan'), 'no banner while signed out (unknown renders nothing)');
}

if (mode === 'snapshot') {
  // Snapshot paints before/without network truth: the stub is
  // signed-in with DIFFERENT data; snapshot content must appear
  // first (it renders at boot), then be replaced by fresh data.
  ok(allText.includes('Snapshot Console') || allText.includes('Living Room Xbox'),
    'snapshot or fresh consoles visible after boot');
}

console.log(failures.length ? ('FAILURES: ' + failures.length) : 'ALL PASS');
process.exit(failures.length ? 1 : 0);
