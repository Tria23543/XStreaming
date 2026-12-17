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
/* Snapshot schema version. v2 (2026-12-17): pre-v2 snapshots may
 * carry a spliced/stale MRU order in catalogData.sections.recentIds
 * (painted ids appended behind fresh ones by the old partial-
 * catalog guard, then persisted), which kept the wrong game first
 * in Jump back in across opens. A snapshot without the current
 * version therefore has ONLY its recentIds discarded on load —
 * titles and every other section (and their counts) are kept, so
 * instant-open and counts-never-shrink are unchanged — and the
 * fresh MRU from the next catalogue refresh lands in its true
 * order. Only a save that actually carries a fresh MRU stamps
 * the current version (see saveSnapshot): stamping it on any
 * save sealed the discarded empty recentIds as trusted v2
 * before the fresh MRU ever landed (live 2026-12-17: Jump back
 * in / Continue Playing missing entirely, never repopulating). */
const SNAPSHOT_SCHEMA = 2;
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
  // Sanitise (app settingStore discipline): corrupt/legacy stored
  // values must never crash render (codec:123 killed Home).
  const strKeys = ['theme','preferred_game_language','video_format','codec',
    'force_region_ip','signaling_cloud','signaling_home','custom_virtual_gamepad',
    'xhome_bitrate_mode','xcloud_bitrate_mode','audio_bitrate_mode','vibration_mode'];
  for (const k of strKeys) if (typeof s[k] !== 'string') s[k] = DEFAULT_SETTINGS[k];
  if (s.resolution === 720) s.resolution = '720P';
  if (s.resolution === 1080) s.resolution = '1080P';
  if (s.resolution === 1081) s.resolution = '1080P(HQ)';
  if (!['720P','1080P','1080P(HQ)'].includes(s.resolution)) s.resolution = DEFAULT_SETTINGS.resolution;
  const num = (k, lo, hi) => { const v = Number(s[k]); s[k] = Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : DEFAULT_SETTINGS[k]; };
  num('xhome_bitrate',1,50); num('xcloud_bitrate',1,50); num('audio_bitrate',1,50);
  num('dead_zone',0,0.5); num('edge_compensation',0,0.5);
  num('virtual_gamepad_opacity',0,1); num('rumble_intensity',0,5);
  for (const k of ['show_performance','performance_style','vibration','show_virtual_gamepad','power_on','ipv6'])
    if (typeof s[k] !== 'boolean') s[k] = DEFAULT_SETTINGS[k];
  s.display_options = { ...DEFAULT_SETTINGS.display_options,
    ...(s.display_options && typeof s.display_options === 'object' ? s.display_options : {}) };
  for (const k of Object.keys(DEFAULT_SETTINGS.display_options)) {
    const v = Number(s.display_options[k]);
    s.display_options[k] = Number.isFinite(v) ? Math.min(150, Math.max(0, v)) : DEFAULT_SETTINGS.display_options[k];
  }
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
// The STANDARD pad's geometry (components/VirtualGamepad.tsx,
// used when no custom layout is chosen): 40x40 buttons at the
// app's anchors, converted to top-left x/y. This is NOT the
// custom-layout default above — e.g. A sits at right 70 /
// bottom 50 here, clearing the floating quick menu at
// right 5 / bottom 5 by the v6.3.16 margins; the custom
// default would put A under it.
function getStandardButtons(width, height) {
  const nexusLeft = width * 0.5 - 20;
  const viewLeft = width * 0.5 - 100;
  const menuLeft = width * 0.5 + 60;
  const B = (name, x, y, extra) => ({ name, x, y, scale: 1, show: true, ...(extra || {}) });
  return [
    B('LeftTrigger', 20, 40),
    B('RightTrigger', width - 60, 40),
    B('LeftShoulder', 20, 100),
    B('RightShoulder', width - 60, 100),
    B('A', width - 110, height - 90),
    B('B', width - 70, height - 130),
    B('X', width - 150, height - 130),
    B('Y', width - 110, height - 170),
    B('LeftThumb', 130, height - 90),
    B('RightThumb', width - 250, height - 60),
    B('View', viewLeft, height - 50),
    B('Nexus', nexusLeft, height - 50),
    B('Menu', menuLeft, height - 50),
    B('Dpad', 30, height - 130, { width: 76, height: 80 }),
    B('LeftStick', 100, height - 210),
    B('RightStick', width - 280, height - 180),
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
    const snap = raw ? JSON.parse(raw) : null;
    if (snap && snap.schemaVersion !== SNAPSHOT_SCHEMA
      && snap.catalogData && snap.catalogData.sections) {
      // Pre-v2 snapshot: its MRU order cannot be trusted (see
      // SNAPSHOT_SCHEMA). Drop recentIds only; titles and the
      // other sections stand exactly as saved.
      snap.catalogData = { ...snap.catalogData,
        sections: { ...snap.catalogData.sections, recentIds: [] } };
    }
    return snap;
  } catch (e) { return null; }
}
function saveSnapshot(patch, opts) {
  const cur = loadSnapshot() || {};
  const next = { ...cur, ...patch, savedAt: Date.now() };
  // The schema stamp means "this snapshot's recentIds came from
  // a fresh MRU fetch", so only a catalog save carrying one may
  // stamp it. An unrelated save (profile, plan) — or a catalog
  // save whose MRU fetch failed, leaving the v2-discarded empty
  // recentIds in place — must preserve the previous version, or
  // the empty MRU is sealed as trusted v2 and the discard (and
  // the refetch it exists to force) never runs again.
  if (patch.catalogData && !(opts && opts.stampSchema === false)) {
    next.schemaVersion = SNAPSHOT_SCHEMA;
  } else if (cur.schemaVersion === undefined) {
    delete next.schemaVersion;
  } else {
    next.schemaVersion = cur.schemaVersion;
  }
  if (xuid) next.ownerXuid = xuid;
  try { localStorage.setItem(SNAPSHOT_KEY, JSON.stringify(next)); } catch (e) {}
  return next;
}
function clearSnapshot() {
  localStorage.removeItem(SNAPSHOT_KEY);
}
/* Multi-account: a snapshot saved by a different account than the
 * one now signed in must not stand (profile/consoles/catalogue of
 * the previous account). Snapshots from before owner-stamping
 * carry no ownerXuid and are left to the normal refresh. */
function dropSnapshotIfOtherAccount(newXuid) {
  const snap = loadSnapshot();
  if (snap && snap.ownerXuid && newXuid && snap.ownerXuid !== newXuid) {
    clearSnapshot();
    profile = null; consoles = null;
    clearCatalog();
  }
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
  const text = await res.text().catch(() => '');
  let data = null;
  if (text) { try { data = JSON.parse(text); } catch (e) { data = null; } }
  if (res.ok && !text) {
    // Empty 2xx is the signalling service's normal answer shape:
    // POST /sdp, POST /ice and keepalive return no body, and GET
    // /sdp /ice polls answer empty until exchangeResponse exists
    // (the app's axios reads that as '' and keeps polling). The
    // old res.json() guard turned every one into
    // unparseable_response — live 2026-12-17, Retro stream died
    // at [sendSDPOffer] right after connect succeeded.
    return {};
  }
  if (res.ok && data === null) {
    // Truncated/non-JSON 2xx must not read as empty success
    // (catalogue chunk {} silently shrank sections).
    const err = new Error('unparseable_response'); err.code = 'unparseable_response';
    err.status = res.status;
    err.diag = { stage: 'keeper_response', upstreamStatus: res.status,
      bodyBytes: text.length, bodyShape: text.trimStart().startsWith('<') ? 'html' : 'text' };
    throw err;
  }
  if (!res.ok) {
    const err = new Error((data && data.error) || ('HTTP ' + res.status));
    err.code = (data && data.error) || res.status;
    // Codes-only keeper diagnostics (stage/status/cache facts,
    // never tokens) ride along so a stream failure alert can show
    // WHY, not just the bare code (connect_failed, 2026-12-17).
    err.status = res.status;
    if (data && data.diag && typeof data.diag === 'object') err.diag = data.diag;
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
  home: 'home',
  consoles: 'consoles', friends: 'consoles', achievements: 'consoles', achievement: 'consoles',
  xcloud: 'xcloud', title: 'xcloud',
  settings: 'settings', picture: 'settings', gplayouts: 'settings', gpeditor: 'settings',
  about: 'settings', feedback: 'settings', stream: null,
};
let currentView = 'home';
let lastConsolesRefresh = 0;
let titleReturnView = 'xcloud'; // tab a title detail returns to (Home or Xcloud)
function showView(name) {
  // Leaving the stream view any other way (a tab tap, say) must still stop
  // the session, like the app's beforeRemove handler on the Stream screen.
  if (name !== 'stream' && streamCtx) exitStream();
  document.querySelectorAll('.view').forEach(v => v.classList.remove('visible'));
  const view = $('#view-' + name);
  if (view) view.classList.add('visible');
  const tab = name === 'title' ? titleReturnView : TAB_OF_VIEW[name];
  document.querySelectorAll('#sidebar [data-view], .tabs [data-view]').forEach(b =>
    b.classList.toggle('active', tab !== null && tab !== undefined && b.dataset.view === tab));
  currentView = name;
  if (name !== 'friends') stopFriendsPoll();
  // Settings re-renders on open so sign-in state (Logout row),
  // region names and the current profile are always fresh.
  if (name === 'settings') renderSettings();
  // Home re-renders on open so its pills/quick cards always carry
  // the current settings (quality, region, codec) and plan state.
  if (name === 'home') renderHome();
  // The banner slots live on Xcloud/Settings: repaint them on
  // entry, and if the plan is still unknown (boot check failed)
  // re-check now instead of leaving the banner missing.
  if (name === 'xcloud' || name === 'settings' || name === 'home') {
    renderBanners();
    if (signedIn && planResult.kind === 'unknown') refreshPlan();
  }
  // Jump back in / Continue Playing read the MRU section: if it
  // is empty while a catalogue is painted (the boot MRU fetch
  // failed or emptied — live 2026-12-17, missing entirely after
  // the snapshot-v2 discard), entering Home/Xcloud refetches
  // just the MRU, exactly like the unknown-plan recheck above.
  // refreshRecent itself no-ops while a series is in flight.
  if ((name === 'xcloud' || name === 'home') && signedIn
    && catalogLoaded && !sectionLists.recent.length) {
    refreshRecent();
  }
  if (name === 'consoles' && signedIn && Date.now() - lastConsolesRefresh > 60000) {
    lastConsolesRefresh = Date.now();
    refreshProfileAndConsoles();
  }
  window.scrollTo(0, 0);
}

/* ------------------------------------------------------------------ */
/* Session + boot                                                      */
/* ------------------------------------------------------------------ */
let signedIn = false;
// False until the boot session check concludes. Before that the
// sign-in state is UNKNOWN, not signed out: views must show their
// loading state (or the snapshot), never the signed-out box — the
// app's pre-token state. A keeper-unreachable boot leaves this
// false and the snapshot standing.
let sessionChecked = false;
let bootFailed = false;
let xuid = null;
let profile = null;   // {gamertag, displayName, gamerscore, pic}
let consoles = null;  // xccs result array

async function boot() {
  applyTheme();
  // Instant-open: paint the snapshot first, network second.
  const snap = loadSnapshot();
  if (snap) {
    if (snap.profile) profile = snap.profile;
    if (snap.consoles) consoles = snap.consoles;
    if (snap.catalogData && Array.isArray(snap.catalogData.titles)) {
      applyCatalogData(snap.catalogData.titles, snap.catalogData.sections || {});
    }
    if (snap.plan && (snap.plan.kind === 'active' || snap.plan.kind === 'none')) {
      planResult = snap.plan;
    }
  }
  // Every boot path paints every surface: a partial snapshot (the
  // owner's phone had profile/consoles but no catalogData, because
  // the catalog had never loaded there) must still render the
  // Xcloud loading state instead of leaving #xcloudBody blank
  // black for the whole mobile-data load. renderConsoles /
  // renderCatalog show snapshot content where it exists and their
  // spinner where it does not.
  renderHome(); renderConsoles(); renderCatalog(); renderSidebarProfile();
  showView('home');

  let session;
  try {
    session = await keeper('session');
  } catch (e) {
    // Keeper unreachable: keep the snapshot on screen (the app's
    // "not checked yet" state) and say so in the sidebar.
    $('#sidebarProfile').textContent = 'Could not check sign-in status.';
    bootFailed = true;
    renderHome(); renderConsoles(); renderCatalog();
    return;
  }
  signedIn = !!session.signedIn;
  sessionChecked = true;
  xuid = session.xuid || null;
  if (signedIn) dropSnapshotIfOtherAccount(xuid);
  if (!signedIn) {
    // Definitive sign-out: the snapshot must not stand (v6.3.27 B1).
    clearSnapshot();
    profile = null; consoles = null;
    clearCatalog();
    renderAll();
    return;
  }
  // The check concluded signed-in: repaint so snapshot surfaces
  // pick up signed-in state (FAB, sidebar) even if the refresh
  // below then fails, and the Xcloud spinner replaces any
  // pre-check state before the load starts.
  renderHome(); renderSidebarProfile(); renderConsoles(); renderCatalog();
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
    renderHome(); renderConsoles(); renderSidebarProfile();
  } catch (e) {
    if (!profile) { renderHome(); renderConsoles(); }
  }
}

