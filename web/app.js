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
 *  - settings carry the app's keys and options (src/common/settings
 *    + src/store/settingStore.ts), stored per-device in localStorage
 *    (no sync — settled);
 *  - the browser holds NO tokens: every Microsoft call goes through
 *    the pass-keeper, which attaches tokens server-side.
 */
import { parseSubscriptionPlan } from './lib/plan.js';

const KEEPER = window.XS_KEEPER || './api/passkeeper.php';
const SETTINGS_KEY = 'xs.settings.v1';
const SNAPSHOT_KEY = 'xs.snapshot.v1';
const LAYOUTS_KEY = 'xs.vgamepad.v1';

/* ------------------------------------------------------------------ */
/* Settings — the app's keys (src/store/settingStore.ts). Defaults    */
/* follow Glenda's settled web install where she set them (1080P(HQ),*/
/* Custom 20 cloud bitrate, Korea region IP off, Central India       */
/* signal servers, Codec Auto); every other default is the app's.    */
/* ------------------------------------------------------------------ */
const DEFAULT_SETTINGS = {
  theme: 'dark',
  preferred_game_language: 'en-US',
  resolution: '1080P(HQ)',
  video_format: '',
  xhome_bitrate_mode: 'custom',
  xhome_bitrate: 20,
  xcloud_bitrate_mode: 'custom',
  xcloud_bitrate: 20,
  audio_bitrate_mode: 'auto',
  audio_bitrate: 20,
  codec: '',
  show_performance: true,
  performance_style: true,
  vibration: true,
  vibration_mode: 'Native',
  rumble_intensity: 3,
  dead_zone: 0.1,
  edge_compensation: 0,
  show_virtual_gamepad: true,
  virtual_gamepad_opacity: 0.6,
  custom_virtual_gamepad: '',
  display_options: { sharpness: 5, saturation: 100, contrast: 100, brightness: 100 },
  force_region_ip: '168.126.63.1',
  signaling_cloud: 'Central India',
  signaling_home: 'Central India',
  power_on: false,
  ipv6: false,
};

function loadSettings() {
  let s = { ...DEFAULT_SETTINGS, display_options: { ...DEFAULT_SETTINGS.display_options } };
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) {
      const stored = JSON.parse(raw);
      if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
        s = { ...s, ...stored };
        s.display_options = { ...DEFAULT_SETTINGS.display_options, ...(stored.display_options || {}) };
      }
    }
  } catch (e) { /* fall through to defaults */ }
  // Migration from the first web build's encodings: codec used the
  // display strings ('Auto'/'H264'/'H265') instead of the app's
  // values, and a placeholder 'region' key stood in for the app's
  // force_region_ip 'Set region' options.
  if (s.codec === 'Auto') s.codec = '';
  if (s.codec === 'H265') s.codec = 'video/H265';
  if (s.codec === 'H264') s.codec = 'video/H264-4d';
  if (!s.force_region_ip && typeof s.region === 'string') {
    const byName = { Australia: '203.41.44.20', Brazil: '200.221.11.101',
      Europe: '194.25.0.68', Japan: '210.131.113.123', Korea: '168.126.63.1',
      'United States': '4.2.2.2' };
    if (byName[s.region]) s.force_region_ip = byName[s.region];
  }
  delete s.region;
  return s;
}
function saveSettings(s) {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(s)); } catch (e) {}
}
let settings = loadSettings();

function applyTheme() {
  document.documentElement.dataset.theme = settings.theme || 'dark';
}

/* ------------------------------------------------------------------ */
/* Virtual gamepad layouts (the app's gamepadStore: a name ->        */
/* buttons record; a layout is [{name, x, y, scale, show, ...}]).   */
/* ------------------------------------------------------------------ */
function loadLayouts() {
  try {
    const raw = localStorage.getItem(LAYOUTS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    }
  } catch (e) {}
  return {};
}
function saveLayouts(all) {
  try { localStorage.setItem(LAYOUTS_KEY, JSON.stringify(all)); } catch (e) {}
}
// Port of src/common/gamepadDefaults.ts (single source in the app).
function getDefaultButtons(width, height) {
  const nexusLeft = width * 0.5 - 20;
  const viewLeft = width * 0.5 - 100;
  const menuLeft = width * 0.5 + 60;
  const B = (name, x, y, extra) => ({ name, x, y, scale: 1, show: true, ...(extra || {}) });
  return [
    B('LeftTrigger', 20, 40),
    B('RightTrigger', width - 60, 40),
    B('LeftShoulder', 20, 100),
    B('RightShoulder', width - 60, 100),
    B('A', width - 80, height - 50),
    B('B', width - 40, height - 90),
    B('X', width - 120, height - 90),
    B('Y', width - 80, height - 130),
    B('LeftThumb', 130, height - 50),
    B('RightThumb', width - 210, height - 50),
    B('View', viewLeft, height - 50),
    B('Nexus', nexusLeft, height - 50),
    B('Menu', menuLeft, height - 50),
    B('Dpad', 20, height - 170, { width: 100, height: 100 }),
    B('LeftStick', 175, height - 185),
    B('RightStick', width - 255, height - 155),
  ];
}
const GP_BUTTON_NAMES = ['LeftTrigger', 'RightTrigger', 'LeftShoulder', 'RightShoulder',
  'A', 'B', 'X', 'Y', 'LeftThumb', 'RightThumb', 'View', 'Nexus', 'Menu'];
// The renderer's validation (components/CustomVirtualGamepad.tsx):
// unknown names dropped, positions must be finite, scale clamped,
// show defaults true, width/height positive-finite or undefined.
function validateLayout(saved) {
  if (!Array.isArray(saved)) return [];
  const seen = new Set();
  const out = [];
  for (const b of saved) {
    if (!b || typeof b !== 'object' || typeof b.name !== 'string') continue;
    if (seen.has(b.name)) continue;
    const special = b.name === 'Dpad' || b.name === 'LeftStick' || b.name === 'RightStick';
    if (!special && !GP_BUTTON_NAMES.includes(b.name)) continue;
    if (!Number.isFinite(b.x) || !Number.isFinite(b.y)) continue;
    seen.add(b.name);
    out.push({
      ...b,
      scale: Number.isFinite(b.scale) && b.scale > 0 ? Math.min(b.scale, 10) : 1,
      show: typeof b.show === 'boolean' ? b.show : true,
      width: Number.isFinite(b.width) && b.width > 0 ? Math.min(b.width, 1000) : undefined,
      height: Number.isFinite(b.height) && b.height > 0 ? Math.min(b.height, 1000) : undefined,
    });
  }
  return out;
}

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
/* The keeper names its streaming offerings 'xcloud'/'xhome';
 * the UI (like the app) calls them 'cloud'/'home'. Map at the
 * keeper boundary so no call site can drift back to the wrong
 * word — the keeper rejects anything else as a bad request. */
function keeperOffering(offering) {
  return (offering === 'home' || offering === 'xhome') ? 'xhome' : 'xcloud';
}
function gssv(offering, host, path, method, body, headers) {
  return keeper('gssv', {
    offering: keeperOffering(offering), host, path, method, body, headers,
    forceRegionIp: settings.force_region_ip || undefined,
  });
}

const XBOX_CLIENT_HEADERS = {
  'x-xbl-client-name': 'XboxApp',
  'x-xbl-client-type': 'UWA',
  'x-xbl-client-version': '39.39.22001.0',
  'Accept-Language': 'en-US',
};
function prefLangHeaders() {
  return {
    ...XBOX_CLIENT_HEADERS,
    'Accept-Language': settings.preferred_game_language || 'en-US',
  };
}

/* ------------------------------------------------------------------ */
/* Small DOM helpers + navigation                                      */
/* ------------------------------------------------------------------ */
const $ = (sel) => document.querySelector(sel);
function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}
const TAB_OF_VIEW = {
  consoles: 'consoles', friends: 'consoles', achievements: 'consoles', achievement: 'consoles',
  xcloud: 'xcloud', title: 'xcloud',
  settings: 'settings', picture: 'settings', gplayouts: 'settings', gpeditor: 'settings',
  about: 'settings', feedback: 'settings', stream: null,
};
let currentView = 'consoles';
function showView(name) {
  document.querySelectorAll('.view').forEach(v => v.classList.remove('visible'));
  const view = $('#view-' + name);
  if (view) view.classList.add('visible');
  const tab = TAB_OF_VIEW[name];
  document.querySelectorAll('#sidebar [data-view], .tabs [data-view]').forEach(b =>
    b.classList.toggle('active', tab !== null && tab !== undefined && b.dataset.view === tab));
  currentView = name;
  if (name !== 'friends') stopFriendsPoll();
  // Settings re-renders on open so sign-in state (Logout row),
  // region names and the current profile are always fresh.
  if (name === 'settings') renderSettings();
  window.scrollTo(0, 0);
}

/* ------------------------------------------------------------------ */
/* Session + boot                                                      */
/* ------------------------------------------------------------------ */
let signedIn = false;
let xuid = null;
let profile = null;   // {gamertag, displayName, gamerscore, pic}
let consoles = null;  // xccs result array

