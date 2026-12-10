/* Local test harness ONLY — not part of the deliverable.
 * Serves web/ statically and stubs the pass-keeper contract with
 * fixtures, so the frontend can be exercised end-to-end in a real
 * browser without Microsoft credentials.
 *
 * Env: STUB_SIGNED_IN=1 (default) | 0
 *      STUB_PLAN=none (default) | active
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
const SIGLS = { results: [{ id: '9NBLGGH4V7JJ' }, { id: '9P1234567890' }] };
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
], market: 'US' };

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
      case 'plan': return json(res, PLAN === 'active' ? EMERALD_ACTIVE : EMERALD_NONE);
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
      case 'streamconnect': return json(res, { connected: true });
      case 'xbox': {
        const { host, path } = input;
        if (host === 'profile.xboxlive.com') return json(res, PROFILE);
        if (host === 'xccs.xboxlive.com' && path.startsWith('/lists/devices')) return json(res, CONSOLES);
        if (host === 'xccs.xboxlive.com' && path === '/commands') return json(res, { result: [] });
        if (host === 'catalog.gamepass.com' && path.startsWith('/sigls/')) return json(res, SIGLS);
        if (host === 'catalog.gamepass.com' && path.startsWith('/v3/products')) return json(res, PRODUCTS);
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
        if (path === '/v2/titles') return json(res, V2_TITLES);
        if (path.startsWith('/v2/titles/mru')) return json(res, MRU);
        if (path.endsWith('/play')) return json(res, { sessionPath: '/v5/sessions/cloud/SESSION1' }, 202);
        if (path.endsWith('/state')) return json(res, { state: 'Provisioned' });
        if (path.endsWith('/configuration')) return json(res, { clientAppInstallId: 'stub', ice: [] });
        if (path.endsWith('/sdp') && method === 'POST') return json(res, {});
        if (path.endsWith('/sdp')) return json(res, { exchangeResponse: '{"sdp":"v=0 stub"}' });
        if (path.endsWith('/ice') && method === 'POST') return json(res, {});
        if (path.endsWith('/ice')) return json(res, { exchangeResponse: '[]' });
        if (path.endsWith('/keepalive')) return json(res, {});
        if (method === 'DELETE') return json(res, {});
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