/* ------------------------------------------------------------------ */
/* Plan banner — the app's parser, the keeper's emerald response       */
/* ------------------------------------------------------------------ */
let planResult = { kind: 'unknown' };
let planInFlight = null;
// Keeper said the refresh token itself is dead (reauth_required):
// only a fresh sign-in fixes it, so the banner/pill say so and a
// tap opens sign-in instead of retrying the check forever.
let planReauth = false;
async function refreshPlan() {
  if (planInFlight) {
    // A check is already running (boot, or the showView auto-
    // recheck on entering Xcloud/Settings/Home): a tap during it
    // must still visibly act. Repaint so the banner/pill show the
    // Loading state of the check that is already on its way,
    // instead of leaving "Couldn't check • Tap to retry" standing
    // while the tap is swallowed by this guard — the owner-hit
    // "tapping does nothing" (2026-12-17). The running series
    // (attempt + backoff retries) is the fresh check; no duplicate
    // series is started.
    renderBanners();
    return planInFlight;
  }
  planInFlight = (async () => {
    // One failed plan check must not hide the banner for the whole
    // session (owner-hit live 2026-12-17: banner gone after the
    // Home deploy — the boot check races the catalogue/profile
    // calls on shared hosting and a single 502 left planResult
    // 'unknown', which renders nothing, with no retry anywhere).
    // Retry with backoff; showView also re-checks while unknown.
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const raw = await keeper('plan');
        planReauth = false;
        const parsed = parseSubscriptionPlan(raw, new Date());
        if (parsed.kind !== 'unknown') {
          planResult = parsed;
          saveSnapshot({ plan: { kind: parsed.kind, planName: parsed.planName || null,
            endLabel: parsed.endLabel || null, daysLeft: parsed.daysLeft ?? null,
            lastPlanName: parsed.lastPlanName || null } });
        } else if (planResult.kind === 'unknown') {
          planResult = parsed;
        }
        renderBanners();
        return;
      } catch (e) {
        if (e && e.code === 'reauth_required') {
          planReauth = true;
          renderBanners();
          return;
        }
        if (planResult.kind === 'unknown') renderBanners();
        else renderBanners();
        if (attempt < 3) {
          await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
        }
      }
    }
  })();
  // Paint the Loading state NOW, synchronously with the tap (or
  // the auto-recheck) that started this series — not after the
  // first attempt settles. A slow keeper/upstream otherwise left
  // "Couldn't check • Tap to retry" standing for the whole first
  // attempt, so the tap looked dead even though a check was
  // running; exhaustion likewise repaints "Couldn't check" in the
  // finally below, so a failed retry is visibly finished, not
  // silently unchanged.
  renderBanners();
  try { await planInFlight; } finally { planInFlight = null; renderBanners(); }
}
function bannerNode() {
  if (planResult.kind === 'unknown') {
    // App parity: grey banner, tap to retry (never invisible).
    // The click itself is handled by the delegated listener below,
    // not a per-node listener: renderBanners/renderHome replace
    // these nodes on every repaint, and a tap must survive that.
    if (!signedIn) return null;
    const loading = !!planInFlight;
    const box = el('button', 'plan-banner unknown' + (loading ? ' plan-loading' : ''));
    box.type = 'button';
    box.setAttribute('aria-busy', loading ? 'true' : 'false');
    box.setAttribute('aria-label', loading
      ? 'Game Pass plan, checking'
      : planReauth ? 'Game Pass plan, sign-in expired, tap to sign in again'
      : "Game Pass plan, couldn't check, tap to retry");
    box.appendChild(el('div', 'plan-title', 'Game Pass plan'));
    box.appendChild(el('div', 'plan-sub', loading ? 'Loading...'
      : planReauth ? 'Sign-in expired • Tap to sign in again'
      : "Couldn't check • Tap to retry"));
    box.dataset.planSig = 'unknown|' + (loading ? 'loading' : planReauth ? 'reauth' : 'retry');
    return box;
  }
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
  box.dataset.planSig = planResult.kind + '|' + box.textContent;
  return box;
}
function renderBanners() {
  for (const slotId of ['#bannerSlotXcloud', '#bannerSlotSettings']) {
    const slot = $(slotId);
    if (!slot) continue;
    const node = bannerNode();
    const existing = slot.firstElementChild;
    // Idempotent repaint: an unchanged banner node is left in
    // place instead of being replaced under the user's finger.
    // renderBanners runs on every view entry, every plan attempt
    // and every retry exhaustion; replacing the button mid-tap
    // (touchstart on the old node, click retargeted/lost) is one
    // way a tap on "Tap to retry" did nothing. Only a real state
    // change (retry <-> Loading <-> known plan) swaps the node.
    if (node && existing && existing.dataset.planSig === node.dataset.planSig) continue;
    slot.innerHTML = '';
    if (node) slot.appendChild(node);
  }
  // The Home plan pill reads the same planResult (banner states
  // and placement on Xcloud/Settings are unchanged).
  renderHome();
}
/* Tap-to-retry, delegated once on the document: the unknown
 * banner (both slots) and the Home plan pill are recreated by
 * innerHTML re-renders (renderBanners, renderHome on every
 * catalogue/profile/plan landing), so per-node listeners die with
 * each repaint and a node swapped between touchstart and click
 * loses the tap entirely. Delegation on the static document
 * survives every re-render; refreshPlan itself shows Loading
 * immediately and always starts a fresh series when none is in
 * flight. */
document.addEventListener('click', (event) => {
  const target = event.target && event.target.closest
    ? event.target.closest('.plan-banner.unknown, .home-plan-pill.plan-unknown')
    : null;
  if (target) { if (planReauth) openSignin(); else refreshPlan(); }
});

/* ------------------------------------------------------------------ */
/* Home view — the approved mock's first tab (2026-12-16): greeting,  */
/* status pills (plan / region / quality), Continue playing hero     */
/* from the catalogue MRU, three quick cards, Jump back in           */
/* (recently played) and Popular on cloud. Existing data only:       */
/* profile, planResult, settings, consoles and sectionLists — no     */
/* new keeper actions.                                               */
/* ------------------------------------------------------------------ */
function homeQualityLabel() {
  return { '1080P(HQ)': '1080p HQ', '1080P': '1080p', '720P': '720p' }[settings.resolution]
    || settings.resolution || '';
}
function homeCodecLabel() {
  if (!settings.codec) return 'Auto';
  if (settings.codec === 'video/H265') return 'H265';
  if (settings.codec.indexOf('video/H264') === 0) return 'H264';
  return settings.codec;
}
function homeRegionLabel() {
  const byIp = { '203.41.44.20': 'Australia', '200.221.11.101': 'Brazil',
    '194.25.0.68': 'Europe', '210.131.113.123': 'Japan',
    '168.126.63.1': 'Korea', '4.2.2.2': 'United States' };
  return byIp[settings.force_region_ip] || 'Default';
}
function homeArtUrl(item) {
  const raw = (item.Image_Poster && item.Image_Poster.URL)
    || (item.Image_Tile && item.Image_Tile.URL) || '';
  if (!raw) return '';
  return raw.indexOf('//') === 0 ? 'https:' + raw : raw;
}
function renderHome() {
  const body = $('#homeBody');
  if (!body) return;
  body.innerHTML = '';
  if (bootFailed && !profile) {
    const card = el('div', 'welcome-card');
    card.appendChild(el('h1', 'home-greeting', 'Could not check sign-in status.'));
    const retry = el('button', 'primary', 'Retry');
    retry.addEventListener('click', () => { bootFailed = false; boot(); });
    card.appendChild(retry);
    body.appendChild(card);
    return;
  }
  if (!sessionChecked && !profile) {
    const card = el('div', 'welcome-card');
    card.appendChild(el('p', 'home-sub', 'Checking login status…'));
    body.appendChild(card);
    return;
  }
  if (sessionChecked && !signedIn && !profile) {
    const card = el('div', 'welcome-card');
    card.appendChild(el('h1', 'home-greeting', 'Welcome to XStreaming'));
    card.appendChild(el('p', 'home-sub',
      'Your Xbox games, streamed to this device. Sign in with your Microsoft account to play.'));
    const btn = el('button', 'primary', 'Sign in with Microsoft');
    btn.addEventListener('click', openSignin);
    card.appendChild(btn);
    card.appendChild(el('p', 'home-fine', 'Each account stays separate — friends can sign in with their own account.'));
    body.appendChild(card);
    return;
  }
  const hour = new Date().getHours();
  const greeting = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
  const name = profile ? (profile.displayName || profile.gamertag || '') : '';
  body.appendChild(el('h1', 'home-greeting', name ? greeting + ', ' + name : greeting));
  body.appendChild(el('p', 'home-sub',
    'Pick up right where you left off — cloud or your own console.'));

  // Status pills: plan (the plan-banner state), region, quality.
  // The unknown pill is a real button: tapping it retries the
  // plan check, exactly like the unknown banner (the delegated
  // listener above handles both, so it survives renderHome's
  // innerHTML repaints). Known states stay plain spans.
  const pills = el('div', 'home-pills');
  const planUnknown = planResult.kind !== 'active' && planResult.kind !== 'none';
  const planPill = el(planUnknown ? 'button' : 'span', 'home-pill home-plan-pill');
  if (planUnknown) {
    planPill.type = 'button';
    planPill.setAttribute('aria-busy', planInFlight ? 'true' : 'false');
    planPill.setAttribute('aria-label', planInFlight
      ? 'Game Pass plan, checking'
      : planReauth ? 'Game Pass plan, sign-in expired, tap to sign in again'
      : "Game Pass plan, couldn't check, tap to retry");
    if (planInFlight) planPill.classList.add('plan-loading');
  }
  planPill.appendChild(el('i', 'home-pill-dot'));
  if (planResult.kind === 'active') {
    planPill.classList.add('plan-active');
    const short = (planResult.planName || '').replace(/^Game Pass\s*/, '');
    planPill.appendChild(document.createTextNode('Game Pass '));
    planPill.appendChild(el('b', '', short || 'Active'));
  } else if (planResult.kind === 'none') {
    planPill.classList.add('plan-none');
    planPill.appendChild(document.createTextNode('Game Pass '));
    planPill.appendChild(el('b', '', 'No active plan'));
  } else {
    // Mirror the banner's unknown state exactly: "Checking…"
    // only while a check is actually in flight; once it resolves
    // unknown (retry series exhausted) the pill must say so —
    // "Couldn't check" — and tapping it retries. It previously
    // read "Checking…" for the whole session even after the
    // banner had settled on "Couldn't check • Tap to retry"
    // (owner-hit live 2026-12-17).
    planPill.classList.add('plan-unknown');
    planPill.appendChild(document.createTextNode('Game Pass '));
    planPill.appendChild(el('b', '', planInFlight ? 'Checking…' : planReauth ? 'Sign in again' : "Couldn't check"));
  }
  pills.appendChild(planPill);
  const regionPill = el('span', 'home-pill');
  regionPill.appendChild(document.createTextNode('Region '));
  regionPill.appendChild(el('b', '', homeRegionLabel()));
  pills.appendChild(regionPill);
  const qualityPill = el('span', 'home-pill');
  qualityPill.appendChild(document.createTextNode('Quality '));
  qualityPill.appendChild(el('b', '', homeQualityLabel()));
  pills.appendChild(qualityPill);
  body.appendChild(pills);

  // Continue playing hero: MRU first, then Popular, then any
  // catalogue title, so the hero is never a dead placeholder once
  // the catalogue has loaded.
  const recent = sectionLists.recent || [];
  const popular = sectionLists.popular || [];
  const heroItem = recent[0] || popular[0]
    || (sectionLists.included || [])[0] || (sectionLists.all || [])[0] || null;
  const hero = el('div', 'home-hero');
  const art = heroItem ? homeArtUrl(heroItem) : '';
  if (art) {
    const img = el('img', 'home-hero-art');
    img.src = art; img.alt = '';
    hero.appendChild(img);
  } else {
    const deco = el('div', 'home-hero-deco');
    deco.setAttribute('aria-hidden', 'true');
    deco.appendChild(el('div', 'home-hero-sun'));
    deco.appendChild(el('div', 'home-hero-mountains'));
    deco.appendChild(el('div', 'home-hero-road'));
    hero.appendChild(deco);
  }
  const heroContent = el('div', 'home-hero-content');
  heroContent.appendChild(el('div', 'home-eyebrow',
    recent[0] ? 'Continue playing' : heroItem ? 'Popular on cloud' : 'Continue playing'));
  if (heroItem) {
    heroContent.appendChild(el('h2', 'home-hero-title', heroItem.ProductTitle || ''));
    const bits = [];
    if ((heroItem.Categories || []).length) bits.push(heroItem.Categories.join(', '));
    if (heroItem.PublisherName) bits.push(heroItem.PublisherName);
    const bitrate = settings.xcloud_bitrate_mode === 'custom'
      ? ' at ' + settings.xcloud_bitrate + ' Mbps' : ' with auto bitrate';
    const desc = (bits.length ? bits.join(' · ') + '. ' : '')
      + 'Your stream is set to ' + homeQualityLabel() + bitrate + '.';
    heroContent.appendChild(el('p', 'home-hero-desc', desc));
  } else if (!catalogLoaded && catalogFailed
      && Date.now() - catalogAttemptAt >= CATALOG_GRACE_MS) {
    heroContent.appendChild(el('h2', 'home-hero-title', 'Cloud games unavailable'));
    heroContent.appendChild(el('p', 'home-hero-desc',
      'Open Xcloud to check your account permissions or region and try again.'));
  } else if (!catalogLoaded) {
    heroContent.appendChild(el('h2', 'home-hero-title', 'Loading your games…'));
    heroContent.appendChild(el('p', 'home-hero-desc',
      'Your recently played games will appear here.'));
  } else {
    heroContent.appendChild(el('h2', 'home-hero-title', 'No games yet'));
    heroContent.appendChild(el('p', 'home-hero-desc',
      'Games you play will appear here. Browse the cloud library to start.'));
  }
  const heroActions = el('div', 'home-hero-actions');
  if (heroItem) {
    const entitled = isEntitled(heroItem);
    const play = el('button', 'primary home-hero-play', entitled ? '▶ Play now' : 'View game');
    play.addEventListener('click', () => {
      if (entitled) {
        startStream('xcloud', heroItem.titleId || heroItem.XCloudTitleId,
          heroItem.ProductTitle || 'Game');
      } else {
        openTitleDetail(heroItem);
      }
    });
    heroActions.appendChild(play);
  }
  const browse = el('button', 'ghost home-hero-browse', 'Browse cloud games');
  browse.addEventListener('click', () => showView('xcloud'));
  heroActions.appendChild(browse);
  heroContent.appendChild(heroActions);
  hero.appendChild(heroContent);
  body.appendChild(hero);

  // Quick cards (the mock's three shortcuts, real subtexts).
  const quick = el('div', 'home-quick');
  const quickCard = (view, iconPath, title, sub) => {
    const card = el('button', 'home-quick-card');
    card.dataset.homeGoto = view;
    const icon = el('span', 'home-quick-icon');
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke-width="2"'
      + ' stroke-linecap="round" stroke-linejoin="round">' + iconPath + '</svg>';
    card.appendChild(icon);
    card.appendChild(el('b', '', title));
    card.appendChild(el('span', 'home-quick-sub', sub));
    card.addEventListener('click', () => showView(view));
    return card;
  };
  quick.appendChild(quickCard('xcloud',
    '<path d="M17.5 19a4.5 4.5 0 0 0 .4-8.97A7 7 0 0 0 4.3 12 3.8 3.8 0 0 0 5 19Z"/>',
    'Cloud gaming',
    catalogLoaded ? titles.length + ' games, no downloads' : 'No downloads'));
  const firstConsole = consoles && consoles.length ? consoles[0] : null;
  quick.appendChild(quickCard('consoles',
    '<rect x="7" y="3" width="10" height="18" rx="2.5"/><circle cx="12" cy="17.5" r="1.4"/>',
    'My console',
    firstConsole
      ? (firstConsole.name || 'Xbox') + ' · ' + powerStateInfo(firstConsole.powerState).text
      : consoles ? 'No console found' : 'Remote play from home'));
  quick.appendChild(quickCard('settings',
    '<path d="M4 8h10M18 8h2M4 16h4M12 16h8"/><circle cx="16" cy="8" r="2.2"/><circle cx="10" cy="16" r="2.2"/>',
    'Stream quality',
    homeQualityLabel() + ' · ' + homeCodecLabel() + ' codec'));
  body.appendChild(quick);

  // Jump back in / Popular on cloud (the mock's two grids of four).
  const homeSection = (title, side, items) => {
    const wrap = el('div', 'home-section');
    const head = el('div', 'home-section-head');
    head.appendChild(el('h2', '', title));
    head.appendChild(el('span', 'home-section-side', side));
    wrap.appendChild(head);
    if (!catalogLoaded) {
      wrap.appendChild(el('div', 'spinner', 'Loading…'));
    } else {
      const grid = el('div', 'home-grid');
      for (const item of items.slice(0, 4)) grid.appendChild(makeTile(item));
      wrap.appendChild(grid);
    }
    return wrap;
  };
  if (!catalogLoaded || recent.length) {
    body.appendChild(homeSection('Jump back in', 'Recently played', recent));
  }
  if (catalogLoaded && popular.length) {
    body.appendChild(homeSection('Popular on cloud', 'Game Pass', popular));
  }
}

