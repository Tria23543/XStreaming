/* XStreaming Web — frontend.
 *
 * Mirrors the iPhone app (v6.3.29) behaviour:
 *  - instant-open snapshot: last profile/consoles/catalogue paint
 *    immediately from localStorage, fresh data swaps in behind
 *    (v6.3.27 semantics; the snapshot is owner-checked and dropped
 *    the moment the session is definitively signed out);
 *  - the plan banner is parsed with the app's OWN parser
 *    (lib/plan.js, compiled from src/subscription/plan.ts) from the
 *    keeper's emerald response, so it can never drift from the app;
 *  - signed-out states match v6.3.28 (Xcloud shows the signed-out
 *    view with a Login button, never the XGPU error);
 *  - settings live on THIS device only (no sync — settled);
 *  - the browser holds NO tokens: every Microsoft call goes through
 *    the pass-keeper, which attaches tokens server-side.
 */
import { parseSubscriptionPlan } from './lib/plan.js';

const KEEPER = window.XS_KEEPER || './api/passkeeper.php';
const SETTINGS_KEY = 'xs.settings.v1';
const SNAPSHOT_KEY = 'xs.snapshot.v1';

/* ------------------------------------------------------------------ */
/* Settings — the app's keys, Glenda's settled values as this          */
/* install's defaults (1080P(HQ), Custom 20, Korea, Central India,     */
/* Codec Auto). Stored per-device in localStorage.                     */
/* ------------------------------------------------------------------ */
const DEFAULT_SETTINGS = {
  resolution: '1080P(HQ)',
  xcloud_bitrate_mode: 'custom',
  xcloud_bitrate: 20,
  xhome_bitrate_mode: 'custom',
  xhome_bitrate: 20,
  region: 'Korea',
  signaling_cloud: 'Central India',
  signaling_home: 'Central India',
  codec: 'Auto',
  show_performance: false,
  show_virtual_gamepad: true,
  preferred_game_language: 'en-US',
  force_region_ip: '',
};

function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
  } catch (e) { /* fall through to defaults */ }
  return { ...DEFAULT_SETTINGS };
}
function saveSettings(s) {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
}
let settings = loadSettings();