async function boot() {
  applyTheme();
  // Instant-open: paint the snapshot first, network second.
  const snap = loadSnapshot();
  if (snap) {
    if (snap.profile) { profile = snap.profile; renderConsoles(); }
    if (snap.consoles) { consoles = snap.consoles; renderConsoles(); }
    if (snap.catalogData && Array.isArray(snap.catalogData.titles)) {
      applyCatalogData(snap.catalogData.titles, snap.catalogData.sections || {});
    }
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
  xuid = session.xuid || null;
  if (!signedIn) {
    // Definitive sign-out: the snapshot must not stand (v6.3.27 B1).
    clearSnapshot();
    profile = null; consoles = null;
    clearCatalog();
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
      displayName: get('GameDisplayName') || get('Gamertag'),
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
    if (!slot) continue;
    slot.innerHTML = '';
    const node = bannerNode();
    if (node) slot.appendChild(node);
  }
}

/* ------------------------------------------------------------------ */
/* Consoles view (the app's Home tab)                                  */
/* ------------------------------------------------------------------ */
const NO_CONSOLES_TEXT = 'No consoles found on your account. If you do have an Xbox console then make sure that remote playing is enabled and that the console is visible in the official Xbox App.';
function signedOutBox(text, buttonLabel) {
  const box = el('div', 'state-box');
  box.appendChild(el('p', '', text));
  const btn = el('button', 'primary', buttonLabel || 'Login');
  btn.addEventListener('click', openSignin);
  box.appendChild(btn);
  return box;
}
function powerStateInfo(state) {
  if (state === 'On') return { text: 'Powered on', cls: 'on' };
  if (state === 'ConnectedStandby') return { text: 'Standby', cls: 'standby' };
  if (state === 'Off') return { text: 'Off', cls: 'off' };
  return { text: 'Unknown', cls: '' };
}
function renderConsoles() {
  const body = $('#consolesBody');
  body.innerHTML = '';
  if (!signedIn && !profile) {
    // The app's signed-out Home: the NoConsoles text + Login.
    body.appendChild(signedOutBox(NO_CONSOLES_TEXT));
    return;
  }
  if (profile) {
    const card = el('div', 'profile-card');
    const img = el('img');
    img.alt = '';
    if (profile.pic) img.src = profile.pic;
    const mid = el('div');
    mid.appendChild(el('div', 'gt', profile.displayName || profile.gamertag || ''));
    mid.appendChild(el('div', 'gs', profile.gamerscore ? 'Gamerscore ' + profile.gamerscore : ''));
    card.appendChild(img); card.appendChild(mid);
    body.appendChild(card);
    // The app's Home FAB actions: Friends + Achievements (Profile
    // is the card above, the app's modal content).
    const actions = el('div', 'profile-actions');
    const fb = el('button', 'ghost', 'Friends');
    fb.addEventListener('click', openFriends);
    const ab = el('button', 'ghost', 'Achievements');
    ab.addEventListener('click', openAchievements);
    actions.appendChild(fb); actions.appendChild(ab);
    body.appendChild(actions);
  }
  if (!consoles) {
    body.appendChild(el('div', 'spinner', 'Checking login status...'));
    return;
  }
  if (consoles.length === 0) {
    body.appendChild(el('div', 'state-box', NO_CONSOLES_TEXT));
    return;
  }
  const list = el('div', 'console-list');
  for (const c of consoles) {
    const card = el('div', 'console-card');
    card.appendChild(el('h3', '', c.name || 'Xbox'));
    card.appendChild(el('div', 'ctype', c.consoleType || ''));
    const ps = powerStateInfo(c.powerState);
    card.appendChild(el('div', 'pstate ' + ps.cls, ps.text));
    const row = el('div', 'row');
    // The app's single card button: "Power on and start stream"
    // only when the power_on setting is on AND the console is in
    // standby/off; otherwise "Start stream".
    const wakeFirst = settings.power_on
      && (c.powerState === 'ConnectedStandby' || c.powerState === 'Off');
    const play = el('button', 'primary', wakeFirst ? 'Power on and start stream' : 'Start stream');
    play.addEventListener('click', async () => {
      if (wakeFirst) {
        try { await powerConsole(c.id, 'WakeUp'); } catch (e) { /* stream anyway, like the app */ }
        refreshProfileAndConsoles();
      }
      startStream('xhome', c.id, c.name || 'Console');
    });
    row.appendChild(play);
    card.appendChild(row);
    list.appendChild(card);
  }
  body.appendChild(list);
}
async function sendConsoleCommand(id, type, command, parameters) {
  return xbox('xccs.xboxlive.com', '/commands', 'POST', {
    destination: 'Xbox', type, command,
    sessionId: crypto.randomUUID(), sourceId: 'com.microsoft.smartglass',
    parameters: parameters || [], linkedXboxId: id,
  }, { ...XBOX_CLIENT_HEADERS, 'x-xbl-contract-version': '4', skillplatform: 'RemoteManagement' });
}
async function powerConsole(id, command) {
  const res = await sendConsoleCommand(id, 'Power', command);
  setTimeout(refreshProfileAndConsoles, 1500);
  return res;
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
/* Friends (peoplehub via the keeper proxy, the app's WebApi call)     */
/* ------------------------------------------------------------------ */
let friendsPoll = null;
function stopFriendsPoll() {
  if (friendsPoll) { clearInterval(friendsPoll); friendsPoll = null; }
}
function drawPresence(userinfo) {
  const details = Array.isArray(userinfo.presenceDetails) ? userinfo.presenceDetails : [];
  for (const detail of details) {
    if (detail && detail.IsGame && detail.IsPrimary) return detail.PresenceText;
  }
  return userinfo.presenceText || '';
}
async function fetchFriends() {
  const res = await xbox('peoplehub.xboxlive.com',
    '/users/me/people/social/decoration/preferredcolor,detail,multiplayersummary,presencedetail',
    'GET', undefined, { ...prefLangHeaders(), 'x-xbl-contract-version': '3' });
  return (res && res.people) || [];
}
async function openFriends() {
  showView('friends');
  const body = $('#friendsBody');
  body.innerHTML = '';
  body.appendChild(el('div', 'spinner', 'Loading...'));
  const load = async () => {
    try {
      const people = await fetchFriends();
      if (currentView !== 'friends') return;
      renderFriends(people);
    } catch (e) {
      if (currentView !== 'friends') return;
      body.innerHTML = '';
      body.appendChild(el('div', 'state-box', 'No data'));
      const err = el('div', 'state-box',
        'Failed to load. Please check your connection and try again.');
      const retry = el('button', 'primary', 'Retry');
      retry.addEventListener('click', load);
      err.appendChild(retry);
      body.appendChild(err);
    }
  };
  await load();
  // The app polls presence every 30 s while the screen is focused.
  stopFriendsPoll();
  friendsPoll = setInterval(async () => {
    try {
      const people = await fetchFriends();
      if (currentView === 'friends') renderFriends(people);
    } catch (e) { /* keep the last good list */ }
  }, 30000);
}
function renderFriends(people) {
  const body = $('#friendsBody');
  body.innerHTML = '';
  if (!people || people.length === 0) {
    body.appendChild(el('div', 'state-box', 'No data'));
    return;
  }
  for (const u of people) {
    const card = el('div', 'person-card');
    const img = el('img');
    img.alt = '';
    if (u.displayPicRaw) img.src = u.displayPicRaw;
    const mid = el('div');
    const gt = el('div', 'gt', u.modernGamertag || '');
    if (u.modernGamertagSuffix) {
      gt.appendChild(el('span', 'suffix', '#' + u.modernGamertagSuffix));
    }
    mid.appendChild(gt);
    const sub = [u.displayName || '', u.realName ? '(' + u.realName + ')' : '']
      .filter(Boolean).join(' ');
    if (sub) mid.appendChild(el('div', 'sub', sub));
    const presence = drawPresence(u);
    if (presence) mid.appendChild(el('div', 'presence', presence));
    card.appendChild(img); card.appendChild(mid);
    body.appendChild(card);
  }
}

/* ------------------------------------------------------------------ */
/* Achievements (history list + per-title detail)                      */
/* ------------------------------------------------------------------ */
function formatAchTime(isoString) {
  if (!isoString) return '';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
    + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds());
}
function achHeaders() {
  return { ...prefLangHeaders(), 'x-xbl-contract-version': '2' };
}
async function openAchievements() {
  showView('achievements');
  const body = $('#achBody');
  body.innerHTML = '';
  body.appendChild(el('div', 'spinner', 'Loading...'));
  const load = async () => {
    try {
      if (!xuid) throw new Error('no xuid');
      const res = await xbox('achievements.xboxlive.com',
        `/users/xuid(${encodeURIComponent(xuid)})/history/titles?orderBy=unlockTime`,
        'GET', undefined, achHeaders());
      renderAchievements((res && res.titles) || [], load);
    } catch (e) {
      body.innerHTML = '';
      body.appendChild(el('div', 'state-box', 'No data'));
      const err = el('div', 'state-box',
        'Failed to load. Please check your connection and try again.');
      const retry = el('button', 'primary', 'Retry');
      retry.addEventListener('click', load);
      err.appendChild(retry);
      body.appendChild(err);
    }
  };
  await load();
}
function renderAchievements(titles, reload) {
  const body = $('#achBody');
  body.innerHTML = '';
  if (!titles.length) {
    body.appendChild(el('div', 'state-box', 'No data'));
    return;
  }
  for (const infos of titles) {
    const max = Number(infos.maxGamerscore) || 0;
    const cur = Number(infos.currentGamerscore) || 0;
    const ratio = max > 0 ? Math.min(Math.max(cur / max, 0), 1) : 0;
    const card = el('button', 'ach-card');
    card.appendChild(el('div', 'ach-name', infos.name || ''));
    card.appendChild(el('div', 'ach-time', formatAchTime(infos.lastUnlock)));
    const bar = el('div', 'progress');
    const fill = el('div');
    fill.style.width = Math.round(ratio * 100) + '%';
    bar.appendChild(fill);
    card.appendChild(bar);
    const foot = el('div', 'ach-foot');
    foot.appendChild(el('span', '', 'Score: ' + cur + '/' + max));
    foot.appendChild(el('span', '', Math.floor(ratio * 100) + '%'));
    card.appendChild(foot);
    card.addEventListener('click', () => openAchievementDetail(infos.name || '', infos.titleId));
    body.appendChild(card);
  }
}
async function openAchievementDetail(name, titleId) {
  showView('achievement');
  $('#achDetailTitle').textContent = name || 'Achievements';
  const body = $('#achDetailBody');
  body.innerHTML = '';
  body.appendChild(el('div', 'spinner', 'Loading...'));
  const load = async () => {
    try {
      if (!xuid) throw new Error('no xuid');
      const res = await xbox('achievements.xboxlive.com',
        `/users/xuid(${encodeURIComponent(xuid)})/achievements?titleId=${encodeURIComponent(String(titleId))}&maxItems=1000`,
        'GET', undefined, achHeaders());
      renderAchievementDetail((res && res.achievements) || [], load);
    } catch (e) {
      body.innerHTML = '';
      body.appendChild(el('div', 'state-box', 'No data'));
      const err = el('div', 'state-box',
        'Failed to load. Please check your connection and try again.');
      const retry = el('button', 'primary', 'Retry');
      retry.addEventListener('click', load);
      err.appendChild(retry);
      body.appendChild(err);
    }
  };
  await load();
}
function renderAchievementDetail(items, reload) {
  const body = $('#achDetailBody');
  body.innerHTML = '';
  let filter = 'all';
  const seg = el('div', 'segmented');
  const grid = el('div', 'ach-grid');
  const paint = () => {
    grid.innerHTML = '';
    const shown = items.filter(item => {
      if (filter === 'unlocked') return item.progressState === 'Achieved';
      if (filter === 'lock') return item.progressState !== 'Achieved';
      return true;
    });
    if (!shown.length) {
      grid.appendChild(el('div', 'state-box', 'No data'));
      return;
    }
    for (const item of shown) {
      const card = el('div', 'ach-item');
      const imgWrap = el('div', 'ach-img');
      const url = item.mediaAssets && item.mediaAssets[0] && item.mediaAssets[0].url;
      if (url) {
        const img = el('img');
        img.src = url; img.alt = ''; img.loading = 'lazy';
        imgWrap.appendChild(img);
      }
      if (item.progressState !== 'Achieved') {
        imgWrap.appendChild(el('div', 'lock', '🔒'));
      }
      card.appendChild(imgWrap);
      const meta = el('div', 'ach-meta');
      meta.appendChild(el('div', 'n', item.name || ''));
      if (item.description) meta.appendChild(el('div', 'd', item.description));
      const score = item.rewards && item.rewards[0] && item.rewards[0].value;
      if (score) meta.appendChild(el('div', 's', 'Gamerscore ' + score));
      card.appendChild(meta);
      grid.appendChild(card);
    }
  };
  for (const [value, label] of [['all', 'All'], ['unlocked', 'Unlocked'], ['lock', 'Locked']]) {
    const b = el('button', value === 'all' ? 'active' : '', label);
    b.addEventListener('click', () => {
      filter = value;
      seg.querySelectorAll('button').forEach(x => x.classList.remove('active'));
      b.classList.add('active');
      paint();
    });
    seg.appendChild(b);
  }
  body.appendChild(seg);
  body.appendChild(grid);
  paint();
}

/* ------------------------------------------------------------------ */
/* Xcloud catalogue — the app's data flow (Cloud.jsx + xCloud API):    */
/* /v2/titles from the streaming region, v3 products hydration, the    */
/* curated sigl galleries, the MRU list, badges from `details`.        */
/* ------------------------------------------------------------------ */
const SIGL_POPULAR = 'e7590b22-e299-44db-ae22-25c61405454c';
const SIGL_LEAVING = '393f05bf-e596-4ef6-9487-6d4fa0eab987';
const SIGL_MKB = '8fa264dd-124f-4af3-97e8-596fcdf4b486';
const SIGL_TOUCH = '9c86f07a-f3e8-45ad-82a0-a1f759597059';
const SIGL_NEW = 'f13cf6b4-57e6-4459-89df-6aec18cf0538';

// The app's badge rule (components/TitleItem.tsx).
function getTitleBadge(titleItem) {
  if (!titleItem || !titleItem.details) return null;
  const programs = Array.isArray(titleItem.details.programs) ? titleItem.details.programs : [];
  const isOwned = !titleItem.XCloudTitleId && programs.indexOf('BYOG') > -1;
  if (isOwned) return 'OWNED';
  if (titleItem.details.isFreeInStore) return 'FREE';
  if (titleItem.details.hasEntitlement) return 'GP';
  return null;
}
function isEntitled(titleItem) { return getTitleBadge(titleItem) !== null; }

// The app's cache projection (store/catalogCache.ts projectTitle).
function projectTitle(item) {
  const out = {
    productId: item.productId,
    ProductTitle: typeof item.ProductTitle === 'string' ? item.ProductTitle : '',
    PublisherName: typeof item.PublisherName === 'string' ? item.PublisherName : '',
    Categories: Array.isArray(item.Categories) ? item.Categories : [],
    XCloudTitleId: item.XCloudTitleId,
    titleId: item.titleId,
    details: item.details,
  };
  if (item.Image_Tile && typeof item.Image_Tile === 'object' && typeof item.Image_Tile.URL === 'string') {
    out.Image_Tile = { URL: item.Image_Tile.URL };
  }
  if (item.Image_Poster && typeof item.Image_Poster === 'object' && typeof item.Image_Poster.URL === 'string') {
    out.Image_Poster = { URL: item.Image_Poster.URL };
  }
  return out;
}

let titles = [];
let titleMap = {};
let catalogSectionsIds = { popular: [], leaving: [], mkb: [], touch: [], newIds: [], recentIds: [] };
let sectionLists = { recent: [], included: [], popular: [], new: [], leaving: [], own: [], mkb: [], touch: [], all: [] };
let genreSections = []; // [{name, data}]
let catalogLoaded = false;
let catalogFailed = false;
// The app's Xcloud grace (src/pages/Cloud.jsx): a failed load is
// not declared the moment it fails — the tab keeps its spinner
// until ~10 s have passed since the attempt started, because the
// streaming-token mint behind the load is often just slow. Only
// then does the "not activated XGPU" text appear. Every attempt
// (and every Retry) starts a fresh grace window.
let catalogAttemptAt = 0;
let catalogGraceTimer = null;
const CATALOG_GRACE_MS = 10000;

function emptySectionLists() {
  return { recent: [], included: [], popular: [], new: [], leaving: [], own: [], mkb: [], touch: [], all: [] };
}
function applyCatalogData(allTitles, sectionsIds) {
  const safe = (allTitles || [])
    .filter(item => item && typeof item.productId === 'string')
    .map(projectTitle);
  titleMap = {};
  const own = [];
  for (const item of safe) {
    titleMap[item.productId] = item;
    if (!item.XCloudTitleId && item.details && Array.isArray(item.details.programs)
      && item.details.programs.indexOf('BYOG') > -1) {
      own.push(item);
    }
  }
  const byIds = (ids) => (ids || []).map(id => titleMap[id]).filter(Boolean);
  const recentByIds = (ids) => {
    const mapped = [];
    (ids || []).forEach(id => {
      const hit = titleMap[id] || titleMap[String(id).toUpperCase()] || titleMap[String(id).toLowerCase()];
      if (hit) mapped.push(hit);
    });
    return mapped;
  };
  catalogSectionsIds = {
    popular: sectionsIds.popular || [], leaving: sectionsIds.leaving || [],
    mkb: sectionsIds.mkb || [], touch: sectionsIds.touch || [],
    newIds: sectionsIds.newIds || [], recentIds: sectionsIds.recentIds || [],
  };
  const genreMap = {};
  for (const item of safe) {
    for (const cat of item.Categories || []) {
      if (!genreMap[cat]) genreMap[cat] = [];
      genreMap[cat].push(item);
    }
  }
  genreSections = Object.keys(genreMap)
    .filter(cat => cat !== 'Other' && genreMap[cat].length >= 8)
    .sort((a, b) => genreMap[b].length - genreMap[a].length)
    .map(name => ({ name, data: genreMap[name] }));
  sectionLists = {
    recent: recentByIds(catalogSectionsIds.recentIds),
    included: safe.filter(item => getTitleBadge(item) === 'GP'),
    popular: byIds(catalogSectionsIds.popular),
    new: byIds(catalogSectionsIds.newIds),
    leaving: byIds(catalogSectionsIds.leaving),
    own,
    mkb: byIds(catalogSectionsIds.mkb),
    touch: byIds(catalogSectionsIds.touch),
    all: safe,
  };
  titles = safe;
  catalogLoaded = true;
  catalogFailed = false;
  if (catalogGraceTimer) { clearTimeout(catalogGraceTimer); catalogGraceTimer = null; }
  renderCatalog();
}
function clearCatalog() {
  titles = []; titleMap = {}; sectionLists = emptySectionLists();
  genreSections = []; catalogLoaded = false;
  if (catalogGraceTimer) { clearTimeout(catalogGraceTimer); catalogGraceTimer = null; }
}

async function fetchRegions(offering) {
  // The regions call mints the streaming token server-side, so
  // it must carry the region-forcing IP exactly like the app's
  // token requests (the keeper applies it as x-forwarded-for on
  // the mint) — not just the data-plane calls in gssv() above.
  const res = await keeper('streamregions', {
    offering: keeperOffering(offering),
    forceRegionIp: settings.force_region_ip || undefined,
  });
  return (res && res.regions) || [];
}
function pickRegion(regions, wantedName) {
  if (!regions || !regions.length) return null;
  if (wantedName) {
    const norm = (s) => String(s || '').replace(/\s+/g, '').toLowerCase();
    const hit = regions.find(r => norm(r.name) === norm(wantedName));
    if (hit) return hit;
  }
  return regions.find(r => r.isDefault) || regions[0];
}
async function siglIds(siglId) {
  const res = await xbox('catalog.gamepass.com',
    `/sigls/v2?id=${siglId}&market=US&language=en-US`, 'GET');
  return ((res && res.results) || []).map(item => item && item.id).filter(Boolean);
}
async function fetchOfficialTitleIds() {
  const validate = (data) => {
    if (!data || typeof data !== 'object' || !Array.isArray(data.Products)) return null;
    if (!data.Products.every(id => typeof id === 'string')) return null;
    return data.Products;
  };
  try {
    // A slow CDN must never hold up the library: 4 s budget, then
    // the bundled copy below is used instead.
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 4000);
    const res = await fetch('https://cdn.jsdelivr.net/gh/Geocld/XStreaming@main/titles.json',
      { cache: 'no-store', signal: ctl.signal });
    clearTimeout(timer);
    if (res.ok) {
      const ids = validate(await res.json());
      if (ids) return ids;
    }
  } catch (e) { /* fall through to the bundled copy */ }
  try {
    const res = await fetch('./lib/titles.json', { cache: 'no-store' });
    if (res.ok) return validate(await res.json()) || [];
  } catch (e) {}
  return [];
}

