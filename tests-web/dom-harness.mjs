/* DOM harness: runs the REAL web/app.js in jsdom against the stub
 * keeper over real HTTP. Asserts the app-parity behaviours: instant
 * snapshot paint, plan banner states, signed-out views, the full
 * settings surface with settled defaults, catalogue sections and
 * badges, friends/achievements, title detail, and the stream
 * screen. The stream flow is driven through the REAL player bridge:
 * the shipped stream/index.html loads in the iframe (its WebRTC
 * bundle assets are stubbed — that needs a real browser) and the
 * harness speaks the bundle's own protocol (xcloudReady,
 * xcloudOfferReady, sendICEReady, sendKeepalive, connectionstate,
 * performance) while asserting the session sequence against the
 * stub keeper's request log.
 * Usage: node dom-harness.mjs <baseUrl> <mode>
 *   mode: signedin | signedout | snapshot | streamready | streamfailed
 *         | streamconnectfail (STUB_STATE_MODE=ready +
 *           STUB_CONNECT_FAIL=1: /connect refused with diag)
 *         | snapshotnocatalog | auxpartial | snapshotquality
 *         | snapshotgrow | planretry | snapshotmru
 *         | snapshotmruretry | snapshotmrurecover
 *   (streamready/streamfailed need a stub run with the matching
 *   STUB_STATE_MODE; snapshotnocatalog needs STUB_SLOW_CATALOG;
 *   auxpartial needs STUB_FAIL_CHUNK_ONCE=1 and STUB_FAIL_SIGL set
 *   to the Most-popular gallery id; snapshotquality needs
 *   STUB_BIG_CATALOG=1 and STUB_FAIL_CHUNK_CONTAINING=9GEN0000250;
 *   snapshotgrow needs STUB_BIG_CATALOG=1; planretry needs
 *   STUB_FAIL_PLAN_TIMES=4 so the boot series exhausts to unknown,
 *   then drives tap-to-retry on the Home pill and both banner
 *   slots via /__plan_control; snapshotmru needs STUB_BIG_CATALOG=1
 *   and STUB_FAIL_CHUNK_CONTAINING=9GEN0000250, seeding a pre-v2
 *   snapshot whose recentIds order is stale/wrong;
 *   snapshotmruretry = snapshotmru seed + STUB_EMPTY_MRU_TIMES=1
 *   STUB_FAIL_MRU_TIMES=1 (MRU aux empty then 502 then good — the
 *   live missing-Jump-back-in shape; a single-shot silent aux
 *   failure must not leave the section missing);
 *   snapshotmrurecover = snapshotmru seed + STUB_FAIL_MRU_TIMES=99
 *   (MRU dead for the whole boot series: library/Popular paint,
 *   Jump back in missing, empty MRU must not be sealed as schema
 *   v2; then /__mru_control heals it and entering Xcloud must
 *   refetch the MRU without a reload)
 */
import pkg from '/tmp/domtest/node_modules/jsdom/lib/api.js';
const { JSDOM, requestInterceptor } = pkg;

/* The stream player bundle needs a real browser (WebRTC), so its
 * JS/CSS assets are stubbed out — but the player HOST PAGE
 * (stream/index.html) loads for real: it carries the bridge script
 * the whole protocol runs over. Everything else loads for real too. */
const noStreamBundle = requestInterceptor(async (request) => {
  const path = new URL(request.url).pathname;
  if (path === '/stream/index.html') return undefined;
  if (path.includes('/player/') || path.includes('/stream/')) return new Response('');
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
async function waitFor(fn, name, timeout = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (fn()) return true;
    await sleep(200);
  }
  ok(false, name + ' (timed out)');
  return false;
}
async function waitForAsync(fn, name, timeout = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await fn()) return true;
    await sleep(200);
  }
  ok(false, name + ' (timed out)');
  return false;
}

const htmlRes = await fetch(base);
let html = await htmlRes.text();
/* Swap the module entry for the classic bundle (see stub-server).
 * The deployed page cache-busts the entry with a ?v= tag; tolerate it. */
html = html.replace(/<script type="module" src="\.\/app\.js(\?[^"]*)?"><\/script>/,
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
    if (mode === 'snapshot' || mode === 'snapshotnocatalog' || mode === 'auxpartial'
      || mode === 'snapshotquality' || mode === 'snapshotgrow'
      || mode === 'snapshotmru' || mode === 'snapshotmruretry'
      || mode === 'snapshotmrurecover') {
      const snap = {
        owner: 'StubGamer',
        profile: { gamertag: 'StubGamer', displayName: 'Stub Gamer', gamerscore: '12345', pic: '' },
        consoles: [{ id: 'C0', name: 'Snapshot Console', consoleType: 'XboxSeriesX', powerState: 'Off' }],
        savedAt: Date.now(),
      };
      if (mode === 'snapshot') {
        snap.catalogData = {
          titles: [{ productId: 'SNAP1', ProductTitle: 'Snapshot Game', PublisherName: 'Snap',
            Categories: [], details: { hasEntitlement: true } }],
          sections: { popular: [], leaving: [], mkb: [], touch: [], newIds: [], recentIds: [] },
        };
      }
      if (mode === 'auxpartial') {
        // Previous catalog on screen, Most popular populated from
        // the previous fetch: a dead gallery on refresh must keep
        // it (aux null slot -> previous), not shrink it to empty.
        snap.catalogData = {
          titles: [{ productId: '9NBLGGH4V7JJ', ProductTitle: 'Stub Racing', PublisherName: 'Stub Softworks',
            Categories: ['Racing'], details: { productId: '9NBLGGH4V7JJ', hasEntitlement: true, programs: ['GP'] } }],
          sections: { popular: ['9NBLGGH4V7JJ'], leaving: [], mkb: [], touch: [], newIds: [], recentIds: [] },
        };
      }
      if (mode === 'snapshotquality' || mode === 'snapshotgrow') {
        // Big-catalog snapshot seeds matching stub-server's
        // STUB_BIG_CATALOG fixture: 3 named + 398 generated titles,
        // marker 9GEN0000250 in the second hydration chunk.
        const generatedId = (i) => '9GEN' + String(i).padStart(7, '0');
        const named = [
          { productId: '9NBLGGH4V7JJ', ProductTitle: 'Stub Racing', PublisherName: 'Stub Softworks',
            Categories: ['Racing'], details: { productId: '9NBLGGH4V7JJ', hasEntitlement: true, programs: ['GP'] } },
          { productId: '9P1234567890', ProductTitle: 'Stub Space Saga', PublisherName: 'Stub Softworks',
            Categories: ['Adventure'], details: { productId: '9P1234567890', hasEntitlement: false, programs: ['BYOG'] } },
          { productId: '9W1234567891', ProductTitle: 'Stub Retro Classics', PublisherName: 'Stub Softworks',
            Categories: ['Classics'], details: { productId: '9W1234567891', isFreeInStore: true, programs: [] } },
        ];
        const generated = Array.from({ length: 398 }, (_, k) => {
          const id = generatedId(k + 1);
          return { productId: id, ProductTitle: 'Stub Generated ' + (k + 1),
            PublisherName: 'Stub Softworks', Categories: ['Adventure'],
            details: { productId: id, hasEntitlement: false, programs: [] } };
        });
        const marker = generatedId(250);
        if (mode === 'snapshotquality') {
          // FULL snapshot: the refresh's second chunk fails twice,
          // so the fresh catalog is partial (201 of 401 titles).
          snap.catalogData = {
            titles: [...named, ...generated],
            sections: { popular: ['9NBLGGH4V7JJ', marker, '9W1234567891'],
              leaving: [], mkb: [], touch: [], newIds: [],
              recentIds: ['9W1234567891', marker, '9NBLGGH4V7JJ'] },
          };
        } else {
          // PARTIAL snapshot (owner's phone state): 6 titles only;
          // a complete refresh must grow counts and replace it.
          snap.catalogData = {
            titles: [...named, ...generated.slice(0, 3)],
            sections: { popular: ['9NBLGGH4V7JJ', '9P1234567890'],
              leaving: [], mkb: [], touch: [], newIds: [],
              recentIds: ['9W1234567891', '9NBLGGH4V7JJ'] },
          };
        }
      }
      if (mode === 'snapshotmru' || mode === 'snapshotmruretry'
        || mode === 'snapshotmrurecover') {
        // Pre-v2 snapshot (no schemaVersion — the owner's phone):
        // titles + other sections are good, but recentIds carries
        // the stale spliced order (Racing first, Retro demoted,
        // an extra Space Saga) while the stub's fresh MRU is
        // [Retro, marker, Racing]. The refresh is partial (marker
        // chunk fails twice), the exact case that used to keep
        // the painted MRU whole. Only recentIds may be discarded;
        // titles/popular counts must stand.
        const marker = '9GEN0000250';
        snap.catalogData = {
          titles: [
            { productId: '9NBLGGH4V7JJ', ProductTitle: 'Stub Racing', PublisherName: 'Stub Softworks',
              Categories: ['Racing'], details: { productId: '9NBLGGH4V7JJ', hasEntitlement: true, programs: ['GP'] } },
            { productId: '9P1234567890', ProductTitle: 'Stub Space Saga', PublisherName: 'Stub Softworks',
              Categories: ['Adventure'], details: { productId: '9P1234567890', hasEntitlement: false, programs: ['BYOG'] } },
            { productId: '9W1234567891', ProductTitle: 'Stub Retro Classics', PublisherName: 'Stub Softworks',
              Categories: ['Classics'], details: { productId: '9W1234567891', isFreeInStore: true, programs: [] } },
            { productId: marker, ProductTitle: 'Stub Generated 250', PublisherName: 'Stub Softworks',
              Categories: ['Adventure'], details: { productId: marker, hasEntitlement: false, programs: [] } },
          ],
          sections: { popular: ['9NBLGGH4V7JJ', marker, '9W1234567891'],
            leaving: [], mkb: [], touch: [], newIds: [],
            recentIds: ['9NBLGGH4V7JJ', '9P1234567890', '9W1234567891', marker] },
        };
      }
      // snapshotnocatalog: profile/consoles only, NO catalogData —
      // the owner's phone state (catalog had never loaded there).
      window.localStorage.setItem('xs.snapshot.v1', JSON.stringify(snap));
    }
  },
});
const { window } = dom;
const doc = window.document;

