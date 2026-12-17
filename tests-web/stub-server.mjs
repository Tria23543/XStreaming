/* Local test harness ONLY — not part of the deliverable.
 * Serves web/ statically and stubs the pass-keeper contract with
 * fixtures, so the frontend can be exercised end-to-end in a real
 * browser without Microsoft credentials.
 *
 * Env: STUB_SIGNED_IN=1 (default) | 0
 *      STUB_PLAN=none (default) | active
 *      STUB_STATE_MODE=provisioned (default) | ready | failed
 *      STUB_CONNECT_FAIL=1 streamconnect -> 502 connect_failed
 *        with codes-only diag (the live 2026-12-17 shape; the
 *        alert must surface stage/status, not the bare code)
 *      STUB_SLOW_CATALOG=<ms> delay the /v2/titles response
 *        (mobile-data catalog load; loading-state assertions)
 *      STUB_FAIL_CHUNK_ONCE=1 first v3 products POST -> 500
 *        (the app retries a chunk once; sections must not shrink)
 *      STUB_FAIL_SIGL=<id> that gallery -> 500 (aux partial
 *        failure; the previous section must be kept)
 *      STUB_BIG_CATALOG=1 401-title catalog (3 named + 398
 *        generated) so hydration spans multiple 200-chunks
 *      STUB_FAIL_CHUNK_CONTAINING=<id> every v3 POST whose
 *        Products list contains <id> -> 500 (chunk fails twice)
 *      STUB_FAIL_PLAN_TIMES=n first n plan calls -> 502
 *      STUB_PLAN_DELAY_MS=<ms> delay every plan response (a slow
 *        keeper/upstream; tap-to-retry must show Loading at once)
 *      STUB_FAIL_MRU_TIMES=n first n MRU calls -> 502
 *      STUB_EMPTY_MRU_TIMES=n first n MRU calls -> empty results
 *        (both: the live MRU aux failing/emptying silently after
 *        the snapshot-v2 discard left Jump back in missing;
 *        adjustable mid-test via POST /__mru_control)
 *      GET /__requests returns the recorded keeper calls (the
 *        harness counts plan requests from this log); POST /__reset
 *        clears the log and the session state machine and restores
 *        the plan failure/delay knobs to their env values;
 *        POST /__plan_control {failures, delayMs} sets those knobs
 *        mid-test (e.g. stop failing so a tap-to-retry recovers).
 */
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../web/', import.meta.url));
const SIGNED_IN = process.env.STUB_SIGNED_IN !== '0';
const PLAN = process.env.STUB_PLAN || 'none';
const PORT = Number(process.env.PORT || 8931);

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };

const EMERALD_NONE = { entitlements: {}, recurrences: [] };
const EMERALD_ACTIVE = {
  entitlements: {
    CFQ7TTC0KHS0: { status: 'Active', endDate: '2027-01-09T00:00:00Z' },
  },
  recurrences: [],
};
const PROFILE = {
  profileUsers: [{
    id: '123', hostId: '123', isSponsoredUser: false,
    settings: [
      { id: 'Gamertag', value: 'StubGamer' },
      { id: 'GameDisplayName', value: 'Stub Gamer' },
      { id: 'Gamerscore', value: '12345' },
      { id: 'GameDisplayPicRaw', value: '' },
    ],
  }],
};
const CONSOLES = { result: [
  { id: 'CONSOLE1', name: 'Living Room Xbox', consoleType: 'XboxSeriesX', powerState: 'Off' },
  { id: 'CONSOLE2', name: 'Bedroom Xbox', consoleType: 'XboxOne', powerState: 'On' },
] };
/* The real sigl endpoint returns a JSON ARRAY: the first element is
 * the gallery header ({siglId, title, ...}, no product id), the rest
 * are items carrying `id`. The app consumes it exactly that way. */
const SIGLS = [
  { siglId: 'e7590b22-e299-44db-ae22-25c61405454c', title: 'Stub Gallery' },
  { id: '9NBLGGH4V7JJ' }, { id: '9P1234567890' },
];
/* Mirror of the REAL keeper's action_xbox header allowlist: caller
 * headers outside this set are silently stripped before the upstream
 * call, exactly as passkeeper.php does. The v3 products door below
 * judges the FORWARDED set, so a frontend that stops sending a
 * required header fails here the same way it fails live. */