/* ------------------------------------------------------------------ */
/* Consoles view                                  */
/* ------------------------------------------------------------------ */
const NO_CONSOLES_TEXT = 'No consoles found on your account. If you do have an Xbox console then make sure that remote playing is enabled and that the console is visible in the official Xbox App.';
function signedOutBox(text, buttonLabel) {
  const box = el('div', 'state-box signed-out-box');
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
  if (sessionChecked && !signedIn && !profile) {
    // The app's signed-out Home: the NoConsoles text + Login.
    // Only once the session check has CONCLUDED signed-out —
    // before that (or with a snapshot standing) this surface
    // shows the snapshot or its loading state, never a Login
    // box flashed at a signed-in user on a slow connection.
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
    // Decorative console visual from the approved mock; the
    // card's text, state and button below are unchanged.
    const visual = el('div', 'console-visual');
    visual.setAttribute('aria-hidden', 'true');
    visual.appendChild(el('div', 'tower'));
    card.appendChild(visual);
    const cardBody = el('div', 'console-body');
    cardBody.appendChild(el('h3', '', c.name || 'Xbox'));
    cardBody.appendChild(el('div', 'ctype', c.consoleType || ''));
    const ps = powerStateInfo(c.powerState);
    cardBody.appendChild(el('div', 'pstate ' + ps.cls, ps.text));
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
    cardBody.appendChild(row);
    card.appendChild(cardBody);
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
let catalogComplete = false;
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
function emptyCatalogSectionsIds() {
  return { popular: [], leaving: [], mkb: [], touch: [], newIds: [], recentIds: [] };
}
function applyCatalogData(allTitles, sectionsIds, complete) {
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
  if (complete !== undefined) catalogComplete = !!complete;
  catalogFailed = false;
  if (catalogGraceTimer) { clearTimeout(catalogGraceTimer); catalogGraceTimer = null; }
  renderCatalog();
  renderHome();
}
function clearCatalog() {
  titles = []; titleMap = {}; sectionLists = emptySectionLists();
  catalogSectionsIds = emptyCatalogSectionsIds();
  genreSections = []; catalogLoaded = false;
  if (catalogGraceTimer) { clearTimeout(catalogGraceTimer); catalogGraceTimer = null; }
  renderHome();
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
  const list = Array.isArray(res) ? res : (res && res.results);
  if (!Array.isArray(list) || !list.length) throw new Error('sigl empty');
  return list.map(item => item && item.id).filter(Boolean);
}

/* The MRU list (the app's getRecentTitles: /v2/titles/mru?mr=25,
 * ids from details.productId) is the ONLY source of Jump back
 * in / Continue Playing (sections.recentIds). It used to be a
 * single silent aux fetch: one failed or empty response at boot
 * (racing the plan/profile calls and the keeper's token mint on
 * shared hosting) left the section missing for the whole
 * session — masked while the snapshot painted a stale MRU, then
 * exposed live 2026-12-17 when snapshot v2 discarded that stale
 * order. So, like the plan check and the hydration chunks, the
 * MRU fetch retries with backoff; an empty result is a failure,
 * never an authoritative wipe (siglIds already treats empty
 * that way); each attempt is time-boxed so a hung keeper call
 * cannot latch the series (and the catalogue refresh awaiting
 * it) forever; a landed MRU applies immediately over whatever
 * titles are painted instead of waiting for hydration and the
 * other galleries; and entering Home/Xcloud with an empty
 * recent section refetches it (showView / refreshRecent). */
let lastCloudHost = null; // streaming-region host of the last catalogue refresh
let mruInFlight = null;   // the running MRU retry series, if any
async function fetchRecentIds(host) {
  const res = await Promise.race([
    gssv('cloud', host, '/v2/titles/mru?mr=25', 'GET'),
    new Promise((_, reject) => setTimeout(
      () => reject(new Error('mru timeout')), 15000)),
  ]);
  if (!res || !Array.isArray(res.results)) throw new Error('mru shape');
  const ids = res.results
    .map(item => item && item.details && item.details.productId)
    .filter(Boolean);
  if (!ids.length) throw new Error('mru empty');
  return ids;
}
function recentIdsWithRetry(host) {
  if (mruInFlight) return mruInFlight;
  mruInFlight = (async () => {
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try { return await fetchRecentIds(host); } catch (e) {
        lastError = e;
        if (attempt < 2) {
          await new Promise(r => setTimeout(r, 900 * (attempt + 1)));
        }
      }
    }
    throw lastError;
  })();
  const clear = () => { mruInFlight = null; };
  mruInFlight.then(clear, clear);
  return mruInFlight;
}
/* Land a fresh MRU over the titles already painted (snapshot or
 * fresh catalogue): Jump back in / Continue Playing return as
 * soon as the MRU source answers, without waiting for the rest
 * of a catalogue refresh, and the fresh order persists into the
 * snapshot (titles and other sections kept exactly as saved)
 * so the next open paints it instantly. */
function applyRecentIds(ids) {
  catalogSectionsIds = { ...catalogSectionsIds, recentIds: ids.slice() };
  sectionLists = { ...sectionLists, recent: ids.map(id =>
    titleMap[id] || titleMap[String(id).toUpperCase()]
      || titleMap[String(id).toLowerCase()]).filter(Boolean) };
  renderCatalog();
  renderHome();
  const saved = loadSnapshot();
  if (saved && saved.catalogData && Array.isArray(saved.catalogData.titles)
    && saved.catalogData.titles.length
    && (!saved.ownerXuid || !xuid || saved.ownerXuid === xuid)) {
    saveSnapshot({ catalogData: { titles: saved.catalogData.titles,
      sections: { ...(saved.catalogData.sections || {}),
        recentIds: ids.slice() } } });
  }
}
/* MRU-only refetch for an empty recent section (showView,
 * visibilitychange): cheap, and the recovery path when the
 * boot series exhausted against a dead MRU source. With no
 * known streaming host yet, a full catalogue refresh is the
 * only way to learn one. */
async function refreshRecent() {
  if (!signedIn || mruInFlight || !catalogLoaded
    || sectionLists.recent.length) return;
  if (!lastCloudHost) { refreshCatalog(); return; }
  const owner = xuid;
  try {
    const ids = await recentIdsWithRetry(lastCloudHost);
    if (!signedIn || xuid !== owner) return;
    applyRecentIds(ids);
  } catch (e) { /* still empty; the next Home/Xcloud entry retries */ }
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

let catalogGen = 0;
let catalogInFlight = null;
async function refreshCatalog() {
  if (catalogInFlight) return catalogInFlight;
  const gen = ++catalogGen;
  catalogInFlight = refreshCatalogInner(gen).finally(() => {
    if (catalogGen === gen) catalogInFlight = null;
  });
  return catalogInFlight;
}
async function refreshCatalogInner(gen) {
  if (!signedIn) { renderCatalog(); return; }
  catalogAttemptAt = Date.now();
  if (catalogGraceTimer) { clearTimeout(catalogGraceTimer); catalogGraceTimer = null; }
  // Paint the loading state at attempt start (the app's spinner):
  // a load that only renders on success/failure leaves the tab
  // blank for its whole duration. Snapshot sections already on
  // screen stay painted during the refresh, like the app — the
  // spinner is only for when nothing is painted yet.
  if (!catalogLoaded) renderCatalog();
  // Snapshot-quality guard: capture the catalog already painted
  // (usually the instant-open snapshot) before the refresh can
  // replace it. A refresh that turns out PARTIAL — a hydration
  // chunk failed twice, or a curated list fell back to the
  // previous section — must not shrink what is on screen or
  // downgrade the persisted snapshot: the owner's phone painted
  // Jump back in (6) / Most popular (6) from a snapshot saved by
  // an earlier partial load, then jumped to (13) when the full
  // refresh landed. The app only guards the EMPTY case
  // (catalogCache refuses an empty titles array; Cloud treats an
  // empty fetch as failure), so a partial catalog replacing and
  // persisting over a fuller one is inherited behaviour this
  // guard deliberately strengthens. When no fuller snapshot
  // exists, a partial catalog still paints and persists, exactly
  // as the app does.
  const paintedTitles = catalogLoaded ? titles.slice() : [];
  const paintedSections = catalogLoaded
    ? { popular: catalogSectionsIds.popular.slice(),
        leaving: catalogSectionsIds.leaving.slice(),
        mkb: catalogSectionsIds.mkb.slice(),
        touch: catalogSectionsIds.touch.slice(),
        newIds: catalogSectionsIds.newIds.slice(),
        recentIds: catalogSectionsIds.recentIds.slice() }
    : emptyCatalogSectionsIds();
  const paintedSectionCounts = {
    popular: sectionLists.popular.length,
    leaving: sectionLists.leaving.length,
    mkb: sectionLists.mkb.length,
    touch: sectionLists.touch.length,
    newIds: sectionLists.new.length,
    recentIds: sectionLists.recent.length,
  };
  let hydrationPartial = false;
  // Fresh titles win where they overlap; painted titles the
  // partial refresh never reached stay, so no count can shrink.
  const unionWithPainted = (fresh) => {
    if (!paintedTitles.length) return fresh;
    const byId = {};
    for (const item of paintedTitles) byId[item.productId] = item;
    for (const item of fresh) byId[item.productId] = item;
    const union = Object.values(byId);
    union.sort((a, b) => (a.ProductTitle || '').localeCompare(b.ProductTitle || ''));
    return union;
  };
  // Keep the fuller section: where the candidate section would
  // render fewer titles than the painted one, retain the painted
  // ids behind the fresh order. Only sections whose data is
  // known-partial (hydration dropped titles, or that gallery
  // fell back) are held this way — a fresh gallery's legitimate
  // shrink still lands.
  const keepFullerSections = (candidate, candidateTitles, aux) => {
    const present = new Set(candidateTitles.map(t => String(t.productId).toLowerCase()));
    const rendered = (ids) => (ids || [])
      .filter(id => present.has(String(id).toLowerCase())).length;
    const auxIndex = { popular: 0, leaving: 1, mkb: 2, touch: 3, newIds: 4, recentIds: 5 };
    const out = { ...candidate };
    for (const key of Object.keys(auxIndex)) {
      const knownPartial = hydrationPartial || aux[auxIndex[key]] === null;
      if (!knownPartial) continue;
      // MRU order is recency, and a fresh MRU list from aux is
      // authoritative: it wins exactly as returned whenever it
      // arrived (non-null), even when it renders fewer titles
      // than the painted section — a shorter fresh MRU is the
      // server's current recency, not a partial-catalog shrink.
      // Keeping the painted MRU whole in that case (the old
      // rule) froze the stale order (Forza first, Retro Classics
      // demoted) across every refresh; splicing painted ids
      // behind fresh is likewise wrong, as that spliced list is
      // what persisted into the snapshot. Counts-never-shrink
      // still guards every other section, and the painted titles
      // themselves stay via unionWithPainted. Only when the MRU
      // fetch itself failed (aux[5] null, candidate already the
      // painted list) does the painted order stand.
      if (key === 'recentIds' && aux[5] !== null) continue;
      if (rendered(out[key]) >= paintedSectionCounts[key]) continue;
      const seen = new Set((out[key] || []).map(id => String(id).toLowerCase()));
      out[key] = [...(out[key] || []),
        ...paintedSections[key].filter(id => !seen.has(String(id).toLowerCase()))];
    }
    return out;
  };
  try {
    const regions = await fetchRegions('cloud');
    const region = pickRegion(regions, settings.signaling_cloud);
    if (!region || !region.baseUri) throw new Error('No streaming region available');
    const host = region.baseUri.replace(/^https?:\/\//, '').replace(/\/$/, '');
    lastCloudHost = host;

    const titlesRes = await gssv('cloud', host, '/v2/titles', 'GET');
    const results = titlesRes && titlesRes.results;
    if (!Array.isArray(results)) throw new Error('Failed to load games. Please check your connection and try again.');

    // Curated galleries in parallel; each fails independently.
    const auxOrNull = (p) => p.catch(() => null);
    const idList = (list) => (list || []).map(item => item && item.id).filter(Boolean);
    // The MRU series retries (see fetchRecentIds) and lands the
    // moment it succeeds — over the snapshot titles already
    // painted — instead of waiting for hydration and every
    // gallery; freshRecentIds then protects that landed order
    // from the intermediate painted-sections paint below.
    let freshRecentIds = null;
    const mruPromise = recentIdsWithRetry(host);
    mruPromise.then(ids => {
      if (gen !== catalogGen || !signedIn) return;
      freshRecentIds = ids;
      if (catalogLoaded) applyRecentIds(ids);
    }, () => {});
    const auxPromise = Promise.all([
      auxOrNull(siglIds(SIGL_POPULAR)),
      auxOrNull(siglIds(SIGL_LEAVING)),
      auxOrNull(siglIds(SIGL_MKB)),
      auxOrNull(siglIds(SIGL_TOUCH)),
      auxOrNull(siglIds(SIGL_NEW)),
      auxOrNull(mruPromise),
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
    const coldLoad = !catalogLoaded;
    const merged = {};
    // The app's hydration shape (getGamePassProducts): chunks of
    // 200 in parallel batches of 4, each chunk RETRIED once, a
    // chunk that fails twice skipped. The web port originally ran
    // chunks sequentially with no retry, so one dropped mobile-
    // data request silently removed 200 titles and every section
    // intersecting them shrank (owner's phone: Jump back in 6 /
    // Most popular 6 where a wired check showed 13 / 23).
    const fetchChunk = async (chunk) => {
      let lastError = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          return await xbox('catalog.gamepass.com',
            '/v3/products?market=US&language=en-US&hydration=RemoteLowJade0',
            'POST', { Products: chunk },
            { Accept: 'application/json', 'ms-cv': '0',
              'calling-app-name': 'Xbox Cloud Gaming Web',
              'calling-app-version': '24.17.63' });
        } catch (e) { lastError = e; }
      }
      throw lastError;
    };
    const hydrate = async (ids, reportProgress) => {
      const chunks = [];
      for (let i = 0; i < ids.length; i += 200) chunks.push(ids.slice(i, i + 200));
      for (let b = 0; b < chunks.length; b += 4) {
        const batch = chunks.slice(b, b + 4);
        const results = await Promise.all(batch.map(chunk =>
          fetchChunk(chunk).catch(() => null)));
        for (const res of results) {
          if (!res) {
            // Chunk failed twice, skipped (app) — but the catalog
            // is now KNOWN partial, which the snapshot-quality
            // guard above acts on.
            hydrationPartial = true;
            continue;
          }
          if (!res.Products || typeof res.Products !== 'object') {
            hydrationPartial = true;
            continue;
          }
          const products = res.Products;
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
        }
        // Progressive fill on a cold load (the app's onProgress):
        // paint what has hydrated so far instead of holding the
        // whole library behind the last chunk. A snapshot catalog
        // already on screen stays untouched until the fresh one
        // is complete.
        if (reportProgress && coldLoad && Object.keys(merged).length) {
          applyCatalogData(Object.values(merged), catalogSectionsIds, false);
        }
      }
    };
    await hydrate(queue, true);
    // Official-titles supplement: hydrate ids the v2 list lacks.
    const official = await officialPromise;
    const extra = official.filter(id => !merged[id] && !v2Map[id]);
    if (extra.length) await hydrate(extra);
    const all = Object.values(merged);
    all.sort((a, b) => (a.ProductTitle || '').localeCompare(b.ProductTitle || ''));
    if (!all.length) throw new Error('Failed to load games. Please check your connection and try again.');

    // The titles land as soon as they are hydrated, with the
    // previous sections still in place (the app): one slow
    // curated list must not hold the whole tab hostage. A partial
    // hydration lands merged over the painted catalog instead, so
    // counts never shrink while the curated lists are in flight.
    applyCatalogData(hydrationPartial ? unionWithPainted(all) : all,
      freshRecentIds
        ? { ...paintedSections, recentIds: freshRecentIds }
        : paintedSections, false);
    const aux = await auxPromise;
    const auxPartial = aux.some(list => list === null);
    const partial = hydrationPartial || auxPartial;
    const prev = paintedSections;
    let sections = {
      popular: aux[0] !== null ? aux[0] : prev.popular,
      leaving: aux[1] !== null ? aux[1] : prev.leaving,
      mkb: aux[2] !== null ? aux[2] : prev.mkb,
      touch: aux[3] !== null ? aux[3] : prev.touch,
      newIds: aux[4] !== null ? aux[4] : prev.newIds,
      recentIds: aux[5] !== null ? aux[5] : prev.recentIds,
    };
    // Painted candidate: partial hydration merges over the
    // painted titles (fresh wins on overlap); a complete
    // hydration is authoritative even if a gallery fell back.
    const candidate = hydrationPartial ? unionWithPainted(all) : all;
    if (partial) sections = keepFullerSections(sections, candidate, aux);
    if (gen !== catalogGen) return;
    applyCatalogData(candidate, sections, true);
    // Persist: a complete catalog always replaces the snapshot.
    // A known-partial one replaces it only when the saved
    // snapshot is not fuller — fuller by title count, or holding
    // titles this refresh never reached at equal/greater size.
    // With no fuller snapshot the partial persists, as in the
    // app, so the next open still paints instantly.
    const saved = loadSnapshot();
    const savedTitles = saved && saved.catalogData
      && Array.isArray(saved.catalogData.titles)
      ? saved.catalogData.titles.filter(t => t && typeof t.productId === 'string')
      : [];
    const freshIds = new Set(all.map(t => t.productId));
    const savedIsFuller = savedTitles.length > all.length
      || (savedTitles.length >= all.length
        && savedTitles.some(t => !freshIds.has(t.productId)));
    if (!partial || !savedIsFuller) {
      // Stamp schema v2 only when this save's recentIds are a
      // fresh MRU (or a non-empty painted order standing because
      // the fetch failed): a failed MRU over the v2-discarded
      // empty list must stay un-stamped so the next open still
      // discards/refetches instead of trusting the empty list.
      saveSnapshot({ catalogData: { titles: candidate.map(projectTitle), sections } },
        { stampSchema: aux[5] !== null || sections.recentIds.length > 0 });
    } else if (aux[5] !== null && saved && saved.catalogData) {
      // The fuller snapshot stands (titles/sections not
      // downgraded by a partial refresh), but a fresh MRU is
      // authoritative and must still persist into it: a pre-v2
      // snapshot had its stale recentIds discarded on load, so
      // without this the next open would paint an empty Jump
      // back in until the refresh lands, every time a refresh
      // is partial. Only recentIds is updated; every other
      // persisted section and title is kept exactly as saved.
      saveSnapshot({ catalogData: { titles: saved.catalogData.titles,
        sections: { ...(saved.catalogData.sections || {}),
          recentIds: sections.recentIds } } });
    }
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
// True when the current grid was opened BY a search (not by
// Show all / the FAB): clearing that search must return to the
// section rows, not strand the user in the All grid
// (owner-reported search breakage 2026-12-17).
let searchOpenedGrid = false;
function leaveSearchGrid() {
  if (searchOpenedGrid && xcView.view === 'grid') {
    xcView = { view: 'home', title: 'Xcloud', source: 'all' };
  }
  searchOpenedGrid = false;
}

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
  searchOpenedGrid = false;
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
    art.appendChild(el('span', 'art-title', item.ProductTitle || ''));
  }
  tile.appendChild(art);
  const badge = getTitleBadge(item);
  if (badge === 'GP') art.appendChild(el('span', 'badge', 'GAME PASS'));
  if (badge === 'OWNED') art.appendChild(el('span', 'badge owned', 'OWNED'));
  if (badge === 'FREE') art.appendChild(el('span', 'badge free', 'FREE'));
  tile.appendChild(el('div', 'name', item.ProductTitle || ''));
  const playline = el('span', 'playline', '▶ Play');
  playline.setAttribute('aria-hidden', 'true');
  tile.appendChild(playline);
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

  if (sessionChecked && !signedIn && !catalogLoaded) {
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
      searchKeyword = ''; appliedKeyword = ''; searchOpenedGrid = false;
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
    head.appendChild(el('span', 'section-count', catalogComplete ? '(' + s.data.length + ')' : ''));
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
        searchOpenedGrid = true;
      }
    } else {
      leaveSearchGrid();
    }
    renderCatalog();
  }, 200);
});
$('#searchClear').addEventListener('click', () => {
  searchKeyword = ''; appliedKeyword = '';
  $('#searchBox').value = '';
  $('#searchClear').hidden = true;
  leaveSearchGrid();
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
  titleReturnView = currentView === 'home' ? 'home' : 'xcloud';
  showView('title');
  const body = $('#titleBody');
  body.innerHTML = '';
  const back = el('button', 'ghost back-btn', '← Back');
  back.addEventListener('click', () => showView(titleReturnView));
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
  backBtn.addEventListener('click', () => showView(titleReturnView));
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
    if (['force_region_ip','signaling_cloud','signaling_home'].includes(row.key) && signedIn) {
      regionNames = { cloud: null, home: null };
      refreshCatalog();
    }
  });
  return sel;
}
/* Decorative row icons from the approved mock's settings list
 * (line glyphs keyed by the existing row label; no row, option
 * or default changes). */