const text = (sel) => { const n = doc.querySelector(sel); return n ? n.textContent : ''; };
const allText = () => doc.body.textContent;
const visible = (id) => { const v = doc.querySelector('#view-' + id); return !!v && v.classList.contains('visible'); };
const notDisplayed = (sel) => window.getComputedStyle(doc.querySelector(sel)).display === 'none';
const nav = (view) => { const b = doc.querySelector(`.tabs [data-view="${view}"]`); if (b) b.click(); };
const frameWin = () => doc.querySelector('#playerFrame').contentWindow;
/* Speak to the app exactly like the player bundle does: a JSON string
 * of {type, message} through the frame's ReactNativeWebView bridge. */
const playerSend = (type, message) => {
  const w = frameWin();
  if (w && w.ReactNativeWebView) {
    w.ReactNativeWebView.postMessage(JSON.stringify({ type, message }));
  }
};
/* Capture what the app posts INTO the player (startSessionEnd and
 * friends arrive in the frame window as 'message' events). */
const watchFramePosts = () => {
  const w = frameWin();
  w.__posts = [];
  w.addEventListener('message', (e) => { w.__posts.push(e.data); });
};
const framePosts = () => (frameWin().__posts || [])
  .map(s => { try { return JSON.parse(s); } catch (err) { return null; } })
  .filter(Boolean);
const getRequests = async () => (await (await fetch(base + '__requests')).json());

await sleep(1500);