/* ------------------------------------------------------------------ */
/* Snapshot (v6.3.27 semantics)                                        */
/* ------------------------------------------------------------------ */
function loadSnapshot() {
  try {
    const raw = localStorage.getItem(SNAPSHOT_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (e) { return null; }
}
function saveSnapshot(patch) {
  const cur = loadSnapshot() || {};
  const next = { ...cur, ...patch, savedAt: Date.now() };
  try { localStorage.setItem(SNAPSHOT_KEY, JSON.stringify(next)); } catch (e) {}
  return next;
}
function clearSnapshot() {
  localStorage.removeItem(SNAPSHOT_KEY);
}

/* ------------------------------------------------------------------ */
/* Keeper client                                                       */
/* ------------------------------------------------------------------ */
async function keeper(action, body) {
  const res = await fetch(`${KEEPER}?action=${action}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin',
    cache: 'no-store',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || ('HTTP ' + res.status));
    err.code = data.error || res.status;
    throw err;
  }
  return data;
}

function xbox(host, path, method, body, headers) {
  return keeper('xbox', { host, path, method, body, headers });
}
function gssv(offering, host, path, method, body, headers) {
  return keeper('gssv', {
    offering, host, path, method, body, headers,
    forceRegionIp: settings.force_region_ip || undefined,
  });
}

const XBOX_CLIENT_HEADERS = {
  'x-xbl-client-name': 'XboxApp',
  'x-xbl-client-type': 'UWA',
  'x-xbl-client-version': '39.39.22001.0',
  'Accept-Language': 'en-US',
};

/* ------------------------------------------------------------------ */
/* Small DOM helpers                                                   */
/* ------------------------------------------------------------------ */
const $ = (sel) => document.querySelector(sel);
function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}
function showView(name) {
  document.querySelectorAll('.view').forEach(v => v.classList.remove('visible'));
  const view = $('#view-' + name);
  if (view) view.classList.add('visible');
  document.querySelectorAll('.nav-item').forEach(b =>
    b.classList.toggle('active', b.dataset.nav === name));
  currentView = name;
}
let currentView = 'consoles';
document.querySelectorAll('.nav-item').forEach(b =>
  b.addEventListener('click', () => showView(b.dataset.nav)));

/* ------------------------------------------------------------------ */
/* Session + boot                                                      */
/* ------------------------------------------------------------------ */
let signedIn = false;
let profile = null;   // {gamertag, gamerscore, pic}
let consoles = null;  // xccs result array
let catalog = null;   // [{id, title, image}]

async function boot() {
  // Instant-open: paint the snapshot first, network second.
  const snap = loadSnapshot();
  if (snap) {
    if (snap.profile) { profile = snap.profile; renderConsoles(); }
    if (snap.consoles) { consoles = snap.consoles; renderConsoles(); }
    if (snap.catalog) { catalog = snap.catalog; renderCatalog(); }
    renderSidebarProfile();
  } else {
    renderConsoles(); renderCatalog();
  }
  showView('consoles');

  let session;
  try {
    session = await keeper('session');
  } catch (e) {
    // Keeper unreachable: keep the snapshot on screen (the app's
    // "not checked yet" state) and say so in the sidebar.
    $('#sidebarProfile').textContent = 'Could not check sign-in status.';
    return;
  }
  signedIn = !!session.signedIn;
  if (!signedIn) {
    // Definitive sign-out: the snapshot must not stand (v6.3.27 B1).
    clearSnapshot();
    profile = null; consoles = null; catalog = null;
    renderAll();
    return;
  }
  refreshAll();
}

async function refreshAll() {
  await Promise.allSettled([refreshProfileAndConsoles(), refreshPlan(), refreshCatalog()]);
}

async function refreshProfileAndConsoles() {
  try {
    const [prof, cons] = await Promise.all([
      xbox('profile.xboxlive.com',
        '/users/me/profile/settings?settings=GameDisplayName,GameDisplayPicRaw,Gamerscore,Gamertag',
        'GET', undefined, { ...XBOX_CLIENT_HEADERS, 'x-xbl-contract-version': '3' }),
      xbox('xccs.xboxlive.com',
        '/lists/devices?queryCurrentDevice=false&includeStorageDevices=true',
        'GET', undefined, { ...XBOX_CLIENT_HEADERS, 'x-xbl-contract-version': '2' }),
    ]);
    const s = prof && prof.profileUsers && prof.profileUsers[0]
      ? prof.profileUsers[0].settings || [] : [];
    const get = (id) => { const f = s.find(x => x.id === id); return f ? f.value : ''; };
    profile = {
      gamertag: get('Gamertag') || get('GameDisplayName'),
      gamerscore: get('Gamerscore'),
      pic: get('GameDisplayPicRaw'),
    };
    consoles = (cons && cons.result) || [];
    saveSnapshot({ profile, consoles, owner: profile.gamertag });
    renderConsoles(); renderSidebarProfile();
  } catch (e) {
    if (!profile) renderConsoles();
  }
}

/* ------------------------------------------------------------------ */
/* Plan banner — the app's parser, the keeper's emerald response       */
/* ------------------------------------------------------------------ */
let planResult = { kind: 'unknown' };
async function refreshPlan() {
  try {
    const raw = await keeper('plan');
    planResult = parseSubscriptionPlan(raw, new Date());
  } catch (e) {
    planResult = { kind: 'unknown' };
  }
  renderBanners();
}
function bannerNode() {
  if (planResult.kind === 'unknown') return null; // renders nothing, like the app
  const box = el('div', 'plan-banner ' + (planResult.kind === 'active' ? 'active' : 'none'));
  if (planResult.kind === 'active') {
    box.appendChild(el('div', 'plan-title', planResult.planName + ' • Active'));
    const parts = [];
    if (planResult.endLabel) parts.push('Ends ' + planResult.endLabel);
    if (planResult.daysLeft !== null && planResult.daysLeft !== undefined) {
      parts.push(planResult.daysLeft === 0 ? 'Ends today'
        : planResult.daysLeft === 1 ? '1 day left'
        : planResult.daysLeft + ' days left');
    }
    if (parts.length) box.appendChild(el('div', 'plan-sub', parts.join(' • ')));
  } else {
    box.appendChild(el('div', 'plan-title', 'No active Game Pass plan'));
    box.appendChild(el('div', 'plan-sub',
      'Not subscribed' + (planResult.lastPlanName ? ' • Last plan: ' + planResult.lastPlanName : '')));
  }
  return box;
}
function renderBanners() {
  for (const slotId of ['#bannerSlotXcloud', '#bannerSlotSettings']) {
    const slot = $(slotId);
    slot.innerHTML = '';
    const node = bannerNode();
    if (node) slot.appendChild(node);
  }
}

/* ------------------------------------------------------------------ */
/* Consoles view                                                       */
/* ------------------------------------------------------------------ */
function signedOutBox(text) {
  const box = el('div', 'state-box');
  box.appendChild(el('p', '', text));
  const btn = el('button', 'primary', 'Login');
  btn.addEventListener('click', openSignin);
  box.appendChild(btn);
  return box;
}
function renderConsoles() {
  const body = $('#consolesBody');
  body.innerHTML = '';
  if (!signedIn && !profile) {
    body.appendChild(signedOutBox('You are not signed in. Sign in to see your consoles.'));
    return;
  }
  if (profile) {
    const card = el('div', 'profile-card');
    const img = el('img');
    img.alt = '';
    if (profile.pic) img.src = profile.pic;
    const mid = el('div');
    mid.appendChild(el('div', 'gt', profile.gamertag || ''));
    mid.appendChild(el('div', 'gs', profile.gamerscore ? 'Gamerscore ' + profile.gamerscore : ''));
    card.appendChild(img); card.appendChild(mid);
    body.appendChild(card);
  }
  if (!consoles) {
    body.appendChild(el('div', 'spinner', 'Checking login status...'));
    return;
  }
  if (consoles.length === 0) {
    body.appendChild(el('div', 'state-box', 'No consoles found on this account.'));
    return;
  }
  const list = el('div', 'console-list');
  for (const c of consoles) {
    const card = el('div', 'console-card');
    card.appendChild(el('h3', '', c.name || 'Xbox'));
    card.appendChild(el('div', 'sub',
      [c.consoleType || '', c.powerState || ''].filter(Boolean).join(' • ')));
    const row = el('div', 'row');
    const play = el('button', 'primary', 'Remote play');
    play.addEventListener('click', () => startStream('xhome', c.id, c.name || 'Console'));
    const power = el('button', 'ghost', c.powerState === 'On' ? 'Power off' : 'Power on');
    power.addEventListener('click', () => powerConsole(c.id, c.powerState === 'On' ? 'TurnOff' : 'WakeUp'));
    row.appendChild(play); row.appendChild(power);
    card.appendChild(row);
    list.appendChild(card);
  }
  body.appendChild(list);
}
async function powerConsole(id, command) {
  try {
    await xbox('xccs.xboxlive.com', '/commands', 'POST', {
      destination: 'Xbox', type: 'Power', command,
      sessionId: crypto.randomUUID(), sourceId: 'com.microsoft.smartglass',
      parameters: [], linkedXboxId: id,
    }, { ...XBOX_CLIENT_HEADERS, 'x-xbl-contract-version': '4', skillplatform: 'RemoteManagement' });
    setTimeout(refreshProfileAndConsoles, 1500);
  } catch (e) { /* status refresh will show the truth */ }
}
function renderSidebarProfile() {
  const slot = $('#sidebarProfile');
  slot.innerHTML = '';
  if (profile) {
    slot.appendChild(el('div', 'gt', profile.gamertag || ''));
    slot.appendChild(el('div', '', 'Signed in'));
  } else if (signedIn) {
    slot.textContent = 'Signed in';
  } else {
    slot.textContent = 'Not signed in';
  }
}

/* ------------------------------------------------------------------ */
/* Xcloud catalogue                                                    */
/* ------------------------------------------------------------------ */
async function refreshCatalog() {
  try {
    const sigls = await xbox('catalog.gamepass.com',
      '/sigls/v2?id=f13cf6b4-57e6-4459-89df-6aec18cf0538&market=US&language=en-US', 'GET');
    const ids = ((sigls && sigls.results) || []).map(r => r.id).filter(Boolean);
    let games = ids.map(id => ({ id, title: id, image: '' }));
    // Hydrate titles/artwork in chunks; failures degrade to
    // placeholder tiles, never to a dead tab.
    try {
      const hydrated = [];
      for (let i = 0; i < ids.length; i += 50) {
        const chunk = ids.slice(i, i + 50);
        const res = await xbox('catalog.gamepass.com',
          '/v3/products?market=US&language=en-US&hydration=RemoteLowJade0',
          'POST', { Products: chunk });
        for (const p of (res && res.Products) || []) {
          const lp = (p.LocalizedProperties || [])[0] || {};
          const imgs = lp.Images || [];
          const art = imgs.find(im => im.ImagePurpose === 'BoxArt')
            || imgs.find(im => im.ImagePurpose === 'Poster') || imgs[0];
          hydrated.push({
            id: p.ProductId,
            title: lp.ProductTitle || p.ProductId,
            image: art ? (art.Uri.startsWith('http') ? art.Uri : 'https:' + art.Uri) : '',
          });
        }
      }
      if (hydrated.length) games = hydrated;
    } catch (e) { /* keep id tiles */ }
    catalog = games;
    saveSnapshot({ catalog });
    renderCatalog();
  } catch (e) {
    if (!catalog) renderCatalog();
  }
}
function renderCatalog() {
  const body = $('#xcloudBody');
  body.innerHTML = '';
  if (!signedIn && !catalog) {
    body.appendChild(signedOutBox('You are not signed in. Sign in to browse the cloud game library and start playing.'));
    return;
  }
  if (!catalog) {
    body.appendChild(el('div', 'spinner', 'Loading…'));
    return;
  }
  const q = ($('#searchBox').value || '').toLowerCase();
  const games = q ? catalog.filter(g => g.title.toLowerCase().includes(q)) : catalog;
  body.appendChild(el('h2', 'section-title', 'Included in your subscription (' + games.length + ')'));
  const grid = el('div', 'game-grid');
  for (const g of games) {
    const tile = el('button', 'game-tile');
    const art = el('div', 'art');
    if (g.image) {
      const img = el('img');
      img.src = g.image; img.alt = ''; img.loading = 'lazy';
      art.appendChild(img);
    } else {
      art.appendChild(el('span', '', g.title));
    }
    tile.appendChild(art);
    tile.appendChild(el('div', 'name', g.title));
    tile.addEventListener('click', () => startStream('xcloud', g.id, g.title));
    grid.appendChild(tile);
  }
  body.appendChild(grid);
}
$('#searchBox').addEventListener('input', renderCatalog);

/* ------------------------------------------------------------------ */
/* Settings view — per-device only                                     */
/* ------------------------------------------------------------------ */
const SETTING_ROWS = [
  { key: 'resolution', label: 'Resolution', options: ['720P', '1080P', '1080P(HQ)'] },
  { key: 'xcloud_bitrate_mode', label: 'Cloud stream bitrate', options: ['auto', 'custom'], hint: 'Custom uses the value below' },
  { key: 'region', label: 'Region', options: ['Auto', 'Korea', 'Japan', 'United States', 'Europe'] },
  { key: 'signaling_cloud', label: 'Signal server (xCloud)', options: ['Auto', 'Central India', 'Korea', 'Japan', 'Europe'] },
  { key: 'signaling_home', label: 'Signal server (xHome)', options: ['Auto', 'Central India', 'Korea', 'Japan', 'Europe'] },
  { key: 'codec', label: 'Codec', options: ['Auto', 'H264', 'H265'] , hint: 'Keep on Auto — forcing H265 can hang games' },
];
function renderSettings() {
  const body = $('#settingsBody');
  body.innerHTML = '';
  for (const row of SETTING_ROWS) {
    const wrap = el('div', 'setting-row');
    const left = el('div');
    left.appendChild(el('div', 'label', row.label));
    if (row.hint) left.appendChild(el('div', 'hint', row.hint));
    const sel = el('select');
    for (const opt of row.options) {
      const o = el('option', '', opt);
      o.value = opt;
      if (String(settings[row.key]) === opt) o.selected = true;
      sel.appendChild(o);
    }
    sel.addEventListener('change', () => { settings[row.key] = sel.value; saveSettings(settings); });
    wrap.appendChild(left); wrap.appendChild(sel);
    body.appendChild(wrap);
  }
  // Custom bitrate value
  const br = el('div', 'setting-row');
  const brLeft = el('div');
  brLeft.appendChild(el('div', 'label', 'Custom bitrate (Mbps)'));
  const brInput = el('input');
  brInput.type = 'number'; brInput.min = '1'; brInput.max = '100';
  brInput.value = settings.xcloud_bitrate;
  brInput.addEventListener('change', () => {
    settings.xcloud_bitrate = Number(brInput.value) || 20;
    saveSettings(settings);
  });
  br.appendChild(brLeft); br.appendChild(brInput);
  body.appendChild(br);

  body.appendChild(el('p', 'settings-note',
    'Settings are kept on this device only — the web version and the iPhone app each keep their own. Your account, games and saves are Microsoft-side and are the same everywhere.'));

  const out = el('button', 'ghost', 'Sign out');
  out.addEventListener('click', async () => {
    try { await keeper('logout', {}); } catch (e) {}
    signedIn = false; profile = null; consoles = null; catalog = null;
    clearSnapshot();
    renderAll();
    showView('xcloud');
  });
  if (signedIn) body.appendChild(out);
}

/* ------------------------------------------------------------------ */
/* Sign-in dialog (paste-back flow — see WEB-BUILD record)             */
/* ------------------------------------------------------------------ */
function openSignin() {
  $('#signinStep1').hidden = false;
  $('#signinStep2').hidden = true;
  $('#signinError').hidden = true;
  $('#signinDialog').showModal();
}
$('#btnOpenMicrosoft').addEventListener('click', async () => {
  const btn = $('#btnOpenMicrosoft');
  btn.disabled = true;
  try {
    const { authUrl } = await keeper('start', {});
    window.open(authUrl, '_blank', 'noopener');
    $('#signinStep1').hidden = true;
    $('#signinStep2').hidden = false;
  } catch (e) {
    const err = $('#signinError');
    err.textContent = 'Could not start sign-in. Check your connection and try again.';
    err.hidden = false;
  } finally {
    btn.disabled = false;
  }
});
$('#btnCancelSignin').addEventListener('click', () => $('#signinDialog').close());
$('#btnCompleteSignin').addEventListener('click', async () => {
  const err = $('#signinError');
  try {
    await keeper('complete', { redirectUrl: $('#pasteBox').value.trim() });
    $('#signinDialog').close();
    signedIn = true;
    refreshAll();
  } catch (e) {
    err.textContent = 'That address did not complete sign-in (it may have expired — sign-in links live about 10 minutes). Try again from the start.';
    err.hidden = false;
  }
});

/* ------------------------------------------------------------------ */
/* Streaming — the app's player bundle in an iframe, driven with the   */
/* identical postMessage protocol Stream.jsx uses, with the session    */
/* REST flow from src/xCloud/index.ts ported to the keeper proxy.      */
/* ------------------------------------------------------------------ */
const gpState = {
  A: 0, B: 0, X: 0, Y: 0, LeftShoulder: 0, RightShoulder: 0,
  LeftTrigger: 0, RightTrigger: 0, View: 0, Menu: 0,
  LeftThumb: 0, RightThumb: 0, DPadUp: 0, DPadDown: 0,
  DPadLeft: 0, DPadRight: 0, Nexus: 0,
  LeftThumbXAxis: 0, LeftThumbYAxis: 0, RightThumbXAxis: 0, RightThumbYAxis: 0,
};
let stream = null;

class StreamSession {
  constructor(offering, targetId, title) {
    this.offering = offering;         // 'xcloud' | 'xhome'
    this.type = offering === 'xcloud' ? 'cloud' : 'home';
    this.targetId = targetId;
    this.title = title;
    this.sessionId = '';
    this.host = '';
    this.stopped = false;
    this.connected = false;
  }
  async prepare() {
    const { regions } = await keeper('streamregions', { offering: this.offering });
    const region = (regions || []).find(r => r.isDefault) || (regions || [])[0];
    if (!region || !region.baseUri) throw new Error('No streaming region available');
    this.host = region.baseUri.replace(/^https?:\/\//, '').replace(/\/$/, '');
  }
  async startSession() {
    const deviceInfo = JSON.stringify({
      appInfo: { env: {
        clientAppId: 'www.xbox.com', clientAppType: 'browser',
        clientAppVersion: '26.1.97', clientSdkVersion: '10.3.7',
        httpEnvironment: 'prod', sdkInstallId: '',
      } },
      dev: {
        hw: { make: 'Microsoft', model: 'unknown', sdktype: 'web' },
        os: { name: settings.resolution === '720P' ? 'android' : 'windows', ver: '22631.2715', platform: 'desktop' },
        displayInfo: { dimensions: { widthInPixels: 1920, heightInPixels: 1080 }, pixelDensity: { dpiX: 1, dpiY: 1 } },
        browser: { browserName: 'chrome', browserVersion: '130.0' },
      },
    });
    const body = {
      clientSessionId: '',
      titleId: this.type === 'cloud' ? this.targetId : '',
      systemUpdateGroup: '',
      settings: {
        nanoVersion: 'V3;WebrtcTransport.dll',
        enableTextToSpeech: false, highContrast: 0,
        locale: settings.preferred_game_language || 'en-US',
        useIceConnection: false, timezoneOffsetMinutes: 120, sdkType: 'web',
        osName: settings.resolution === '720P' ? 'android' : 'windows',
      },
      serverId: this.type === 'home' ? this.targetId : '',
      fallbackRegionNames: [],
    };
    const res = await gssv(this.offering, this.host,
      `/v5/sessions/${this.type}/play`, 'POST', body,
      { 'x-ms-device-info': deviceInfo, Accept: 'application/json' });
    const path = res && res.sessionPath;
    if (!path) throw new Error('Streaming failed: no session path');
    this.sessionId = path.split('/')[3];
    // The transfer-token connect runs server-side during provisioning.
    keeper('streamconnect', { offering: this.offering, host: this.host, sessionId: this.sessionId }).catch(() => {});
    await this.waitState();
    return gssv(this.offering, this.host,
      `/v5/sessions/${this.type}/${this.sessionId}/configuration`, 'GET');
  }
  async waitState(attempts = 0) {
    if (this.stopped) throw new Error('stopped');
    const res = await gssv(this.offering, this.host,
      `/v5/sessions/${this.type}/${this.sessionId}/state`, 'GET');
    const state = res && res.state;
    if (state === 'Provisioned') return res;
    if (state === 'Failed' || state === 'Closed' || attempts > 120) {
      throw new Error('Streaming failed: session state ' + state);
    }
    await new Promise(r => setTimeout(r, 1000));
    return this.waitState(attempts + 1);
  }
  async sendSdpOffer(offer) {
    const body = {
      messageType: 'offer', sdp: offer.sdp,
      configuration: {
        chatConfiguration: { bytesPerSample: 2, expectedClipDurationMs: 20,
          format: { codec: 'opus', container: 'webm' }, numChannels: 1, sampleFrequencyHz: 24000 },
        chat: { minVersion: 1, maxVersion: 1 },
        control: { minVersion: 1, maxVersion: 3 },
        input: { minVersion: 1, maxVersion: 8 },
        message: { minVersion: 1, maxVersion: 1 },
      },
    };
    const path = `/v5/sessions/${this.type}/${this.sessionId}/sdp`;
    await gssv(this.offering, this.host, path, 'POST', body, { Accept: 'application/json' });
    for (let i = 0; i < 30 && !this.stopped; i++) {
      const res = await gssv(this.offering, this.host, path, 'GET');
      if (res && res.exchangeResponse) return res;
      await new Promise(r => setTimeout(r, 1000));
    }
    throw new Error('Streaming failed: no SDP answer');
  }
  async sendIce(candidates) {
    const path = `/v5/sessions/${this.type}/${this.sessionId}/ice`;
    await gssv(this.offering, this.host, path, 'POST',
      { messageType: 'iceCandidate', candidate: candidates });
    for (let i = 0; i < 30 && !this.stopped; i++) {
      const res = await gssv(this.offering, this.host, path, 'GET');
      if (res) return res;
      await new Promise(r => setTimeout(r, 1000));
    }
    return null;
  }
  async keepalive() {
    return gssv(this.offering, this.host,
      `/v5/sessions/${this.type}/${this.sessionId}/keepalive`, 'POST', {});
  }
  async stop() {
    this.stopped = true;
    if (this.sessionId) {
      try {
        await gssv(this.offering, this.host,
          `/v5/sessions/${this.type}/${this.sessionId}`, 'DELETE');
      } catch (e) {}
    }
  }
}

function playerPost(type, value) {
  const frame = $('#player');
  if (frame && frame.contentWindow) {
    frame.contentWindow.postMessage(JSON.stringify({ type, value }), '*');
  }
}

/* The player bundle was built for a WebView: it sends through
 * window.ReactNativeWebView.postMessage. In a browser iframe we
 * provide that exact bridge (same-origin, so this is allowed),
 * forwarding to the parent window where the handler above lives. */
$('#player').addEventListener('load', () => {
  try {
    const w = $('#player').contentWindow;
    if (w && !w.ReactNativeWebView) {
      w.ReactNativeWebView = {
        postMessage: (s) => w.parent.postMessage(s, '*'),
      };
    }
  } catch (e) { /* cross-origin safety net; same-origin in practice */ }
});
function setStreamStatus(text) {
  const s = $('#streamStatus');
  if (s) s.textContent = text;
}

async function startStream(offering, targetId, title) {
  if (!signedIn) { openSignin(); return; }
  showView('stream');
  setStreamStatus('Connecting…');
  // Fresh player per stream, like the app mounting a fresh WebView:
  // reload the iframe so it emits xcloudReady for this session.
  const frame = $('#player');
  frame.src = './stream/index.html?session=' + Date.now();
  buildGamepadOverlay();
  stream = new StreamSession(offering, targetId, title);
  try {
    await stream.prepare();
  } catch (e) {
    setStreamStatus('Streaming is not available right now.');
  }
}
async function endStream() {
  const s = stream; stream = null;
  playerPost('disconnect', {});
  if (s) await s.stop();
  showView(s && s.offering === 'xhome' ? 'consoles' : 'xcloud');
}

window.addEventListener('message', async (event) => {
  if (!stream) return;
  let data;
  try { data = JSON.parse(event.data); } catch (e) { return; }
  const { type, message } = data || {};
  try {
    if (type === 'xcloudReady') {
      const configuration = await stream.startSession();
      playerPost('startSessionEnd', configuration);
      setStreamStatus('');
    } else if (type === 'xcloudOfferReady') {
      const answer = await stream.sendSdpOffer(message);
      playerPost('sendSDPOfferEnd', answer);
    } else if (type === 'sendICEReady') {
      const candidates = await stream.sendIce(message);
      if (candidates) playerPost('sendIceEnd', candidates);
    } else if (type === 'sendKeepalive') {
      await stream.keepalive();
    } else if (type === 'performance') {
      const strip = $('#perfStrip');
      if (message && settings.show_performance) {
        strip.hidden = false;
        strip.textContent = typeof message === 'string' ? message : JSON.stringify(message);
      }
    } else if (type === 'streamingClosed' || type === 'exit' || type === 'timeoutExit') {
      endStream();
    }
  } catch (e) {
    if (!stream || !stream.stopped) setStreamStatus('Stream error — go back and try again.');
  }
});

/* Quick menu + virtual gamepad */
$('#quickMenuBtn').addEventListener('click', () => {
  const p = $('#quickMenu');
  p.hidden = !p.hidden;
});
$('#quickMenu').addEventListener('click', (e) => {
  const act = e.target && e.target.dataset ? e.target.dataset.qm : null;
  if (!act) return;
  $('#quickMenu').hidden = true;
  if (act === 'disconnect') endStream();
  if (act === 'refresh') playerPost('refreshVideo', {});
  if (act === 'perf') {
    settings.show_performance = !settings.show_performance;
    saveSettings(settings);
    playerPost(settings.show_performance ? 'showPerformance' : 'hidePerformance', {});
    $('#perfStrip').hidden = !settings.show_performance;
  }
  if (act === 'gamepad') {
    settings.show_virtual_gamepad = !settings.show_virtual_gamepad;
    saveSettings(settings);
    e.target.textContent = settings.show_virtual_gamepad ? 'Hide gamepad' : 'Show gamepad';
    $('#gamepadOverlay').style.display = settings.show_virtual_gamepad ? '' : 'none';
  }
});

let lastGpSent = '';
function sendGamepad() {
  const s = JSON.stringify(gpState);
  if (s !== lastGpSent) { lastGpSent = s; playerPost('gamepad', { ...gpState }); }
}
function buildGamepadOverlay() {
  const root = $('#gamepadOverlay');
  root.innerHTML = '';
  root.style.display = settings.show_virtual_gamepad ? '' : 'none';
  const left = el('div', 'cluster left');
  left.appendChild(makeStick('LeftThumbXAxis', 'LeftThumbYAxis', 'LeftThumb'));
  const dpad = el('div');
  dpad.style.display = 'grid';
  dpad.style.gridTemplateColumns = 'repeat(3, 40px)';
  const mk = (label, key) => {
    const b = el('button', 'gp-btn', label);
    b.style.width = '40px'; b.style.height = '40px';
    bindButton(b, key);
    return b;
  };
  dpad.append(el('span'), mk('↑', 'DPadUp'), el('span'),
    mk('←', 'DPadLeft'), el('span'), mk('→', 'DPadRight'),
    el('span'), mk('↓', 'DPadDown'), el('span'));
  left.appendChild(dpad);
  const right = el('div', 'cluster right');
  const face = el('div');
  face.style.display = 'grid';
  face.style.gridTemplateColumns = 'repeat(3, 52px)';
  const fb = (label, key, cls) => {
    const b = el('button', 'gp-btn ' + cls, label);
    bindButton(b, key);
    return b;
  };
  face.append(el('span'), fb('Y', 'Y', 'y'), el('span'),
    fb('X', 'X', 'x'), el('span'), fb('B', 'B', 'b'),
    el('span'), fb('A', 'A', 'a'), el('span'));
  right.appendChild(face);
  right.appendChild(makeStick('RightThumbXAxis', 'RightThumbYAxis', 'RightThumb'));
  root.appendChild(left); root.appendChild(right);
}
function bindButton(btn, key) {
  const on = (e) => { e.preventDefault(); gpState[key] = 1; sendGamepad(); };
  const off = (e) => { e.preventDefault(); gpState[key] = 0; sendGamepad(); };
  btn.addEventListener('pointerdown', on);
  btn.addEventListener('pointerup', off);
  btn.addEventListener('pointerleave', off);
  btn.addEventListener('pointercancel', off);
}
function makeStick(xKey, yKey, thumbKey) {
  const stick = el('div', 'gp-stick');
  const nub = el('div', 'nub');
  stick.appendChild(nub);
  let active = false;
  const move = (e) => {
    if (!active) return;
    const r = stick.getBoundingClientRect();
    let dx = (e.clientX - (r.left + r.width / 2)) / (r.width / 2);
    let dy = (e.clientY - (r.top + r.height / 2)) / (r.height / 2);
    dx = Math.max(-1, Math.min(1, dx));
    dy = Math.max(-1, Math.min(1, dy));
    gpState[xKey] = dx; gpState[yKey] = dy;
    nub.style.left = (29 + dx * 24) + 'px';
    nub.style.top = (29 + dy * 24) + 'px';
    sendGamepad();
  };
  stick.addEventListener('pointerdown', (e) => {
    active = true; gpState[thumbKey] = 1; stick.setPointerCapture(e.pointerId); move(e);
  });
  stick.addEventListener('pointermove', move);
  const end = () => {
    active = false; gpState[thumbKey] = 0;
    gpState[xKey] = 0; gpState[yKey] = 0;
    nub.style.left = '29px'; nub.style.top = '29px';
    sendGamepad();
  };
  stick.addEventListener('pointerup', end);
  stick.addEventListener('pointercancel', end);
  return stick;
}

/* Physical gamepad (browser Gamepad API) → same state object */
setInterval(() => {
  const pads = navigator.getGamepads ? navigator.getGamepads() : [];
  const pad = pads && [...pads].find(p => p && p.connected);
  if (!pad || !stream) return;
  const map = ['A','B','X','Y','LeftShoulder','RightShoulder','LeftTrigger','RightTrigger','View','Menu','LeftThumb','RightThumb','DPadUp','DPadDown','DPadLeft','DPadRight','Nexus'];
  pad.buttons.forEach((b, i) => { if (map[i]) gpState[map[i]] = b.value; });
  if (pad.axes.length >= 4) {
    gpState.LeftThumbXAxis = pad.axes[0]; gpState.LeftThumbYAxis = pad.axes[1];
    gpState.RightThumbXAxis = pad.axes[2]; gpState.RightThumbYAxis = pad.axes[3];
  }
  sendGamepad();
}, 50);

function renderAll() {
  renderConsoles(); renderCatalog(); renderSettings(); renderSidebarProfile(); renderBanners();
}

renderSettings();
boot();