const SETTING_ICONS = {
  'Theme': '<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 1 0 18Z" fill="currentColor" stroke="none"/>',
  'Preferred language of game': '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.6 3.8 5.7 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.7-3.8-9S9.5 5.6 12 3Z"/>',
  'Resolution': '<rect x="3" y="5" width="18" height="13" rx="2"/><path d="M9 21h6"/>',
  'Video stream format': '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
  'Host stream bitrate': '<path d="M4 19a9 9 0 1 1 16 0"/><path d="M12 15l4.5-4.5"/><circle cx="12" cy="15" r="1.4" fill="currentColor"/>',
  'Cloud stream bitrate': '<path d="M4 19a9 9 0 1 1 16 0"/><path d="M12 15l4.5-4.5"/><circle cx="12" cy="15" r="1.4" fill="currentColor"/>',
  'Audio bitrate': '<path d="M4 10v4h3l5 4V6l-5 4H4Z"/><path d="M16 9a4 4 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11"/>',
  'Bitrate': '<path d="M4 19a9 9 0 1 1 16 0"/><path d="M12 15l4.5-4.5"/><circle cx="12" cy="15" r="1.4" fill="currentColor"/>',
  'Codec': '<path d="m8 6-5 6 5 6M16 6l5 6-5 6"/>',
  'Show performance': '<path d="M4 19V9M10 19V5M16 19v-8M22 19H2"/>',
  'Performance show style': '<path d="M4 6h16M4 12h10M4 18h13"/>',
  'Picture settings': '<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="m5 19 5-5 3 3 3-3 3 3"/>',
  'Vibration': '<path d="M8 5v14M16 5v14M4.5 8.5v7M19.5 8.5v7"/>',
  'Vibration mode': '<rect x="7" y="3" width="10" height="18" rx="2.5"/><path d="M11 18h2"/>',
  'Vibration intensity': '<path d="M4 8h10M18 8h2M4 16h4M12 16h8"/><circle cx="16" cy="8" r="2.2"/><circle cx="10" cy="16" r="2.2"/>',
  'Joystick dead zone': '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/>',
  'Joystick edge compensation': '<circle cx="12" cy="12" r="3"/><path d="M12 3v4M12 17v4M3 12h4M17 12h4"/>',
  'Virtual gamepad': '<path d="M6.5 8h11a4.5 4.5 0 0 1 4.4 5.6l-.7 2.6a2.4 2.4 0 0 1-4.1 1.1L15.4 16H8.6l-1.7 1.3a2.4 2.4 0 0 1-4.1-1.1l-.7-2.6A4.5 4.5 0 0 1 6.5 8Z"/><path d="M7.5 11.5v3M6 13h3"/>',
  'Virtual Opacity': '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="3"/>',
  'Customize virtual buttons': '<rect x="4" y="4" width="7" height="7" rx="2"/><rect x="13" y="4" width="7" height="7" rx="2"/><rect x="4" y="13" width="7" height="7" rx="2"/><rect x="13" y="13" width="7" height="7" rx="2"/>',
  'Set region': '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.6 3.8 5.7 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.7-3.8-9S9.5 5.6 12 3Z"/>',
  'Signal server (xCloud)': '<path d="M5 12a10 10 0 0 1 14 0M8.5 15.5a5 5 0 0 1 7 0"/><circle cx="12" cy="19" r="1.3" fill="currentColor"/>',
  'Signal server (xHome)': '<path d="M5 12a10 10 0 0 1 14 0M8.5 15.5a5 5 0 0 1 7 0"/><circle cx="12" cy="19" r="1.3" fill="currentColor"/>',
  'Power on when streaming': '<path d="M12 3v8"/><path d="M6.3 6.5a8 8 0 1 0 11.4 0"/>',
  'IPv6': '<circle cx="12" cy="5" r="2.5"/><circle cx="5" cy="19" r="2.5"/><circle cx="19" cy="19" r="2.5"/><path d="M12 7.5v4M12 11.5 6 16.8M12 11.5l6 5.3"/>',
  'About': '<circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><circle cx="12" cy="8" r=".8" fill="currentColor"/>',
  'Feedback': '<path d="M21 12a8 8 0 0 1-8 8H4l2-3a8 8 0 1 1 15-5Z"/>',
  'Sign-in link for another device': '<path d="M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>',
  'Logout': '<path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3M10 8l-4 4 4 4M6 12h11"/>',
};
const SETTING_DESCS = {
  'Theme': 'Set the app theme, takes effect immediately',
  'Preferred language of game': 'Set language of cloud game',
  'Resolution': 'Set resolution, support 720P/1080P/1080P(HQ)',
  'Codec': 'Auto is recommended',
  'Show performance': 'Always display the performance panel',
  'Performance show style': 'Setting performance show style',
  'Vibration intensity': 'Config vibration intensity of controller',
  'Joystick dead zone': 'Config joystick dead zone',
  'Virtual gamepad': 'Always display the virtual gamepad',
  'Virtual Opacity': 'Config opacity of virtual gamepad',
  'Audio bitrate': 'Set the streaming audio bitrate',
  'IPv6': 'Prioritize using IPv6 connection',
};
function rowShell(label, hint) {
  if (!hint) hint = SETTING_DESCS[label];
  const wrap = el('div', 'setting-row');
  const iconPath = SETTING_ICONS[label];
  if (iconPath) {
    const icon = el('span', 'row-icon');
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke-width="2"'
      + ' stroke-linecap="round" stroke-linejoin="round">' + iconPath + '</svg>';
    wrap.appendChild(icon);
  }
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
  const about = rowShell('About', 'About XStreaming\nv6.3.33');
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
    out.classList.add('link', 'danger-row');
    out.appendChild(el('span', 'chev', '›'));
    out.addEventListener('click', () => {
      if (window.confirm('Do you want to logout?')) doLogout();
    });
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
  planReauth = false;
  renderAll();
  showView('home');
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
  $('#pasteBox').value = '';
  const e1 = $('#signinError1'); if (e1) e1.hidden = true;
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
  // Open synchronously in the tap handler (iOS Safari blocks
  // popups opened after an await), then navigate it.
  const win = window.open('about:blank', '_blank');
  try {
    const res = await keeper('start', {});
    if (!res || !res.authUrl) {
      if (win) win.close();
      signinStep1Error('No login link available. Please go back and try again.');
      return;
    }
    if (!win) {
      // Popup blocked: give a real tappable link (a user tap on
      // an anchor is never blocked) and continue to step 2.
      let link = $('#signinOpenLink');
      if (!link) {
        link = el('a', 'primary signin-open-link', 'Open Microsoft sign-in');
        link.id = 'signinOpenLink';
        link.target = '_blank'; link.rel = 'noopener';
        $('#signinStep2').prepend(link);
      }
      link.href = res.authUrl;
    } else {
      win.location = res.authUrl;
    }
    $('#signinStep1').hidden = true;
    $('#signinStep2').hidden = false;
  } catch (e) {
    if (win) win.close();
    signinStep1Error('No login link available. Please go back and try again.');
  } finally {
    btn.disabled = false;
  }
});
$('#btnCancelSignin').addEventListener('click', () => $('#signinDialog').close());
$('#btnCloseSignin').addEventListener('click', () => $('#signinDialog').close());
$('#btnCompleteSignin').addEventListener('click', async () => {
  const err = $('#signinError');
  const pasted = $('#pasteBox').value.trim();
  if (!pasted) {
    err.textContent = 'Paste the final page address first.';
    err.hidden = false;
    return;
  }
  const completeBtn = $('#btnCompleteSignin');
  if (completeBtn.disabled) return;
  completeBtn.disabled = true;
  // The Microsoft sign-in (authorize) page address is not the
  // finish address — catch that paste here instead of sending it
  // to the keeper and reporting a misleading expiry error.
  if (pasted.includes('oauth20_authorize') || pasted.includes('code_challenge')) {
    err.textContent = "That's the sign-in page address. Sign in on that page first, then copy the final page's address (it contains oauth20_desktop and code=) — copy it quickly, Microsoft hides it after a few seconds.";
    err.hidden = false;
    completeBtn.disabled = false;
    return;
  }
  try {
    await keeper('complete', { redirectUrl: pasted });
    $('#signinDialog').close();
    signedIn = true;
    sessionChecked = true;
    const session = await keeper('session').catch(() => null);
    if (session && session.xuid) xuid = session.xuid;
    dropSnapshotIfOtherAccount(xuid);
    renderAll();
    showView('home');
    refreshAll();
  } catch (e) {
    err.textContent = $('#pasteBox').value.includes('removed=true')
      ? 'That address no longer contains the sign-in code — Microsoft hides it a few seconds after the page opens. Try again and copy the address straight away.'
      : 'That address did not complete sign-in (it may have expired — sign-in links live about 10 minutes). Try again from the start.';
    err.hidden = false;
  } finally {
    $('#btnCompleteSignin').disabled = false;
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
let perfVisibleSession = null;
let alertCallback = null;
let toastTimer = null;

// The player bundle's host protocol: the parent posts JSON strings of
// {type, value} and the bundle JSON.parses them — the same shapes Stream.jsx
// posts through the app's WebView bridge.
function postToPlayer(type, value) {
  const f = $frame();
  if (f && f.contentWindow) f.contentWindow.postMessage(JSON.stringify({ type, value }), '*');
}
// Codes-only stream diagnostics: the player frame posts streamDiag
// events (stage/state/candidate-type counts — see stream/index.html)
// and the parent adds its own stage events; both forward to the
// keeper's per-account store so a stuck-Connecting stream can be
// read back signed-in instead of guessed at. Fire-and-forget: a
// diag failure must never disturb the stream.
function streamDiag(event) {
  try {
    keeper('streamdiag', { event }).catch(() => {});
  } catch (e) { /* never disturb the stream */ }
}
function candidateTypeCounts(list) {
  const counts = { total: 0, host: 0, srflx: 0, relay: 0, prflx: 0, other: 0, end: 0 };
  for (const item of Array.isArray(list) ? list : []) {
    const c = item && typeof item.candidate === 'string' ? item.candidate : '';
    if (c === 'a=end-of-candidates' || c === '') { counts.end++; continue; }
    counts.total++;
    const m = / typ (\w+)/.exec(c);
    const typ = m ? m[1] : 'other';
    if (counts[typ] !== undefined) counts[typ]++; else counts.other++;
  }
  return counts;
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
// The app applies the aspect ratio on the host side (it sets the video's
// object-fit in the WebView); the web equivalent is the iframe element.
function applyVideoFormat() {
  const f = $frame();
  if (f) f.style.objectFit = objectFitFor(settings.video_format);
}
function applyPerfVisibility() {
  const strip = $('#perfStrip');
  const want = perfVisibleSession !== null ? perfVisibleSession : settings.show_performance;
  const connected = streamCtx && streamCtx.status === 'connected';
  strip.hidden = !(want && connected && strip.textContent);
  strip.classList.toggle('vertical', settings.performance_style === false);
}

let streamReturnView = null;
/* Fullscreen on Play. Desktop/Android Chrome and iPad Safari
 * support element fullscreen: request it on the stream view
 * synchronously inside the Play tap (the user gesture the API
 * requires), then try to lock landscape. iPhone Safari has NO
 * element fullscreen — the only no-tab-bar route there is
 * Add to Home Screen (manifest + apple-mobile-web-app-capable
 * in index.html), which launches standalone; detect that and
 * skip. Video-element fullscreen is deliberately never used:
 * it would hide the pad overlay. Every failure is swallowed —
 * fullscreen is an enhancement, never a stream blocker — and
 * reported codes-only via stream diag. */
function isStandaloneDisplay() {
  try {
    return window.navigator.standalone === true
      || window.matchMedia('(display-mode: fullscreen)').matches
      || window.matchMedia('(display-mode: standalone)').matches;
  } catch (e) { return false; }
}
function enterStreamFullscreen() {
  if (isStandaloneDisplay()) {
    streamDiag({ stage: 'fullscreen', result: 'standalone' });
    return;
  }
  const el = $('#view-stream');
  const req = el.requestFullscreen || el.webkitRequestFullscreen;
  if (!req) {
    streamDiag({ stage: 'fullscreen', result: 'unsupported' });
    return;
  }
  if (document.fullscreenElement || document.webkitFullscreenElement) return;
  let p;
  try {
    p = el.requestFullscreen
      ? el.requestFullscreen({ navigationUI: 'hide' })
      : el.webkitRequestFullscreen();
  } catch (e) {
    // Older engines throw on the options argument; retry plain.
    try { p = req.call(el); } catch (e2) {
      streamDiag({ stage: 'fullscreen', result: 'rejected' });
      return;
    }
  }
  const lockLandscape = () => {
    try {
      const o = window.screen && window.screen.orientation;
      if (o && o.lock) o.lock('landscape').catch(() => {});
    } catch (e) { /* orientation lock is best-effort */ }
  };
  if (p && p.then) {
    p.then(() => {
      streamDiag({ stage: 'fullscreen', result: 'entered' });
      lockLandscape();
    }).catch(() => {
      streamDiag({ stage: 'fullscreen', result: 'rejected' });
    });
  } else {
    streamDiag({ stage: 'fullscreen', result: 'requested' });
    lockLandscape();
  }
}
/* Safari tab/address-bar auto-hide: iPhone Safari has no element
 * fullscreen, but its chrome collapses when the page scrolls
 * (owner saw it hidden once). Make the document 2px taller than
 * the large viewport during a stream and scroll that sliver on
 * Play and on rotate; Safari treats it as a user scroll and
 * minimises its bars. Pad touches preventDefault, so gameplay
 * cannot scroll the page back. Best-effort: if Safari refuses
 * (it may, without a real swipe), layout still fits the visible
 * viewport via --stream-h and Add-to-Home-Screen remains the
 * guaranteed no-chrome route. */
function collapseSafariChrome() {
  try {
    document.documentElement.classList.add('stream-chrome-collapse');
    setTimeout(() => { try { window.scrollTo(0, 2); } catch (e) {} }, 60);
    setTimeout(() => { try { window.scrollTo(0, 2); } catch (e) {} }, 350);
  } catch (e) { /* best-effort */ }
}
function restoreSafariChrome() {
  try {
    document.documentElement.classList.remove('stream-chrome-collapse');
    window.scrollTo(0, 0);
  } catch (e) { /* best-effort */ }
}
window.addEventListener('orientationchange', () => {
  if (streamCtx) collapseSafariChrome();
});
function exitStreamFullscreen() {
  try {
    const o = window.screen && window.screen.orientation;
    if (o && o.unlock) o.unlock();
  } catch (e) { /* best-effort */ }
  try {
    if (document.fullscreenElement && document.exitFullscreen) {
      document.exitFullscreen().catch(() => {});
    } else if (document.webkitFullscreenElement
        && document.webkitExitFullscreen) {
      document.webkitExitFullscreen();
    }
  } catch (e) { /* best-effort */ }
}
/* Keep the stream exactly the visible viewport even while the
 * browser chrome (Safari tab/address bar) is present: dvh in
 * CSS covers most engines, and visualViewport tracks the real
 * visible height as chrome shows/hides mid-stream. The pad is
 * rebuilt from window size on resize; visualViewport changes
 * (chrome collapse) do not always fire window resize on iOS,
 * so listen to both. */
function syncStreamViewport() {
  const vv = window.visualViewport;
  if (vv && vv.height) {
    document.documentElement.style.setProperty(
      '--stream-h', Math.round(vv.height) + 'px');
  }
}
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', () => {
    syncStreamViewport();
    if (streamCtx) { buildVirtualPad(); applyVpadVisibility(); }
  });
}
document.addEventListener('fullscreenchange', () => {
  syncStreamViewport();
  if (streamCtx) { buildVirtualPad(); applyVpadVisibility(); }
});
document.addEventListener('webkitfullscreenchange', () => {
  syncStreamViewport();
  if (streamCtx) { buildVirtualPad(); applyVpadVisibility(); }
});

function startStream(mode, targetId, targetName) {
  if (!targetId) return;
  streamReturnView = (currentView === 'home' || currentView === 'consoles'
      || currentView === 'xcloud')
    ? currentView
    : currentView === 'title' ? titleReturnView : null;
  streamCtx = { mode, targetId, targetName, status: 'connecting', powerOffOnExit: false };
  streamDiag({ stage: 'stream_start', mode,
    resolution: String(settings.resolution).replace(/[^A-Za-z0-9]/g, ''),
    codec: settings.codec ? 'set' : 'auto',
    bitrateMode: settings.xcloud_bitrate_mode,
    bitrate: settings.xcloud_bitrate,
    signaling: String(mode === 'xcloud' ? settings.signaling_cloud
      : settings.signaling_home).replace(/[^A-Za-z0-9]/g, '_'),
    forceRegion: settings.force_region_ip ? 'yes' : 'no',
    ipv6: settings.ipv6 ? 'yes' : 'no' });
  tipsShown = false;
  perfVisibleSession = null;
  perfCarry = { br: null, decode: null };
  showView('stream');
  // Still inside the Play tap's user gesture: go fullscreen
  // (where supported) before any async stream work starts.
  syncStreamViewport();
  enterStreamFullscreen();
  collapseSafariChrome();
  $('#streamConnecting').hidden = false;
  $('#streamConnecting').textContent = 'Connecting…';
  $('#streamFailed').hidden = true;
  $('#quickMenuPanel').hidden = true;
  applyPerfVisibility();
  $('#perfStrip').textContent = '';
  // The app mounts the pad hidden and shows it on CONNECTED
  // (when the setting is on); a previous stream's toggle must
  // not leak into this one.
  vpadVisible = false;
  buildVirtualPad();
  applyVpadVisibility();
  startGpLoop();
  const f = $frame();
  f.src = 'about:blank';
  // Load the player page fresh. The launch configuration must NOT
  // ride in the URL fragment: the bundle uses a hash router
  // (routes "/", "/map", "/debug"), so a config JSON in the hash
  // is matched as a route, finds none, and renders its 404 error
  // boundary instead of the player (owner-hit live 2026-12-10).
  // In the app the config arrives via native injectedObjectJson
  // and the hash stays free; here the bridge script in
  // stream/index.html serves it from same-origin sessionStorage
  // (written below), falling back to a cfg parameter on the root
  // route's hash query ('#/?cfg=...') if storage is unavailable.
  // gamepad_kernal is 'Native' because the web has no in-player
  // kernel: this page owns the gamepad (virtual overlay +
  // physical pads) and feeds it to the player.
  streamSession = null;
  streamExiting = false;
  keepaliveFailures = 0;
  const injected = {
    settings: { ...settings, gamepad_kernal: 'Native', locale: 'en', streamType: mode },
    streamType: mode === 'xcloud' ? 'cloud' : 'home',
  };
  let playerUrl = 'stream/index.html#/';
  try {
    sessionStorage.setItem('xs.playerConfig', JSON.stringify(injected));
  } catch (e) {
    playerUrl = 'stream/index.html#/?cfg=' + encodeURIComponent(JSON.stringify(injected));
  }
  setTimeout(() => { f.src = playerUrl; }, 30);
  applyVideoFormat();
}
async function exitStream() {
  if (streamCtx && streamCtx.powerOffOnExit && streamCtx.mode === 'xhome') {
    powerConsole(streamCtx.targetId, 'TurnOff').catch(() => {});
  }
  const backTo = streamReturnView
    || (streamCtx && streamCtx.mode === 'xcloud' ? 'xcloud' : 'consoles');
  // Mirror Stream.jsx: requestExit posts 'disconnect' to the player, and
  // handleExit stops the session (DELETE) so the server frees it. A session
  // still starting is stopped too — its pending start then settles silently.
  streamExiting = true;
  if (streamSession) {
    postToPlayer('disconnect', {});
    const session = streamSession;
    streamSession = null;
    // Await the server-side DELETE (bounded) before returning:
    // fire-and-forget left the tracking session alive when the
    // next Play came quickly, and create then failed with
    // 'Attempted to overwrite current tracking session'
    // (owner-hit 2026-12-17). 4s cap so exit never hangs.
    await Promise.race([
      session.stopStream().catch(() => {}),
      sleepMs(4000),
    ]);
  }
  restoreSafariChrome();
  streamCtx = null;
  exitStreamFullscreen();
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
$('#btnStreamFailedDisconnect').addEventListener('click', exitStream);
$('#btnQuickMenu').addEventListener('click', () => {
  const panel = $('#quickMenuPanel');
  if (!panel.hidden) { panel.hidden = true; return; }
  buildQuickMenu();
  panel.hidden = false;
});

function onConnected() {
  if (!streamCtx || streamCtx.status === 'connected') return;
  streamCtx.status = 'connected';
  streamDiag({ stage: 'stream_connected' });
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
  streamDiag({ stage: 'stream_closed' });
  showAlert('Warning', 'Streaming is closed.', () => exitStream());
}
/* ------------------------------------------------------------------ */
/* Stream signalling — a port of src/xCloud/index.ts (StreamSession)   */
/* and the Stream.jsx bridge, over the keeper's gssv proxy. The player  */
/* bundle is the same one the app ships: it announces xcloudReady,      */
/* expects startSessionEnd carrying the session configuration, then     */
/* relays SDP and ICE through the session's own /sdp and /ice paths.    */
/* There is no separate ICE channel, in the app or here.                */
/* ------------------------------------------------------------------ */
let streamSession = null;
let streamExiting = false;
// Stream.jsx: three keepalive failures in a row mean the session is dead.
const KEEPALIVE_FAILURE_LIMIT = 3;
let keepaliveFailures = 0;

// Session osName comes from the NUMERIC resolution, like the app:
// 1081 (1080P HQ) -> 'tizen', 1080 -> 'windows', anything else -> 'android'.
function sessionOsName() {
  const numeric = { '720P': 720, '1080P': 1080, '1080P(HQ)': 1081 }[settings.resolution] || 720;
  return numeric === 1081 ? 'tizen' : numeric === 1080 ? 'windows' : 'android';
}
function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
// Reject after ms — the app's HTTP calls time out at 15 s, so a stuck call
// can never wedge a poll loop or leave a promise pending forever.
function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    sleepMs(ms).then(() => { throw new Error('Request timed out'); }),
  ]);
}
function expandIpv6(address) {
  const addr = String(address || '');
  if (addr.includes('.')) return null; // v4-embedded forms are not Teredo
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && left.length !== 8) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 0) return null;
  const hextets = [...left, ...Array(missing).fill('0'), ...right]
    .map((p) => parseInt(p || '0', 16));
  return hextets.some((h) => Number.isNaN(h)) ? null : hextets;
}
// Teredo decoding, mirroring the ip-address library the app uses: in a
// Teredo address bits 80-95 hold the client's UDP port and bits 96-127 its
// IPv4 address, both XOR-obfuscated.
function inspectTeredo(address) {
  const hextets = expandIpv6(address);
  if (!hextets) return null;
  const udpPort = (hextets[5] ^ 0xffff) >>> 0;
  const client32 = (((hextets[6] << 16) | hextets[7]) ^ 0xffffffff) >>> 0;
  const client4 = [client32 >>> 24, (client32 >>> 16) & 255, (client32 >>> 8) & 255, client32 & 255].join('.');
  return { client4, udpPort };
}
const ICE_CANDIDATE_PATTERN = /^(?:a=)?candidate:(\d+) (\d+) (\w+) (\d+) (\S+) (\d+) (.*)/;
// Port of the candidate computation in XcloudApi.checkIceResponse:
// Teredo candidates expand into their IPv4 host candidates (a 2001
// candidate that does not decode is dropped, original included), IPv6
// sorts first when enabled, foundations are renumbered from 1 and the
// end-of-candidates marker is appended.
function computeIceCandidates(exchangeResponse) {
  const parsed = typeof exchangeResponse === 'string' ? JSON.parse(exchangeResponse) : exchangeResponse;
  const exchangeIce = Array.isArray(parsed) ? parsed : [];
  const computedCandidates = [];
  for (const entry of exchangeIce) {
    const rawCandidate = entry ? entry.candidate : null;
    if (typeof rawCandidate !== 'string') {
      computedCandidates.push(entry);
      continue;
    }
    const candidateAddress = rawCandidate.split(' ');
    if (candidateAddress.length > 4 && candidateAddress[4].substr(0, 4) === '2001') {
      const teredo = inspectTeredo(candidateAddress[4]);
      if (!teredo || !teredo.client4) continue;
      computedCandidates.push({
        candidate: 'a=candidate:10 1 UDP 1 ' + teredo.client4 + ' 9002 typ host ',
        messageType: 'iceCandidate', sdpMLineIndex: '0', sdpMid: '0',
      });
      computedCandidates.push({
        candidate: 'a=candidate:11 1 UDP 1 ' + teredo.client4 + ' ' + teredo.udpPort + ' typ host ',
        messageType: 'iceCandidate', sdpMLineIndex: '0', sdpMid: '0',
      });
    }
    computedCandidates.push(entry);
  }
  const lst = [];
  for (const item of computedCandidates) {
    if (!item || typeof item.candidate !== 'string') continue;
    if (item.candidate === 'a=end-of-candidates') continue;
    const match = ICE_CANDIDATE_PATTERN.exec(item.candidate);
    if (!match) continue;
    lst.push({ ip: match[5], port: match[6], theRest: match[7] });
  }
  if (settings.ipv6) {
    lst.sort((a, b) => {
      const firstIsV6 = a.ip.includes(':');
      const secondIsV6 = b.ip.includes(':');
      if (firstIsV6 === secondIsV6) return 0;
      return firstIsV6 ? -1 : 1;
    });
  }
  const newCandidates = [];
  let foundation = 1;
  for (const item of lst) {
    const priority = foundation === 1 ? 2130706431 : 1;
    newCandidates.push({
      candidate: `a=candidate:${foundation} 1 UDP ${priority} ${item.ip} ${item.port} ${item.theRest}`,
      messageType: 'iceCandidate', sdpMLineIndex: '0', sdpMid: '0',
    });
    foundation++;
  }
  newCandidates.push({ candidate: 'a=end-of-candidates', messageType: 'iceCandidate', sdpMLineIndex: '0', sdpMid: '0' });
  return newCandidates;
}