if (mode === 'signedin') {
  await waitFor(() => text('#sidebarProfile').includes('StubGamer'), 'sidebar shows gamertag');
  ok(true, 'sidebar shows gamertag');

  // Home (approved mock): first tab, default landing signed in,
  // greeting/pills/hero/quick/grids from existing data only.
  ok(visible('home'), 'Home is the default landing when signed in');
  ok(!!doc.querySelector('.tabs [data-view="home"]')
    && doc.querySelector('.tabs [data-view="home"]').classList.contains('active'),
    'Home tab active on landing');
  ok(!!doc.querySelector('#sidebar [data-view="home"]')
    && doc.querySelector('#sidebar [data-view="home"]').classList.contains('active'),
    'Home rail item active on landing');
  const homeText = text('#homeBody');
  ok(/Good (morning|afternoon|evening), Stub Gamer/.test(homeText),
    'Home greeting carries the profile name');
  ok(homeText.includes('Pick up right where you left off'),
    'Home subtitle matches the mock');
  ok(text('.home-plan-pill').includes('Game Pass'), 'Home plan pill renders');
  if (process.env.EXPECT_PLAN === 'unknown') {
    await waitFor(() => allText().includes("Couldn't check"), 'grey unknown banner with tap-to-retry');
    ok(!!doc.querySelector('#bannerSlotXcloud .plan-banner.unknown'), 'unknown banner in Xcloud slot');
    // The Home pill mirrors the resolved unknown state: once the
    // banner settles on "Couldn't check", the pill must not stay
    // stuck on "Checking…" — and it is a tap-to-retry button.
    const unknownPill = doc.querySelector('.home-plan-pill');
    ok(!!unknownPill && unknownPill.textContent.includes("Couldn't check")
      && !unknownPill.textContent.includes('Checking'),
      'Home pill mirrors unknown (Couldn\'t check, not stuck Checking…), got '
        + (unknownPill ? unknownPill.textContent : 'none'));
    ok(!!unknownPill && unknownPill.tagName === 'BUTTON',
      'Home unknown pill is a tap-to-retry button');
  } else if (process.env.EXPECT_PLAN === 'active') {
    await waitFor(() => text('.home-plan-pill').includes('Ultimate'),
      'Home plan pill shows the active plan');
    ok(!!doc.querySelector('.home-plan-pill')
      && doc.querySelector('.home-plan-pill').classList.contains('plan-active'),
      'Home plan pill active state');
  } else {
    await waitFor(() => text('.home-plan-pill').includes(process.env.EXPECT_PLAN === 'unknown' ? 'Checking' : 'No active plan'),
      'Home plan pill shows no active plan');
    ok(!!doc.querySelector('.home-plan-pill')
      && doc.querySelector('.home-plan-pill').classList.contains('plan-none'),
      'Home plan pill none state');
  }
  ok(homeText.includes('Region') && homeText.includes('Korea'),
    'Home region pill shows the settled Korea region');
  ok(homeText.includes('Quality') && homeText.includes('1080p HQ'),
    'Home quality pill shows 1080p HQ');
  // The catalogue paints progressively (popular before the MRU
  // aux lands), so wait for the MRU itself, not just the hero.
  await waitFor(() => text('.home-eyebrow').includes('Continue playing')
    && text('.home-hero-title').includes('Stub Racing'),
    'Home hero is the MRU game (Continue Playing)');
  ok(text('.home-eyebrow').includes('Continue playing'),
    'Home hero eyebrow is Continue playing');
  ok(text('.home-hero-desc').includes('1080p HQ')
    && text('.home-hero-desc').includes('20 Mbps'),
    'Home hero desc carries quality + bitrate settings');
  ok(!![...doc.querySelectorAll('#homeBody button')]
    .find(b => b.textContent.includes('Play now')), 'Home hero has Play now');
  const browseBtn = [...doc.querySelectorAll('#homeBody button')]
    .find(b => b.textContent === 'Browse cloud games');
  ok(!!browseBtn, 'Home hero has Browse cloud games');
  const quickCards = [...doc.querySelectorAll('.home-quick-card')];
  ok(quickCards.length === 3, 'Home has three quick cards');
  ok(quickCards.map(c => c.dataset.homeGoto).join(',') === 'xcloud,consoles,settings',
    'Home quick cards target Xcloud/Consoles/Settings');
  ok(text('#homeBody').includes('Cloud gaming')
    && text('#homeBody').includes('3 games, no downloads'),
    'Home cloud quick card shows the real catalogue count');
  ok(text('#homeBody').includes('My console')
    && text('#homeBody').includes('Living Room Xbox'),
    'Home console quick card shows the real console');
  ok(text('#homeBody').includes('Stream quality')
    && text('#homeBody').includes('1080p HQ · Auto codec'),
    'Home quality quick card shows quality + Auto codec');
  const homeSections = [...doc.querySelectorAll('.home-section')];
  const jumpSection = homeSections.find(sec =>
    sec.querySelector('.home-section-head h2').textContent === 'Jump back in');
  ok(!!jumpSection && jumpSection.textContent.includes('Recently played')
    && jumpSection.querySelectorAll('.game-tile').length === 1
    && jumpSection.textContent.includes('Stub Racing'),
    'Home Jump back in grid is the MRU list');
  const popularHome = homeSections.find(sec =>
    sec.querySelector('.home-section-head h2').textContent === 'Popular on cloud');
  ok(!!popularHome && popularHome.querySelectorAll('.game-tile').length > 0,
    'Home Popular on cloud grid populated');
  // Quick card + hero browse navigation, and a Home tile's title
  // detail returns to Home.
  if (quickCards[0]) quickCards[0].click();
  await sleep(200);
  ok(visible('xcloud'), 'Home cloud quick card opens Xcloud');
  nav('home');
  await sleep(200);
  ok(visible('home'), 'Home tab returns to Home');
  if (browseBtn) browseBtn.click();
  await sleep(200);
  ok(visible('xcloud'), 'Home Browse cloud games opens Xcloud');
  nav('home');
  await sleep(200);
  // Re-query: Home re-renders on open, replacing the tile nodes.
  const jumpTile = [...doc.querySelectorAll('.home-section')]
    .find(sec => sec.querySelector('.home-section-head h2').textContent === 'Jump back in');
  if (jumpTile) jumpTile.querySelector('.game-tile').click();
  await sleep(200);
  ok(visible('title'), 'Home Jump back in tile opens title detail');
  const homeBack = [...doc.querySelectorAll('#titleBody button')]
    .find(b => b.textContent === '← Back');
  if (homeBack) homeBack.click();
  await sleep(200);
  ok(visible('home'), 'title detail opened from Home returns to Home');

  // Navigation: both navs exist with 4 items each in mock order
  // (Home first), and the sidebar nav drives the same view
  // switching + active state as the tab bar.
  ok(doc.querySelectorAll('#sidebar [data-view]').length === 4, 'sidebar nav has 4 items');
  ok(doc.querySelectorAll('.tabs [data-view]').length === 4, 'tab bar has 4 items');
  ok([...doc.querySelectorAll('.tabs [data-view]')].map(b => b.dataset.view).join(',')
      === 'home,consoles,xcloud,settings',
    'tab order is Home/Consoles/Xcloud/Settings');
  ok([...doc.querySelectorAll('#sidebar [data-view]')].map(b => b.dataset.view).join(',')
      === 'home,consoles,xcloud,settings',
    'rail order is Home/Consoles/Xcloud/Settings');
  doc.querySelector('#sidebar [data-view="xcloud"]').click();
  await sleep(200);
  ok(visible('xcloud'), 'sidebar nav switches to Xcloud');
  ok(doc.querySelector('#sidebar [data-view="xcloud"]').classList.contains('active'),
    'sidebar active state follows the view');
  ok(doc.querySelector('.tabs [data-view="xcloud"]').classList.contains('active'),
    'tab bar active state follows the view');
  await waitFor(() => allText().includes('Living Room Xbox'), 'consoles render');
  ok(allText().includes('Bedroom Xbox'), 'second console renders');
  ok(allText().includes('Powered on'), 'console power state text (On -> Powered on)');
  ok(allText().includes('Start stream'), 'console card has Start stream');

  // Xcloud: banner + sections + badges.
  nav('xcloud');
  if (process.env.EXPECT_PLAN === 'unknown') {
    await waitFor(() => allText().includes("Couldn't check"), 'grey unknown banner on Xcloud');
  } else if (process.env.EXPECT_PLAN === 'active') {
    await waitFor(() => allText().includes('Active'), 'green banner for active plan');
    ok(allText().includes('Ends'), 'green banner shows end date');
    ok(!allText().includes('No active Game Pass plan'), 'no red banner for active plan');
  } else {
    await waitFor(() => allText().includes('No active Game Pass plan'), 'red banner for empty entitlements');
    ok(allText().includes('Not subscribed'), 'red banner subtitle');
  }
  await waitFor(() => allText().includes('Stub Racing'), 'catalogue titles render');
  ok(allText().includes('Jump back in'), 'Jump back in section (MRU)');
  ok(allText().includes('Included in your subscription'), 'Included section');
  ok(allText().includes('Most popular'), 'Most popular section');
  // The curated section must be POPULATED from the sigl ids (the
  // array-shaped gallery response), not merely headed: its row must
  // hold real tiles. (Regression guard: the sigl parse once read a
  // `results` field the endpoint never sends, leaving every curated
  // section silently empty.)
  const popularSection = [...doc.querySelectorAll('.cloud-section')]
    .find(s => { const t = s.querySelector('.section-title'); return t && t.textContent === 'Most popular'; });
  ok(!!popularSection && popularSection.querySelectorAll('.game-tile').length > 0,
    'Most popular section populated from sigl ids');
  ok(allText().includes('Stream your own game'), 'Own games section');
  ok(allText().includes('GAME PASS'), 'GP badge renders');
  ok(allText().includes('OWNED'), 'OWNED badge renders');
  ok(allText().includes('FREE'), 'FREE badge renders');
  ok(!allText().includes('You are not signed in'), 'no signed-out view while signed in');

  // Banner placement (frozen): Xcloud slot under Search, Settings
  // slot at top — both carry the banner, not just body text.
  const bannerIn = (slot) => {
    const n = doc.querySelector(slot + ' .plan-banner');
    return !!n && n.textContent.length > 0;
  };
  ok(bannerIn('#bannerSlotXcloud'), 'plan banner in Xcloud slot');
  ok(bannerIn('#bannerSlotSettings'), 'plan banner in Settings slot');

  // Search (owner-reported breakage 2026-12-17): type a query ->
  // filtered grid; no-results -> No data; clear (button and by
  // emptying the box) -> back to the section rows, never stuck
  // in the All grid.
  const typeSearch = async (value) => {
    const box = doc.querySelector('#searchBox');
    box.value = value;
    box.dispatchEvent(new window.Event('input', { bubbles: true }));
    await sleep(450); // 200ms debounce + render
  };
  await typeSearch('Racing');
  ok(text('#xcloudBody').includes('Stub Racing')
    && !text('#xcloudBody').includes('Stub Space Saga'),
    'search filters the library');
  ok(bannerIn('#bannerSlotXcloud'), 'plan banner survives search');
  await typeSearch('zzzznope');
  ok(text('#xcloudBody').includes('No data'), 'search with no results shows No data');
  doc.querySelector('#searchClear').click();
  await sleep(450);
  ok(text('#xcloudBody').includes('Jump back in')
    && text('#xcloudBody').includes('Most popular'),
    'clearing search returns to section rows');
  await typeSearch('Saga');
  ok(text('#xcloudBody').includes('Stub Space Saga'), 'search again after clear');
  await typeSearch('');
  ok(text('#xcloudBody').includes('Jump back in'),
    'emptying the search box returns to section rows');

  // Category FAB: visible only now the catalogue is displayed, menu
  // starts closed, and the menu toggles from the FAB button alone.
  ok(!doc.querySelector('#xcloudFab').hidden, 'FAB visible once the catalogue is displayed');
  ok(doc.querySelector('#xcloudFabMenu').hidden, 'FAB menu starts closed');
  ok(notDisplayed('#xcloudFabMenu'), 'FAB menu computes to not-displayed while closed');
  doc.querySelector('#xcloudFabBtn').click();
  ok(!doc.querySelector('#xcloudFabMenu').hidden, 'FAB menu opens from the FAB button');
  doc.querySelector('#xcloudFabBtn').click();
  ok(doc.querySelector('#xcloudFabMenu').hidden, 'FAB menu closes from the FAB button');

  // Title detail -> Start game.
  const tile = [...doc.querySelectorAll('#xcloudBody .game-tile')]
    .find(t => t.textContent.includes('Stub Racing'));
  ok(!!tile, 'Stub Racing tile exists');
  tile.click();
  await sleep(300);
  ok(visible('title'), 'title detail opens');
  ok(allText().includes('Included in your subscription'), 'title detail entitlement line');
  const startBtn = [...doc.querySelectorAll('#titleBody button')]
    .find(b => b.textContent === 'Start game');
  ok(!!startBtn, 'Start game button present');

  // Stream screen — driven through the REAL player bridge: the shipped
  // stream/index.html runs in the iframe and the harness speaks the
  // bundle's own protocol while the stub's request log proves the
  // session sequence the app performs.
  await fetch(base + '__reset', { method: 'POST' });
  startBtn.click();
  await sleep(300);
  ok(visible('stream'), 'stream view opens');
  ok(!doc.querySelector('#streamConnecting').hidden, 'connecting state shows');
  await waitFor(() => frameWin() && !!frameWin().ReactNativeWebView, 'player bridge installed in frame');
  ok(true, 'player bridge installed in frame');
  const injected = JSON.parse(frameWin().ReactNativeWebView.injectedObjectJson());
  ok(injected.settings && injected.settings.resolution === '1080P(HQ)', 'injected settings carry the resolution');
  ok(injected.streamType === 'cloud', 'injected streamType is cloud');
  ok(injected.settings && injected.settings.streamType === 'xcloud', 'injected settings streamType is xcloud');
  watchFramePosts();
  playerSend('xcloudReady');
  let reqs = [];
  await waitForAsync(async () => {
    reqs = await getRequests();
    return reqs.some(r => r.action === 'gssv' && r.path && r.path.endsWith('/configuration'));
  }, 'session create -> state -> configuration completes');
  const gssvReqs = reqs.filter(r => r.action === 'gssv');
  const play = gssvReqs.find(r => r.path && r.path.endsWith('/play'));
  ok(!!play, 'session create POST sent');
  ok(play && play.offering === 'xcloud', 'create uses the xcloud offering');
  ok(play && play.host === 'centralindia.gssv-play-prod.xboxlive.com',
    'create goes to the signaling-picked region (Central India)');
  ok(play && play.body && play.body.titleId === '1234567890', 'create body carries the titleId');
  ok(play && play.body && play.body.serverId === '', 'create body serverId empty for cloud');
  ok(play && play.body.settings && play.body.settings.osName === 'tizen',
    'create osName is tizen at 1080P(HQ)');
  const deviceInfo = play && play.headers ? JSON.parse(play.headers['x-ms-device-info'] || '{}') : null;
  ok(deviceInfo && deviceInfo.dev && deviceInfo.dev.os && deviceInfo.dev.os.name === 'tizen',
    'device info os name is tizen');
  const playIdx = gssvReqs.indexOf(play);
  const stateIdxs = gssvReqs.map((r, i) => i).filter(i => gssvReqs[i].path.endsWith('/state'));
  const confIdx = gssvReqs.findIndex(r => r.path.endsWith('/configuration'));
  ok(stateIdxs.length >= 2, 'state polled until Provisioned');
  ok(playIdx > -1 && stateIdxs[0] > playIdx && confIdx > stateIdxs[stateIdxs.length - 1],
    'order: create -> state polls -> configuration');
  ok(reqs.some(r => r.action === 'streamregions' && r.offering === 'xcloud'),
    'regions fetched for xcloud before create');
  ok(!reqs.some(r => r.action === 'streamconnect'), 'no connect call without ReadyToConnect');
  await waitFor(() => framePosts().some(p => p.type === 'startSessionEnd'), 'player receives startSessionEnd');
  ok(true, 'player receives startSessionEnd');
  const startMsg = framePosts().find(p => p.type === 'startSessionEnd');
  ok(startMsg && startMsg.value && startMsg.value.clientAppInstallId === 'stub-config',
    'startSessionEnd carries the session configuration');

  // SDP relay: the player's offer goes to the session's /sdp, the
  // service's answer comes back as sendSDPOfferEnd.
  playerSend('xcloudOfferReady', { sdp: 'v=0 client-offer', type: 'offer' });
  await waitForAsync(async () => {
    reqs = await getRequests();
    return reqs.some(r => r.action === 'gssv' && r.path && r.path.endsWith('/sdp') && r.method === 'POST');
  }, 'SDP offer posted to the session');
  const sdpPost = reqs.find(r => r.action === 'gssv' && r.path.endsWith('/sdp') && r.method === 'POST');
  ok(sdpPost && sdpPost.body && sdpPost.body.messageType === 'offer'
    && sdpPost.body.sdp === 'v=0 client-offer', 'SDP POST body is the player offer');
  ok(sdpPost && sdpPost.body.configuration && sdpPost.body.configuration.input
    && sdpPost.body.configuration.input.maxVersion === 8,
    'SDP POST carries the app configuration block');
  await waitFor(() => framePosts().some(p => p.type === 'sendSDPOfferEnd'), 'player receives sendSDPOfferEnd');
  const sdpEnd = framePosts().find(p => p.type === 'sendSDPOfferEnd');
  ok(sdpEnd && sdpEnd.value && sdpEnd.value.sdp === 'v=0 stub-answer',
    'sendSDPOfferEnd carries the parsed answer');
  // Regression (live 2026-12-17): SDP POST + first GET poll answer
  // EMPTY 2xx in the real service; that must poll on, not throw
  // unparseable_response.
  reqs = await getRequests();
  ok(reqs.filter(r => r.action === 'gssv' && r.path.endsWith('/sdp') && r.method === 'GET').length >= 2,
    'empty first SDP poll is polled past, not an error');
  ok(doc.querySelector('#alertModal').hidden, 'no failure alert during SDP exchange');

  // ICE relay: our candidates go to /ice; the service's candidates come
  // back through the app's computation (Teredo expansion, foundation
  // renumbering, end-of-candidates).
  playerSend('sendICEReady', [{
    candidate: 'candidate:9 1 UDP 777 10.0.0.5 40000 typ host',
    messageType: 'iceCandidate', sdpMLineIndex: '0', sdpMid: '0',
  }]);
  await waitForAsync(async () => {
    reqs = await getRequests();
    return reqs.some(r => r.action === 'gssv' && r.path && r.path.endsWith('/ice') && r.method === 'POST');
  }, 'ICE candidates posted to the session');
  const icePost = reqs.find(r => r.action === 'gssv' && r.path.endsWith('/ice') && r.method === 'POST');
  ok(icePost && icePost.body && icePost.body.messageType === 'iceCandidate'
    && Array.isArray(icePost.body.candidate) && icePost.body.candidate.length === 1,
    'ICE POST relays the player candidates');
  await waitFor(() => framePosts().some(p => p.type === 'sendIceEnd'), 'player receives sendIceEnd');
  const iceEnd = framePosts().find(p => p.type === 'sendIceEnd');
  const iceCands = (iceEnd && iceEnd.value) || [];
  ok(iceCands.length === 5, 'sendIceEnd carries the computed candidates + end marker');
  ok(iceCands.some(c => c.candidate.includes('194.177.160.159') && c.candidate.includes(' 9002 ')),
    'Teredo client IPv4 candidate synthesized (port 9002)');
  ok(iceCands.some(c => c.candidate.includes('194.177.160.159') && c.candidate.includes(' 28885 ')),
    'Teredo mapped-port candidate synthesized');
  ok(iceCands.some(c => c.candidate.includes('192.168.1.10 50000')), 'original IPv4 candidate kept');
  ok(iceCands.length > 0 && iceCands[iceCands.length - 1].candidate === 'a=end-of-candidates',
    'last candidate is end-of-candidates');
  reqs = await getRequests();
  ok(reqs.filter(r => r.action === 'gssv' && r.path.endsWith('/ice') && r.method === 'GET').length >= 2,
    'empty first ICE poll is polled past, not an error');
  const foundations = iceCands.slice(0, -1).map(c => c.candidate.split(' ')[0].split(':')[1]);
  ok(JSON.stringify(foundations) === JSON.stringify(['1', '2', '3', '4']),
    'foundations renumbered from 1');
  ok(iceCands.length > 0 && iceCands[0].candidate.includes(' 2130706431 '),
    'first candidate gets the app priority');
  ok(iceCands.slice(0, -1).every(c => c.candidate.startsWith('candidate:')),
    'no a= SDP marker on candidates handed to the player (Chrome addIceCandidate rejects it)');

  // Keepalive: the player's 30 s heartbeat becomes the session call.
  playerSend('sendKeepalive', '');
  await waitForAsync(async () => {
    reqs = await getRequests();
    return reqs.some(r => r.action === 'gssv' && r.path && r.path.endsWith('/keepalive'));
  }, 'keepalive posted to the session');
  ok(true, 'keepalive posted to the session');

  // Stream diag: parent stage events + player-frame events forward
  // to the keeper store, codes/counts only (no candidate addresses).
  playerSend('streamDiag', { stage: 'pc_state', iceState: 'checking',
    peerState: 'connecting', signalingState: 'stable' });
  playerSend('streamDiag', { stage: 'stats', pairInProgress: 2,
    nominated: 'none', dtls: 'new', videoFrames: 0 });
  await waitForAsync(async () => {
    reqs = await getRequests();
    const stages = reqs.filter(r => r.action === 'streamdiag')
      .map(r => r.event && r.event.stage);
    return stages.includes('pc_state') && stages.includes('stats')
      && stages.includes('ice_remote_received');
  }, 'stream diag events forwarded to keeper');
  const diagEvents = reqs.filter(r => r.action === 'streamdiag').map(r => r.event);
  const diagStages = diagEvents.map(e => e && e.stage);
  ok(diagStages.includes('stream_start'), 'diag stream_start stored');
  ok(diagStages.includes('session_configuration'), 'diag session_configuration stored');
  ok(diagStages.includes('sdp_answer'), 'diag sdp_answer stored');
  ok(diagStages.includes('ice_local_sent'), 'diag ice_local_sent stored');
  ok(diagStages.includes('ice_remote_received'), 'diag ice_remote_received stored');
  ok(diagStages.includes('pc_state') && diagStages.includes('stats'),
    'player-frame diag events forwarded');
  const localSent = diagEvents.find(e => e.stage === 'ice_local_sent');
  ok(localSent && localSent.localTotal === 1 && localSent.localHost === 1
    && localSent.localSrflx === 0, 'diag local candidate type counts');
  const remoteRecv = diagEvents.find(e => e.stage === 'ice_remote_received');
  ok(remoteRecv && remoteRecv.remoteTotal === 4 && remoteRecv.remoteHost === 4,
    'diag remote candidate type counts');
  // Fullscreen-on-Play: jsdom has no element fullscreen, so the
  // Play tap must report the unsupported path (never throw, never
  // block the stream) — and the standalone-install head tags
  // that give iPhone Safari its no-tab-bar route must be present.
  const fsDiag = diagEvents.find(e => e.stage === 'fullscreen');
  ok(fsDiag && fsDiag.result === 'unsupported',
    'fullscreen requested on Play, unsupported reported codes-only');
  ok(!!doc.querySelector('link[rel="manifest"]'),
    'web app manifest linked (standalone install)');
  ok(doc.querySelector('meta[name="apple-mobile-web-app-capable"]')
      ?.getAttribute('content') === 'yes',
    'apple-mobile-web-app-capable yes (iPhone home-screen fullscreen)');
  ok(!!doc.querySelector('link[rel="apple-touch-icon"]'),
    'apple touch icon present');
  ok(!JSON.stringify(diagEvents).includes('10.0.0.5')
    && !JSON.stringify(diagEvents).includes('192.168.1.10')
    && !JSON.stringify(diagEvents).includes('194.177.160.159'),
    'diag carries no candidate addresses');

  playerSend('connectionstate', 'connected');
  await sleep(300);
  ok(doc.querySelector('#streamConnecting').hidden, 'connecting hides on connected');
  ok(text('#streamToast').includes('Connected'), 'Connected toast');
  ok(!doc.querySelector('#tipsModal').hidden, 'first-connect tips modal shows');
  ok(!notDisplayed('#tipsModal'), 'tips modal computes to displayed while shown');
  doc.querySelector('#tipsConfirm').click();
  ok(doc.querySelector('#tipsModal').hidden, 'tips modal dismisses');
  const pad = doc.querySelector('#virtualPad');
  ok(!pad.hidden, 'virtual gamepad visible (app default on)');
  const padText = pad.textContent;
  ok(padText.includes('LT') && padText.includes('RT'), 'virtual pad has triggers');
  ok(padText.includes('Nexus') && padText.includes('Menu') && padText.includes('View'),
    'virtual pad has Nexus/Menu/View');
  playerSend('performance', {
    resolution: '1920x1080', rtt: '42 (0%)', fps: 60,
    fl: '3 (0.10%)', pl: '0 (0.00%)', br: '20', decode: '5',
  });
  await sleep(200);
  ok(text('#perfStrip').includes('RTT: 42'), 'perf strip RTT');
  ok(text('#perfStrip').includes('1080P(HQ) (HQ)'), 'perf strip resolution label');
  ok(text('#perfStrip').includes('Bitrate: 20'), 'perf strip bitrate');
  // Panels/modals toggled via [hidden] must compute to
  // not-displayed while closed (the display:flex override class).
  ok(notDisplayed('#quickMenuPanel'), 'quick menu panel computes to not-displayed while closed');
  ok(notDisplayed('#textModal'), 'send-text modal computes to not-displayed while hidden');
  ok(notDisplayed('#displayModal'), 'display modal computes to not-displayed while hidden');
  ok(notDisplayed('#alertModal'), 'alert modal computes to not-displayed while hidden');

  // Quick menu: app order, cloud-mode items only.
  doc.querySelector('#btnQuickMenu').click();
  await sleep(200);
  const qm = [...doc.querySelectorAll('#quickMenuPanel .qm-item')].map(b => b.textContent);
  ok(qm[0] === 'Toggle Stats', 'quick menu first item Toggle Stats');
  ok(qm.includes('Aspect ratio: Fit'), 'quick menu aspect Fit');
  ok(qm.includes('Resolution: 1080P HQ (next stream)'), 'quick menu resolution HQ');
  ok(qm.includes('Toggle Virtual Gamepad'), 'quick menu virtual gamepad toggle');
  ok(qm.includes('Press Nexus'), 'quick menu Press Nexus');
  ok(!qm.includes('Send text'), 'no Send text in cloud mode');
  ok(qm[qm.length - 2] === 'Disconnect' && qm[qm.length - 1] === 'Cancel',
    'quick menu ends Disconnect/Cancel');
  [...doc.querySelectorAll('#quickMenuPanel .qm-item')]
    .find(b => b.textContent === 'Disconnect').click();
  await waitForAsync(async () => {
    reqs = await getRequests();
    return reqs.some(r => r.action === 'gssv' && r.method === 'DELETE'
      && r.path === '/v5/sessions/cloud/SESSION1');
  }, 'session DELETE sent on disconnect');
  ok(true, 'session DELETE sent on disconnect');
  await sleep(300);
  ok(visible('xcloud'), 'disconnect returns to Xcloud');

  // Friends.
  nav('consoles');
  await sleep(200);
  [...doc.querySelectorAll('#consolesBody button')]
    .find(b => b.textContent === 'Friends').click();
  await waitFor(() => allText().includes('StubFriend'), 'friends list renders');
  ok(allText().includes('Playing Stub Racing'), 'friend presence text');

  // Achievements + detail.
  doc.querySelector('#view-friends [data-back]').click();
  await sleep(200);
  [...doc.querySelectorAll('#consolesBody button')]
    .find(b => b.textContent === 'Achievements').click();
  await waitFor(() => allText().includes('Score: 250/1000'), 'achievements history renders');
  ok(allText().includes('25%'), 'achievement percent');
  doc.querySelector('.ach-card').click();
  await waitFor(() => allText().includes('First Win'), 'achievement detail renders');
  ok(allText().includes('Champion'), 'locked achievement renders');

  // Settings: the full app surface + settled defaults.
  nav('settings');
  await sleep(300);
  const settingsText = text('#settingsBody');
  for (const label of ['Theme', 'Preferred language of game', 'Resolution',
    'Video stream format', 'Host stream bitrate', 'Cloud stream bitrate', 'Codec',
    'Show performance', 'Performance show style', 'Picture settings', 'Vibration',
    'Vibration mode', 'Vibration intensity', 'Joystick dead zone',
    'Joystick edge compensation', 'Virtual gamepad', 'Virtual Opacity',
    'Customize virtual buttons', 'Audio bitrate', 'Set region',
    'Signal server (xCloud)', 'Power on when streaming', 'IPv6',
    'Signal server (xHome)', 'About', 'Feedback',
    'Sign-in link for another device', 'Logout']) {
    ok(settingsText.includes(label), 'settings row: ' + label);
  }

  // Sign-in link (keeper handoff): button present signed in, tap
  // mints via the keeper and the adopt link displays with a Copy
  // affordance.
  const handoffBtn = doc.querySelector('#btnHandoff');
  ok(!!handoffBtn, 'sign-in link button present while signed in');
  handoffBtn.click();
  await waitFor(() => {
    const input = doc.querySelector('#handoffLinkText');
    return input && input.value.includes('action=adopt');
  }, 'sign-in link displays after tap');
  ok(true, 'sign-in link displays after tap');
  ok(!!doc.querySelector('#btnCopyHandoff'), 'sign-in link has a Copy button');
  ok(doc.querySelector('#handoffLinkText').readOnly, 'sign-in link text is selectable (readonly input)');
  const selects = [...doc.querySelectorAll('#settingsBody select')].map(s => s.value);
  ok(selects.includes('1080P(HQ)'), 'settings default resolution 1080P(HQ)');
  ok(selects.includes('168.126.63.1'), 'settings default region Korea IP');
  ok(selects.includes('Central India'), 'settings default signal server Central India');
  ok(selects.includes('true'), 'boolean select present (show performance default on)');
  ok(!allText().includes('kept on this device only'), 'removed settings note stays removed');
  ok(!allText().includes('Sign-in happens on Microsoft'), 'removed sign-in paragraph stays removed');
}