const XBOX_ALLOWED_HEADERS = ['x-xbl-contract-version', 'x-xbl-client-name',
  'x-xbl-client-type', 'x-xbl-client-version', 'skillplatform',
  'accept-language', 'ms-cv', 'calling-app-name',
  'calling-app-version', 'accept'];
function forwardedHeaders(caller) {
  const out = {};
  if (caller && typeof caller === 'object') {
    for (const [k, v] of Object.entries(caller)) {
      const lk = String(k).toLowerCase();
      if (XBOX_ALLOWED_HEADERS.includes(lk) && typeof v === 'string') out[lk] = v;
    }
  }
  return out;
}
/* App-shaped fixtures: v3 products keyed by id with top-level
 * fields; /v2/titles entries carrying titleId/XCloudTitleId and a
 * details block (productId, entitlement flags, programs). */
const PRODUCTS = { Products: {
  '9NBLGGH4V7JJ': { ProductTitle: 'Stub Racing', PublisherName: 'Stub Softworks', Categories: ['Racing'],
    Image_Tile: { URL: '//store-images.s-microsoft.com/stub-tile.png' },
    Image_Poster: { URL: '//store-images.s-microsoft.com/stub-poster.png' } },
  '9P1234567890': { ProductTitle: 'Stub Space Saga', PublisherName: 'Stub Softworks', Categories: ['Adventure'],
    Image_Tile: { URL: '//store-images.s-microsoft.com/stub-tile2.png' },
    Image_Poster: { URL: '//store-images.s-microsoft.com/stub-poster2.png' } },
  '9W1234567891': { ProductTitle: 'Stub Retro Classics', PublisherName: 'Stub Softworks', Categories: ['Classics'],
    Image_Tile: { URL: '//store-images.s-microsoft.com/stub-tile3.png' },
    Image_Poster: { URL: '//store-images.s-microsoft.com/stub-poster3.png' } },
} };
const V2_TITLES = { results: [
  { titleId: '1234567890', XCloudTitleId: '1234567890',
    details: { productId: '9NBLGGH4V7JJ', hasEntitlement: true, programs: ['GP'] } },
  { titleId: '2345678901', XCloudTitleId: null,
    details: { productId: '9P1234567890', hasEntitlement: false, programs: ['BYOG'] } },
  { titleId: '3456789012', XCloudTitleId: '3456789012',
    details: { productId: '9W1234567891', isFreeInStore: true, programs: [] } },
] };
const MRU = { results: [{ details: { productId: '9NBLGGH4V7JJ' } }] };
/* Big-catalog fixture (snapshot-quality modes): 401 titles so the
 * 200-chunk hydration spans three chunks; generated ids are
 * 9GEN0000001..9GEN0000398 and the marker 9GEN0000250 sits in the
 * second chunk. Galleries/MRU name the marker so a dropped second
 * chunk visibly shrinks Jump back in / Most popular if the fresh
 * partial catalog replaces a fuller painted snapshot. */