/* Last session this browser created, persisted so a page close
 * that lost the DELETE can still be cleaned up next visit, and
 * so pagehide can beacon the delete. Ids/host only, no tokens. */
const REMEMBERED_SESSION_KEY = 'xs.lastSession';
function rememberSession(offering, host, sessionId) {
  try {
    localStorage.setItem(REMEMBERED_SESSION_KEY,
      JSON.stringify({ offering, host, sessionId }));
  } catch (e) { /* storage unavailable */ }
}
function rememberedSession() {
  try {
    const v = JSON.parse(localStorage.getItem(REMEMBERED_SESSION_KEY) || 'null');
    return (v && v.sessionId && v.host && v.offering) ? v : null;
  } catch (e) { return null; }
}
function forgetRememberedSession(sessionId) {
  const v = rememberedSession();
  if (v && v.sessionId === sessionId) {
    try { localStorage.removeItem(REMEMBERED_SESSION_KEY); } catch (e) {}
  }
}
/* Page close / tab discard mid-stream: beacon the DELETE to the
 * keeper (sendBeacon survives unload; fetch does not). The
 * keeper performs the upstream DELETE with the account token. */
window.addEventListener('pagehide', () => {
  const session = streamSession;
  const target = (session && session.sessionId)
    ? { offering: session.offering, host: session.host,
        sessionId: session.sessionId }
    : rememberedSession();
  if (!target || !navigator.sendBeacon) return;
  try {
    const payload = JSON.stringify({ ...target,
      forceRegionIp: settings.force_region_ip || undefined });
    navigator.sendBeacon(`${KEEPER}?action=streamstop`,
      new Blob([payload], { type: 'text/plain' }));
  } catch (e) { /* best-effort */ }
});

