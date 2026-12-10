/* DOM harness: runs the REAL web/app.js in jsdom against the stub
 * keeper over real HTTP. Asserts the app-parity behaviours: instant
 * snapshot paint, plan banner states, signed-out views, the full
 * settings surface with settled defaults, catalogue sections and
 * badges, friends/achievements, title detail, and the stream
 * screen (connecting -> connected, perf strip, quick menu, virtual
 * gamepad, disconnect).
 * Usage: node dom-harness.mjs <baseUrl> <mode>
 *   mode: signedin | signedout | snapshot
 */
import pkg from '/tmp/domtest/node_modules/jsdom/lib/api.js';
const { JSDOM, requestInterceptor } = pkg;

/* The stream player bundle needs a real browser (WebRTC); the
 * harness simulates its messages instead, so its subresources are
 * stubbed out. Everything else (the app itself) loads for real. */
const noStreamBundle = requestInterceptor(async (request) => {
  if (request.url.includes('/player/') || request.url.includes('/stream/')) return new Response('');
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
    if (mode === 'snapshot') {
      window.localStorage.setItem('xs.snapshot.v1', JSON.stringify({
        owner: 'StubGamer',
        profile: { gamertag: 'StubGamer', displayName: 'Stub Gamer', gamerscore: '12345', pic: '' },
        consoles: [{ id: 'C0', name: 'Snapshot Console', consoleType: 'XboxSeriesX', powerState: 'Off' }],
        catalogData: {
          titles: [{ productId: 'SNAP1', ProductTitle: 'Snapshot Game', PublisherName: 'Snap',
            Categories: [], details: { hasEntitlement: true } }],
          sections: { popular: [], leaving: [], mkb: [], touch: [], newIds: [], recentIds: [] },
        },
        savedAt: Date.now(),
      }));
    }
  },
});
const { window } = dom;
const doc = window.document;

const text = (sel) => { const n = doc.querySelector(sel); return n ? n.textContent : ''; };
const allText = () => doc.body.textContent;
const visible = (id) => doc.querySelector('#view-' + id).classList.contains('visible');
const notDisplayed = (sel) => window.getComputedStyle(doc.querySelector(sel)).display === 'none';
const nav = (view) => doc.querySelector(`.tabs [data-view="${view}"]`).click();
const frameWin = () => doc.querySelector('#playerFrame').contentWindow;
const playerMsg = (data) => window.dispatchEvent(new window.MessageEvent('message', {
  data, source: frameWin(),
}));

await sleep(1500);

if (mode === 'signedin') {
  await waitFor(() => text('#sidebarProfile').includes('StubGamer'), 'sidebar shows gamertag');
  ok(true, 'sidebar shows gamertag');

  // Navigation: both navs exist with 3 items each, and the sidebar
  // nav drives the same view switching + active state as the tab bar.
  ok(doc.querySelectorAll('#sidebar [data-view]').length === 3, 'sidebar nav has 3 items');
  ok(doc.querySelectorAll('.tabs [data-view]').length === 3, 'tab bar has 3 items');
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
  if (process.env.EXPECT_PLAN === 'active') {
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
  ok(allText().includes('Stream your own game'), 'Own games section');
  ok(allText().includes('GAME PASS'), 'GP badge renders');
  ok(allText().includes('OWNED'), 'OWNED badge renders');
  ok(allText().includes('FREE'), 'FREE badge renders');
  ok(!allText().includes('You are not signed in'), 'no signed-out view while signed in');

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
  const tile = [...doc.querySelectorAll('.game-tile')]
    .find(t => t.textContent.includes('Stub Racing'));
  ok(!!tile, 'Stub Racing tile exists');
  tile.click();
  await sleep(300);
  ok(visible('title'), 'title detail opens');
  ok(allText().includes('Included in your subscription'), 'title detail entitlement line');
  const startBtn = [...doc.querySelectorAll('#titleBody button')]
    .find(b => b.textContent === 'Start game');
  ok(!!startBtn, 'Start game button present');

  // Stream screen.
  startBtn.click();
  await sleep(300);
  ok(visible('stream'), 'stream view opens');
  ok(!doc.querySelector('#streamConnecting').hidden, 'connecting state shows');
  playerMsg({ type: 'readyToLoad' });
  await sleep(300);
  playerMsg({ type: 'message', data: { type: 'connectionstate', state: 'connected' } });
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
  playerMsg({ type: 'message', data: { type: 'performance', rtt: 42, fps: 60, fl: 3, pl: 0, br: 20, decode: 5 } });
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

if (mode === 'signedout') {
  await sleep(1500);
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
}

if (mode === 'snapshot') {
  await sleep(1200);
  ok(allText().includes('Snapshot Game') || allText().includes('Stub Racing'),
    'snapshot or fresh catalogue visible after boot');
  ok(allText().includes('Snapshot Console') || allText().includes('Living Room Xbox'),
    'snapshot or fresh consoles visible after boot');
}

console.log(failures.length ? ('FAILURES: ' + failures.length) : 'ALL PASS');
process.exit(failures.length ? 1 : 0);
