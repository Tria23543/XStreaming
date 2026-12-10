/* Real-keeper stream test: runs the REAL web/app.js in jsdom against
 * the REAL passkeeper.php (php -S + tests-web/php-router.php) with a
 * seeded fake vault (tests-web/seed-keeper.php). No Microsoft
 * credentials exist, so the session start must travel the whole
 * frontend -> keeper contract and fail at the keeper's token-mint
 * stage — proving the calls are well-formed enough to reach
 * validate_XstsToken rather than dying at any contract door
 * (bad_request) on the way.
 *
 * Env: XS_SESSION_ID (from seed-keeper.php), KEEPER_DATA_DIR.
 * The php server must listen on port 80: the keeper's same-origin
 * rule requires an https Origin whose host equals HTTP_HOST, and
 * the driver sends `Origin: https://localhost` with Host localhost.
 */
import { readFile } from 'node:fs/promises';
import pkg from '/tmp/domtest/node_modules/jsdom/lib/api.js';
const { JSDOM, requestInterceptor } = pkg;

const noStreamBundle = requestInterceptor(async (request) => {
  const path = new URL(request.url).pathname;
  if (path === '/stream/index.html') return undefined;
  if (path.includes('/player/') || path.includes('/stream/')) return new Response('');
  return undefined;
});

const base = 'http://localhost/';
const SESSION_ID = process.env.XS_SESSION_ID || '';
const DATA_DIR = process.env.KEEPER_DATA_DIR || '';
const failures = [];
const ok = (cond, name) => {
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
  if (!cond) failures.push(name);
};
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, name, timeout = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (fn()) return true;
    await sleep(250);
  }
  ok(false, name + ' (timed out)');
  return false;
}
const keeperHeaders = {
  Cookie: 'xs_session=' + SESSION_ID,
  Origin: 'https://localhost',
};

/* 1. The seeded session must read as signed in, with the seeded xuid. */
const sessRes = await fetch(base + 'api/passkeeper.php?action=session', { headers: keeperHeaders });
const sess = await sessRes.json();
ok(sessRes.status === 200 && sess.signedIn === true, 'keeper session reports signed in');
ok(sess.xuid === '2533274790000099', 'keeper session returns the seeded xuid');

/* 2. Boot the real frontend with the session cookie bridged in. */
let html = await (await fetch(base)).text();
html = html.replace(/<script type="module" src="\.\/app\.js(\?[^"]*)?"><\/script>/,
  '<script src="./__bundle.js"></script>');
const dom = new JSDOM(html, {
  url: base,
  runScripts: 'dangerously',
  resources: { interceptors: [noStreamBundle] },
  pretendToBeVisual: true,
  beforeParse(window) {
    window.fetch = (u, opts) => fetch(new URL(u, base).href, {
      ...(opts || {}),
      headers: { ...((opts && opts.headers) || {}), ...keeperHeaders },
    });
    window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    window.HTMLDialogElement.prototype.close = function () { this.open = false; };
    window.open = () => null;
  },
});
const { window } = dom;
const doc = window.document;
const text = (sel) => { const n = doc.querySelector(sel); return n ? n.textContent : ''; };
const frameWin = () => doc.querySelector('#playerFrame').contentWindow;

await sleep(2500);
ok(typeof window.startStream === 'function', 'frontend booted (startStream exposed)');

/* 3. Start a cloud stream the way a tile tap does, then announce the
 * player exactly like the real bundle does. */
window.startStream('xcloud', '1234567890', 'Stub Racing');
await sleep(500);
await waitFor(() => frameWin() && !!frameWin().ReactNativeWebView, 'player bridge installed in frame');
ok(true, 'player bridge installed in frame');
frameWin().ReactNativeWebView.postMessage(JSON.stringify({ type: 'xcloudReady' }));

/* 4. The start must fail — but at the mint stage, in the keeper's own
 * log, with the app's failure composition on screen. */
await waitFor(() => !doc.querySelector('#alertModal').hidden, 'start failure alert shows');
ok(true, 'start failure alert shows');
ok(text('#alertModal').includes('[StartSession] Fail:'), 'alert uses the app start-failure composition');

const log = await readFile(DATA_DIR + '/keeper.log', 'utf8').catch(() => '');
ok(log.includes('error validate_XstsToken invalid_upstream_response'),
  'keeper log shows the mint stage reached (validate_XstsToken)');
ok(!log.includes('bad_request'), 'keeper log has no contract rejection (bad_request)');
ok(!/error (streamregions|gssv|streamconnect)/.test(log), 'no keeper action errors logged');

console.log(failures.length ? ('FAILURES: ' + failures.length) : 'ALL PASS');
process.exit(failures.length ? 1 : 0);