if (mode === 'planretry') {
  // Tap-to-retry (owner-hit live 2026-12-17): boot plan series
  // exhausts to unknown (stub STUB_FAIL_PLAN_TIMES=4); every tap
  // target — Home pill, Xcloud banner, Settings banner — must
  // visibly act at once (Loading/Checking, synchronously with the
  // click, before the delayed stub responds), must put new plan
  // requests on the stub log, must survive the re-render cycles
  // each series causes, and must recover once the stub stops
  // failing. Exhaustion must settle back on "Couldn't check" on
  // banner AND pill (never a pill stuck on "Checking…").
  const planCount = async () =>
    (await getRequests()).filter(r => r.action === 'plan').length;
  const planControl = (body) => fetch(base + '__plan_control', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const bannerText = (slot) => text(slot + ' .plan-banner');
  const pillText = () => text('.home-plan-pill');
  const waitExhausted = (name) => waitFor(
    () => bannerText('#bannerSlotXcloud').includes("Couldn't check")
      && bannerText('#bannerSlotSettings').includes("Couldn't check"),
    name, 30000);

  await waitExhausted('boot plan series exhausts to unknown banner');
  ok(bannerText('#bannerSlotXcloud').includes('Tap to retry'),
    'unknown banner offers tap to retry after exhaustion');
  ok(pillText().includes("Couldn't check") && !pillText().includes('Checking'),
    'Home pill mirrors unknown after exhaustion (not stuck Checking…), got ' + pillText());
  const pill0 = doc.querySelector('.home-plan-pill');
  ok(!!pill0 && pill0.tagName === 'BUTTON', 'Home unknown pill is a button');
  ok((await planCount()) === 4, 'boot series made exactly 4 plan requests');

  // Keep failing, with a slow response, so immediate feedback is
  // distinguishable from feedback after the first attempt settles.
  await planControl({ failures: 100, delayMs: 300 });

  // 1. Home pill tap (not in flight): fresh series, instant state.
  let before = await planCount();
  doc.querySelector('.home-plan-pill').click();
  ok(pillText().includes('Checking') && !pillText().includes("Couldn't check"),
    'pill tap shows Checking immediately, got ' + pillText());
  ok(bannerText('#bannerSlotXcloud').includes('Loading'),
    'pill tap shows banner Loading immediately');
  await waitForAsync(async () => (await planCount()) > before,
    'pill tap puts a new plan request on the stub', 6000);
  const loadingNode = doc.querySelector('#bannerSlotXcloud .plan-banner');
  await sleep(800); // first attempt fails -> re-render cycle
  ok(doc.querySelector('#bannerSlotXcloud .plan-banner') === loadingNode,
    'unchanged Loading banner node is not replaced mid-series (mid-tap safe)');
  await waitExhausted('pill-tap series exhausts back to Couldn\'t check');
  ok(pillText().includes("Couldn't check"),
    'pill settles back to Couldn\'t check after pill-tap exhaustion');

  // 2. Entering Xcloud auto-rechecks: Loading at once, and a tap
  // during that in-flight series is not swallowed silently.
  nav('xcloud');
  ok(bannerText('#bannerSlotXcloud').includes('Loading'),
    'entering Xcloud shows Loading immediately (auto-recheck visible)');
  doc.querySelector('#bannerSlotXcloud .plan-banner').click();
  ok(bannerText('#bannerSlotXcloud').includes('Loading'),
    'tap during in-flight check keeps Loading visible (not swallowed)');
  await waitExhausted('auto-recheck series exhausts back to Couldn\'t check');

  // 3. Xcloud banner tap (not in flight, after many re-renders).
  before = await planCount();
  doc.querySelector('#bannerSlotXcloud .plan-banner').click();
  ok(bannerText('#bannerSlotXcloud').includes('Loading'),
    'Xcloud banner tap shows Loading immediately');
  ok(pillText().includes('Checking'),
    'Xcloud banner tap shows pill Checking immediately');
  await waitForAsync(async () => (await planCount()) > before,
    'Xcloud banner tap puts a new plan request on the stub', 6000);
  await waitExhausted('Xcloud-tap series exhausts back to Couldn\'t check');

  // 4. Settings banner tap, then the stub stops failing: the
  // same tap series must recover the banner and the pill.
  nav('settings');
  ok(bannerText('#bannerSlotSettings').includes('Loading'),
    'entering Settings shows Loading immediately (auto-recheck visible)');
  await waitExhausted('Settings auto-recheck exhausts back to Couldn\'t check');
  before = await planCount();
  doc.querySelector('#bannerSlotSettings .plan-banner').click();
  ok(bannerText('#bannerSlotSettings').includes('Loading'),
    'Settings banner tap shows Loading immediately');
  await waitForAsync(async () => (await planCount()) > before,
    'Settings banner tap puts a new plan request on the stub', 6000);
  await planControl({ failures: 0, delayMs: 0 });
  await waitFor(() => bannerText('#bannerSlotSettings').includes('No active Game Pass plan'),
    'banner recovers once the stub stops failing', 15000);
  ok(bannerText('#bannerSlotXcloud').includes('No active Game Pass plan'),
    'Xcloud banner recovers too');
  ok(pillText().includes('No active plan'),
    'Home pill recovers to No active plan, got ' + pillText());
}

if (mode === 'snapshotmru') {
  // Stale persisted MRU (owner's phone): pre-v2 snapshot with the
  // wrong recentIds order + a partial refresh (marker chunk
  // fails twice). Jump back in must land in the stub's fresh MRU
  // order [Retro, marker, Racing] — not the painted order kept
  // whole — while titles and other section counts stand.
  const section = (title) => [...doc.querySelectorAll('.cloud-section')]
    .find(s => { const t = s.querySelector('.section-title'); return t && t.textContent === title; });
  const count = (title) => {
    const s = section(title);
    const c = s && s.querySelector('.section-count');
    return c ? c.textContent : '';
  };
  const tileOrder = (sec) => sec
    ? [...sec.querySelectorAll('.game-tile .name')].map(n => n.textContent) : [];
  nav('xcloud');
  await waitForAsync(async () => {
    const reqs = await getRequests();
    const markerPosts = reqs.filter(r => r.action === 'xbox' && r.path
      && r.path.startsWith('/v3/products') && r.body
      && Array.isArray(r.body.Products) && r.body.Products.includes('9GEN0000250'));
    return markerPosts.length >= 2;
  }, 'partial refresh ran (marker chunk attempted twice)');
  await sleep(700);
  const jump = section('Jump back in');
  ok(JSON.stringify(tileOrder(jump)) === JSON.stringify(
    ['Stub Retro Classics', 'Stub Generated 250', 'Stub Racing']),
    'Jump back in order is the fresh MRU order, got ' + tileOrder(jump).join(' | '));
  ok(count('Jump back in') === '(3)',
    'Jump back in count is the fresh MRU count, got ' + count('Jump back in'));
  ok(count('Most popular') === '(3)',
    'Most popular count kept (titles/counts stand), got ' + count('Most popular'));
  ok(count('All games') === '(202)',
    'All games is fresh-partial union painted (202), got ' + count('All games'));
  nav('home');
  await sleep(300);
  ok(text('.home-hero-title').includes('Stub Retro Classics'),
    'Home hero is the fresh MRU first game, got ' + text('.home-hero-title'));
  const homeJump = [...doc.querySelectorAll('.home-section')]
    .find(sec => sec.querySelector('.home-section-head h2').textContent === 'Jump back in');
  ok(JSON.stringify(tileOrder(homeJump)) === JSON.stringify(
    ['Stub Retro Classics', 'Stub Generated 250', 'Stub Racing']),
    'Home Jump back in order is the fresh MRU order, got ' + tileOrder(homeJump).join(' | '));
  const snap = JSON.parse(window.localStorage.getItem('xs.snapshot.v1'));
  ok(snap.schemaVersion === 2,
    'persisted snapshot carries schemaVersion 2, got ' + snap.schemaVersion);
  ok(JSON.stringify(snap.catalogData.sections.recentIds) === JSON.stringify(
    ['9W1234567891', '9GEN0000250', '9NBLGGH4V7JJ']),
    'persisted recentIds is the fresh MRU order, got '
      + JSON.stringify(snap.catalogData.sections.recentIds));
  ok(snap.catalogData.titles.length === 202,
    'persisted snapshot titles kept/grown (202), got ' + snap.catalogData.titles.length);
}

if (mode === 'snapshotmruretry' || mode === 'snapshotmrurecover') {
  // Live 2026-12-17 after snapshot v2: pre-v2 snapshot painted
  // library + Popular, but Jump back in / Continue Playing were
  // missing entirely and never repopulated — the v2 discard made
  // the section depend on ONE silent MRU aux fetch, with no
  // retry and no refetch trigger, and unrelated saves sealed the
  // emptied recentIds as trusted schema v2.
  const section = (title) => [...doc.querySelectorAll('.cloud-section')]
    .find(s => { const t = s.querySelector('.section-title'); return t && t.textContent === title; });
  const tileOrder = (sec) => sec
    ? [...sec.querySelectorAll('.game-tile .name')].map(n => n.textContent) : [];
  const mruCount = async () => (await getRequests())
    .filter(r => r.action === 'gssv' && r.path && r.path.startsWith('/v2/titles/mru')).length;
  const freshOrder = ['Stub Retro Classics', 'Stub Generated 250', 'Stub Racing'];
  nav('xcloud');
  if (mode === 'snapshotmruretry') {
    // MRU aux: empty results once, 502 once, then the real list.
    // Neither the empty nor the failed response may stand as the
    // authoritative MRU — the retry series must land the fresh
    // order in Jump back in, the Home hero/grid, and the snapshot.
    await waitFor(() => JSON.stringify(tileOrder(section('Jump back in')))
      === JSON.stringify(freshOrder),
      'Jump back in lands in fresh MRU order after empty+failed MRU aux');
    ok(JSON.stringify(tileOrder(section('Jump back in'))) === JSON.stringify(freshOrder),
      'Jump back in order is the fresh MRU order, got '
        + tileOrder(section('Jump back in')).join(' | '));
    ok(await mruCount() >= 3,
      'MRU aux was retried (empty + failure + success), got ' + await mruCount());
    nav('home');
    await sleep(300);
    ok(text('.home-hero-title').includes('Stub Retro Classics'),
      'Home hero is the fresh MRU first game, got ' + text('.home-hero-title'));
    const homeJump = [...doc.querySelectorAll('.home-section')]
      .find(sec => sec.querySelector('.home-section-head h2').textContent === 'Jump back in');
    ok(JSON.stringify(tileOrder(homeJump)) === JSON.stringify(freshOrder),
      'Home Jump back in order is the fresh MRU order, got '
        + tileOrder(homeJump).join(' | '));
    const snap = JSON.parse(window.localStorage.getItem('xs.snapshot.v1'));
    ok(snap.schemaVersion === 2
      && JSON.stringify(snap.catalogData.sections.recentIds) === JSON.stringify(
        ['9W1234567891', '9GEN0000250', '9NBLGGH4V7JJ']),
      'persisted recentIds is the fresh MRU order at schema v2, got '
        + snap.schemaVersion + ' '
        + JSON.stringify(snap.catalogData.sections.recentIds));
  } else {
    // MRU dead for the whole boot series: the live symptom
    // (library + Most popular painted, Jump back in missing) —
    // but the emptied recentIds must NOT be sealed as schema v2
    // by the profile/plan/catalog saves, and once the MRU source
    // heals, entering Xcloud must refetch it without a reload.
    await waitForAsync(async () => (await mruCount()) >= 3,
      'boot MRU series attempted retries against the dead MRU source', 30000);
    await sleep(2500);
    ok(!!section('Most popular') && !!section('All games'),
      'library + Most popular painted while MRU source is dead');
    ok(!section('Jump back in'),
      'Jump back in missing while MRU source is dead (live symptom)');
    const deadSnap = JSON.parse(window.localStorage.getItem('xs.snapshot.v1'));
    ok(!(deadSnap.schemaVersion === 2
        && !(deadSnap.catalogData.sections.recentIds || []).length),
      'empty MRU not sealed as trusted schema v2, got schemaVersion '
        + deadSnap.schemaVersion + ' recentIds '
        + JSON.stringify(deadSnap.catalogData.sections.recentIds));
    await fetch(base + '__mru_control', { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ failures: 0, empty: 0 }) });
    nav('home');
    await sleep(200);
    nav('xcloud');
    await waitFor(() => JSON.stringify(tileOrder(section('Jump back in')))
      === JSON.stringify(freshOrder),
      'entering Xcloud refetches the MRU and Jump back in returns', 30000);
    ok(JSON.stringify(tileOrder(section('Jump back in'))) === JSON.stringify(freshOrder),
      'Jump back in order is the fresh MRU order after recovery, got '
        + tileOrder(section('Jump back in')).join(' | '));
    nav('home');
    await sleep(300);
    ok(text('.home-hero-title').includes('Stub Retro Classics'),
      'Home hero is the recovered MRU first game, got ' + text('.home-hero-title'));
    const snap = JSON.parse(window.localStorage.getItem('xs.snapshot.v1'));
    ok(snap.schemaVersion === 2
      && JSON.stringify(snap.catalogData.sections.recentIds) === JSON.stringify(
        ['9W1234567891', '9GEN0000250', '9NBLGGH4V7JJ']),
      'recovered MRU persisted at schema v2, got ' + snap.schemaVersion + ' '
        + JSON.stringify(snap.catalogData.sections.recentIds));
  }
}

