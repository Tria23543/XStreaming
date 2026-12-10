/* Real-browser proof for the tile geometry + player boot defects
 * (owner-hit live 2026-12-10, phone width):
 *  - tile artwork must fill its card (the app's TitleItem: fixed
 *    150px art box, cover) with real landscape Image_Tile URLs;
 *  - tapping a game must boot the REAL player bundle to its
 *    player route — xcloudReady posted (signalling proceeds to
 *    session create/configuration against the stub), no hash-
 *    router 404 error boundary, launch config intact through
 *    injectedObjectJson();
 *  - the stream view is full-screen like the app: player fills
 *    the viewport, tab bar gone, quick menu / disconnect
 *    reachable.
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

  /* Defect 2: computed layout — img box == art box, art is the
   * app's fixed 150px. */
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
  ok(Math.abs(tile.art.h - 150) < 1, 'art box height is the app 150px (got ' + tile.art.h + ')');
  ok(Math.abs(tile.img.w - tile.art.w) < 1 && Math.abs(tile.img.h - tile.art.h) < 1
    && Math.abs(tile.img.x - tile.art.x) < 1 && Math.abs(tile.img.y - tile.art.y) < 1,
    'img box fills art box exactly (img ' + tile.img.w + 'x' + tile.img.h
    + ' @' + tile.img.x + ',' + tile.img.y + ' vs art ' + tile.art.w + 'x' + tile.art.h
    + ' @' + tile.art.x + ',' + tile.art.y + ')');
  ok(tile.fit === 'cover', 'img object-fit is cover');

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

  /* Full-screen stream layout at phone width. */
  const layout = await page.evaluate(() => {
    const f = document.querySelector('#playerFrame').getBoundingClientRect();
    const tabs = document.querySelector('.tabs');
    const qm = document.querySelector('#btnQuickMenu').getBoundingClientRect();
    const dc = document.querySelector('#btnStreamDisconnect').getBoundingClientRect();
    return {
      frame: { x: f.x, y: f.y, w: f.width, h: f.height },
      tabsDisplay: getComputedStyle(tabs).display,
      qm: { x: qm.x, y: qm.y, w: qm.width, h: qm.height },
      dc: { x: dc.x, y: dc.y, w: dc.width, h: dc.height },
      vw: window.innerWidth, vh: window.innerHeight,
    };
  });
  ok(Math.abs(layout.frame.w - layout.vw) < 1 && Math.abs(layout.frame.h - layout.vh) < 1
    && layout.frame.x === 0 && layout.frame.y === 0,
    'player fills the viewport (' + layout.frame.w + 'x' + layout.frame.h
    + ' vs ' + layout.vw + 'x' + layout.vh + ')');
  ok(layout.tabsDisplay === 'none', 'bottom tab bar hidden while streaming');
  ok(layout.qm.w > 0 && layout.qm.x >= 0 && layout.qm.x + layout.qm.w <= layout.vw
    && layout.qm.y >= 0 && layout.qm.y + layout.qm.h <= layout.vh,
    'quick menu button reachable inside viewport');
  ok(layout.dc.w > 0 && layout.dc.x >= 0 && layout.dc.x + layout.dc.w <= layout.vw,
    'disconnect button reachable inside viewport');
  await page.evaluate(() => document.querySelector('#btnQuickMenu').click());
  await sleep(300);
  ok(await page.evaluate(() => !document.querySelector('#quickMenuPanel').hidden),
    'quick menu panel opens over the player');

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
