/* Real-browser proof for the tile geometry + player boot defects
 * (owner-hit live 2026-12-10, phone width):
 *  - tile artwork must fill its card (the approved mock's 4/3
 *    cover box) with real landscape Image_Tile URLs;
 *  - tapping a game must boot the REAL player bundle to its
 *    player route — xcloudReady posted (signalling proceeds to
 *    session create/configuration against the stub), no hash-
 *    router 404 error boundary, launch config intact through
 *    injectedObjectJson();
 *  - the stream view is full-screen like the app: player fills
 *    the viewport, tab bar gone, no persistent header/title bar,
 *    only the floating quick-menu control (v6.3.16 geometry:
 *    44x44 at right 5 / bottom 5) with Disconnect inside it;
 *  - at phone landscape (844x390) the virtual gamepad overlay
 *    appears over the player once connected (app default on,
 *    opacity honoured), its buttons sit at the app anchors
 *    above the iframe, and a touch on A reaches the player as a
 *    gamepad input message.
 * jsdom has no layout and stubs the bundle, so this runs headless
 * Chrome (puppeteer-core from /tmp/domtest, binary from the
 * puppeteer cache) against the stub keeper.
 * Usage: node tests-web/player-boot.mjs [port]
 */
import { spawn } from 'node:child_process';
import { readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import puppeteer from '/tmp/domtest/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js';

const PORT = Number(process.argv[2] || 8941);
const base = `http://localhost:${PORT}/`;
const failures = [];
const ok = (cond, name) => {
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
  if (!cond) failures.push(name);
};
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function chromePath() {
  const root = join(process.env.HOME, '.cache/puppeteer/chrome');
  for (const ver of readdirSync(root)) {
    const p = join(root, ver, 'chrome-linux64/chrome');
    if (existsSync(p)) return p;
  }
  throw new Error('no puppeteer chrome binary found');
}

/* Landscape artwork with the real Image_Tile shape (584x328),
 * served for the fixture's store-images URLs. */
const TILE_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="584" height="328">'
  + '<rect width="584" height="328" fill="#107c10"/></svg>';

const stub = spawn('node', ['tests-web/stub-server.mjs'], {
  env: { ...process.env, PORT: String(PORT) }, stdio: 'ignore',
});
let browser;
try {
  await sleep(800);
  browser = await puppeteer.launch({
    executablePath: chromePath(),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    if (req.url().includes('store-images.s-microsoft.com')) {
      req.respond({ status: 200, contentType: 'image/svg+xml', body: TILE_SVG });
    } else {
      req.continue();
    }
  });
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => document.body.textContent.includes('Stub Racing'), { timeout: 20000 });
  await page.evaluate(() => document.querySelector('.tabs [data-view="xcloud"]').click());
  await page.waitForSelector('.section-row .game-tile .art img', { timeout: 20000 });
  await sleep(500);

  /* Tile cover: img box == art box, and the art box is the
   * approved mock's 4/3 cover (replacing the old fixed 150px
   * height in the 2026-12-16 restyle). */
  const tile = await page.evaluate(() => {
    const art = document.querySelector('.section-row .game-tile .art');
    const img = art.querySelector('img');
    const a = art.getBoundingClientRect();
    const i = img.getBoundingClientRect();
    return {
      art: { x: a.x, y: a.y, w: a.width, h: a.height },
      img: { x: i.x, y: i.y, w: i.width, h: i.height },
      natural: { w: img.naturalWidth, h: img.naturalHeight },
      fit: getComputedStyle(img).objectFit,
    };
  });
  ok(tile.natural.w > tile.natural.h, 'tile artwork is landscape (' + tile.natural.w + 'x' + tile.natural.h + ')');
  ok(Math.abs(tile.art.h - tile.art.w * 3 / 4) < 2,
    'art box is the mock 4/3 cover (got ' + tile.art.w + 'x' + tile.art.h + ')');
  ok(Math.abs(tile.img.w - tile.art.w) < 1 && Math.abs(tile.img.h - tile.art.h) < 1
    && Math.abs(tile.img.x - tile.art.x) < 1 && Math.abs(tile.img.y - tile.art.y) < 1,
    'img box fills art box exactly (img ' + tile.img.w + 'x' + tile.img.h
    + ' @' + tile.img.x + ',' + tile.img.y + ' vs art ' + tile.art.w + 'x' + tile.art.h
    + ' @' + tile.art.x + ',' + tile.art.y + ')');
  ok(tile.fit === 'cover', 'img object-fit is cover');

  /* Approved-design chrome at both widths: frosted floating
   * bottom nav on the phone, side rail on desktop. */
  const phoneNav = await page.evaluate(() => {
    const t = document.querySelector('.tabs').getBoundingClientRect();
    return { left: t.left, right: window.innerWidth - t.right,
      bottom: window.innerHeight - t.bottom, h: t.height,
      radius: getComputedStyle(document.querySelector('.tabs')).borderRadius,
      sidebar: getComputedStyle(document.querySelector('#sidebar')).display };
  });
  ok(Math.abs(phoneNav.left - 12) < 1 && Math.abs(phoneNav.right - 12) < 1
    && Math.abs(phoneNav.bottom - 10) < 1 && Math.abs(phoneNav.h - 64) < 1
    && phoneNav.radius === '20px' && phoneNav.sidebar === 'none',
    'phone nav is the floating frosted bar (got ' + JSON.stringify(phoneNav) + ')');
  await page.setViewport({ width: 1280, height: 800 });
  await sleep(300);
  const rail = await page.evaluate(() => {
    const sb = document.querySelector('#sidebar').getBoundingClientRect();
    return { w: sb.width, left: sb.left,
      tabs: getComputedStyle(document.querySelector('.tabs')).display,
      radius: getComputedStyle(document.querySelector('#sidebar')).borderRadius };
  });
  ok(Math.abs(rail.w - 112) < 1 && Math.abs(rail.left - 14) < 1
    && rail.tabs === 'none' && rail.radius === '24px',
    'desktop nav is the floating side rail (got ' + JSON.stringify(rail) + ')');
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  await sleep(300);

  /* Defect 4: start a game — real bundle must boot. */
  await page.evaluate(() => {
    const t = [...document.querySelectorAll('.game-tile')]
      .find(el => el.textContent.includes('Stub Racing'));
    t.click();
  });
  await page.waitForFunction(
    () => [...document.querySelectorAll('#titleBody button')]
      .some(b => b.textContent === 'Start game'), { timeout: 10000 });
  await fetch(base + '__reset', { method: 'POST' });
  /* Phone landscape for the stream screen (the owner's play
   * orientation); the pad layout derives from the size at
   * stream start, like the app. */
  await page.setViewport({ width: 844, height: 390, isMobile: true, hasTouch: true });
  await page.evaluate(() => {
    [...document.querySelectorAll('#titleBody button')]
      .find(b => b.textContent === 'Start game').click();
  });
  await page.waitForFunction(
    () => document.querySelector('#view-stream').classList.contains('visible'),
    { timeout: 10000 });

  await page.waitForFunction(
    () => document.querySelector('#playerFrame').src.includes('stream/index.html'),
    { timeout: 10000 });
  const frameSrc = await page.evaluate(() => document.querySelector('#playerFrame').src);
  ok(frameSrc.endsWith('stream/index.html#/'),
    'player URL hash is the root route only, no config JSON (got ' + frameSrc + ')');

  /* xcloudReady proof: the parent signalling only proceeds to
   * session create -> configuration after the bundle announces
   * itself, so those stub requests prove the player route
   * booted. */
  let reqs = [];
  for (let i = 0; i < 60; i++) {
    reqs = await (await fetch(base + '__requests')).json();
    if (reqs.some(r => r.action === 'gssv' && r.path && r.path.endsWith('/configuration'))) break;
    await sleep(500);
  }
  ok(reqs.some(r => r.action === 'gssv' && r.path && r.path.endsWith('/play')),
    'bundle posted xcloudReady (session create sent)');
  ok(reqs.some(r => r.action === 'gssv' && r.path && r.path.endsWith('/configuration')),
    'signalling reached configuration (player route live)');

  const frame = page.frames().find(f => f.url().includes('stream/index.html'));
  ok(!!frame, 'player frame present');
  const frameState = await frame.evaluate(() => ({
    text: document.body.textContent.slice(0, 400),
    injected: window.ReactNativeWebView
      ? window.ReactNativeWebView.injectedObjectJson() : null,
    hash: window.location.hash,
  }));
  ok(!frameState.text.includes('404') && !frameState.text.includes('Unexpected Application Error'),
    'no hash-router 404 error boundary in player');
  let injected = null;
  try { injected = JSON.parse(frameState.injected); } catch (e) {}
  ok(!!injected && injected.streamType === 'cloud'
    && injected.settings && injected.settings.resolution === '1080P(HQ)',
    'launch config intact through injectedObjectJson (streamType/resolution)');

  /* Full-screen stream layout at phone landscape: no header,
   * only the app's floating quick-menu control. */
  const layout = await page.evaluate(() => {
    const f = document.querySelector('#playerFrame').getBoundingClientRect();
    const tabs = document.querySelector('.tabs');
    const qm = document.querySelector('#btnQuickMenu').getBoundingClientRect();
    return {
      frame: { x: f.x, y: f.y, w: f.width, h: f.height },
      tabsDisplay: getComputedStyle(tabs).display,
      qm: { x: qm.x, y: qm.y, w: qm.width, h: qm.height },
      header: !!document.querySelector('#view-stream .view-head'),
      title: !!document.querySelector('#streamTitle'),
      disconnectBtn: !!document.querySelector('#btnStreamDisconnect'),
      vw: window.innerWidth, vh: window.innerHeight,
    };
  });
  ok(Math.abs(layout.frame.w - layout.vw) < 1 && Math.abs(layout.frame.h - layout.vh) < 1
    && layout.frame.x === 0 && layout.frame.y === 0,
    'player fills the viewport (' + layout.frame.w + 'x' + layout.frame.h
    + ' vs ' + layout.vw + 'x' + layout.vh + ')');
  ok(layout.tabsDisplay === 'none', 'bottom tab bar hidden while streaming');
  ok(!layout.header && !layout.title && !layout.disconnectBtn,
    'no persistent stream header/title/disconnect bar over the game');
  ok(Math.abs(layout.qm.w - 44) < 1 && Math.abs(layout.qm.h - 44) < 1
    && Math.abs((layout.vw - (layout.qm.x + layout.qm.w)) - 5) < 1
    && Math.abs((layout.vh - (layout.qm.y + layout.qm.h)) - 5) < 1,
    'quick menu is the app floating control (44x44 at right 5/bottom 5, got '
    + layout.qm.w + 'x' + layout.qm.h + ' @' + layout.qm.x + ',' + layout.qm.y + ')');

  /* Connected: the bundle announces it; the stub cannot finish
   * a real WebRTC handshake, so deliver the bundle's own
   * connectionstate message to the parent exactly as the
   * bridge would. The virtual gamepad must appear over the
   * player (setting default on). */
  await frame.evaluate(() => {
    window.__gpMsgs = [];
    window.addEventListener('message', (e) => {
      try {
        const d = typeof e.data === 'string' ? JSON.parse(e.data) : e.data;
        if (d && d.type === 'gamepad') window.__gpMsgs.push(d.value);
      } catch (err) {}
    });
  });
  await page.evaluate(() => {
    window.postMessage(JSON.stringify(
      { type: 'connectionstate', message: 'connected' }), '*');
  });
  await sleep(400);

  /* First-connect tips modal (owner-hit live 2026-12-10: the
   * recommendation sat on the LEFT edge, text edge-to-edge).
   * The app presents it as a centred Paper Modal/Card
   * (Stream.jsx styles.modal: 32% side margins, centred text);
   * the web card must be centred with real margins at phone
   * landscape AND portrait, Confirm visible and tappable. */
  const measureBox = (selector) => page.evaluate((sel) => {
    const n = document.querySelector(sel);
    if (!n) return null;
    const r = n.getBoundingClientRect();
    return {
      x: r.x, y: r.y, w: r.width, h: r.height,
      left: r.left, right: window.innerWidth - r.right,
      top: r.top, bottom: window.innerHeight - r.bottom,
      vw: window.innerWidth, vh: window.innerHeight,
      hidden: !!n.hidden, display: getComputedStyle(n).display,
    };
  }, selector);
  const assertCentered = (box, name, minMargin) => {
    ok(!!box && !box.hidden && box.display !== 'none'
      && Math.abs(box.left - box.right) <= 2
      && box.left >= minMargin && box.right >= minMargin
      && box.top >= 8 && box.bottom >= 8
      && box.w >= 240 && box.w <= 440,
    name + ' is a centred card with real margins (got '
      + JSON.stringify(box) + ')');
  };
  const inside = (inner, outer) => !!inner && !!outer
    && inner.x >= outer.x - 1 && inner.y >= outer.y - 1
    && inner.x + inner.w <= outer.x + outer.w + 1
    && inner.y + inner.h <= outer.y + outer.h + 1;

  let tipsCard = await measureBox('#tipsModal .modal-card');
  let tipsConfirm = await measureBox('#tipsConfirm');
  assertCentered(tipsCard, 'tips modal (landscape)', 40);
  ok(inside(tipsConfirm, tipsCard),
    'tips Confirm sits inside the centred card (got '
    + JSON.stringify(tipsConfirm) + ')');
  const tipsTextAlign = await page.evaluate(() => {
    const p = document.querySelector('#tipsModal .modal-card p');
    return p ? getComputedStyle(p).textAlign : null;
  });
  ok(tipsTextAlign === 'center',
    'tips text is centred like the app (got ' + tipsTextAlign + ')');
  const tipsHit = await page.evaluate(() => {
    const b = document.querySelector('#tipsConfirm');
    const r = b.getBoundingClientRect();
    const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return hit === b || b.contains(hit);
  });
  ok(tipsHit, 'tips Confirm is the top element at its centre (tappable)');

  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  await sleep(300);
  tipsCard = await measureBox('#tipsModal .modal-card');
  tipsConfirm = await measureBox('#tipsConfirm');
  assertCentered(tipsCard, 'tips modal (portrait)', 16);
  ok(inside(tipsConfirm, tipsCard),
    'tips Confirm inside the card in portrait (got '
    + JSON.stringify(tipsConfirm) + ')');

  await page.setViewport({ width: 844, height: 390, isMobile: true, hasTouch: true });
  await sleep(400);
  tipsConfirm = await measureBox('#tipsConfirm');
  if (tipsConfirm) {
    await page.touchscreen.touchStart(
      tipsConfirm.x + tipsConfirm.w / 2, tipsConfirm.y + tipsConfirm.h / 2);
    await page.touchscreen.touchEnd();
  }
  await sleep(200);
  ok(await page.evaluate(() => document.querySelector('#tipsModal').hidden),
    'tapping tips Confirm dismisses the modal');
  const pad = await page.evaluate(() => {
    const p = document.querySelector('#virtualPad');
    const pr = p.getBoundingClientRect();
    const btns = [...p.querySelectorAll('.pad-btn')];
    const a = btns.find(b => (b.getAttribute('aria-label') || b.textContent) === 'A');
    const ar = a ? a.getBoundingClientRect() : null;
    const cx = ar ? ar.x + ar.width / 2 : -1;
    const cy = ar ? ar.y + ar.height / 2 : -1;
    const hit = (cx >= 0 && cy >= 0) ? document.elementFromPoint(cx, cy) : null;
    const qm = document.querySelector('#btnQuickMenu').getBoundingClientRect();
    return {
      hidden: p.hidden,
      opacity: getComputedStyle(p).opacity,
      rect: { x: pr.x, y: pr.y, w: pr.width, h: pr.height },
      btnCount: btns.length,
      segs: p.querySelectorAll('.dpad-seg').length,
      sticks: p.querySelectorAll('.pad-stick').length,
      a: ar ? { x: ar.x, y: ar.y, w: ar.width, h: ar.height } : null,
      hitIsA: !!a && (hit === a || a.contains(hit)),
      qmOverlapA: !!ar && !(qm.x + qm.width <= ar.x || ar.x + ar.width <= qm.x
        || qm.y + qm.height <= ar.y || ar.y + ar.height <= qm.y),
      vw: window.innerWidth, vh: window.innerHeight,
    };
  });
  ok(!pad.hidden && pad.rect.w === pad.vw && pad.rect.h === pad.vh,
    'virtual gamepad overlay visible over the full viewport once connected');
  ok(pad.opacity === '0.6', 'virtual gamepad honours opacity setting (got ' + pad.opacity + ')');
  ok(pad.btnCount >= 13 && pad.segs === 4 && pad.sticks === 2,
    'virtual gamepad has buttons/dpad/sticks (' + pad.btnCount + '/'
    + pad.segs + '/' + pad.sticks + ')');
  ok(!!pad.a && pad.a.x >= 0 && pad.a.y >= 0
    && pad.a.x + pad.a.w <= pad.vw && pad.a.y + pad.a.h <= pad.vh,
    'A button inside the landscape viewport (got ' + JSON.stringify(pad.a) + ')');
  ok(!!pad.a && Math.abs((pad.vw - (pad.a.x + pad.a.w)) - 70) < 1
    && Math.abs((pad.vh - (pad.a.y + pad.a.h)) - 50) < 1,
    'A button at the app anchor (right 70/bottom 50)');
  ok(pad.hitIsA, 'A button is the top element at its centre (above the iframe)');
  ok(!pad.qmOverlapA, 'quick menu clears the A button (v6.3.16 geometry)');

  /* Touch A: the press must reach the player as gamepad input. */
  let touchOk = false;
  if (pad.a && pad.a.x >= 0 && pad.a.y >= 0
      && pad.a.x + pad.a.w <= pad.vw && pad.a.y + pad.a.h <= pad.vh) {
    await page.touchscreen.touchStart(pad.a.x + pad.a.w / 2, pad.a.y + pad.a.h / 2);
    await sleep(250);
    const msgs = await frame.evaluate(() => window.__gpMsgs || []);
    touchOk = msgs.some(m => m && m.A === 1);
    await page.touchscreen.touchEnd();
    await sleep(200);
  }
  ok(touchOk, 'touch on A reaches the player as gamepad input (A=1)');

  /* Direction mapping (owner-hit live 2026-12-10: "when i press
   * the up button it goes down when press the down it goes up").
   * Every D-pad segment and both stick axes must reach the
   * player with the gpState convention the bundle consumes:
   * D-pad segment -> its named field; stick Y is DOWN-positive
   * (the bundle maps Gamepad-API axes[1]/[3] — down-positive —
   * straight into ThumbYAxis and negates only on the wire; the
   * app's physical path likewise sends -leftStickY, converting
   * GCController's up-positive axis to down-positive). So
   * deflect up -> ThumbYAxis negative, down -> positive;
   * X is right-positive both ways. */
  const padRect = (label) => page.evaluate((l) => {
    const n = [...document.querySelectorAll('#virtualPad [aria-label]')]
      .find(el => el.getAttribute('aria-label') === l);
    if (!n) return null;
    const r = n.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  }, label);
  const gpMsgs = async () => frame.evaluate(() => window.__gpMsgs || []);
  const clearGp = () => frame.evaluate(() => { window.__gpMsgs = []; });

  for (const [label, field, opposite] of [
    ['DPadUp', 'DPadUp', 'DPadDown'],
    ['DPadDown', 'DPadDown', 'DPadUp'],
    ['DPadLeft', 'DPadLeft', 'DPadRight'],
    ['DPadRight', 'DPadRight', 'DPadLeft'],
  ]) {
    const r = await padRect(label);
    await clearGp();
    let hit = false, opp = false;
    if (r) {
      await page.touchscreen.touchStart(r.x + r.w / 2, r.y + r.h / 2);
      await sleep(250);
      const msgs = await gpMsgs();
      hit = msgs.some(m => m && m[field] === 1);
      opp = msgs.some(m => m && m[opposite] === 1);
      await page.touchscreen.touchEnd();
      await sleep(200);
    }
    ok(hit && !opp, 'touch on ' + label + ' segment reaches the player as '
      + field + '=1 (and not ' + opposite + ')');
  }

  for (const [label, xField, yField] of [
    ['LeftStick', 'LeftThumbXAxis', 'LeftThumbYAxis'],
    ['RightStick', 'RightThumbXAxis', 'RightThumbYAxis'],
  ]) {
    const r = await padRect(label);
    for (const [dir, dx, dy, field, sign] of [
      ['up', 0, -40, yField, -1],
      ['down', 0, 40, yField, 1],
      ['left', -40, 0, xField, -1],
      ['right', 40, 0, xField, 1],
    ]) {
      await clearGp();
      let val = null;
      if (r) {
        const cx = r.x + r.w / 2, cy = r.y + r.h / 2;
        await page.touchscreen.touchStart(cx, cy);
        await page.touchscreen.touchMove(cx + dx, cy + dy);
        await sleep(250);
        const msgs = await gpMsgs();
        const last = [...msgs].reverse()
          .find(m => m && Math.abs(m[field] || 0) > 0.01);
        val = last ? last[field] : null;
        await page.touchscreen.touchEnd();
        await sleep(200);
      }
      ok(val !== null && Math.sign(val) === sign && Math.abs(val) > 0.4,
        label + ' deflect ' + dir + ' reaches the player as ' + field
        + (sign > 0 ? ' positive' : ' negative') + ' (got ' + val + ')');
    }
  }

  await page.evaluate(() => document.querySelector('#btnQuickMenu').click());
  await sleep(300);
  const qmState = await page.evaluate(() => ({
    open: !document.querySelector('#quickMenuPanel').hidden,
    items: [...document.querySelectorAll('#quickMenuPanel .qm-item')]
      .map(b => b.textContent),
  }));
  ok(qmState.open, 'quick menu panel opens over the player');
  ok(qmState.items.includes('Disconnect') && qmState.items.includes('Cancel'),
    'disconnect reachable inside the quick menu (app route)');
  /* Same modal-centring class: the app's quick menu is a
   * centred Paper Modal/Card, and every other stream modal /
   * status box must sit centred with margins at phone widths —
   * never left-anchored or edge-to-edge. */
  assertCentered(await measureBox('#quickMenuPanel'),
    'quick menu panel (landscape)', 40);
  await page.evaluate(() => {
    [...document.querySelectorAll('#quickMenuPanel .qm-item')]
      .find(b => b.textContent === 'Display').click();
  });
  await sleep(300);
  const displayCard = await measureBox('#displayModal .modal-card');
  assertCentered(displayCard, 'display modal (landscape)', 40);
  ok(inside(await measureBox('#btnDisplayClose'), displayCard),
    'display Back button sits inside the centred card');
  await page.evaluate(() => document.querySelector('#btnDisplayClose').click());
  await sleep(200);

  const overlayCases = [
    ['#textModal', '#textModal .modal-card', 'text modal'],
    ['#alertModal', '#alertModal .modal-card', 'failure alert modal'],
    ['#streamFailed', '#streamFailed', 'stream-failed box'],
    ['#streamConnecting', '#streamConnecting', 'connecting status box'],
    ['#streamToast', '#streamToast', 'stream toast'],
  ];
  const showOverlay = (sel) => page.evaluate((s) => {
    if (s === '#alertModal') {
      document.querySelector('#alertTitle').textContent = 'Warning';
      document.querySelector('#alertMsg').textContent =
        'Streaming is closed. Please check your connection and try again.';
    }
    if (s === '#streamConnecting') {
      document.querySelector(s).textContent =
        'Connecting to the stream, exchanging connection details…';
    }
    if (s === '#streamToast') {
      document.querySelector(s).textContent =
        'Connected to the stream with a deliberately long status message';
    }
    document.querySelector(s).hidden = false;
  }, sel);
  const hideOverlay = (sel) => page.evaluate((s) => {
    document.querySelector(s).hidden = true;
  }, sel);

  for (const [sel, boxSel, name] of overlayCases) {
    await showOverlay(sel);
    await sleep(150);
    assertCentered(await measureBox(boxSel), name + ' (landscape)', 16);
    await hideOverlay(sel);
  }

  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  await sleep(300);
  await page.evaluate(() => document.querySelector('#btnQuickMenu').click());
  await sleep(300);
  assertCentered(await measureBox('#quickMenuPanel'),
    'quick menu panel (portrait)', 16);
  await page.evaluate(() => {
    [...document.querySelectorAll('#quickMenuPanel .qm-item')]
      .find(b => b.textContent === 'Cancel').click();
  });
  for (const [sel, boxSel, name] of overlayCases) {
    await showOverlay(sel);
    await sleep(150);
    assertCentered(await measureBox(boxSel), name + ' (portrait)', 16);
    await hideOverlay(sel);
  }
  await page.setViewport({ width: 844, height: 390, isMobile: true, hasTouch: true });
  await sleep(300);

  /* Fallback transport: '#/?cfg=...' must also boot the root
   * route with the config intact (storage-unavailable path). */
  const cfg = encodeURIComponent(JSON.stringify({
    settings: { resolution: '720P', gamepad_kernal: 'Native', locale: 'en', streamType: 'xcloud' },
    streamType: 'cloud',
  }));
  await page.evaluate((cfgParam) => {
    sessionStorage.removeItem('xs.playerConfig');
    const f = document.createElement('iframe');
    f.id = 'cfgProbe';
    f.src = 'stream/index.html#/?cfg=' + cfgParam;
    document.body.appendChild(f);
  }, cfg);
  await sleep(2500);
  const probe = page.frames().find(f => f.url().includes('cfg='));
  ok(!!probe, 'cfg-fallback frame loaded');
  if (probe) {
    const probeState = await probe.evaluate(() => ({
      text: document.body.textContent.slice(0, 400),
      injected: window.ReactNativeWebView
        ? window.ReactNativeWebView.injectedObjectJson() : null,
    }));
    ok(!probeState.text.includes('404') && !probeState.text.includes('Unexpected Application Error'),
      'cfg fallback: no 404 error boundary');
    let probeInjected = null;
    try { probeInjected = JSON.parse(probeState.injected); } catch (e) {}
    ok(!!probeInjected && probeInjected.settings
      && probeInjected.settings.resolution === '720P',
      'cfg fallback: config intact through injectedObjectJson');
  }
} finally {
  if (browser) await browser.close();
  stub.kill();
}
console.log(failures.length ? ('FAILURES: ' + failures.length) : 'ALL PASS');
process.exit(failures.length ? 1 : 0);