if (mode === 'signedout') {
  await sleep(1500);
  ok(visible('home'), 'Home is the signed-out landing (sign-in box, no breakage)');
  ok(text('#homeBody').includes('Welcome to XStreaming'),
    'Home signed-out Welcome card renders (app parity)');
  ok(!![...doc.querySelectorAll('#homeBody button')]
    .find(b => b.textContent === 'Sign in with Microsoft'), 'Home signed-out sign-in button present');
  ok(!doc.querySelector('.home-plan-pill'),
    'no Home plan pill while signed out');
  ok([...doc.querySelectorAll('.tabs [data-view]')].map(b => b.dataset.view).join(',')
      === 'home,consoles,xcloud,settings',
    'signed-out tab order is Home/Consoles/Xcloud/Settings');
  ok(allText().includes('You are not signed in. Sign in to browse the cloud game library and start playing.'),
    'Xcloud signed-out view (v6.3.28 text)');
  ok(allText().includes('No consoles found on your account.'),
    'Consoles signed-out view shows the app NoConsoles text');
  ok(!allText().includes('not activated XGPU'), 'no misleading XGPU error');
  ok(!allText().includes('No active Game Pass plan'), 'no banner while signed out (unknown renders nothing)');

  // No catalogue while signed out: the FAB and its menu stay hidden
  // AND compute to not-displayed (the display:flex override class).
  ok(doc.querySelector('#xcloudFab').hidden, 'no FAB while signed out');
  ok(notDisplayed('#xcloudFab'), 'FAB computes to not-displayed while signed out');
  ok(notDisplayed('#xcloudFabMenu'), 'FAB menu computes to not-displayed while signed out');

  // Sign-in dialog: opens as a modal, and its close button dismisses
  // it from BOTH steps (step 1 previously had no way back at all).
  const loginBtn = [...doc.querySelectorAll('#consolesBody button')]
    .find(b => b.textContent === 'Login');
  ok(!!loginBtn, 'signed-out Login button present');
  loginBtn.click();
  await sleep(200);
  const dlg = doc.querySelector('#signinDialog');
  ok(dlg.open === true, 'sign-in dialog opens as a modal');
  ok(!!doc.querySelector('#btnCloseSignin'), 'sign-in dialog has a close button');
  doc.querySelector('#btnCloseSignin').click();
  ok(dlg.open === false, 'close button dismisses the dialog from step 1');
  loginBtn.click();
  await sleep(200);
  doc.querySelector('#btnOpenMicrosoft').click();
  await sleep(300);
  ok(!doc.querySelector('#signinStep2').hidden, 'sign-in step 2 shows after Open Microsoft sign-in');
  ok(notDisplayed('#signinError'), 'sign-in error line computes to not-displayed while hidden');

  // Pasting the Microsoft AUTHORIZE (sign-in page) address instead
  // of the finish address: specific message, dialog stays open,
  // and nothing is submitted to the keeper.
  await fetch(base + '__reset', { method: 'POST' });
  const paste = doc.querySelector('#pasteBox');
  paste.value = 'https://login.live.com/oauth20_authorize.srf?client_id=000000004C20A908'
    + '&code_challenge=stubchallenge&code_challenge_method=S256&state=stubstate&uaid=stubuaid';
  doc.querySelector('#btnCompleteSignin').click();
  await sleep(300);
  ok(!doc.querySelector('#signinError').hidden
    && text('#signinError').includes('sign-in page address')
    && text('#signinError').includes('oauth20_desktop'),
    'authorize paste shows the specific sign-in-page message');
  ok(dlg.open === true, 'dialog stays open after authorize paste');
  let reqs = await getRequests();
  ok(!reqs.some(r => r.action === 'complete'),
    'authorize paste makes no keeper complete call');

  doc.querySelector('#btnCloseSignin').click();
  ok(dlg.open === false, 'close button dismisses the dialog from step 2');

  nav('settings');
  await sleep(300);
  ok(!text('#settingsBody').includes('Logout'), 'no Logout row while signed out');
  ok(!doc.querySelector('#btnHandoff'), 'no sign-in link button while signed out');
  ok(!text('#settingsBody').includes('Sign-in link for another device'),
    'no sign-in link row while signed out');
  ok(text('#settingsBody').includes('About'), 'About row present while signed out');
  ok(!allText().includes('kept on this device only'), 'removed settings note stays removed');

  // A finish address still submits and completes as before. Last:
  // completing flips the app to signed-in, which would disturb the
  // signed-out assertions above.
  const loginBtn2 = [...doc.querySelectorAll('#consolesBody button')]
    .find(b => b.textContent === 'Login');
  loginBtn2.click();
  await sleep(200);
  doc.querySelector('#btnOpenMicrosoft').click();
  await sleep(300);
  paste.value = 'https://login.live.com/oauth20_desktop.srf?code=stubcode&state=stubstate';
  doc.querySelector('#btnCompleteSignin').click();
  await sleep(500);
  reqs = await getRequests();
  ok(reqs.some(r => r.action === 'complete'),
    'finish paste still submits to keeper complete');
  ok(dlg.open === false, 'dialog closes after finish paste completes');
  await sleep(300);
  ok(visible('home'), 'completing sign-in lands on Home');
}