async function refreshCatalog() {
  if (!signedIn) { renderCatalog(); return; }
  catalogAttemptAt = Date.now();
  if (catalogGraceTimer) { clearTimeout(catalogGraceTimer); catalogGraceTimer = null; }
  try {
    const regions = await fetchRegions('cloud');
    const region = pickRegion(regions, settings.signaling_cloud);
    if (!region || !region.baseUri) throw new Error('No streaming region available');
    const host = region.baseUri.replace(/^https?:\/\//, '').replace(/\/$/, '');

    const titlesRes = await gssv('cloud', host, '/v2/titles', 'GET');
    const results = titlesRes && titlesRes.results;
    if (!Array.isArray(results)) throw new Error('Failed to load games. Please check your connection and try again.');

    // Curated galleries in parallel; each fails independently.
    const auxOrNull = (p) => p.catch(() => null);
    const idList = (list) => (list || []).map(item => item && item.id).filter(Boolean);
    const auxPromise = Promise.all([
      auxOrNull(siglIds(SIGL_POPULAR)),
      auxOrNull(siglIds(SIGL_LEAVING)),
      auxOrNull(siglIds(SIGL_MKB)),
      auxOrNull(siglIds(SIGL_TOUCH)),
      auxOrNull(siglIds(SIGL_NEW)),
      auxOrNull(gssv('cloud', host, '/v2/titles/mru?mr=25', 'GET').then(res =>
        ((res && res.results) || []).map(item => item && item.details && item.details.productId).filter(Boolean))),
    ]);

    // Hydration (the app's getGamePassProducts): v2 entries merged
    // over their v3 products, chunks of 200, failed chunks skipped.
    const queue = [];
    const v2Map = {};
    for (const t of results) {
      if (t && t.details && t.details.productId) {
        queue.push(t.details.productId);
        v2Map[t.details.productId] = t;
      }
    }
    const officialPromise = fetchOfficialTitleIds();
    const merged = {};
    const hydrate = async (ids) => {
      for (let i = 0; i < ids.length; i += 200) {
        const chunk = ids.slice(i, i + 200);
        try {
          const res = await xbox('catalog.gamepass.com',
            '/v3/products?market=US&language=en-US&hydration=RemoteLowJade0',
            'POST', { Products: chunk },
            { Accept: 'application/json', 'ms-cv': '0' });
          const products = (res && res.Products) || {};
          for (const key of Object.keys(products)) {
            const p = products[key] || {};
            const lp = (p.LocalizedProperties || [])[0] || {};
            const flat = {
              ProductTitle: p.ProductTitle || lp.ProductTitle || '',
              PublisherName: p.PublisherName || lp.PublisherName || '',
              Categories: p.Categories || [],
              Image_Tile: p.Image_Tile, Image_Poster: p.Image_Poster,
            };
            if (!flat.Image_Tile && Array.isArray(lp.Images)) {
              const tile = lp.Images.find(im => im.ImagePurpose === 'Tile') || lp.Images[0];
              if (tile && tile.Uri) flat.Image_Tile = { URL: tile.Uri.startsWith('http') ? tile.Uri : '//' + tile.Uri.replace(/^https?:\/\//, '') };
            }
            if (!flat.Image_Poster && Array.isArray(lp.Images)) {
              const poster = lp.Images.find(im => im.ImagePurpose === 'Poster') || lp.Images[0];
              if (poster && poster.Uri) flat.Image_Poster = { URL: poster.Uri.startsWith('http') ? poster.Uri : '//' + poster.Uri.replace(/^https?:\/\//, '') };
            }
            merged[key] = { productId: key, ...flat, ...(v2Map[key] || {}) };
          }
        } catch (e) { /* chunk skipped, like the app */ }
      }
    };
    await hydrate(queue);
    // Official-titles supplement: hydrate ids the v2 list lacks.
    const official = await officialPromise;
    const extra = official.filter(id => !merged[id] && !v2Map[id]);
    if (extra.length) await hydrate(extra);
    const all = Object.values(merged);
    all.sort((a, b) => (a.ProductTitle || '').localeCompare(b.ProductTitle || ''));
    if (!all.length) throw new Error('Failed to load games. Please check your connection and try again.');

    const aux = await auxPromise;
    const prev = catalogSectionsIds;
    const sections = {
      popular: aux[0] !== null ? aux[0] : prev.popular,
      leaving: aux[1] !== null ? aux[1] : prev.leaving,
      mkb: aux[2] !== null ? aux[2] : prev.mkb,
      touch: aux[3] !== null ? aux[3] : prev.touch,
      newIds: aux[4] !== null ? aux[4] : prev.newIds,
      recentIds: aux[5] !== null ? aux[5] : prev.recentIds,
    };
    applyCatalogData(all, sections);
    saveSnapshot({ catalogData: { titles: all.map(projectTitle), sections } });
  } catch (e) {
    if (!titles.length) {
      catalogFailed = true;
      renderCatalog();
    }
  }
}

/* ------------------------------------------------------------------ */
/* Xcloud view — home sections + section grid (the app's two views)    */
/* ------------------------------------------------------------------ */
let xcView = { view: 'home', title: 'Xcloud', source: 'all' };
let searchKeyword = '';
let appliedKeyword = '';
let searchTimer = null;

function sectionDataFor(source) {
  if (source && source.indexOf('genre:') === 0) {
    const g = genreSections.find(x => x.name === source.slice(6));
    return g ? g.data : [];
  }
  return sectionLists[source] || [];
}
function visibleTitles() {
  let list = xcView.view === 'grid' ? sectionDataFor(xcView.source) : sectionLists.all;
  if (appliedKeyword) {
    const kw = appliedKeyword.toUpperCase();
    list = list.filter(t => (t.ProductTitle || '').toUpperCase().indexOf(kw) > -1);
  }
  return list;
}
function openGrid(source, title) {
  xcView = { view: 'grid', title, source };
  renderCatalog();
}
function makeTile(item) {
  const tile = el('button', 'game-tile');
  const art = el('div', 'art');
  const url = item.Image_Tile && item.Image_Tile.URL ? 'https:' + item.Image_Tile.URL : '';
  if (url) {
    const img = el('img');
    img.src = url; img.alt = ''; img.loading = 'lazy';
    art.appendChild(img);
  } else {
    art.appendChild(el('span', '', item.ProductTitle || ''));
  }
  tile.appendChild(art);
  const badge = getTitleBadge(item);
  if (badge === 'GP') tile.appendChild(el('span', 'badge', 'GAME PASS'));
  if (badge === 'OWNED') tile.appendChild(el('span', 'badge owned', 'OWNED'));
  if (badge === 'FREE') tile.appendChild(el('span', 'badge free', 'FREE'));
  tile.appendChild(el('div', 'name', item.ProductTitle || ''));
  tile.addEventListener('click', () => openTitleDetail(item));
  return tile;
}
function renderCatalog() {
  const body = $('#xcloudBody');
  if (!body) return;
  body.innerHTML = '';
  $('#xcloudTitle').textContent = xcView.view === 'grid' ? xcView.title : 'Xcloud';
  const fab = $('#xcloudFab');
  if (fab) fab.hidden = !(signedIn && catalogLoaded);

  if (!signedIn && !catalogLoaded) {
    body.appendChild(signedOutBox('You are not signed in. Sign in to browse the cloud game library and start playing.'));
    return;
  }
  if (!catalogLoaded) {
    if (catalogFailed && Date.now() - catalogAttemptAt >= CATALOG_GRACE_MS) {
      const box = el('div', 'state-box');
      box.appendChild(el('p', '', 'You have not activated XGPU or do not have XGPU permission in your region. Please check your account permissions or change the region in settings and try again.'));
      const retry = el('button', 'primary', 'Retry');
      retry.addEventListener('click', () => { catalogFailed = false; renderCatalog(); refreshCatalog(); });
      box.appendChild(retry);
      body.appendChild(box);
    } else {
      body.appendChild(el('div', 'spinner', 'Loading…'));
      if (catalogFailed && !catalogGraceTimer) {
        // Failed, but still inside the grace window: keep the
        // spinner and re-render when the window closes, so the
        // failure text lands then — never instantly (the app's
        // behaviour; a slow mint is not a missing permission).
        catalogGraceTimer = setTimeout(() => {
          catalogGraceTimer = null;
          renderCatalog();
        }, Math.max(0, CATALOG_GRACE_MS - (Date.now() - catalogAttemptAt)));
      }
    }
    return;
  }

  if (xcView.view === 'grid') {
    const list = visibleTitles();
    const head = el('div', 'grid-head');
    const back = el('button', 'ghost', '←');
    back.setAttribute('aria-label', 'Back');
    back.addEventListener('click', () => {
      // Leaving the section also leaves the search behind (app).
      searchKeyword = ''; appliedKeyword = '';
      $('#searchBox').value = '';
      $('#searchClear').hidden = true;
      xcView = { view: 'home', title: 'Xcloud', source: 'all' };
      renderCatalog();
    });
    head.appendChild(back);
    head.appendChild(el('span', 'grid-title', xcView.title));
    head.appendChild(el('span', 'grid-count', '(' + list.length + ')'));
    body.appendChild(head);
    if (!list.length) {
      body.appendChild(el('div', 'state-box', 'No data'));
      return;
    }
    const grid = el('div', 'game-grid');
    for (const item of list) grid.appendChild(makeTile(item));
    body.appendChild(grid);
    return;
  }

  // Home: the app's section rows, in the app's order.
  const sections = [
    { key: 'recent', title: 'Jump back in', data: sectionLists.recent, showAll: () => openGrid('recent', 'Recently') },
    { key: 'included', title: 'Included in your subscription', data: sectionLists.included, showAll: () => openGrid('included', 'Included in your subscription') },
    { key: 'popular', title: 'Most popular', data: sectionLists.popular, showAll: () => openGrid('popular', 'Most popular') },
    { key: 'new', title: 'Recently added', data: sectionLists.new, showAll: () => openGrid('new', 'Newest') },
    { key: 'leaving', title: 'Leaving soon', data: sectionLists.leaving, showAll: () => openGrid('leaving', 'Leaving soon') },
    { key: 'own', title: 'Stream your own game', data: sectionLists.own, showAll: () => openGrid('own', 'Own') },
    { key: 'mkb', title: 'Mouse and keyboard', data: sectionLists.mkb, showAll: () => openGrid('mkb', 'Mouse and keyboard') },
    { key: 'touch', title: 'Touch controls', data: sectionLists.touch, showAll: () => openGrid('touch', 'Touch controls') },
    ...genreSections.map(g => ({
      key: 'genre:' + g.name, title: g.name, data: g.data,
      showAll: () => openGrid('genre:' + g.name, g.name),
    })),
    { key: 'all', title: 'All games', data: sectionLists.all, showAll: () => openGrid('all', 'All') },
  ];
  let any = false;
  for (const s of sections) {
    if (!s.data || !s.data.length) continue; // empty rows render nothing (app)
    any = true;
    const wrap = el('div', 'cloud-section');
    const head = el('div', 'cloud-section-head');
    head.appendChild(el('span', 'section-title', s.title));
    head.appendChild(el('span', 'section-count', '(' + s.data.length + ')'));
    const all = el('button', 'show-all', 'Show all');
    all.addEventListener('click', s.showAll);
    head.appendChild(all);
    wrap.appendChild(head);
    const row = el('div', 'section-row');
    for (const item of s.data.slice(0, 10)) row.appendChild(makeTile(item));
    wrap.appendChild(row);
    body.appendChild(wrap);
  }
  if (!any) body.appendChild(el('div', 'state-box', 'No data'));
}
$('#searchBox').addEventListener('input', (e) => {
  searchKeyword = e.target.value;
  $('#searchClear').hidden = searchKeyword.length === 0;
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    appliedKeyword = searchKeyword;
    if (appliedKeyword.length > 0) {
      // Searching always covers the whole library (app).
      if (xcView.view === 'home' || xcView.source !== 'all') {
        xcView = { view: 'grid', title: 'All', source: 'all' };
      }
    }
    renderCatalog();
  }, 200);
});
$('#searchClear').addEventListener('click', () => {
  searchKeyword = ''; appliedKeyword = '';
  $('#searchBox').value = '';
  $('#searchClear').hidden = true;
  renderCatalog();
});
$('#xcloudFabBtn').addEventListener('click', () => {
  const menu = $('#xcloudFabMenu');
  menu.hidden = !menu.hidden;
});
document.querySelectorAll('[data-fab]').forEach(b => b.addEventListener('click', () => {
  $('#xcloudFabMenu').hidden = true;
  const map = { '0': ['recent', 'Recently'], '1': ['new', 'Newest'], '2': ['own', 'Own'], '3': ['all', 'All'] };
  const [source, title] = map[b.dataset.fab];
  openGrid(source, title);
}));

/* ------------------------------------------------------------------ */
/* Title detail (the app's TitleDetail page)                           */
/* ------------------------------------------------------------------ */
function openTitleDetail(item) {
  showView('title');
  const body = $('#titleBody');
  body.innerHTML = '';
  const back = el('button', 'ghost back-btn', '← Back');
  back.addEventListener('click', () => showView('xcloud'));
  body.appendChild(back);
  const poster = item.Image_Poster && item.Image_Poster.URL ? 'https:' + item.Image_Poster.URL : '';
  if (poster) {
    const img = el('img', 'title-poster');
    img.src = poster; img.alt = '';
    body.appendChild(img);
  } else {
    body.appendChild(el('div', 'title-poster'));
  }
  const head = el('div', 'title-head');
  head.appendChild(el('h1', '', item.ProductTitle || ''));
  head.appendChild(el('div', 'title-pub', item.PublisherName || ''));
  const badge = getTitleBadge(item);
  const line = badge === 'GP' ? 'Included in your subscription'
    : badge === 'OWNED' ? 'Stream your own game'
    : badge === 'FREE' ? 'Free to play' : 'Needs to be purchased';
  head.appendChild(el('div', 'title-badge-line', line));
  const isByog = !item.XCloudTitleId && item.details && Array.isArray(item.details.programs)
    && item.details.programs.indexOf('BYOG') > -1;
  if (isByog) {
    head.appendChild(el('div', 'title-byog',
      'This game is a self-purchased game, not part of the XGPU library. Please ensure that you have purchased this game to play.'));
  }
  if ((item.Categories || []).length) {
    const tags = el('div', 'tag-row');
    for (const cat of item.Categories) tags.appendChild(el('span', 'tag', cat));
    head.appendChild(tags);
  }
  body.appendChild(head);
  const actions = el('div', 'title-actions');
  if (isEntitled(item)) {
    const start = el('button', 'primary', 'Start game');
    start.addEventListener('click', () =>
      startStream('xcloud', item.titleId || item.XCloudTitleId, item.ProductTitle || 'Game'));
    actions.appendChild(start);
  } else {
    const disabled = el('button', 'primary', 'Needs to be purchased');
    disabled.disabled = true;
    actions.appendChild(disabled);
  }
  const backBtn = el('button', 'ghost', 'Back');
  backBtn.addEventListener('click', () => showView('xcloud'));
  actions.appendChild(backBtn);
  body.appendChild(actions);
}

/* ------------------------------------------------------------------ */
/* Settings view — the app's groups and rows (src/common/settings/*)   */
/* ------------------------------------------------------------------ */
const GAME_LANGUAGE_OPTIONS = [
  ['', 'Default'], ['ar-SA', 'Arabic (Saudi Arabia)'], ['cs-CZ', 'Czech'],
  ['da-DK', 'Danish'], ['de-DE', 'German'], ['el-GR', 'Greek'],
  ['en-GB', 'English (United Kingdom)'], ['en-US', 'English (United States)'],
  ['es-ES', 'Spanish (Spain)'], ['es-MX', 'Spanish (Mexico)'],
  ['fi-FI', 'Finnish'], ['fr-FR', 'French'], ['he-IL', 'Hebrew'],
  ['hu-HU', 'Hungarian'], ['it-IT', 'Italian'], ['ja-JP', '日本語'],
  ['ko-KR', 'Korean'], ['nb-NO', 'Norwegian'], ['nl-NL', 'Dutch'],
  ['pl-PL', 'Polish'], ['pt-BR', 'Portuguese (Brazil)'],
  ['pt-PT', 'Portuguese (Portugal)'], ['ru-RU', 'Russian'],
  ['sk-SK', 'Slovak'], ['sv-SE', 'Swedish'], ['tr-TR', 'Turkish'],
  ['zh-CN', '简体中文'], ['zh-TW', '繁體中文'],
];
const REGION_IP_OPTIONS = [
  ['', 'Default'], ['203.41.44.20', 'Australia'], ['200.221.11.101', 'Brazil'],
  ['194.25.0.68', 'Europe'], ['210.131.113.123', 'Japan'],
  ['168.126.63.1', 'Korea'], ['4.2.2.2', 'United States'],
];
const BOOL_OPTIONS = [[true, 'Enable'], [false, 'Disable']];

let regionNames = { cloud: null, home: null };
async function ensureRegionNames() {
  if (!signedIn) return;
  let changed = false;
  for (const offering of ['cloud', 'home']) {
    if (regionNames[offering] === null) {
      changed = true;
      try {
        const regions = await fetchRegions(offering);
        regionNames[offering] = regions.map(r => r.name).filter(Boolean);
      } catch (e) {
        regionNames[offering] = [];
      }
    }
  }
  // Only re-render when something was actually fetched — calling
  // renderSettings unconditionally here recurses (it calls us).
  if (changed && currentView === 'settings') renderSettings();
}

const SETTING_GROUPS = [
  { title: 'Basic', rows: [
    { key: 'theme', label: 'Theme', options: [['auto', 'Auto'], ['light', 'Light'], ['dark', 'Dark']], onChange: applyTheme },
    { key: 'preferred_game_language', label: 'Preferred language of game', options: GAME_LANGUAGE_OPTIONS },
  ]},
  { title: 'Display', rows: [
    { key: 'resolution', label: 'Resolution', options: [['720P', '720P'], ['1080P', '1080P'], ['1080P(HQ)', '1080P(HQ)']] },
    { key: 'video_format', label: 'Video stream format', options: [['', 'Aspect ratio'], ['Stretch', 'Stretch'], ['Zoom', 'Zoom'], ['16:10', '16:10'], ['18:9', '18:9'], ['21:9', '21:9'], ['4:3', '4:3']] },
    { key: 'xhome_bitrate_mode', label: 'Host stream bitrate', pair: 'xhome_bitrate' },
    { key: 'xcloud_bitrate_mode', label: 'Cloud stream bitrate', pair: 'xcloud_bitrate' },
    { key: 'codec', label: 'Codec', options: [['', 'Auto'], ['video/H265', 'H265'], ['video/H264-4d', 'H264-High'], ['video/H264-42e', 'H264-Medium'], ['video/H264-420', 'H264-Low']] },
    { key: 'show_performance', label: 'Show performance', options: BOOL_OPTIONS },
    { key: 'performance_style', label: 'Performance show style', options: [[true, 'Horizontal'], [false, 'Vertical']] },
    { link: 'picture', label: 'Picture settings', desc: 'Adjust sharpness, saturation, contrast and brightness' },
  ]},
  { title: 'Gamepad and Vibration', rows: [
    { key: 'vibration', label: 'Vibration', options: BOOL_OPTIONS },
    { key: 'vibration_mode', label: 'Vibration mode', options: [['Native', 'Native'], ['Device', 'Device']] },
    { key: 'rumble_intensity', label: 'Vibration intensity', options: [[1, 'VeryWeak'], [2, 'Weak'], [3, 'Normal'], [4, 'Strong'], [5, 'VeryStrong']] },
    { key: 'dead_zone', label: 'Joystick dead zone', slider: { min: 0.1, max: 0.9, step: 0.01, fmt: (v) => Number(v).toFixed(2) } },
    { key: 'edge_compensation', label: 'Joystick edge compensation', slider: { min: 0, max: 20, step: 1, fmt: (v) => String(Math.round(v)) } },
    { key: 'show_virtual_gamepad', label: 'Virtual gamepad', options: BOOL_OPTIONS },
    { key: 'virtual_gamepad_opacity', label: 'Virtual Opacity', slider: { min: 0.1, max: 1, step: 0.1, fmt: (v) => Number(v).toFixed(1) } },
    { link: 'gplayouts', label: 'Customize virtual buttons', desc: 'Customize buttons of virtual gamepad' },
  ]},
  { title: 'Audio', rows: [
    { key: 'audio_bitrate_mode', label: 'Audio bitrate', pair: 'audio_bitrate' },
  ]},
  { title: 'Cloud Gaming', rows: [
    { key: 'force_region_ip', label: 'Set region', options: REGION_IP_OPTIONS },
    { key: 'signaling_cloud', label: 'Signal server (xCloud)', regions: 'cloud' },
  ]},
  { title: 'Console Streaming', rows: [
    { key: 'power_on', label: 'Power on when streaming', options: BOOL_OPTIONS },
    { key: 'ipv6', label: 'IPv6', options: BOOL_OPTIONS },
    { key: 'signaling_home', label: 'Signal server (xHome)', regions: 'home' },
  ]},
];

function selectControl(row, options) {
  const sel = el('select');
  options.forEach(([v, label]) => {
    const o = el('option', '', label);
    o.value = String(v);
    if (String(settings[row.key]) === String(v)) o.selected = true;
    sel.appendChild(o);
  });
  sel.addEventListener('change', () => {
    const opt = options[sel.selectedIndex];
    if (!opt) return;
    settings[row.key] = opt[0];
    saveSettings(settings);
    if (row.onChange) row.onChange();
    if (row.pair) renderSettings();
  });
  return sel;
}
function rowShell(label, hint) {
  const wrap = el('div', 'setting-row');
  const left = el('div');
  left.appendChild(el('div', 'label', label));
  if (hint) left.appendChild(el('div', 'hint', hint));
  wrap.appendChild(left);
  return wrap;
}
function renderSettings() {
  const body = $('#settingsBody');
  if (!body) return;
  body.innerHTML = '';
  ensureRegionNames();
  for (const group of SETTING_GROUPS) {
    body.appendChild(el('div', 'settings-group', group.title));
    for (const row of group.rows) {
      if (row.link) {
        const wrap = rowShell(row.label, row.desc);
        wrap.classList.add('link');
        wrap.appendChild(el('span', 'chev', '›'));
        wrap.addEventListener('click', () => {
          if (row.link === 'picture') { renderPicturePage(); showView('picture'); }
          if (row.link === 'gplayouts') openGpLayouts();
        });
        body.appendChild(wrap);
        continue;
      }
      if (row.slider) {
        const wrap = rowShell(row.label);
        const input = el('input');
        input.type = 'range';
        input.min = row.slider.min; input.max = row.slider.max; input.step = row.slider.step;
        input.value = settings[row.key];
        const val = el('span', 'slider-val', row.slider.fmt(settings[row.key]));
        input.addEventListener('input', () => {
          settings[row.key] = Number(input.value);
          val.textContent = row.slider.fmt(settings[row.key]);
          saveSettings(settings);
        });
        wrap.appendChild(input); wrap.appendChild(val);
        body.appendChild(wrap);
        continue;
      }
      if (row.regions) {
        const names = regionNames[row.regions];
        const options = [];
        const seen = new Set();
        for (const n of [...(names || []), settings[row.key]]) {
          if (n && !seen.has(n)) { seen.add(n); options.push([n, n]); }
        }
        const wrap = rowShell(row.label,
          names && names.length === 0 ? 'No servers available yet. Please log in first, then reopen this page.' : undefined);
        wrap.appendChild(selectControl(row, options.length ? options : [[settings[row.key], settings[row.key]]]));
        body.appendChild(wrap);
        continue;
      }
      // Plain select or bitrate mode select.
      const wrap = rowShell(row.label);
      wrap.appendChild(selectControl(row, row.options || [['auto', 'Auto'], ['custom', 'Custom']]));
      body.appendChild(wrap);
      if (row.pair && settings[row.key] === 'custom') {
        const vwrap = rowShell('Bitrate');
        const input = el('input');
        input.type = 'range'; input.min = 1; input.max = 50; input.step = 1;
        input.value = settings[row.pair];
        const val = el('span', 'slider-val', settings[row.pair] + ' Mbps');
        input.addEventListener('input', () => {
          settings[row.pair] = Number(input.value);
          val.textContent = settings[row.pair] + ' Mbps';
          saveSettings(settings);
        });
        vwrap.appendChild(input); vwrap.appendChild(val);
        body.appendChild(vwrap);
      }
    }
  }
  // Others (the app's final group): About, Feedback, Logout.
  body.appendChild(el('div', 'settings-group', 'Others'));
  const about = rowShell('About', 'About XStreaming\nv6.3.29');
  about.classList.add('link');
  about.appendChild(el('span', 'chev', '›'));
  about.addEventListener('click', () => showView('about'));
  body.appendChild(about);
  const feedback = rowShell('Feedback', 'Community and support the author');
  feedback.classList.add('link');
  feedback.appendChild(el('span', 'chev', '›'));
  feedback.addEventListener('click', () => showView('feedback'));
  body.appendChild(feedback);
  if (signedIn || profile) {
    // One-tap sign-in link for another device (keeper handoff):
    // minting needs a live session, so the row exists only signed in,
    // exactly like Logout below.
    const linkRow = rowShell('Sign-in link for another device');
    const getBtn = el('button', 'ghost', 'Get link');
    getBtn.id = 'btnHandoff';
    getBtn.addEventListener('click', doHandoff);
    linkRow.appendChild(getBtn);
    body.appendChild(linkRow);
    if (handoffLink || handoffError) {
      const panel = el('div', 'handoff-panel');
      panel.id = 'handoffPanel';
      if (handoffLink) {
        const input = el('input');
        input.id = 'handoffLinkText';
        input.type = 'text';
        input.readOnly = true;
        input.value = handoffLink;
        const copyBtn = el('button', 'ghost', 'Copy');
        copyBtn.id = 'btnCopyHandoff';
        copyBtn.addEventListener('click', async () => {
          try { await navigator.clipboard.writeText(handoffLink); }
          catch (e) {
            input.select();
            try { document.execCommand('copy'); } catch (e2) {}
          }
          copyBtn.textContent = 'Copied';
          setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1500);
        });
        panel.appendChild(input);
        panel.appendChild(copyBtn);
      }
      if (handoffError) panel.appendChild(el('p', 'signin-error', handoffError));
      body.appendChild(panel);
    }
  }
  if (signedIn || profile) {
    const out = rowShell('Logout', profile ? 'Current user: ' + (profile.displayName || profile.gamertag || '') : 'Logout');
    out.classList.add('link');
    out.appendChild(el('span', 'chev', '›'));
    out.addEventListener('click', doLogout);
    body.appendChild(out);
  }
}
let handoffLink = null;
let handoffError = null;
async function doHandoff() {
  const btn = $('#btnHandoff');
  if (btn) btn.disabled = true;
  handoffError = null;
  try {
    const res = await keeper('handoff', {});
    if (!res || !res.url) throw new Error('no_url');
    handoffLink = res.url;
  } catch (e) {
    handoffLink = null;
    handoffError = 'Could not create a sign-in link. Please try again.';
  }
  renderSettings();
}
async function doLogout() {
  try { await keeper('logout', {}); } catch (e) {}
  handoffLink = null; handoffError = null;
  signedIn = false; xuid = null; profile = null; consoles = null;
  regionNames = { cloud: null, home: null };
  clearSnapshot();
  clearCatalog();
  planResult = { kind: 'unknown' };
  renderAll();
  showView('consoles');
}

/* ------------------------------------------------------------------ */
/* Picture settings (display_options) — the app's Display editor:      */
/* preview posts refreshVideo live; commit persists. Used by the       */
/* Settings page and the in-stream Display modal.                      */
/* ------------------------------------------------------------------ */
const DISPLAY_FIELDS = [
  { key: 'sharpness', label: 'Sharpness', min: 0, max: 10 },
  { key: 'saturation', label: 'Saturation', min: 50, max: 150 },
  { key: 'contrast', label: 'Contrast', min: 50, max: 150 },
  { key: 'brightness', label: 'Brightness', min: 50, max: 150 },
];
const DISPLAY_DEFAULTS = { sharpness: 5, saturation: 100, contrast: 100, brightness: 100 };
function clampDisplay(options) {
  const out = { ...DISPLAY_DEFAULTS, ...(options || {}) };
  for (const f of DISPLAY_FIELDS) {
    const v = out[f.key];
    out[f.key] = typeof v === 'number' && !Number.isNaN(v)
      ? Math.min(f.max, Math.max(f.min, v)) : DISPLAY_DEFAULTS[f.key];
  }
  return out;
}
function buildDisplayEditor(container, initial, handlers) {
  container.innerHTML = '';
  let current = clampDisplay(initial);
  const inputs = {};
  for (const f of DISPLAY_FIELDS) {
    const block = el('div', 'display-block');
    block.appendChild(el('div', 'label', f.label));
    const ctl = el('div', 'ctl');
    const minus = el('button', 'step-btn', '−');
    const plus = el('button', 'step-btn', '+');
    const input = el('input');
    input.type = 'range'; input.min = f.min; input.max = f.max; input.step = 1;
    input.value = current[f.key];
    const val = el('span', 'val', String(current[f.key]));
    inputs[f.key] = { input, val };
    const setVal = (v, commit) => {
      const next = Math.min(f.max, Math.max(f.min, v));
      current = { ...current, [f.key]: next };
      input.value = next; val.textContent = String(next);
      if (commit) handlers.onCommit({ ...current });
      else handlers.onPreview({ ...current });
    };
    input.addEventListener('input', () => setVal(Number(input.value), false));
    input.addEventListener('change', () => setVal(Number(input.value), true));
    minus.addEventListener('click', () => setVal(current[f.key] - 1, true));
    plus.addEventListener('click', () => setVal(current[f.key] + 1, true));
    ctl.appendChild(minus); ctl.appendChild(input); ctl.appendChild(val); ctl.appendChild(plus);
    block.appendChild(ctl);
    container.appendChild(block);
  }
  return {
    get: () => ({ ...current }),
    set: (options) => {
      current = clampDisplay(options);
      for (const f of DISPLAY_FIELDS) {
        inputs[f.key].input.value = current[f.key];
        inputs[f.key].val.textContent = String(current[f.key]);
      }
    },
  };
}
function renderPicturePage() {
  const body = $('#pictureBody');
  body.innerHTML = '';
  let local = clampDisplay(settings.display_options);
  const editorHost = el('div');
  body.appendChild(editorHost);
  const status = el('div', 'hint', '');
  const editor = buildDisplayEditor(editorHost, local, {
    onPreview: (o) => { local = o; },
    onCommit: (o) => { local = o; },
  });
  const actions = el('div', 'page-actions');
  const save = el('button', 'primary', 'Save');
  save.addEventListener('click', () => {
    settings.display_options = editor.get();
    saveSettings(settings);
    status.textContent = 'Saved';
  });
  const reset = el('button', 'ghost', 'Reset');
  reset.addEventListener('click', () => {
    settings.display_options = { ...DISPLAY_DEFAULTS };
    saveSettings(settings);
    editor.set(DISPLAY_DEFAULTS);
    status.textContent = 'Saved';
  });
  const back = el('button', 'ghost', 'Back');
  back.addEventListener('click', () => showView('settings'));
  actions.appendChild(save); actions.appendChild(reset); actions.appendChild(back);
  body.appendChild(actions);
  body.appendChild(status);
}

/* ------------------------------------------------------------------ */
/* Virtual gamepad layouts (the app's VirtualGamepadSettings page)     */
/* ------------------------------------------------------------------ */
let gpLayoutSelection = '';
function openGpLayouts() {
  showView('gplayouts');
  const body = $('#gpLayoutsBody');
  body.innerHTML = '';
  body.appendChild(el('p', 'hint', 'Customize buttons of virtual gamepad'));
  const layouts = loadLayouts();
  const names = Object.keys(layouts);
  if (settings.custom_virtual_gamepad && !names.includes(settings.custom_virtual_gamepad)) {
    gpLayoutSelection = '';
  } else {
    gpLayoutSelection = settings.custom_virtual_gamepad || '';
  }
  const listHost = el('div');
  body.appendChild(listHost);
  const paint = () => {
    listHost.innerHTML = '';
    const mkRow = (value, label) => {
      const row = el('button', 'radio-row' + (gpLayoutSelection === value ? ' sel' : ''));
      row.appendChild(el('span', 'dot'));
      row.appendChild(el('span', '', label));
      row.addEventListener('click', () => { gpLayoutSelection = value; paint(); });
      listHost.appendChild(row);
    };
    mkRow('', 'Default');
    for (const n of Object.keys(loadLayouts())) mkRow(n, n);
    editBtn.style.display = gpLayoutSelection !== '' ? '' : 'none';
  };
  const actions = el('div', 'page-actions');
  const save = el('button', 'primary', 'Save');
  save.addEventListener('click', () => {
    const namesNow = Object.keys(loadLayouts());
    settings.custom_virtual_gamepad =
      gpLayoutSelection === '' || namesNow.includes(gpLayoutSelection) ? gpLayoutSelection : '';
    saveSettings(settings);
    showView('settings');
  });
  const editBtn = el('button', 'ghost', 'Edit');
  editBtn.addEventListener('click', () => openGpEditor(gpLayoutSelection));
  const back = el('button', 'ghost', 'Back');
  back.addEventListener('click', () => showView('settings'));
  actions.appendChild(save); actions.appendChild(editBtn); actions.appendChild(back);
  body.appendChild(actions);
  paint();
}
$('#gpAddBtn').addEventListener('click', () => {
  const dlg = $('#gpNameDialog');
  const input = $('#gpNameInput');
  const err = $('#gpNameError');
  input.value = '';
  err.hidden = true;
  dlg.showModal();
});
$('#gpNameCancel').addEventListener('click', () => $('#gpNameDialog').close());
$('#gpNameConfirm').addEventListener('click', () => {
  const input = $('#gpNameInput');
  const err = $('#gpNameError');
  const name = input.value.trim();
  const names = Object.keys(loadLayouts());
  let msg = '';
  if (!name) msg = 'Name can not be empty';
  else if (names.some(s => s.toLowerCase() === name.toLowerCase())) msg = 'Name already exists';
  if (msg) {
    err.textContent = msg;
    err.hidden = false;
    return;
  }
  $('#gpNameDialog').close();
  openGpEditor(name);
});

/* ------------------------------------------------------------------ */
/* Virtual gamepad layout editor (the app's CustomGamepad page)        */
/* ------------------------------------------------------------------ */
const GP_SHORT_LABELS = {
  LeftTrigger: 'LT', RightTrigger: 'RT', LeftShoulder: 'LB', RightShoulder: 'RB',
  LeftThumb: 'L3', RightThumb: 'R3', Dpad: '✛', LeftStick: 'L Stick', RightStick: 'R Stick',
};
function openGpEditor(name) {
  if (!name) return;
  showView('gpeditor');
  const body = $('#gpEditorBody');
  body.innerHTML = '';
  const W = window.innerWidth, H = window.innerHeight;
  const saved = loadLayouts()[name];
  const valid = validateLayout(saved);
  let buttons = (valid.length ? valid : getDefaultButtons(W, H)).map(b => ({ ...b }));
  let selected = '';

  const wrap = el('div', 'gp-editor');
  body.appendChild(wrap);

  const warn = el('div', 'gp-warn');
  const warnCard = el('div', 'gp-warn-card');
  for (const line of [
    'The position of custom virtual buttons may have discrepancies with actual rendering. Please refer to the actual effect for accuracy',
    'Click on an element to set its size and display',
    'Drag elements to adjust their position',
    'Press Back or tap the menu button to save your layout',
  ]) {
    warnCard.appendChild(el('div', '', '• ' + line));
  }
  warn.appendChild(warnCard);
  warn.addEventListener('click', () => { warn.hidden = true; });
  wrap.appendChild(warn);

  const bar = el('div', 'gp-editor-bar');
  const menuBtn = el('button', 'primary', '☰ Save');
  bar.appendChild(menuBtn);
  wrap.appendChild(bar);

  const menu = el('div', 'gp-menu');
  menu.hidden = true;
  const addMenuItem = (label, fn) => {
    const b = el('button', '', label);
    b.addEventListener('click', () => { menu.hidden = true; fn(); });
    menu.appendChild(b);
    return b;
  };
  addMenuItem('Save', () => {
    const all = loadLayouts();
    all[name] = buttons.map(b => ({ ...b }));
    saveLayouts(all);
    openGpLayouts();
  });
  addMenuItem('Reset', () => {
    buttons = getDefaultButtons(W, H).map(b => ({ ...b }));
    selected = '';
    paint();
  });
  if (saved) {
    addMenuItem('Delete', () => {
      const all = loadLayouts();
      delete all[name];
      saveLayouts(all);
      if (settings.custom_virtual_gamepad === name) {
        settings.custom_virtual_gamepad = '';
        saveSettings(settings);
      }
      openGpLayouts();
    });
  }
  addMenuItem('Exit without saving', () => openGpLayouts());
  wrap.appendChild(menu);
  menuBtn.addEventListener('click', () => { menu.hidden = !menu.hidden; });

  const panel = el('div', 'gp-editor-panel');
  panel.hidden = true;
  wrap.appendChild(panel);

  const btnEls = new Map();
  function paint() {
    for (const [, n] of btnEls) n.remove();
    btnEls.clear();
    for (const b of buttons) {
      const node = el('button', 'ed-btn'
        + (b.name === selected ? ' sel' : '')
        + (b.show === false ? ' hidden-btn' : ''), GP_SHORT_LABELS[b.name] || b.name);
      const base = b.name === 'Dpad' ? (b.width || 100) : b.name === 'LeftStick' || b.name === 'RightStick' ? 100 : 44;
      const size = base * (b.scale || 1);
      node.style.width = size + 'px';
      node.style.height = (b.name === 'Dpad' ? (b.height || 100) * (b.scale || 1) : size) + 'px';
      node.style.left = b.x + 'px';
      node.style.top = b.y + 'px';
      let drag = null;
      node.addEventListener('pointerdown', (e) => {
        drag = { dx: e.clientX - b.x, dy: e.clientY - b.y, moved: false };
        node.setPointerCapture(e.pointerId);
        e.preventDefault();
      });
      node.addEventListener('pointermove', (e) => {
        if (!drag) return;
        const nx = Math.round(e.clientX - drag.dx);
        const ny = Math.round(e.clientY - drag.dy);
        if (Math.abs(nx - b.x) + Math.abs(ny - b.y) > 3) drag.moved = true;
        b.x = nx; b.y = ny;
        node.style.left = nx + 'px';
        node.style.top = ny + 'px';
      });
      node.addEventListener('pointerup', () => {
        if (drag && !drag.moved) selectButton(b.name);
        drag = null;
      });
      wrap.appendChild(node);
      btnEls.set(b.name, node);
    }
    paintPanel();
  }
  function selectButton(name2) {
    selected = name2;
    paint();
  }
  function paintPanel() {
    const b = buttons.find(x => x.name === selected);
    panel.hidden = !b;
    if (!b) return;
    panel.innerHTML = '';
    panel.appendChild(el('div', 'label', b.name));
    const ctl = el('div', 'ctl');
    const range = el('input');
    range.type = 'range'; range.min = 0.5; range.max = 2; range.step = 0.1;
    range.value = b.scale || 1;
    const val = el('span', 'slider-val', '×' + Number(b.scale || 1).toFixed(1));
    range.addEventListener('input', () => {
      b.scale = Number(range.value);
      val.textContent = '×' + b.scale.toFixed(1);
      paint();
    });
    ctl.appendChild(el('span', '', 'Size'));
    ctl.appendChild(range);
    ctl.appendChild(val);
    panel.appendChild(ctl);
    const ctl2 = el('div', 'ctl');
    const chk = el('input');
    chk.type = 'checkbox';
    chk.checked = b.show !== false;
    chk.addEventListener('change', () => { b.show = chk.checked; paint(); });
    ctl2.appendChild(chk);
    ctl2.appendChild(el('span', '', 'Show'));
    panel.appendChild(ctl2);
  }
  paint();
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
function signinStep1Error(text) {
  let err = $('#signinError1');
  if (!err) {
    err = el('p', 'signin-error');
    err.id = 'signinError1';
    $('#signinStep1').appendChild(err);
  }
  err.textContent = text;
  err.hidden = false;
}
$('#btnOpenMicrosoft').addEventListener('click', async () => {
  const btn = $('#btnOpenMicrosoft');
  btn.disabled = true;
  try {
    const res = await keeper('start', {});
    if (!res || !res.authUrl) {
      signinStep1Error('No login link available. Please go back and try again.');
      return;
    }
    window.open(res.authUrl, '_blank', 'noopener');
    $('#signinStep1').hidden = true;
    $('#signinStep2').hidden = false;
  } catch (e) {
    signinStep1Error('No login link available. Please go back and try again.');
  } finally {
    btn.disabled = false;
  }
});
$('#btnCancelSignin').addEventListener('click', () => $('#signinDialog').close());
$('#btnCloseSignin').addEventListener('click', () => $('#signinDialog').close());
$('#btnCompleteSignin').addEventListener('click', async () => {
  const err = $('#signinError');
  try {
    await keeper('complete', { redirectUrl: $('#pasteBox').value.trim() });
    $('#signinDialog').close();
    signedIn = true;
    const session = await keeper('session').catch(() => null);
    if (session && session.xuid) xuid = session.xuid;
    refreshAll();
  } catch (e) {
    err.textContent = 'That address did not complete sign-in (it may have expired — sign-in links live about 10 minutes). Try again from the start.';
    err.hidden = false;
  }
});

/* ------------------------------------------------------------------ */
/* Stream view — the app's Stream page over the bundled player         */
/* ------------------------------------------------------------------ */
const $frame = () => $('#playerFrame');
let streamCtx = null; // {mode, targetId, targetName, status, powerOffOnExit}
let perfCarry = { br: null, decode: null };
let batteryPct = null;
if (navigator.getBattery) {
  navigator.getBattery().then(b => {
    batteryPct = Math.round(b.level * 100);
    b.addEventListener('levelchange', () => { batteryPct = Math.round(b.level * 100); });
  }).catch(() => {});
}
let tipsShown = false;
let alertCallback = null;
let toastTimer = null;

function postToPlayer(obj) {
  const f = $frame();
  if (f && f.contentWindow) f.contentWindow.postMessage(obj, '*');
}
function showToast(text, ms) {
  const t = $('#streamToast');
  t.textContent = text;
  t.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms || 1500);
}
function showAlert(title, msg, onConfirm) {
  $('#alertTitle').textContent = title;
  $('#alertMsg').textContent = msg;
  $('#alertModal').hidden = false;
  alertCallback = onConfirm || null;
}
$('#alertOk').addEventListener('click', () => {
  $('#alertModal').hidden = true;
  const cb = alertCallback; alertCallback = null;
  if (cb) cb();
});
$('#tipsConfirm').addEventListener('click', () => { $('#tipsModal').hidden = true; });

function objectFitFor(format) {
  if (format === 'Stretch') return 'fill';
  if (format === 'Zoom') return 'cover';
  return 'contain';
}
function applyVideoFormat() {
  postToPlayer({ type: 'updateVideoSettings', data: { objectFit: objectFitFor(settings.video_format) } });
}
function applyPerfVisibility() {
  const strip = $('#perfStrip');
  strip.hidden = !settings.show_performance;
  strip.classList.toggle('vertical', settings.performance_style === false);
}

function startStream(mode, targetId, targetName) {
  if (!targetId) return;
  streamCtx = { mode, targetId, targetName, status: 'connecting', powerOffOnExit: false };
  perfCarry = { br: null, decode: null };
  showView('stream');
  $('#streamTitle').textContent = targetName || (mode === 'xcloud' ? 'Cloud game' : 'Console');
  $('#streamConnecting').hidden = false;
  $('#streamConnecting').textContent = 'Connecting…';
  $('#streamFailed').hidden = true;
  $('#quickMenuPanel').hidden = true;
  applyPerfVisibility();
  $('#perfStrip').textContent = '';
  buildVirtualPad();
  applyVpadVisibility();
  startGpLoop();
  const f = $frame();
  f.src = 'about:blank';
  setTimeout(() => { f.src = 'stream/index.html'; }, 30);
}
function exitStream() {
  if (streamCtx && streamCtx.powerOffOnExit && streamCtx.mode === 'xhome') {
    powerConsole(streamCtx.targetId, 'TurnOff').catch(() => {});
  }
  const backTo = streamCtx && streamCtx.mode === 'xcloud' ? 'xcloud' : 'consoles';
  streamCtx = null;
  stopGpLoop();
  const f = $frame();
  f.src = 'about:blank';
  $('#virtualPad').hidden = true;
  $('#quickMenuPanel').hidden = true;
  $('#displayModal').hidden = true;
  $('#textModal').hidden = true;
  $('#tipsModal').hidden = true;
  showView(backTo);
}
document.querySelector('#view-stream .back-btn').addEventListener('click', exitStream);
$('#btnStreamDisconnect').addEventListener('click', exitStream);
$('#btnQuickMenu').addEventListener('click', () => {
  const panel = $('#quickMenuPanel');
  if (!panel.hidden) { panel.hidden = true; return; }
  buildQuickMenu();
  panel.hidden = false;
});

function onConnected() {
  if (!streamCtx || streamCtx.status === 'connected') return;
  streamCtx.status = 'connected';
  $('#streamConnecting').hidden = true;
  vpadVisible = !!settings.show_virtual_gamepad;
  applyVpadVisibility();
  showToast('Connected', 1500);
  if (!tipsShown) {
    tipsShown = true;
    $('#tipsModal').hidden = false;
  }
}
function onStreamClosed() {
  if (!streamCtx) return;
  streamCtx.status = 'closed';
  showAlert('Warning', 'Streaming is closed.', () => exitStream());
}
function onPlayerReady() {
  if (!streamCtx) return;
  const osName = settings.resolution === '720P' ? 'android'
    : settings.resolution === '1080P(HQ)' ? 'tizen' : 'windows';
  postToPlayer({
    type: 'settings', data: {
      streamType: streamCtx.mode,
      targetId: streamCtx.targetId,
      deviceInfo: { appName: 'XStreaming', appVersion: '6.3.29', osName },
      resolution: settings.resolution,
      videoCodec: settings.codec || '',
      displayOptions: settings.display_options,
      preferredGameLanguage: settings.preferred_game_language,
      xcloudBitrate: settings.xcloud_bitrate_mode === 'custom' ? settings.xcloud_bitrate : null,
      xhomeBitrate: settings.xhome_bitrate_mode === 'custom' ? settings.xhome_bitrate : null,
      audioBitrate: settings.audio_bitrate_mode === 'custom' ? settings.audio_bitrate : null,
    },
  });
  postToPlayer({ type: 'setDisplayOptions', data: settings.display_options });
  applyVideoFormat();
  postToPlayer({ type: 'requestOffer', data: {} });
}
function extractCandidates(msgData) {
  let payload = msgData && msgData.data;
  if (typeof payload === 'string') {
    try { payload = JSON.parse(payload); } catch (e) { return null; }
  }
  if (Array.isArray(payload)) return payload;
  if (payload && Array.isArray(payload.candidates)) return payload.candidates;
  if (payload && typeof payload.candidate === 'string') return [payload];
  return null;
}
async function sendIce(candidates) {
  if (!streamCtx || !streamCtx.sessionId) return;
  let list = candidates.map(c => {
    const candStr = typeof c === 'string' ? c : (c && c.candidate) || '';
    return { ...(typeof c === 'object' && c ? c : {}), messageType: 'iceCandidate', candidate: candStr };
  });
  if (settings.ipv6) {
    // The app sorts IPv6 candidates first when IPv6 is enabled.
    const isV6 = (c) => /:[0-9a-f]*:/i.test(c.candidate || '');
    list = [...list.filter(isV6), ...list.filter(c => !isV6(c))];
  }
  try {
    await keeper('ice', { sessionId: streamCtx.sessionId, candidates: list });
  } catch (e) {}
}
function updatePerf(data) {
  if (data.br !== undefined && data.br !== null) perfCarry.br = data.br;
  if (data.decode !== undefined && data.decode !== null) perfCarry.decode = data.decode;
  const fmt = (v) => (v === undefined || v === null || v === '') ? '--' : String(v);
  const resLabel = settings.resolution === '1080P(HQ)'
    ? settings.resolution + ' (HQ)' : settings.resolution;
  const batt = batteryPct === null ? '🔋: --'
    : (batteryPct < 20 ? '🪫: ' : '🔋: ') + batteryPct + '%';
  const parts = [
    resLabel,
    'RTT: ' + fmt(data.rtt),
    'FPS: ' + fmt(data.fps),
    'FD: ' + fmt(data.fl),
    'PL: ' + fmt(data.pl),
    'Bitrate: ' + fmt(perfCarry.br),
    'DT: ' + fmt(perfCarry.decode),
    batt,
  ];
  const strip = $('#perfStrip');
  strip.textContent = settings.performance_style === false ? parts.join('\n') : parts.join(' | ');
}
let lastGamepadIndex = 0;
function handlePlayerMessage(data) {
  if (!data || typeof data !== 'object') return;
  switch (data.type) {
    case 'connectionstate':
      if (data.state === 'connected') onConnected();
      else if (data.state === 'closed') onStreamClosed();
      else if (data.state === 'connecting' && streamCtx) {
        $('#streamConnecting').hidden = false;
        $('#streamConnecting').textContent = 'Connecting…';
      }
      break;
    case 'remoteCandidatesResponse':
      {
        const cands = extractCandidates(data);
        if (cands && cands.length) sendIce(cands);
      }
      break;
    case 'performance':
      updatePerf(data);
      break;
    case 'streamingClosed':
      onStreamClosed();
      break;
    case 'gamepadChanged':
      if (typeof data.gamepadIndex === 'number') lastGamepadIndex = data.gamepadIndex;
      break;
    case 'sendSDPOffer fail':
    case 'sendICECandidates fail':
      showAlert('Warning', '[' + data.type.replace(' fail', '') + '] fail:'
        + (data.error ? String(data.error) : ''), () => exitStream());
      break;
    default:
      break;
  }
}
function onDeviceVibration(msg) {
  if (!settings.vibration || settings.vibration_mode !== 'Device') return;
  const weak = msg.weakMagnitude || 0;
  const strong = msg.strongMagnitude || 0;
  if (!navigator.vibrate) return;
  if (weak === 0 && strong === 0) { navigator.vibrate(0); return; }
  navigator.vibrate(Math.max(1, Math.round((msg.duration || 0) / 10)));
}
function onNativeVibration(msg) {
  if (!settings.vibration || settings.vibration_mode !== 'Native') return;
  if (!navigator.getGamepads) return;
  const pad = [...navigator.getGamepads()].find(p => p && p.vibrationActuator);
  if (!pad) return;
  const weakScale = [0, 0.5, 0.8, 1, 1.5, 2][settings.rumble_intensity] || 1;
  const strongScale = [0, 0.4, 0.9, 1, 2, 2.5][settings.rumble_intensity] || 1;
  const clamp01 = (v) => Math.min(1, Math.max(0, v));
  pad.vibrationActuator.playEffect('dual-rumble', {
    duration: msg.duration || 0,
    weakMagnitude: clamp01((msg.weakMagnitude || 0) * weakScale),
    strongMagnitude: clamp01((msg.strongMagnitude || 0) * strongScale),
  }).catch(() => {});
}
window.addEventListener('message', (e) => {
  if (e.source !== $frame().contentWindow) return;
  const msg = e.data || {};
  if (msg.type === 'readyToLoad') onPlayerReady();
  else if (msg.type === 'message') handlePlayerMessage(msg.data);
  else if (msg.type === 'deviceVibration') onDeviceVibration(msg);
  else if (msg.type === 'nativeVibration') onNativeVibration(msg);
});
$frame().addEventListener('error', () => {
  if (streamCtx) $('#streamFailed').hidden = false;
});

/* ------------------------------------------------------------------ */
/* Quick menu (the app's order; stream actions need CONNECTED)         */
/* ------------------------------------------------------------------ */
function buildQuickMenu() {
  const host = $('#quickMenuPanel');
  host.innerHTML = '';
  const connected = streamCtx && streamCtx.status === 'connected';
  const items = [];
  const add = (label, fn) => items.push([label, fn]);
  if (connected) {
    add('Toggle Stats', () => {
      settings.show_performance = !settings.show_performance;
      saveSettings(settings);
      applyPerfVisibility();
      renderSettings();
    });
    for (const [label, value] of [['Fit', ''], ['Stretch', 'Stretch'], ['Zoom', 'Zoom'],
      ['16:10', '16:10'], ['18:9', '18:9'], ['21:9', '21:9'], ['4:3', '4:3']]) {
      add('Aspect ratio: ' + label, () => {
        settings.video_format = value;
        saveSettings(settings);
        applyVideoFormat();
        renderSettings();
      });
    }
    for (const [label, value] of [['720P', '720P'], ['1080P', '1080P'], ['1080P HQ', '1080P(HQ)']]) {
      add('Resolution: ' + label + ' (next stream)', () => {
        settings.resolution = value;
        saveSettings(settings);
        renderSettings();
      });
    }
    add('Display', openDisplayModal);
    add('Toggle Virtual Gamepad', () => {
      vpadVisible = !vpadVisible;
      applyVpadVisibility();
    });
    add('Press Nexus', () => pulseButton(16, 120));
    if (streamCtx.mode === 'xhome') {
      add('Long press Nexus', () => pulseButton(16, 1000));
      add('Send text', openTextModal);
      if (settings.power_on) {
        add('Disconnect and power off', () => {
          if (streamCtx) streamCtx.powerOffOnExit = true;
          exitStream();
        });
      }
    }
  }
  add('Disconnect', () => exitStream());
  add('Cancel', () => {});
  for (const [label, fn] of items) {
    const b = el('button', 'qm-item', label);
    b.addEventListener('click', () => {
      $('#quickMenuPanel').hidden = true;
      fn();
    });
    host.appendChild(b);
  }
}
function openDisplayModal() {
  const host = $('#displayEditorHost');
  buildDisplayEditor(host, settings.display_options, {
    onPreview: (o) => postToPlayer({ type: 'refreshVideo', data: o }),
    onCommit: (o) => {
      settings.display_options = o;
      saveSettings(settings);
      postToPlayer({ type: 'refreshVideo', data: o });
    },
  });
  $('#displayModal').hidden = false;
}
$('#btnDisplayClose').addEventListener('click', () => { $('#displayModal').hidden = true; });
function openTextModal() {
  $('#textInput').value = '';
  $('#textModal').hidden = false;
}
$('#btnTextCancel').addEventListener('click', () => { $('#textModal').hidden = true; });
$('#btnSendText').addEventListener('click', async () => {
  $('#textModal').hidden = true;
  if (!streamCtx) return;
  try {
    await sendConsoleCommand(streamCtx.targetId, 'Shell', 'InjectString',
      [{ replacementString: $('#textInput').value }]);
    showToast('Sent', 1500);
  } catch (e) {
    showToast('Failed to send', 1500);
  }
});

/* ------------------------------------------------------------------ */
/* Virtual gamepad overlay + physical pad merge (16 ms loop)           */
/* ------------------------------------------------------------------ */
const BTN_INDEX = {
  A: 0, B: 1, X: 2, Y: 3, LeftShoulder: 4, RightShoulder: 5,
  LeftTrigger: 6, RightTrigger: 7, View: 8, Menu: 9,
  LeftThumb: 10, RightThumb: 11, Nexus: 16,
};
let vpadVisible = false;
let vpadButtons = new Array(18).fill(0);
let vpadAxes = [0, 0, 0, 0];
const releaseTimers = {};
let gpTimer = null;

function applyVpadVisibility() {
  const pad = $('#virtualPad');
  pad.hidden = !vpadVisible;
  pad.style.opacity = String(settings.virtual_gamepad_opacity);
}
function setVpadButton(index, value) {
  if (releaseTimers[index]) {
    clearTimeout(releaseTimers[index]);
    delete releaseTimers[index];
  }
  vpadButtons[index] = value;
}
function releaseVpadButton(index) {
  // The app zeroes a released button after a 50 ms grace period.
  if (releaseTimers[index]) clearTimeout(releaseTimers[index]);
  releaseTimers[index] = setTimeout(() => {
    vpadButtons[index] = 0;
    delete releaseTimers[index];
  }, 50);
}
function pulseButton(index, ms) {
  setVpadButton(index, 1);
  setTimeout(() => { vpadButtons[index] = 0; }, ms);
}
function bindPress(node, index) {
  node.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    node.classList.add('active');
    setVpadButton(index, 1);
  });
  const release = () => {
    node.classList.remove('active');
    releaseVpadButton(index);
  };
  node.addEventListener('pointerup', release);
  node.addEventListener('pointercancel', release);
  node.addEventListener('pointerleave', release);
  node.addEventListener('contextmenu', (e) => e.preventDefault());
}
function buildVirtualPad() {
  const pad = $('#virtualPad');
  pad.innerHTML = '';
  vpadButtons = new Array(18).fill(0);
  vpadAxes = [0, 0, 0, 0];
  const W = window.innerWidth, H = window.innerHeight;
  const names = Object.keys(loadLayouts());
  let defs = [];
  const chosen = settings.custom_virtual_gamepad;
  if (chosen && names.includes(chosen)) {
    defs = validateLayout(loadLayouts()[chosen]);
  }
  if (!defs.length) defs = getDefaultButtons(W, H);
  for (const def of defs) {
    if (def.show === false) continue;
    if (def.name === 'Dpad') {
      const d = el('div', 'pad-dpad');
      const w = (def.width || 100) * (def.scale || 1);
      const h = (def.height || 100) * (def.scale || 1);
      d.style.left = def.x + 'px'; d.style.top = def.y + 'px';
      d.style.width = w + 'px'; d.style.height = h + 'px';
      const segs = [['DU', 12, '▲', 'top:0;left:33%;width:34%;height:34%'],
        ['DL', 14, '◀', 'top:33%;left:0;width:34%;height:34%'],
        ['DR', 15, '▶', 'top:33%;right:0;width:34%;height:34%'],
        ['DD', 13, '▼', 'bottom:0;left:33%;width:34%;height:34%']];
      for (const [, idx, glyph, style] of segs) {
        const seg = el('button', 'dpad-seg', glyph);
        seg.style.cssText = style;
        bindPress(seg, idx);
        d.appendChild(seg);
      }
      pad.appendChild(d);
      continue;
    }
    if (def.name === 'LeftStick' || def.name === 'RightStick') {
      const stick = el('div', 'pad-stick');
      const size = 100 * (def.scale || 1);
      stick.style.left = def.x + 'px'; stick.style.top = def.y + 'px';
      stick.style.width = size + 'px'; stick.style.height = size + 'px';
      const nub = el('div', 'nub');
      stick.appendChild(nub);
      const axisBase = def.name === 'LeftStick' ? 0 : 2;
      let active = null;
      stick.addEventListener('pointerdown', (e) => {
        active = e.pointerId;
        stick.setPointerCapture(e.pointerId);
        moveStick(e);
      });
      const moveStick = (e) => {
        if (active !== e.pointerId) return;
        const r = stick.getBoundingClientRect();
        let dx = (e.clientX - (r.left + r.width / 2)) / (r.width / 2);
        let dy = (e.clientY - (r.top + r.height / 2)) / (r.height / 2);
        const mag = Math.hypot(dx, dy);
        if (mag > 1) { dx /= mag; dy /= mag; }
        vpadAxes[axisBase] = dx;
        vpadAxes[axisBase + 1] = dy;
        nub.style.transform = `translate(calc(-50% + ${dx * 30}%), calc(-50% + ${dy * 30}%))`;
      };
      stick.addEventListener('pointermove', moveStick);
      const endStick = (e) => {
        if (active !== e.pointerId) return;
        active = null;
        vpadAxes[axisBase] = 0; vpadAxes[axisBase + 1] = 0;
        nub.style.transform = 'translate(-50%, -50%)';
      };
      stick.addEventListener('pointerup', endStick);
      stick.addEventListener('pointercancel', endStick);
      pad.appendChild(stick);
      continue;
    }
    const index = BTN_INDEX[def.name];
    if (index === undefined) continue;
    const b = el('button', 'pad-btn', GP_SHORT_LABELS[def.name] || def.name);
    const size = 44 * (def.scale || 1);
    b.style.left = def.x + 'px'; b.style.top = def.y + 'px';
    b.style.width = size + 'px'; b.style.height = size + 'px';
    bindPress(b, index);
    pad.appendChild(b);
  }
}
function processAxes(axes) {
  // The app's pipeline: dead zone rescale, then edge compensation.
  const out = [...axes];
  const dz = settings.dead_zone || 0;
  if (dz) {
    for (let i = 0; i < out.length; i++) {
      const v = out[i];
      if (Math.abs(v) < dz) out[i] = 0;
      else out[i] = (v - Math.sign(v) * dz) / (1 - dz);
    }
  }
  const ec = settings.edge_compensation || 0;
  if (ec) {
    for (let i = 0; i < out.length; i++) {
      if (Math.abs(out[i]) > 0.8) {
        out[i] = Math.max(-1, Math.min(1, out[i] + Math.sign(out[i]) * ec / 100));
      }
    }
  }
  return out;
}
function startGpLoop() {
  stopGpLoop();
  gpTimer = setInterval(() => {
    if (!streamCtx) return;
    const buttons = [...vpadButtons];
    let axes = [...vpadAxes];
    if (navigator.getGamepads) {
      for (const p of navigator.getGamepads()) {
        if (!p) continue;
        p.buttons.forEach((b, i) => {
          if (i < buttons.length && b && b.value > (buttons[i] || 0)) buttons[i] = b.value;
        });
        if (p.axes && p.axes.length >= 4
          && p.axes.some(a => Math.abs(a) > 0.01)) {
          axes = [p.axes[0] || 0, p.axes[1] || 0, p.axes[2] || 0, p.axes[3] || 0];
        }
      }
    }
    postToPlayer({
      type: 'gamepadState',
      data: { gamepadIndex: lastGamepadIndex, axes: processAxes(axes), buttons },
    });
  }, 16);
}
function stopGpLoop() {
  if (gpTimer) { clearInterval(gpTimer); gpTimer = null; }
}

/* ------------------------------------------------------------------ */
/* Tabs, back buttons, boot                                            */
/* ------------------------------------------------------------------ */
function renderAll() {
  renderSidebarProfile();
  renderConsoles();
  renderCatalog();
  renderSettings();
  renderBanners();
}
document.querySelectorAll('#sidebar [data-view], .tabs [data-view]').forEach(b =>
  b.addEventListener('click', () => showView(b.dataset.view)));
document.querySelectorAll('[data-back]').forEach(b =>
  b.addEventListener('click', () => {
    const view = b.closest('.view') ? b.closest('.view').id.replace('view-', '') : '';
    showView(TAB_OF_VIEW[view] || 'consoles');
  }));

applyTheme();
renderSettings();
boot();