class StreamSession {
  // offering is the keeper vocabulary ('xcloud' | 'xhome'); type is the
  // session path segment the service itself uses ('cloud' | 'home').
  constructor(offering, host) {
    this.offering = offering;
    this.type = offering === 'xcloud' ? 'cloud' : 'home';
    this.host = host;
    this.sessionId = '';
    this.stopped = false;
  }
  basePath() { return `/v5/sessions/${this.type}`; }
  sessionPath() { return `${this.basePath()}/${this.sessionId}`; }
  call(method, path, body, headers) {
    return withTimeout(gssv(this.offering, this.host, path, method, body, headers), 15000);
  }
  // Mirrors XcloudApi.startSession: create, wait out the state machine,
  // then fetch and return the configuration the player starts from.
  async startSession(targetId) {
    try {
      return await this.startSessionOnce(targetId);
    } catch (e) {
      const msg = typeof e === 'string' ? e : ((e && e.message) || '');
      if (this.stopped || !/overwrite current tracking session|-2089418751/.test(msg)) throw e;
      // Stale own tracking session (previous exit/delete lost, or
      // the app/another tab played last): delete the failed
      // session, every active session for this offering, and the
      // remembered one, then retry create ONCE. The user never
      // sees the overwrite error for their own stale session.
      const failedId = this.sessionId;
      this.sessionId = '';
      const active = await this.activeSessionIds();
      const remembered = rememberedSession();
      const ids = [...new Set([failedId, ...active,
        remembered && remembered.sessionId].filter(Boolean))];
      streamDiag({ stage: 'session_overwrite_retry',
        activeCount: active.length, deleteCount: ids.length });
      for (const id of ids) await this.deleteSessionId(id);
      await sleepMs(1000);
      if (this.stopped) throw '';
      return this.startSessionOnce(targetId);
    }
  }
  async startSessionOnce(targetId) {
    const osName = sessionOsName();
    const deviceInfo = {
      appInfo: {
        env: {
          clientAppId: 'www.xbox.com',
          clientAppType: 'browser',
          clientAppVersion: '26.1.97',
          clientSdkVersion: '10.3.7',
          httpEnvironment: 'prod',
          sdkInstallId: '',
        },
      },
      dev: {
        hw: { make: 'Microsoft', model: 'unknown', sdktype: 'web' },
        os: { name: osName, ver: '22631.2715', platform: 'desktop' },
        displayInfo: {
          dimensions: { widthInPixels: 1920, heightInPixels: 1080 },
          pixelDensity: { dpiX: 1, dpiY: 1 },
        },
        browser: { browserName: 'chrome', browserVersion: '130.0' },
      },
    };
    const body = {
      clientSessionId: '',
      titleId: this.type === 'cloud' ? targetId : '',
      systemUpdateGroup: '',
      settings: {
        nanoVersion: 'V3;WebrtcTransport.dll',
        enableTextToSpeech: false,
        highContrast: 0,
        locale: settings.preferred_game_language || 'en-US',
        useIceConnection: false,
        timezoneOffsetMinutes: 120,
        sdkType: 'web',
        osName,
      },
      serverId: this.type === 'home' ? targetId : '',
      fallbackRegionNames: [],
    };
    const created = await this.call('POST', `${this.basePath()}/play`, body, {
      'x-ms-device-info': JSON.stringify(deviceInfo),
    });
    const sessionPath = created && created.sessionPath;
    const sessionId = typeof sessionPath === 'string' ? sessionPath.split('/')[3] : '';
    if (!sessionId) throw new Error('Streaming failed');
    this.sessionId = sessionId;
    rememberSession(this.offering, this.host, sessionId);
    await this.waitState();
    if (this.stopped) throw '';
    return this.call('GET', `${this.sessionPath()}/configuration`);
  }
  // Mirrors XcloudApi.waitState: 1 s polls, a 180-attempt cap, the MSAL
  // connect handshake ONLY when the server reports ReadyToConnect (the
  // keeper performs it server-side; the lpt never reaches the browser),
  // and the server's own failure message when the session fails.
  async waitState() {
    let attempts = 0;
    for (;;) {
      if (this.stopped) throw '';
      const res = await this.call('GET', `${this.sessionPath()}/state`);
      const state = res && res.state;
      if (state === 'Provisioned') return;
      if (state === 'Failed') {
        throw 'Streaming failed: ' + ((res.errorDetails && res.errorDetails.message) || 'unknown error');
      }
      if (state === 'ReadyToConnect') {
        if (attempts >= 180) throw 'Streaming failed: timed out waiting for the session to become ready';
        attempts++;
        // forceRegionIp MUST ride along exactly like gssv() and
        // fetchRegions(): the keeper's token cache is keyed by it,
        // and omitting it made /connect remint an unforced token
        // from the hosting egress instead of reusing the session's
        // region-forced one -> connect_failed (2026-12-17).
        await keeper('streamconnect', {
          offering: this.offering, host: this.host, sessionId: this.sessionId,
          forceRegionIp: settings.force_region_ip || undefined,
        });
        await sleepMs(1000);
        continue;
      }
      if (state === 'WaitingForResources' || state === 'Provisioning') {
        if (attempts >= 180) throw 'Streaming failed: timed out waiting for the session to become ready';
        attempts++;
        await sleepMs(1000);
        continue;
      }
      throw 'Streaming failed';
    }
  }
  // Mirrors XcloudApi.sendSDPOffer: POST the offer, then read the answer
  // back, polling at 1 s with the app's 120-poll cap.
  async sendSDPOffer(offer) {
    await this.call('POST', `${this.sessionPath()}/sdp`, {
      messageType: 'offer',
      sdp: offer && offer.sdp,
      configuration: {
        chatConfiguration: {
          bytesPerSample: 2,
          expectedClipDurationMs: 20,
          format: { codec: 'opus', container: 'webm' },
          numChannels: 1,
          sampleFrequencyHz: 24000,
        },
        chat: { minVersion: 1, maxVersion: 1 },
        control: { minVersion: 1, maxVersion: 3 },
        input: { minVersion: 1, maxVersion: 8 },
        message: { minVersion: 1, maxVersion: 1 },
      },
    });
    for (let polls = 0; ; polls++) {
      if (this.stopped) throw new Error('[sendSDPOffer] canceled: the stream was stopped');
      const res = await this.call('GET', `${this.sessionPath()}/sdp`);
      if (res && res.exchangeResponse) return res;
      if (polls >= 120) throw new Error('[sendSDPOffer] timed out waiting for the SDP answer');
      await sleepMs(1000);
    }
  }
  // Mirrors XcloudApi.sendICECandidates + checkIceResponse: POST our
  // candidates, then read the server's back (empty answer means keep
  // polling, same 120 cap) and run the candidate computation.
  async sendICECandidates(candidates) {
    await this.call('POST', `${this.sessionPath()}/ice`, {
      messageType: 'iceCandidate',
      candidate: candidates,
    });
    for (let polls = 0; ; polls++) {
      if (this.stopped) throw new Error('[sendICECandidates] canceled: the stream was stopped');
      const res = await this.call('GET', `${this.sessionPath()}/ice`);
      // Only an exchangeResponse ends the poll; an empty answer (or an
      // answer object without one) means keep polling until the cap.
      if (res && res !== '' && res.exchangeResponse) return computeIceCandidates(res.exchangeResponse);
      if (polls >= 120) throw new Error('[sendICECandidates] timed out waiting for ICE candidates');
      await sleepMs(1000);
    }
  }
  async sendKeepalive() {
    await this.call('POST', `${this.sessionPath()}/keepalive`, {});
  }
  // Mirrors XcloudApi.stopStream: pending polls settle via the stopped
  // flag at their next check, and the session is deleted if it exists.
  async stopStream() {
    this.stopped = true;
    if (!this.sessionId) return;
    const id = this.sessionId;
    await this.call('DELETE', this.sessionPath());
    forgetRememberedSession(id);
  }
  // Session ids from GET /v5/sessions/{type}/active (the app's
  // getActiveSessions). Shape-tolerant: array or {sessions:[...]},
  // entries carrying sessionPath or sessionId/id.
  async activeSessionIds() {
    try {
      const res = await this.call('GET', `${this.basePath()}/active`);
      const list = Array.isArray(res) ? res
        : (res && Array.isArray(res.sessions) ? res.sessions : []);
      const ids = [];
      for (const entry of list) {
        if (!entry) continue;
        if (typeof entry === 'string') { ids.push(entry); continue; }
        if (typeof entry.sessionPath === 'string') {
          const id = entry.sessionPath.split('/')[3];
          if (id) ids.push(id);
        } else if (entry.sessionId || entry.id) {
          ids.push(String(entry.sessionId || entry.id));
        }
      }
      return ids;
    } catch (e) { return []; }
  }
  async deleteSessionId(id) {
    if (!id) return;
    try { await this.call('DELETE', `${this.basePath()}/${id}`); }
    catch (e) { /* already gone is fine */ }
    forgetRememberedSession(id);
  }
}