if (mode === 'snapshot') {
  await sleep(1200);
  ok(allText().includes('Snapshot Game') || allText().includes('Stub Racing'),
    'snapshot or fresh catalogue visible after boot');
  ok(allText().includes('Snapshot Console') || allText().includes('Living Room Xbox'),
    'snapshot or fresh consoles visible after boot');
  ok(visible('home'), 'snapshot boot lands on Home');
  ok(text('#homeBody').includes('Stub Gamer'),
    'Home greeting paints from the snapshot profile');
}

if (mode === 'snapshotnocatalog') {
  // Boot with a partial snapshot (profile/consoles, no catalog)
  // and a slow catalog: the Xcloud body must show its loading
  // state for the whole load — never blank black (owner-hit
  // 2026-12-10: banner + empty area, "there was no loading").
  const body = doc.querySelector('#xcloudBody');
  ok(body.children.length > 0, 'xcloud body painted during slow catalog load (not blank)');
  ok(!!body.querySelector('.spinner'), 'xcloud spinner visible during slow catalog load');
  ok(!allText().includes('You are not signed in'),
    'no signed-out box while the session/catalog is still loading');
  ok(text('#consolesBody').includes('Stub Gamer'),
    'snapshot profile painted on Consoles during load');
  ok(visible('home') && text('#homeBody').includes('Stub Gamer'),
    'Home greeting painted from snapshot during slow catalog load');
  ok(text('.home-hero-title').includes('Loading your games'),
    'Home hero shows its loading state during slow catalog load');
  await waitFor(() => allText().includes('Stub Racing'), 'catalogue sections render after slow load');
  ok(allText().includes('Most popular'), 'sections render after slow load');
  ok(!doc.querySelector('#xcloudBody .spinner'), 'spinner replaced by sections');
}