const BIG_CATALOG = process.env.STUB_BIG_CATALOG === '1';
const generatedId = (i) => '9GEN' + String(i).padStart(7, '0');
const BIG_MARKER = generatedId(250);
const V2_TITLES_BIG = { results: [
  ...V2_TITLES.results,
  ...Array.from({ length: 398 }, (_, k) => {
    const id = generatedId(k + 1);
    return { titleId: id, XCloudTitleId: id,
      details: { productId: id, hasEntitlement: false, programs: [] } };
  }),
] };
const SIGLS_BIG = [
  { siglId: 'e7590b22-e299-44db-ae22-25c61405454c', title: 'Stub Gallery' },
  { id: '9NBLGGH4V7JJ' }, { id: BIG_MARKER }, { id: '9W1234567891' },
];
const MRU_BIG = { results: [
  { details: { productId: '9W1234567891' } },
  { details: { productId: BIG_MARKER } },
  { details: { productId: '9NBLGGH4V7JJ' } },
] };
function stubProduct(id) {
  if (PRODUCTS.Products[id]) return PRODUCTS.Products[id];
  if (BIG_CATALOG && /^9GEN\d{7}$/.test(id)) {
    const n = Number(id.slice(4));
    return { ProductTitle: 'Stub Generated ' + n, PublisherName: 'Stub Softworks',
      Categories: ['Adventure'],
      Image_Tile: { URL: '//store-images.s-microsoft.com/stub-gen.png' },
      Image_Poster: { URL: '//store-images.s-microsoft.com/stub-gen-poster.png' } };
  }
  return null;
}
const FRIENDS = { people: [{
  modernGamertag: 'StubFriend', modernGamertagSuffix: '1234',
  displayName: 'Stub Friend', realName: 'Real Friend', displayPicRaw: '',
  presenceText: 'Online',
  presenceDetails: [{ IsGame: true, IsPrimary: true, PresenceText: 'Playing Stub Racing' }],
}] };
const ACH_HISTORY = { titles: [{
  titleId: 1234567890, name: 'Stub Racing', lastUnlock: '2026-12-01T10:00:00Z',
  currentGamerscore: 250, maxGamerscore: 1000,
}] };
const ACH_DETAIL = { achievements: [
  { name: 'First Win', description: 'Win a race', progressState: 'Achieved',
    mediaAssets: [{ url: 'https://example.com/a.png' }], rewards: [{ value: 50 }] },
  { name: 'Champion', description: 'Win the cup', progressState: 'NotStarted',
    mediaAssets: [], rewards: [{ value: 100 }] },
] };
const REGIONS = { regions: [
  { name: 'KoreaCentral', baseUri: 'https://koreacentral.gssv-play-prod.xboxlive.com/', isDefault: true },
  { name: 'Central India', baseUri: 'https://centralindia.gssv-play-prod.xboxlive.com/', isDefault: false },
], market: 'US' };
/* Session fixtures for the stream-signalling harness. The SDP answer and
 * the ICE exchange are shaped exactly like the service's: exchangeResponse
 * is a JSON STRING the host must parse. The ICE pair exercises the app's
 * candidate computation: one plain IPv4 host candidate and one Teredo
 * candidate (2001:0:4137:9e76:34c1:8f2a:3d4e:5f60 -> client4
 * 194.177.160.159, udpPort 28885). */
const SDP_ANSWER = JSON.stringify({ sdp: 'v=0 stub-answer', type: 'answer' });
const ICE_EXCHANGE = JSON.stringify([
  { candidate: 'candidate:1 1 UDP 1234 192.168.1.10 50000 typ host', messageType: 'iceCandidate', sdpMLineIndex: '0', sdpMid: '0' },
  { candidate: 'candidate:2 1 UDP 999 2001:0:4137:9e76:34c1:8f2a:3d4e:5f60 0 typ host', messageType: 'iceCandidate', sdpMLineIndex: '0', sdpMid: '0' },
]);
const CONFIGURATION = { clientAppInstallId: 'stub-config', iceServers: [] };
/* STUB_STATE_MODE: 'provisioned' (Provisioning -> Provisioned),
 * 'ready' (ReadyToConnect until streamconnect, then Provisioned),
 * 'failed' (Failed with an errorDetails.message). */
const STATE_MODE = process.env.STUB_STATE_MODE || 'provisioned';
const SLOW_CATALOG_MS = Number(process.env.STUB_SLOW_CATALOG || 0);
const FAIL_CHUNK_ONCE = process.env.STUB_FAIL_CHUNK_ONCE === '1';
const FAIL_CHUNK_CONTAINING = process.env.STUB_FAIL_CHUNK_CONTAINING || '';
const FAIL_SIGL = process.env.STUB_FAIL_SIGL || '';
/* STUB_FAIL_PLAN_TIMES=n: first n plan calls -> 502 (the live
 * keeper's plan_check_failed shape; banner must recover).
 * STUB_PLAN_DELAY_MS delays each plan response. Both knobs are
 * adjustable mid-test via POST /__plan_control. */
const PLAN_FAILURES_ENV = Number(process.env.STUB_FAIL_PLAN_TIMES || 0);
const PLAN_DELAY_ENV = Number(process.env.STUB_PLAN_DELAY_MS || 0);
let planFailuresLeft = PLAN_FAILURES_ENV;
let planDelayMs = PLAN_DELAY_ENV;
const MRU_FAILURES_ENV = Number(process.env.STUB_FAIL_MRU_TIMES || 0);
const MRU_EMPTY_ENV = Number(process.env.STUB_EMPTY_MRU_TIMES || 0);
let mruFailuresLeft = MRU_FAILURES_ENV;
let mruEmptyLeft = MRU_EMPTY_ENV;
const REQUESTS = [];
const sessionState = { polls: 0, connected: false, plays: 0, oldDeleted: false };
let chunkAttempts = 0;

