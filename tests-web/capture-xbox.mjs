/* Transport-capture test for the keeper's action_xbox header
 * allowlist: drives ONE catalog v3 products call through the REAL
 * passkeeper.php (served by tests-web/capture-xbox-server.php, whose
 * http_request is a recording stub) with the exact headers the web
 * frontend sends — plus two traps: a non-allowlisted header (x-evil)
 * and a page-forged Authorization. Asserts on the RECORDED upstream
 * request: the calling-app pair and accept must be forwarded (the
 * catalog door refuses without them), x-evil must be stripped, and
 * Authorization must be the keeper-minted XBL3.0 value, never the
 * page's.
 *
 * Env: KEEPER_DATA_DIR (the capture server's PASSKEEPER_DATA_DIR).
 * The capture server must listen on port 80 (the keeper's
 * same-origin rule — see real-keeper-stream.mjs).
 */
import { readFile } from 'node:fs/promises';

const SESSION_ID = 'abababababababababababababababababababababababababababababababab';
const DATA_DIR = process.env.KEEPER_DATA_DIR || '';
const failures = [];
const ok = (cond, name) => {
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
  if (!cond) failures.push(name);
};

const res = await fetch('http://localhost/api/passkeeper.php?action=xbox', {
  method: 'POST',
  headers: {
    Cookie: 'xs_session=' + SESSION_ID,
    Origin: 'https://localhost',
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    host: 'catalog.gamepass.com',
    path: '/v3/products?market=US&language=en-US&hydration=RemoteLowJade0',
    method: 'POST',
    body: { Products: ['9NBLGGH4V7JJ'] },
    headers: {
      Accept: 'application/json',
      'ms-cv': '0',
      'calling-app-name': 'Xbox Cloud Gaming Web',
      'calling-app-version': '24.17.63',
      'x-evil': '1',
      Authorization: 'Bearer PAGEFORGED',
    },
  }),
});
ok(res.status === 200, 'keeper xbox proxy answers 200 (got ' + res.status + ')');

const lines = (await readFile(DATA_DIR + '/capture.jsonl', 'utf8'))
  .trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
const catalog = lines.find(r => r.url.includes('catalog.gamepass.com'));
ok(!!catalog, 'catalog upstream call was captured');
if (catalog) {
  const h = catalog.headers || {};
  const keys = Object.keys(h).map(k => k.toLowerCase());
  ok(h['calling-app-name'] === 'Xbox Cloud Gaming Web',
    'calling-app-name forwarded upstream');
  ok(h['calling-app-version'] === '24.17.63',
    'calling-app-version forwarded upstream');
  ok(h['accept'] === 'application/json', 'accept forwarded upstream');
  ok(h['ms-cv'] === '0', 'ms-cv forwarded upstream');
  ok(!keys.includes('x-evil'), 'non-allowlisted x-evil stripped');
  ok(h['Authorization'] === 'XBL3.0 x=captureuhs;CAPTURE_XSTS_TOKEN',
    'Authorization is the keeper-minted XBL3.0 value');
  ok(h['Authorization'] !== 'Bearer PAGEFORGED',
    'page-forged Authorization never forwarded');
}

console.log(failures.length ? ('FAILURES: ' + failures.length) : 'ALL PASS');
process.exit(failures.length ? 1 : 0);