if (mode === 'auxpartial') {
  // First hydration chunk drops (stub 500 once) and the Most
  // popular gallery is dead: the app retries the chunk once and
  // keeps the previous section for a failed gallery, so nothing
  // silently shrinks (owner's phone: 13/23 -> 6/6).
  await waitFor(() => allText().includes('All games'), 'catalogue renders despite chunk drop + dead gallery');
  const section = (title) => [...doc.querySelectorAll('.cloud-section')]
    .find(s => { const t = s.querySelector('.section-title'); return t && t.textContent === title; });
  const count = (title) => {
    const s = section(title);
    const c = s && s.querySelector('.section-count');
    return c ? c.textContent : '';
  };
  ok(count('All games') === '(3)',
    'all titles hydrated after one chunk drop (retry), got ' + count('All games'));
  const popular = section('Most popular');
  ok(!!popular && popular.querySelectorAll('.game-tile').length > 0,
    'Most popular kept from previous fetch when its gallery fails');
  ok(count('Jump back in') === '(1)',
    'Jump back in populated from MRU, got ' + count('Jump back in'));
  const reqs = await getRequests();
  const chunkPosts = reqs.filter(r => r.action === 'xbox' && r.path
    && r.path.startsWith('/v3/products'));
  ok(chunkPosts.length >= 2, 'dropped chunk was retried (' + chunkPosts.length + ' v3 posts)');
}