function json(res, obj, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function keeper(req, res, url) {
  const action = url.searchParams.get('action');
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    let input = {};
    try { input = JSON.parse(body || '{}'); } catch (e) {}
    REQUESTS.push({
      action, offering: input.offering, host: input.host, path: input.path,
      method: input.method, body: input.body, headers: input.headers,
      sessionId: input.sessionId,
      forceRegionIp: input.forceRegionIp,
      event: input.event,
    });
    switch (action) {
      case 'session': return json(res, SIGNED_IN
        ? { signedIn: true, xuid: '2533274790000001' }
        : { signedIn: false });
      case 'start':
        if (!SIGNED_IN) return json(res, { authUrl: 'https://login.live.com/stub' });
        return json(res, { authUrl: 'https://login.live.com/stub' });
      case 'complete': return json(res, { signedIn: true });
      case 'handoff':
        if (!SIGNED_IN) return json(res, { error: 'not_signed_in' }, 401);
        return json(res, { url: 'http://localhost/api/passkeeper.php?action=adopt&t=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' });
      case 'logout': return json(res, { signedIn: false });
      case 'streamdiag': {
        // Mirror the real keeper's codes-only door: flat scalars,
        // code-like strings; anything SDP/address-shaped refuses.
        const ev = input.event;
        const clean = ev && typeof ev === 'object' && !Array.isArray(ev)
          && Object.keys(ev).length <= 40
          && typeof ev.stage === 'string'
          && Object.entries(ev).every(([k, v]) =>
            /^[a-zA-Z][a-zA-Z0-9_]{0,31}$/.test(k)
            && (typeof v === 'boolean' || typeof v === 'number'
              || (typeof v === 'string'
                && /^[A-Za-z0-9_.\-+]{1,48}(,[A-Za-z0-9_.\-+]{1,24})*$/.test(v))));
        if (!clean) return json(res, { error: 'bad_request' }, 400);
        return json(res, { stored: true });
      }
      case 'plan': {
        const respond = () => {
          if (planFailuresLeft > 0) {
            planFailuresLeft--;
            return json(res, { error: 'plan_check_failed' }, 502);
          }
          return json(res, PLAN === 'active' ? EMERALD_ACTIVE : EMERALD_NONE);
        };
        if (planDelayMs > 0) return setTimeout(respond, planDelayMs);
        return respond();
      }
      case 'streamregions': {
        // Mirror the real keeper's door check: only its own
        // offering vocabulary is admitted ('xcloud'/'xhome') —
        // the UI's 'cloud'/'home' words must be mapped by the
        // frontend before they reach the keeper.
        if (!['xcloud', 'xhome'].includes(input.offering)) {
          return json(res, { error: 'bad_request' }, 400);
        }
        return json(res, REGIONS);
      }
      case 'streamconnect': {
        // Mirror the real keeper's door checks (offering vocabulary +
        // session id shape); a good call flips a ReadyToConnect session.
        if (!['xcloud', 'xhome'].includes(input.offering)
          || !/^[A-Za-z0-9-]+$/.test(input.sessionId || '')) {
          return json(res, { error: 'bad_request' }, 400);
        }
        if (process.env.STUB_CONNECT_FAIL === '1') {
          return json(res, {
            error: 'connect_failed',
            diag: {
              connectStage: 'connect_post', connectStatus: 403,
              gsCache: 'hit', gsRegionForced: 'yes',
            },
          }, 502);
        }
        sessionState.connected = true;
        return json(res, { connected: true });
      }
      case 'xbox': {
        const { host, path } = input;
        if (host === 'profile.xboxlive.com') return json(res, PROFILE);
        if (host === 'xccs.xboxlive.com' && path.startsWith('/lists/devices')) return json(res, CONSOLES);
        if (host === 'xccs.xboxlive.com' && path === '/commands') return json(res, { result: [] });
        if (host === 'catalog.gamepass.com' && path.startsWith('/sigls/')) {
          if (FAIL_SIGL && path.includes(FAIL_SIGL)) {
            return json(res, { error: 'stub_sigl_down' }, 500);
          }
          return json(res, BIG_CATALOG ? SIGLS_BIG : SIGLS);
        }
        if (host === 'catalog.gamepass.com' && path.startsWith('/v3/products')) {
          chunkAttempts++;
          if (FAIL_CHUNK_ONCE && chunkAttempts === 1) {
            return json(res, { error: 'stub_chunk_dropped' }, 500);
          }
          const wantedIds = (input.body && input.body.Products) || [];
          if (FAIL_CHUNK_CONTAINING && wantedIds.includes(FAIL_CHUNK_CONTAINING)) {
            return json(res, { error: 'stub_chunk_down' }, 500);
          }
          // The real door refuses without its calling-app pair —
          // judged on the headers that survive the keeper allowlist.
          const fwd = forwardedHeaders(input.headers);
          if (fwd['calling-app-name'] !== 'Xbox Cloud Gaming Web') {
            return json(res, { Error: 'MissingOrInvalidCallingAppName' }, 400);
          }
          // Only the requested ids come back, like the real door —
          // a permissive fixture would let a dropped chunk be
          // silently healed by the official-titles supplement.
          const products = {};
          for (const id of wantedIds) {
            const product = stubProduct(id);
            if (product) products[id] = product;
          }
          return json(res, { Products: products });
        }
        if (host === 'peoplehub.xboxlive.com') return json(res, FRIENDS);
        if (host === 'achievements.xboxlive.com' && path.includes('/history/titles')) return json(res, ACH_HISTORY);
        if (host === 'achievements.xboxlive.com') return json(res, ACH_DETAIL);
        return json(res, { error: 'stub_unhandled' }, 404);
      }
      case 'gssv': {
        const { offering, path, method } = input;
        // Mirror the real keeper's door checks: offering
        // vocabulary + the data-plane path whitelist (session
        // signalling for both offerings; the /v2/titles catalog
        // reads for xcloud only, exact match + optional query).
        const sessionPath = typeof path === 'string' && path.startsWith('/v5/sessions/');
        const catalogPath = offering === 'xcloud' && typeof path === 'string'
          && (path === '/v2/titles' || path.startsWith('/v2/titles?')
            || path === '/v2/titles/mru' || path.startsWith('/v2/titles/mru?'));
        if (!['xcloud', 'xhome'].includes(offering) || (!sessionPath && !catalogPath)) {
          return json(res, { error: 'bad_request' }, 400);
        }
        if (path === '/v2/titles') {
          const titles = BIG_CATALOG ? V2_TITLES_BIG : V2_TITLES;
          if (SLOW_CATALOG_MS > 0) {
            return setTimeout(() => json(res, titles), SLOW_CATALOG_MS);
          }
          return json(res, titles);
        }
        if (path.startsWith('/v2/titles/mru')) {
          if (mruEmptyLeft > 0) { mruEmptyLeft--; return json(res, { results: [] }); }
          if (mruFailuresLeft > 0) {
            mruFailuresLeft--;
            return json(res, { error: 'stub_mru_down' }, 502);
          }
          return json(res, BIG_CATALOG ? MRU_BIG : MRU);
        }
        if (path.endsWith('/play')) {
          const type = path.includes('/home/') ? 'home' : 'cloud';
          sessionState.polls = 0;
          sessionState.connected = false;
          sessionState.plays++;
          // STUB_STATE_MODE=overwrite: first create gets SESSION1
          // whose state Fails with the tracking-session overwrite;
          // the retry (after active-list + DELETE of SESSION_OLD)
          // gets SESSION2 and provisions normally.
          const id = STATE_MODE === 'overwrite' && sessionState.plays > 1
            ? 'SESSION2' : 'SESSION1';
          sessionState.currentId = id;
          // The real service's sessionPath has no leading slash —
          // the app takes split('/')[3] as the session id.
          return json(res, { sessionPath: `v5/sessions/${type}/${id}` }, 202);
        }
        if (path.endsWith('/active')) {
          return json(res, { sessions: sessionState.oldDeleted
            ? [] : [{ sessionPath: 'v5/sessions/cloud/SESSION_OLD' }] });
        }
        if (path.endsWith('/state')) {
          sessionState.polls++;
          if (STATE_MODE === 'failed') {
            return json(res, { state: 'Failed', errorDetails: { message: 'Stub session failure' } });
          }
          if (STATE_MODE === 'overwrite' && sessionState.currentId === 'SESSION1') {
            return json(res, { state: 'Failed', errorDetails: { message:
              'Type: ServerError : InternalCode :-2089418751 : Details '
              + '-2089418751 at xbox\\streaming\\managementservice\\xbox '
              + 'Attempted to overwrite current tracking session.' } });
          }
          if (STATE_MODE === 'ready') {
            return json(res, { state: sessionState.connected ? 'Provisioned' : 'ReadyToConnect' });
          }
          return json(res, { state: sessionState.polls < 2 ? 'Provisioning' : 'Provisioned' });
        }
        if (path.endsWith('/configuration')) return json(res, CONFIGURATION);
        // Real service shapes (live 2026-12-17): signalling POSTs
        // and keepalive answer 200 with an EMPTY body, and the
        // first /sdp + /ice polls answer empty until the exchange
        // exists. Returning {} JSON here masked the frontend's
        // unparseable_response failure on empty 2xx.
        if (path.endsWith('/sdp') && method === 'POST') { res.writeHead(200); return res.end(); }
        if (path.endsWith('/sdp')) {
          sessionState.sdpPolls = (sessionState.sdpPolls || 0) + 1;
          if (sessionState.sdpPolls < 2) { res.writeHead(200); return res.end(); }
          return json(res, { exchangeResponse: SDP_ANSWER });
        }
        if (path.endsWith('/ice') && method === 'POST') { res.writeHead(200); return res.end(); }
        if (path.endsWith('/ice')) {
          sessionState.icePolls = (sessionState.icePolls || 0) + 1;
          if (sessionState.icePolls < 2) { res.writeHead(200); return res.end(); }
          return json(res, { exchangeResponse: ICE_EXCHANGE });
        }
        if (path.endsWith('/keepalive')) { res.writeHead(200); return res.end(); }
        if (method === 'DELETE') {
          if (path.endsWith('/SESSION_OLD')) sessionState.oldDeleted = true;
          return json(res, {});
        }
        return json(res, { error: 'stub_unhandled' }, 404);
      }
      default: return json(res, { error: 'unknown_action' }, 404);
    }
  });
}