function errText(e) {
  if (typeof e === 'string') return e;
  let diag = '';
  if (e && e.diag && typeof e.diag === 'object') {
    const parts = Object.entries(e.diag)
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .map(([k, v]) => k + '=' + v);
    if (parts.length) diag = ' (' + parts.join(' ') + ')';
  }
  return ((e && e.message) || String(e)) + diag;
}
// Stream.jsx's start-failure composition: strings pass through, a 400
// becomes the plan/permission message, anything else shows its message.
function startFailMessage(e) {
  if (typeof e === 'string') return '[StartSession] Fail:' + e;
  if (e && typeof e.message === 'string' && e.message.indexOf('400') > -1) {
    return '[StartSession] Fail:Permission denied for streaming or cloud gaming. Please verify your login status and try logging in again. For cloud gaming, ensure you have an active XGPU subscription. For non-XGPU games, verify that you own the game.';
  }
  // Append the keeper's codes-only diag (stage/status/cache) when
  // present: 'connect_failed' alone was undiagnosable live.
  let diag = '';
  if (e && e.diag && typeof e.diag === 'object') {
    const parts = Object.entries(e.diag)
      .filter(([, v]) => ['string', 'number', 'boolean'].includes(typeof v))
      .slice(0, 8)
      .map(([k, v]) => k + '=' + v);
    if (parts.length) diag = ' (' + parts.join(' ') + ')';
  }
  return '[StartSession] Fail:' + errText(e) + diag;
}
async function onXcloudReady() {
  if (!streamCtx || streamSession) return;
  const ctx = streamCtx;
  try {
    // The region is the signaling-name pick, exactly like the app
    // (Home.jsx sets the token's default region from the signaling
    // setting before Stream constructs its session object).
    const regions = await fetchRegions(ctx.mode);
    const region = pickRegion(regions, ctx.mode === 'xcloud' ? settings.signaling_cloud : settings.signaling_home);
    if (!region || !region.baseUri) throw new Error('Streaming failed');
    const host = region.baseUri.replace(/^https?:\/\//, '').replace(/\/+$/, '');
    const session = new StreamSession(ctx.mode, host);
    streamSession = session;
    const configuration = await session.startSession(ctx.targetId);
    if (streamSession !== session || streamExiting) return;
    // Does the service hand back ICE servers the bundle ignores?
    // Count + schemes only.
    const cfgServers = configuration && Array.isArray(configuration.iceServers)
      ? configuration.iceServers : [];
    let cfgStun = 0, cfgTurn = 0;
    for (const srv of cfgServers) {
      for (const u of [].concat((srv && (srv.urls || srv.url)) || [])) {
        if (String(u).startsWith('turn')) cfgTurn++;
        else if (String(u).startsWith('stun')) cfgStun++;
      }
    }
    streamDiag({ stage: 'session_configuration', host,
      configKeys: configuration && typeof configuration === 'object'
        ? Object.keys(configuration).length : 0,
      configIceServers: cfgServers.length, configStun: cfgStun, configTurn: cfgTurn });
    postToPlayer('startSessionEnd', configuration);
  } catch (e) {
    if (streamExiting || e === '') return; // stopped mid-start: the app stays silent
    showAlert('Warning', startFailMessage(e), () => exitStream());
  }
}
async function onOfferReady(offer) {
  const session = streamSession;
  if (!session || !offer) return;
  streamDiag({ stage: 'offer_ready',
    offerSdpBytes: offer.sdp ? offer.sdp.length : 0 });
  try {
    const res = await session.sendSDPOffer(offer);
    if (streamSession !== session || streamExiting) return;
    let answer = res && res.exchangeResponse;
    if (typeof answer === 'string') {
      try { answer = JSON.parse(answer); } catch (e) { /* keep the raw string */ }
    }
    streamDiag({ stage: 'sdp_answer',
      answerSdpBytes: answer && answer.sdp ? answer.sdp.length : 0,
      answerType: (answer && answer.type) || 'unknown' });
    postToPlayer('sendSDPOfferEnd', answer);
  } catch (e) {
    if (streamExiting) return;
    showAlert('Warning', '[sendSDPOffer] fail:' + errText(e), () => exitStream());
  }
}
async function onIceReady(candidates) {
  const session = streamSession;
  if (!session) return;
  const localCounts = candidateTypeCounts(candidates);
  streamDiag({ stage: 'ice_local_sent', localTotal: localCounts.total,
    localHost: localCounts.host, localSrflx: localCounts.srflx,
    localRelay: localCounts.relay, localPrflx: localCounts.prflx,
    localOther: localCounts.other });
  try {
    const computed = await session.sendICECandidates(candidates);
    if (streamSession !== session || streamExiting) return;
    // The app's computation prefixes candidates with the SDP line
    // marker ('a=candidate:...'). WKWebView tolerates that in
    // addIceCandidate; Chrome rejects every such candidate (the
    // bundle swallows the rejected promise), so ICE never receives
    // a remote candidate and sits in 'checking' until the peer
    // disconnects (live 2026-12-17: media channels negotiating,
    // video-track 0, ice checking, signaling closed). Strip the
    // marker at this bridge; the end-of-candidates sentinel keeps
    // its exact form because the bundle matches it literally.
    const forPlayer = computed.map((c) => (c && typeof c.candidate === 'string'
      && c.candidate.startsWith('a=candidate:')
      ? { ...c, candidate: c.candidate.slice(2) }
      : c));
    const remoteCounts = candidateTypeCounts(forPlayer);
    streamDiag({ stage: 'ice_remote_received', remoteTotal: remoteCounts.total,
      remoteHost: remoteCounts.host, remoteSrflx: remoteCounts.srflx,
      remoteRelay: remoteCounts.relay, remotePrflx: remoteCounts.prflx,
      remoteOther: remoteCounts.other });
    postToPlayer('sendIceEnd', forPlayer);
  } catch (e) {
    if (streamExiting) return;
    showAlert('Warning', '[sendICECandidates] fail:' + errText(e), () => exitStream());
  }
}
async function onPlayerKeepalive() {
  const session = streamSession;
  if (!session) return;
  try {
    await session.sendKeepalive();
    keepaliveFailures = 0;
  } catch (e) {
    keepaliveFailures++;
    if (keepaliveFailures >= KEEPALIVE_FAILURE_LIMIT && streamCtx && !streamExiting) {
      keepaliveFailures = 0;
      onStreamClosed();
    }
  }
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
function onDeviceVibration(rd) {
  if (!rd) return;
  if (!settings.vibration || settings.vibration_mode !== 'Device') return;
  const weak = rd.weakMagnitude || 0;
  const strong = rd.strongMagnitude || 0;
  if (!navigator.vibrate) return;
  if (weak === 0 && strong === 0) { navigator.vibrate(0); return; }
  navigator.vibrate(Math.max(1, Math.round((rd.duration || 0) / 10)));
}
function onNativeVibration(rd) {
  if (!rd) return;
  if (!settings.vibration || settings.vibration_mode !== 'Native') return;
  if (!navigator.getGamepads) return;
  const pad = [...navigator.getGamepads()].find(p => p && p.vibrationActuator);
  if (!pad) return;
  const weakScale = [0, 0.5, 0.8, 1, 1.5, 2][settings.rumble_intensity] || 1;
  const strongScale = [0, 0.4, 0.9, 1, 2, 2.5][settings.rumble_intensity] || 1;
  const clamp01 = (v) => Math.min(1, Math.max(0, v));
  pad.vibrationActuator.playEffect('dual-rumble', {
    duration: rd.duration || 0,
    weakMagnitude: clamp01((rd.weakMagnitude || 0) * weakScale),
    strongMagnitude: clamp01((rd.strongMagnitude || 0) * strongScale),
  }).catch(() => {});
}
// The bundle's real host protocol: messages arrive as JSON strings of
// {type, message} through the bridge (see stream/index.html).
function handlePlayerMessage(data) {
  switch (data.type) {
    case 'streamDiag':
      // Player-frame WebRTC diag (codes/counts only, built in
      // stream/index.html); forward to the keeper store.
      if (data.message && typeof data.message === 'object') {
        streamDiag(data.message);
      }
      break;
    case 'xcloudReady':
      onXcloudReady();
      break;
    case 'xcloudOfferReady':
      onOfferReady(data.message);
      break;
    case 'sendICEReady':
      onIceReady(data.message);
      break;
    case 'sendKeepalive':
      onPlayerKeepalive();
      break;
    case 'connectionstate':
      if (data.message === 'connected') onConnected();
      else if (data.message === 'closed') onStreamClosed();
      else if (data.message === 'connecting' && streamCtx) {
        $('#streamConnecting').hidden = false;
        $('#streamConnecting').textContent = 'Connecting…';
      }
      break;
    case 'performance':
      updatePerf(data.message || {});
      break;
    case 'streamingClosed':
      onStreamClosed();
      break;
    case 'exit':
      exitStream();
      break;
    case 'timeoutExit':
      // The app refreshes its token bookkeeping and restarts; on the web
      // the keeper mints fresh tokens per call, so a plain exit is the
      // equivalent.
      exitStream();
      break;
    case 'other':
      if (typeof data.message === 'string' && data.message) showAlert('Warning', data.message);
      break;
    case 'deviceVibration':
      onDeviceVibration(data.message && data.message.rumbleData);
      break;
    case 'nativeVibration':
      onNativeVibration(data.message && data.message.rumbleData);
      break;
    default:
      break;
  }
}
window.addEventListener('message', (e) => {
  // The app receives these through the WebView bridge, which has no
  // source identity to check — the player frame is the only frame on
  // this page, and the protocol shape is the guard: a JSON string (or
  // object) carrying a string type we dispatch on.
  let data = e.data;
  if (typeof data === 'string') {
    try { data = JSON.parse(data); } catch (err) { return; }
  }
  if (!data || typeof data !== 'object' || typeof data.type !== 'string') return;
  handlePlayerMessage(data);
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
      const cur = perfVisibleSession !== null ? perfVisibleSession : settings.show_performance;
      perfVisibleSession = !cur;
      applyPerfVisibility();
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
    const b = el('button', 'qm-item'
      + (label.indexOf('Disconnect') === 0 ? ' qm-danger' : ''), label);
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
    onPreview: (o) => postToPlayer('refreshVideo', o),
    onCommit: (o) => {
      settings.display_options = o;
      saveSettings(settings);
      postToPlayer('refreshVideo', o);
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
    // A chosen-but-empty/corrupt layout falls back to the
    // custom defaults, like CustomVirtualGamepad.
    if (!defs.length) defs = getDefaultButtons(W, H);
  } else {
    // No custom layout: the app renders VirtualGamepad, whose
    // anchors differ from the custom defaults.
    defs = getStandardButtons(W, H);
  }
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
      for (const [segName, idx, glyph, style] of segs) {
        const seg = el('button', 'dpad-seg', glyph);
        seg.style.cssText = style;
        seg.setAttribute('aria-label',
          { DU: 'DPadUp', DL: 'DPadLeft', DR: 'DPadRight', DD: 'DPadDown' }[segName]);
        bindPress(seg, idx);
        d.appendChild(seg);
      }
      pad.appendChild(d);
      continue;
    }
    if (def.name === 'LeftStick' || def.name === 'RightStick') {
      const stick = el('div', 'pad-stick');
      stick.setAttribute('aria-label', def.name);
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
    b.setAttribute('aria-label', def.name);
    // The app's GamepadButton box is 40x40 at scale 1.
    const w = (def.width || 40) * (def.scale || 1);
    const h = (def.height || 40) * (def.scale || 1);
    b.style.left = def.x + 'px'; b.style.top = def.y + 'px';
    b.style.width = w + 'px'; b.style.height = h + 'px';
    bindPress(b, index);
    pad.appendChild(b);
  }
}
// Rotation/resize mid-stream: the app re-derives the pad layout
// from the new window size (useWindowDimensions); rebuild so
// anchors follow instead of freezing the start size.
window.addEventListener('resize', () => {
  if (!streamCtx) return;
  buildVirtualPad();
  applyVpadVisibility();
});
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
// The bundle consumes the app's named gpState shape (src/common/
// gamepadState.ts) through {type:'gamepad', value} posts. The app's
// bridge sends on change only. gpState stick Y is DOWN-positive:
// the bundle maps Gamepad-API axes[1]/[3] (down-positive) straight
// into ThumbYAxis and negates only when writing the wire frame,
// and the app's physical path sends -leftStickY (converting
// GCController's up-positive axis to down-positive). Both web
// inputs already report down-positive — the virtual stick's dy
// (finger below centre = positive) and navigator.getGamepads
// axes — so Y passes through unnegated. (Negating here inverted
// both sticks vertically, owner-hit live 2026-12-10; the app's
// own virtual-stick handler has the same sign error, copied
// faithfully until now.)
const GP_BUTTON_FIELDS = {
  0: 'A', 1: 'B', 2: 'X', 3: 'Y', 4: 'LeftShoulder', 5: 'RightShoulder',
  6: 'LeftTrigger', 7: 'RightTrigger', 8: 'View', 9: 'Menu',
  10: 'LeftThumb', 11: 'RightThumb', 12: 'DPadUp', 13: 'DPadDown',
  14: 'DPadLeft', 15: 'DPadRight', 16: 'Nexus',
};
let lastGpStateJson = '';
function buildGpState() {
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
  const processed = processAxes(axes);
  const state = {
    A: 0, B: 0, X: 0, Y: 0, LeftShoulder: 0, RightShoulder: 0,
    LeftTrigger: 0, RightTrigger: 0, View: 0, Menu: 0, LeftThumb: 0,
    RightThumb: 0, DPadUp: 0, DPadDown: 0, DPadLeft: 0, DPadRight: 0,
    Nexus: 0,
    LeftThumbXAxis: processed[0] || 0, LeftThumbYAxis: processed[1] || 0,
    RightThumbXAxis: processed[2] || 0, RightThumbYAxis: processed[3] || 0,
  };
  for (const [idx, field] of Object.entries(GP_BUTTON_FIELDS)) {
    state[field] = buttons[Number(idx)] || 0;
  }
  return state;
}
function startGpLoop() {
  stopGpLoop();
  lastGpStateJson = '';
  gpTimer = setInterval(() => {
    if (!streamCtx) return;
    const state = buildGpState();
    const json = JSON.stringify(state);
    if (json === lastGpStateJson) return;
    lastGpStateJson = json;
    postToPlayer('gamepad', state);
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
  renderHome();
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
    showView(view === 'achievement' ? 'achievements' : (TAB_OF_VIEW[view] || 'home'));
  }));

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !signedIn) return;
  const snap = loadSnapshot();
  const age = snap && snap.savedAt ? Date.now() - snap.savedAt : Infinity;
  if (age > 15 * 60 * 1000) refreshCatalog();
  else if (catalogLoaded && !sectionLists.recent.length) refreshRecent();
  if (planResult.kind === 'unknown') refreshPlan();
});
applyTheme();
renderSettings();
boot();