if (mode === 'snapshotquality' || mode === 'snapshotgrow') {
  const section = (title) => [...doc.querySelectorAll('.cloud-section')]
    .find(s => { const t = s.querySelector('.section-title'); return t && t.textContent === title; });
  const count = (title) => {
    const s = section(title);
    const c = s && s.querySelector('.section-count');
    return c ? c.textContent : '';
  };
  const persisted = () => {
    try { return JSON.parse(window.localStorage.getItem('xs.snapshot.v1')); }
    catch (e) { return null; }
  };
  nav('xcloud');
  if (mode === 'snapshotquality') {
    // Full snapshot painted; the refresh's second hydration chunk
    // fails twice (201 of 401 titles fresh). Painted counts must
    // not shrink and the persisted snapshot must stay the full
    // one — a known-partial catalog never downgrades it.
    await waitForAsync(async () => {
      const reqs = await getRequests();
      const posts = reqs.filter(r => r.action === 'xbox' && r.path
        && r.path.startsWith('/v3/products'));
      const markerPosts = posts.filter(r => r.body && Array.isArray(r.body.Products)
        && r.body.Products.includes('9GEN0000250'));
      return markerPosts.length >= 2 && posts.length >= 6;
    }, 'partial refresh ran (marker chunk attempted twice)');
    await sleep(700);
    const reqs = await getRequests();
    const markerPosts = reqs.filter(r => r.action === 'xbox' && r.path
      && r.path.startsWith('/v3/products') && r.body
      && Array.isArray(r.body.Products) && r.body.Products.includes('9GEN0000250'));
    ok(markerPosts.length === 2,
      'marker chunk failed twice (retry exhausted), got ' + markerPosts.length);
    ok(count('Jump back in') === '(3)',
      'Jump back in does not shrink on partial refresh, got ' + count('Jump back in'));
    ok(count('Most popular') === '(3)',
      'Most popular does not shrink on partial refresh, got ' + count('Most popular'));
    ok(count('All games') === '(401)',
      'All games does not shrink on partial refresh, got ' + count('All games'));
    const snap = persisted();
    const snapTitles = snap && snap.catalogData && snap.catalogData.titles;
    ok(Array.isArray(snapTitles) && snapTitles.length === 401,
      'persisted snapshot stays full (401 titles), got '
        + (Array.isArray(snapTitles) ? snapTitles.length : 'none'));
    ok(Array.isArray(snapTitles)
      && snapTitles.some(t => t.productId === '9GEN0000250'),
      'persisted snapshot keeps the dropped-chunk marker title');
    ok(!!(snap && snap.catalogData && snap.catalogData.sections
      && snap.catalogData.sections.recentIds.includes('9GEN0000250')
      && snap.catalogData.sections.popular.includes('9GEN0000250')),
      'persisted snapshot sections keep the marker id');
  } else {
    // Partial snapshot (6 titles) + complete refresh: counts grow
    // to full and the persisted snapshot is replaced by the full
    // catalog (the owner's 6 -> 13 jump, healed permanently).
    await waitFor(() => count('All games') === '(401)',
      'counts grow to full after complete refresh');
    ok(count('Jump back in') === '(3)',
      'Jump back in grows to full, got ' + count('Jump back in'));
    ok(count('Most popular') === '(3)',
      'Most popular grows to full, got ' + count('Most popular'));
    await waitFor(() => {
      const snap = persisted();
      return !!(snap && snap.catalogData && Array.isArray(snap.catalogData.titles)
        && snap.catalogData.titles.length === 401);
    }, 'persisted snapshot replaced by full catalog');
    const snap = persisted();
    ok(snap.catalogData.titles.some(t => t.productId === '9GEN0000250'),
      'persisted full snapshot contains the marker title');
  }
}

/* State-machine branches of the session flow, each against a stub run
 * with the matching STUB_STATE_MODE. Reduced boot: catalogue -> title
 * -> Start game -> drive the real player protocol. */
if (mode === 'streamready' || mode === 'streamfailed' || mode === 'streamconnectfail' || mode === 'streamoverwrite') {
  doc.querySelector('#sidebar [data-view="xcloud"]').click();
  await waitFor(() => allText().includes('Stub Racing'), 'catalogue renders');
  const tile = [...doc.querySelectorAll('#xcloudBody .game-tile')]
    .find(t => t.textContent.includes('Stub Racing'));
  ok(!!tile, 'Stub Racing tile exists');
  tile.click();
  await sleep(300);
  const startBtn = [...doc.querySelectorAll('#titleBody button')]
    .find(b => b.textContent === 'Start game');
  ok(!!startBtn, 'Start game button present');
  startBtn.click();
  await sleep(300);
  ok(visible('stream'), 'stream view opens');
  await waitFor(() => frameWin() && !!frameWin().ReactNativeWebView, 'player bridge installed in frame');
  ok(true, 'player bridge installed in frame');
  watchFramePosts();
  playerSend('xcloudReady');
  if (mode === 'streamoverwrite') {
    // First create Fails (tracking-session overwrite); the page
    // must list active, DELETE the stale session, retry create
    // and reach startSessionEnd with NO alert shown.
    await waitFor(() => framePosts().some(p => p.type === 'startSessionEnd'),
      'startSessionEnd after overwrite retry');
    ok(true, 'startSessionEnd after overwrite retry');
    ok(doc.querySelector('#alertModal').hidden,
      'no overwrite alert shown to user');
    const reqs = await getRequests();
    const plays = reqs.filter(r => r.action === 'gssv' && r.path && r.path.endsWith('/play'));
    ok(plays.length === 2, 'create retried exactly once, got ' + plays.length);
    ok(reqs.some(r => r.action === 'gssv' && r.path === '/v5/sessions/cloud/active'),
      'active sessions listed');
    ok(reqs.some(r => r.action === 'gssv' && r.method === 'DELETE'
      && r.path === '/v5/sessions/cloud/SESSION_OLD'),
      'stale SESSION_OLD deleted');
    ok(reqs.some(r => r.action === 'gssv' && r.method === 'DELETE'
      && r.path === '/v5/sessions/cloud/SESSION1'),
      'failed SESSION1 deleted');
    // Delete-on-exit: Disconnect must DELETE SESSION2 and only
    // then return to Xcloud.
    doc.querySelector('#btnQuickMenu').click();
    await sleep(200);
    [...doc.querySelectorAll('#quickMenuPanel .qm-item')]
      .find(b => b.textContent === 'Disconnect').click();
    await waitForAsync(async () => {
      const r2 = await getRequests();
      return r2.some(r => r.action === 'gssv' && r.method === 'DELETE'
        && r.path === '/v5/sessions/cloud/SESSION2');
    }, 'SESSION2 DELETE on disconnect');
    ok(true, 'SESSION2 DELETE on disconnect');
    await sleep(300);
    ok(visible('xcloud'), 'disconnect returns to Xcloud after delete');
    ok(!doc.documentElement.classList.contains('stream-chrome-collapse'),
      'chrome-collapse class removed on exit');
  } else if (mode === 'streamready') {
    await waitFor(() => framePosts().some(p => p.type === 'startSessionEnd'),
      'startSessionEnd arrives after the connect handshake');
    ok(true, 'startSessionEnd arrives after the connect handshake');
    const reqs = await getRequests();
    const connects = reqs.filter(r => r.action === 'streamconnect');
    ok(connects.length === 1, 'exactly one connect call for ReadyToConnect');
    ok(connects.length === 1 && connects[0].offering === 'xcloud'
      && connects[0].sessionId === 'SESSION1', 'connect call carries offering + session id');
    // Regression (2026-12-17 connect_failed): the connect call must
    // carry the same force-region IP as session create, or the
    // keeper's region-keyed token cache remints unforced.
    ok(connects.length === 1 && connects[0].forceRegionIp === '168.126.63.1',
      'connect call carries the Korea force-region IP, got '
        + (connects[0] && connects[0].forceRegionIp));
    const playReq = reqs.find(r => r.action === 'gssv' && r.path && r.path.endsWith('/play'));
    ok(!!playReq && playReq.forceRegionIp === connects[0].forceRegionIp,
      'session create and connect agree on force-region IP');
    const stateIdx = reqs.findIndex(r => r.action === 'gssv' && r.path && r.path.endsWith('/state'));
    const connectIdx = reqs.indexOf(connects[0]);
    const confIdx = reqs.findIndex(r => r.action === 'gssv' && r.path && r.path.endsWith('/configuration'));
    ok(stateIdx > -1 && connectIdx > stateIdx && confIdx > connectIdx,
      'order: state (ReadyToConnect) -> connect -> configuration');
  } else if (mode === 'streamconnectfail') {
    await waitFor(() => !doc.querySelector('#alertModal').hidden, 'failure alert shows');
    ok(true, 'failure alert shows');
    const alertText = text('#alertModal');
    ok(alertText.includes('[StartSession] Fail:connect_failed'),
      'alert names connect_failed');
    ok(alertText.includes('connectStage=connect_post')
      && alertText.includes('connectStatus=403'),
      'alert surfaces codes-only connect diag (stage+status)');
    ok(alertText.includes('gsCache=hit') && alertText.includes('gsRegionForced=yes'),
      'alert surfaces token-cache diag facts');
    ok(!framePosts().some(p => p.type === 'startSessionEnd'), 'no startSessionEnd on connect failure');
    const reqs = await getRequests();
    const connects = reqs.filter(r => r.action === 'streamconnect');
    ok(connects.length === 1 && connects[0].forceRegionIp === '168.126.63.1',
      'failed connect still carried the Korea force-region IP');
    doc.querySelector('#alertOk').click();
    await sleep(300);
    ok(visible('xcloud'), 'alert Confirm returns to Xcloud');
  } else {
    await waitFor(() => !doc.querySelector('#alertModal').hidden, 'failure alert shows');
    ok(true, 'failure alert shows');
    const alertText = text('#alertModal');
    ok(alertText.includes('[StartSession] Fail:'), 'alert uses the app start-failure composition');
    ok(alertText.includes('Stub session failure'), 'alert surfaces the server errorDetails.message');
    ok(!framePosts().some(p => p.type === 'startSessionEnd'), 'no startSessionEnd on failure');
    doc.querySelector('#alertOk').click();
    await sleep(300);
    ok(visible('xcloud'), 'alert Confirm returns to Xcloud');
  }
}

console.log(failures.length ? ('FAILURES: ' + failures.length) : 'ALL PASS');
process.exit(failures.length ? 1 : 0);