/* jsdom cannot execute ES module scripts, so for the DOM harness
 * the same sources are also served as one classic bundle (exports
 * and imports stripped, files concatenated in dependency order).
 * The deliverable page keeps the module form; the code under test
 * is byte-identical apart from the packaging lines. */
async function bundle() {
  const strip = (s) => s
    .replace(/^import .*$/gm, '')
    .replace(/^export (default )?/gm, '');
  const scrub = await readFile(join(ROOT, 'lib/scrub.js'), 'utf8');
  const plan = await readFile(join(ROOT, 'lib/plan.js'), 'utf8');
  const app = await readFile(join(ROOT, 'app.js'), 'utf8');
  return strip(scrub) + '\n' + strip(plan) + '\n' + strip(app);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/api/passkeeper.php') return keeper(req, res, url);
  if (url.pathname === '/__requests' && req.method === 'GET') return json(res, REQUESTS);
  if (url.pathname === '/__reset' && req.method === 'POST') {
    REQUESTS.length = 0;
    chunkAttempts = 0;
    sessionState.polls = 0;
    sessionState.connected = false;
    planFailuresLeft = PLAN_FAILURES_ENV;
    planDelayMs = PLAN_DELAY_ENV;
    mruFailuresLeft = MRU_FAILURES_ENV;
    mruEmptyLeft = MRU_EMPTY_ENV;
    return json(res, { reset: true });
  }
  if (url.pathname === '/__plan_control' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      let input = {};
      try { input = JSON.parse(body || '{}'); } catch (e) {}
      if (Number.isFinite(input.failures)) planFailuresLeft = input.failures;
      if (Number.isFinite(input.delayMs)) planDelayMs = input.delayMs;
      return json(res, { failures: planFailuresLeft, delayMs: planDelayMs });
    });
    return;
  }
  if (url.pathname === '/__mru_control' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      let input = {};
      try { input = JSON.parse(body || '{}'); } catch (e) {}
      if (Number.isFinite(input.failures)) mruFailuresLeft = input.failures;
      if (Number.isFinite(input.empty)) mruEmptyLeft = input.empty;
      return json(res, { failures: mruFailuresLeft, empty: mruEmptyLeft });
    });
    return;
  }
  if (url.pathname === '/__bundle.js') {
    res.writeHead(200, { 'Content-Type': 'text/javascript' });
    return res.end(await bundle());
  }
  let path = normalize(join(ROOT, url.pathname === '/' ? 'index.html' : url.pathname));
  if (!path.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
  try {
    const data = await readFile(path);
    res.writeHead(200, { 'Content-Type': MIME[extname(path)] || 'application/octet-stream' });
    res.end(data);
  } catch (e) {
    res.writeHead(404); res.end('not found');
  }
});
server.listen(PORT, () => console.log('stub server on ' + PORT));
