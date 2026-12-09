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
const SIGLS = { results: [{ id: 'GUID1' }, { id: 'GUID2' }, { id: 'GUID3' }] };
const PRODUCTS = { Products: [
  { ProductId: '9NBLGGH4V7JJ', LocalizedProperties: [{ ProductTitle: 'Stub Racing', Images: [] }] },
  { ProductId: '9P1234567890', LocalizedProperties: [{ ProductTitle: 'Stub Space Saga', Images: [] }] },
  { ProductId: '9W1234567891', LocalizedProperties: [{ ProductTitle: 'Stub Retro Classics', Images: [] }] },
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
      case 'session': return json(res, { signedIn: SIGNED_IN });
      case 'start':
        if (!SIGNED_IN) return json(res, { authUrl: 'https://login.live.com/stub' });
        return json(res, { authUrl: 'https://login.live.com/stub' });
      case 'complete': return json(res, { signedIn: true });
      case 'logout': return json(res, { signedIn: false });
      case 'plan': return json(res, PLAN === 'active' ? EMERALD_ACTIVE : EMERALD_NONE);
      case 'streamregions': return json(res, REGIONS);
      case 'streamconnect': return json(res, { connected: true });
      case 'xbox': {
        const { host, path } = input;
        if (host === 'profile.xboxlive.com') return json(res, PROFILE);
        if (host === 'xccs.xboxlive.com' && path.startsWith('/lists/devices')) return json(res, CONSOLES);
        if (host === 'xccs.xboxlive.com' && path === '/commands') return json(res, { result: [] });
        if (host === 'catalog.gamepass.com' && path.startsWith('/sigls/')) return json(res, SIGLS);
        if (host === 'catalog.gamepass.com' && path.startsWith('/v3/products')) return json(res, PRODUCTS);
        return json(res, { error: 'stub_unhandled' }, 404);
      }
      case 'gssv': {
        const { path, method } = input;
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
