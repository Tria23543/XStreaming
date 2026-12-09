// v6.3.26: performance profile of the two flows Glenda flagged
// (2026-12-09): cold start -> Consoles usable ("Checking login
// status...") and the Xcloud tab's bare-spinner wait, plus the
// return-from-stream refresh and the connectivity-flap re-check.
//
// Method: the REAL App (real Home/Cloud/Stream screens, real
// Authentication, real Xal, real TokenStore) runs against a fake
// axios transport in which EVERY request costs the same simulated
// latency (40 ms unless a scenario overrides it) and is recorded
// on a timeline. With uniform per-request latency, elapsed time to
// first content is (serial rounds on the critical path) x latency,
// so the profile reports both: the request list with start/end
// offsets, the critical-path depth (longest chain of requests
// that had to wait for a predecessor), and the measured wall
// clock. On-device latencies of 300-800 ms per request multiply
// the round counts, not the structure.
//
// The assertions encode the post-fix critical path (see
// FIXES-V6326-2026-12-09.md for the before/after numbers). The
// DEPTH bounds are the structural assertions — they count serial
// network rounds and cannot pass by timing luck. Wall-clock
// times are LOGGED but never asserted: they include the lab's
// mount/render overhead and inflate several-fold when the full
// suite runs suites in parallel workers, so they are a relative
// measure between profile runs, not an invariant.

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function expectAtMost(actual: number, max: number, label: string) {
  console.log(`[profile] ${label}: ${actual} (bound ${max})`);
  expect(actual).toBeLessThanOrEqual(max);
}

function expectPresent(present: boolean, label: string) {
  console.log(`[profile] ${label}: ${present ? 'present' : 'ABSENT'}`);
  expect(present).toBe(true);
}

// ------------------------------------------------------------------
// Scenario state (mock-prefixed so the jest.mock factories below
// may close over it; every scenario re-seeds it)
// ------------------------------------------------------------------

type ReqEntry = {method: string; url: string; start: number; end: number};

const mockTransport = {
  latencyMs: 40,
  failOauth: false,
  // v6.3.28 scenario O: while armed, the xcloud GSSV login
  // requests (primary and f2p fallback) never answer, so the
  // sign-in flow cannot conclude — the tab's token wait runs
  // out with no concluded state either way.
  hangXcloudMint: false,
  // v6.3.28 scenario P: while armed, the Sisu authenticate
  // call (the one that produces the sign-in redirect) fails,
  // so Home's login prompt cannot store a redirect.
  failSisuAuthenticate: false,
  log: [] as ReqEntry[],
  reset() {
    this.log = [];
    this.failOauth = false;
    this.hangXcloudMint = false;
    this.failSisuAuthenticate = false;
  },
  async handle(method: string, url: string, body?: any) {
    const start = Date.now();
    const entry: ReqEntry = {method, url, start, end: start};
    this.log.push(entry);
    while (
      this.hangXcloudMint &&
      (url.includes('xgpuweb.gssv-play-prod') ||
        url.includes('xgpuwebf2p.gssv-play-prod'))
    ) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    await new Promise(resolve => setTimeout(resolve, this.latencyMs));
    entry.end = Date.now();
    if (this.failOauth && url.includes('oauth20_token.srf')) {
      // Scenario E: the stored refresh token has been revoked —
      // Microsoft answers the refresh with a 400 invalid_grant.
      const err: any = new Error('Request failed with status code 400');
      err.response = {status: 400, data: {error: 'invalid_grant'}};
      throw err;
    }
    if (
      this.failSisuAuthenticate &&
      url === 'https://sisu.xboxlive.com/authenticate'
    ) {
      // Scenario P: the Sisu authenticate call fails, so no
      // sign-in redirect can be produced or stored.
      const err: any = new Error('Request failed with status code 503');
      err.response = {status: 503, data: {}};
      throw err;
    }
    return {status: 200, headers: {}, data: mockRoute(url, body), config: {}};
  },
};

let mockKeychainBlob: string | null = null;

const mockNetInfoListeners: Array<(state: any) => void> = [];

const FUTURE = () => new Date(Date.now() + 2 * 3600 * 1000).toISOString();
const UHS = 'UHS1';

// v6.3.27: the owner identity the mocked Microsoft endpoints put
// in their token claims. Scenario G2 mints for a DIFFERENT account
// than the seeded snapshot to drive the account-switch drop.
let mockClaimsUhs = UHS;

function jwtPart(token: string, withClaims: boolean) {
  return {
    Token: token,
    NotAfter: FUTURE(),
    ...(withClaims
      ? {DisplayClaims: {xui: [{uhs: mockClaimsUhs, gtg: 'PerfTester'}]}}
      : {}),
  };
}

function gssvData(gsToken: string) {
  return {
    gsToken,
    durationInSeconds: 3600,
    offeringSettings: {
      regions: [
        {
          name: 'default',
          isDefault: true,
          baseUri: 'https://xgpuweb.gssv-play-prod.xboxlive.com',
        },
      ],
    },
  };
}

const TITLE_IDS = Array.from({length: 450}, (_, i) =>
  'P' + String(i + 1).padStart(4, '0'),
);

function mockRoute(url: string, body?: any): any {
  if (url === 'https://login.live.com/oauth20_token.srf') {
    const text = typeof body === 'string' ? body : JSON.stringify(body || {});
    if (text.includes('PURPOSE_XBOX_CLOUD_CONSOLE_TRANSFER_TOKEN')) {
      // The console-transfer exchange issues NO access_token
      // (v6.3.22): its product is the lpt.
      return {lpt: 'lpt-token', refresh_token: 'RT', user_id: '1'};
    }
    return {access_token: 'AT2', refresh_token: 'RT2', expires_in: 3600};
  }
  if (url.includes('device.auth.xboxlive.com')) {
    return jwtPart('device-jwt', false);
  }
  if (url === 'https://sisu.xboxlive.com/authenticate') {
    // The Sisu authenticate reply carries the Microsoft OAuth
    // URL Home's login prompt (and, v6.3.28, the Cloud tab's
    // sign-in button) navigates to.
    return {
      MsaOauthRedirect:
        'https://login.live.com/oauth20_authorize.srf?mock=1',
    };
  }
  if (url === 'https://sisu.xboxlive.com/authorize') {
    return {
      TitleToken: jwtPart('sisu-title', false),
      UserToken: jwtPart('sisu-user', true),
      AuthorizationToken: jwtPart('sisu-auth', true),
    };
  }
  if (url === 'https://xsts.auth.xboxlive.com/xsts/authorize') {
    return jwtPart('xsts-token', true);
  }
  if (url.includes('xhome.gssv-play-prod.xboxlive.com/v2/login/user')) {
    return gssvData('gs-home');
  }
  if (url.includes('xgpuweb.gssv-play-prod.xboxlive.com/v2/login/user')) {
    return gssvData('gs-cloud');
  }
  if (url.includes('/v5/sessions/') && url.endsWith('/play')) {
    return {sessionPath: '/v5/sessions/cloud/SESSION1'};
  }
  if (url.includes('/v5/sessions/') && url.endsWith('/state')) {
    return {state: 'Provisioned'};
  }
  if (url.includes('/v5/sessions/') && url.endsWith('/configuration')) {
    return {configuration: {}};
  }
  if (url.includes('profile.xboxlive.com')) {
    return {
      profileUsers: [
        {
          settings: [
            {id: 'Gamertag', value: 'PerfTester'},
            {id: 'GameDisplayName', value: 'Perf Tester'},
          ],
        },
      ],
    };
  }
  if (url.includes('xccs.xboxlive.com')) {
    return {
      result: [
        {
          id: 'console-1',
          name: 'Test Console',
          consoleType: 'XboxSeriesX',
          powerState: 'On',
        },
      ],
    };
  }
  if (url.includes('emerald.xboxservices.com')) {
    return {entitlements: {}, recurrences: []};
  }
  if (url.includes('/v2/titles/mru')) {
    return {results: [{details: {productId: 'P0001'}}]};
  }
  if (url.includes('/v2/titles')) {
    return {results: TITLE_IDS.map(id => ({details: {productId: id}}))};
  }
  if (url.includes('catalog.gamepass.com/sigls')) {
    return [{id: 'P0001'}, {id: 'P0002'}];
  }
  if (url.includes('catalog.gamepass.com/v3/products')) {
    const ids: string[] =
      body && Array.isArray(body.Products) ? body.Products : [];
    const products: Record<string, any> = {};
    ids.forEach(id => {
      products[id] = {
        ProductTitle: 'Game ' + id.slice(1),
        PublisherName: 'Perf Publisher',
        Image_Tile: {URL: '//example.com/tile.png'},
      };
    });
    return {Products: products};
  }
  if (url.includes('cdn.jsdelivr.net')) {
    return {Products: []};
  }
  return {};
}

function buildTokenBlob(tokenUpdateTime: number): string {
  return JSON.stringify({
    userToken: {
      access_token: 'AT0',
      refresh_token: 'RT0',
      expires_in: 3600,
      expires_on: FUTURE(),
    },
    sisuToken: {
      TitleToken: jwtPart('stored-title', false),
      UserToken: jwtPart('stored-user', true),
      AuthorizationToken: jwtPart('stored-auth', true),
    },
    tokenUpdateTime,
  });
}

// Scenario E: the same stored login, but every expiry in the past
// — the session has expired and (with the transport's failOauth
// arm) the refresh token has been revoked, so the silent refresh
// must fail and drop the app to the logged-out state.
function buildExpiredTokenBlob(): string {
  const PAST = () => new Date(Date.now() - 3600 * 1000).toISOString();
  const pastPart = (token: string, withClaims: boolean) => ({
    Token: token,
    NotAfter: PAST(),
    ...(withClaims
      ? {DisplayClaims: {xui: [{uhs: UHS, gtg: 'PerfTester'}]}}
      : {}),
  });
  return JSON.stringify({
    userToken: {
      access_token: 'AT0',
      refresh_token: 'RT0',
      expires_in: 3600,
      expires_on: PAST(),
    },
    sisuToken: {
      TitleToken: pastPart('stored-title', false),
      UserToken: pastPart('stored-user', true),
      AuthorizationToken: pastPart('stored-auth', true),
    },
    tokenUpdateTime: Date.now(),
  });
}

// ------------------------------------------------------------------
// Module mocks (the appRender.test.tsx set, plus axios / keychain /
// NetInfo scenario control)
// ------------------------------------------------------------------

jest.mock('axios', () => {
  const instance = {
    get: (url: string, _config?: any) => mockTransport.handle('GET', url),
    post: (url: string, data?: any, _config?: any) =>
      mockTransport.handle('POST', url, data),
    put: (url: string, data?: any, _config?: any) =>
      mockTransport.handle('PUT', url, data),
    delete: (url: string, _config?: any) => mockTransport.handle('DELETE', url),
    interceptors: {
      request: {use: jest.fn(), eject: jest.fn()},
      response: {use: jest.fn(), eject: jest.fn()},
    },
  };
  const ax: any = {
    ...instance,
    create: () => instance,
    isAxiosError: () => false,
    defaults: {headers: {common: {}}},
  };
  return {__esModule: true, default: ax, ...ax};
});

jest.mock('react-native-keychain', () => ({
  ACCESSIBLE: {
    AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 'AfterFirstUnlockThisDeviceOnly',
    AFTER_FIRST_UNLOCK: 'AfterFirstUnlock',
    ALWAYS: 'Always',
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'WhenUnlockedThisDeviceOnly',
    WHEN_UNLOCKED: 'WhenUnlocked',
    WHEN_PASSCODE_SET_THIS_DEVICE_ONLY: 'WhenPasscodeSetThisDeviceOnly',
  },
  SECURITY_LEVEL: {ANY: 'ANY', SECURE_SOFTWARE: 'SECURE_SOFTWARE'},
  setGenericPassword: jest.fn(async () => ({service: 'mock'})),
  getGenericPassword: jest.fn(async () =>
    mockKeychainBlob
      ? {username: 'xstreaming', password: mockKeychainBlob}
      : false,
  ),
  resetGenericPassword: jest.fn(async () => true),
  getSupportedBiometryType: jest.fn(async () => null),
}));

jest.mock('@react-native-community/netinfo', () => ({
  __esModule: true,
  default: {
    fetch: jest.fn(async () => ({isConnected: true, type: 'wifi'})),
    addEventListener: jest.fn((cb: (state: any) => void) => {
      mockNetInfoListeners.push(cb);
      return () => {};
    }),
    configure: jest.fn(),
    useNetInfo: () => ({isConnected: true}),
  },
  useNetInfo: () => ({isConnected: true}),
}));

jest.mock('react-native-splash-screen', () => ({
  hide: jest.fn(),
  show: jest.fn(),
}));

jest.mock('react-native-mmkv', () => {
  class MockMMKV {
    private map = new Map<string, unknown>();
    getString(key: string) {
      const v = this.map.get(key);
      return typeof v === 'string' ? v : undefined;
    }
    getNumber(key: string) {
      const v = this.map.get(key);
      return typeof v === 'number' ? v : undefined;
    }
    getBoolean(key: string) {
      const v = this.map.get(key);
      return typeof v === 'boolean' ? v : undefined;
    }
    getBuffer(key: string) {
      const v = this.map.get(key);
      return v instanceof Uint8Array ? v : undefined;
    }
    set(key: string, value: unknown) {
      this.map.set(key, value);
    }
    delete(key: string) {
      this.map.delete(key);
    }
    contains(key: string) {
      return this.map.has(key);
    }
    getAllKeys() {
      return [...this.map.keys()];
    }
    clearAll() {
      this.map.clear();
    }
  }
  return {
    MMKV: MockMMKV,
    createMMKV: () => new MockMMKV(),
    useMMKVString: () => [undefined, jest.fn(), jest.fn()],
    useMMKVNumber: () => [undefined, jest.fn(), jest.fn()],
    useMMKVBoolean: () => [undefined, jest.fn(), jest.fn()],
    useMMKVObject: () => [undefined, jest.fn(), jest.fn()],
    useMMKVListener: jest.fn(),
  };
});

jest.mock('react-native-ssl-public-key-pinning', () => ({
  initializeSslPinning: jest.fn(() => Promise.resolve()),
  addSslPinningErrorListener: jest.fn(() => ({remove: jest.fn()})),
  isSslPinningAvailable: jest.fn(() => true),
}));

jest.mock('@react-native-cookies/cookies', () => ({
  __esModule: true,
  default: {
    get: jest.fn(async () => ({})),
    getAll: jest.fn(async () => ({})),
    set: jest.fn(async () => true),
    clearAll: jest.fn(async () => true),
    removeSessionCookies: jest.fn(async () => true),
    flush: jest.fn(async () => true),
  },
}));

jest.mock('@react-native-community/slider', () => {
  const {View: V} = require('react-native');
  return {__esModule: true, default: (props: any) => <V {...props} />};
});

jest.mock('react-native-gesture-handler', () => {
  const {View: V} = require('react-native');
  const makeGesture = (): any =>
    new Proxy(function () {}, {
      get: (_t, prop) => {
        if (prop === 'then') {
          return undefined;
        }
        return () => makeGesture();
      },
      apply: () => makeGesture(),
    });
  return {
    Gesture: {
      Pan: () => makeGesture(),
      Tap: () => makeGesture(),
      LongPress: () => makeGesture(),
      Exclusive: () => makeGesture(),
      Race: () => makeGesture(),
      Simultaneous: () => makeGesture(),
    },
    GestureDetector: ({children}: any) => <V>{children}</V>,
    GestureHandlerRootView: ({children, style}: any) => (
      <V style={style}>{children}</V>
    ),
    PanGestureHandler: ({children}: any) => <V>{children}</V>,
    TapGestureHandler: ({children}: any) => <V>{children}</V>,
    State: {UNDETERMINED: 0, BEGAN: 2, ACTIVE: 4, END: 5},
    Directions: {RIGHT: 1, LEFT: 2, UP: 4, DOWN: 8},
  };
});

jest.mock('react-native-screens', () => {
  const R = require('react');
  const passthrough =
    (name: string) =>
    ({children, ...props}: any) =>
      R.createElement(name, props, children);
  return {
    enableScreens: jest.fn(),
    enableFreeze: jest.fn(),
    screensEnabled: () => true,
    Screen: passthrough('RNSScreen'),
    ScreenContainer: passthrough('RNSScreenContainer'),
    NativeScreen: passthrough('RNSScreen'),
    NativeScreenContainer: passthrough('RNSScreenContainer'),
    NativeScreenNavigationContainer: passthrough('RNSScreenContainer'),
    ScreenStack: passthrough('RNSScreenStack'),
    ScreenStackHeaderConfig: () => null,
    ScreenStackHeaderBackButtonImage: () => null,
    ScreenStackHeaderLeftView: () => null,
    ScreenStackHeaderRightView: () => null,
    ScreenStackHeaderCenterView: () => null,
    ScreenStackHeaderSearchBarView: () => null,
    FullWindowOverlay: ({children}: any) => <>{children}</>,
    SearchBar: () => null,
  };
});

jest.mock('react-native-safe-area-context', () => {
  const R = require('react');
  const {View: V} = require('react-native');
  const insets = {top: 0, bottom: 0, left: 0, right: 0};
  const frame = {x: 0, y: 0, width: 390, height: 844};
  const SafeAreaInsetsContext = R.createContext(insets);
  const SafeAreaFrameContext = R.createContext(frame);
  return {
    SafeAreaProvider: ({children}: any) => (
      <SafeAreaInsetsContext.Provider value={insets}>
        <SafeAreaFrameContext.Provider value={frame}>
          {children}
        </SafeAreaFrameContext.Provider>
      </SafeAreaInsetsContext.Provider>
    ),
    SafeAreaView: V,
    SafeAreaInsetsContext,
    SafeAreaFrameContext,
    useSafeAreaInsets: () => insets,
    useSafeAreaFrame: () => frame,
    initialWindowMetrics: {insets, frame},
  };
});

jest.mock('react-native-svg', () => {
  const {View: V} = require('react-native');
  const stub = (props: any) => <V {...props} />;
  return {
    __esModule: true,
    default: stub,
    Svg: stub,
    SvgXml: stub,
    SvgUri: stub,
    Circle: stub,
    Rect: stub,
    Path: stub,
    G: stub,
    Line: stub,
    Polygon: stub,
    Polyline: stub,
    Text: stub,
    TSpan: stub,
    Defs: stub,
    LinearGradient: stub,
    RadialGradient: stub,
    Stop: stub,
    ClipPath: stub,
    Mask: stub,
    Use: stub,
    Image: stub,
  };
});

jest.mock('react-native-webview', () => {
  const {Component} = require('react');
  const {View: V} = require('react-native');
  class WebView extends Component<any> {
    postMessage = jest.fn();
    requestFocus = jest.fn();
    render() {
      return <V {...this.props} />;
    }
  }
  return {WebView};
});

jest.mock('react-native-fast-image', () => {
  const {View: V} = require('react-native');
  const FastImage = (props: any) => <V {...props} />;
  (FastImage as any).preload = jest.fn();
  (FastImage as any).resizeMode = {
    contain: 'contain',
    cover: 'cover',
    stretch: 'stretch',
    center: 'center',
  };
  (FastImage as any).priority = {low: 'low', normal: 'normal', high: 'high'};
  (FastImage as any).cacheControl = {
    immutable: 'immutable',
    web: 'web',
    cacheOnly: 'cacheOnly',
  };
  return {__esModule: true, default: FastImage};
});

jest.mock('react-native-edge-to-edge', () => ({
  SystemBars: () => null,
  SystemBarsStyle: {light: 'light', dark: 'dark', auto: 'auto'},
}));

jest.mock('react-native-orientation-locker', () => ({
  __esModule: true,
  default: {
    lockToPortrait: jest.fn(),
    lockToLandscape: jest.fn(),
    lockToLandscapeLeft: jest.fn(),
    lockToLandscapeRight: jest.fn(),
    lockToPortraitUpsideDown: jest.fn(),
    unlockAllOrientations: jest.fn(),
    getOrientation: jest.fn((cb: (o: string) => void) => cb('PORTRAIT')),
    getDeviceOrientation: jest.fn((cb: (o: string) => void) =>
      cb('PORTRAIT'),
    ),
    addOrientationListener: jest.fn(),
    removeOrientationListener: jest.fn(),
    addDeviceOrientationListener: jest.fn(),
    removeDeviceOrientationListener: jest.fn(),
    isLocked: jest.fn(() => false),
  },
}));

jest.mock('react-native-restart', () => ({
  __esModule: true,
  default: {Restart: jest.fn(), restart: jest.fn()},
}));

jest.mock('react-native-draggable', () => {
  const {View: V} = require('react-native');
  return {
    __esModule: true,
    default: ({children, ...props}: any) => <V {...props}>{children}</V>,
  };
});

jest.mock('react-native-loading-spinner-overlay', () => ({
  __esModule: true,
  default: () => null,
}));

jest.mock('react-native-vector-icons/Ionicons', () => {
  const {Text: T} = require('react-native');
  const Icon = (props: any) => <T {...props}>icon</T>;
  (Icon as any).getImageSource = jest.fn(async () => ({}));
  (Icon as any).getImageSourceSync = jest.fn(() => ({}));
  (Icon as any).loadFont = jest.fn(async () => true);
  (Icon as any).hasIcon = jest.fn(() => true);
  return {__esModule: true, default: Icon};
});
jest.mock('react-native-vector-icons/MaterialCommunityIcons', () => {
  const {Text: T} = require('react-native');
  const Icon = (props: any) => <T {...props}>icon</T>;
  (Icon as any).getImageSource = jest.fn(async () => ({}));
  (Icon as any).getImageSourceSync = jest.fn(() => ({}));
  (Icon as any).loadFont = jest.fn(async () => true);
  (Icon as any).hasIcon = jest.fn(() => true);
  return {__esModule: true, default: Icon};
});
jest.mock('react-native-vector-icons/MaterialIcons', () => {
  const {Text: T} = require('react-native');
  const Icon = (props: any) => <T {...props}>icon</T>;
  (Icon as any).getImageSource = jest.fn(async () => ({}));
  (Icon as any).getImageSourceSync = jest.fn(() => ({}));
  (Icon as any).loadFont = jest.fn(async () => true);
  (Icon as any).hasIcon = jest.fn(() => true);
  return {__esModule: true, default: Icon};
});

// ------------------------------------------------------------------
// Scenario machinery. Every scenario runs against a FRESH module
// registry (jest.resetModules + fresh requires) so the redux
// store, the MMKV instances and the Xal token caches are all at
// their cold-start state, exactly like a fresh app launch.
// ------------------------------------------------------------------

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

type Ctx = {
  TestRenderer: any;
  renderer: any;
  root: any;
  t0: number;
};

async function startScenario(opts: {
  tokenUpdateTime: number;
  latencyMs?: number;
  seedCatalog?: boolean;
  // v6.3.27 options:
  seedStaleCatalog?: boolean; // catalog cache aged past its 6 h TTL
  seedMarkerOwner?: string; // session marker for this owner
  seedSnapshotOwner?: string; // startup snapshot for this owner
  expiredSession?: boolean; // expired blob + revoked refresh token
  claimsUhs?: string; // owner the mocked token mints carry
  noSession?: boolean; // v6.3.28: nothing in the keychain at all
  hangXcloudMint?: boolean; // v6.3.28: the xcloud mint never answers
  failSisuAuthenticate?: boolean; // v6.3.28: no redirect can be stored
}): Promise<Ctx> {
  jest.resetModules();
  mockTransport.reset();
  mockTransport.latencyMs = opts.latencyMs ?? 40;
  mockTransport.hangXcloudMint = !!opts.hangXcloudMint;
  mockTransport.failSisuAuthenticate = !!opts.failSisuAuthenticate;
  mockClaimsUhs = opts.claimsUhs ?? UHS;
  if (opts.noSession) {
    mockKeychainBlob = null;
  } else if (opts.expiredSession) {
    mockKeychainBlob = buildExpiredTokenBlob();
    mockTransport.failOauth = true;
  } else {
    mockKeychainBlob = buildTokenBlob(opts.tokenUpdateTime);
  }
  mockNetInfoListeners.length = 0;

  const RN = require('react-native');
  RN.NativeModules.GamepadManager = {
    addListener: jest.fn(),
    removeListeners: jest.fn(),
  };
  RN.NativeModules.FullScreenManager = {
    immersiveModeOn: jest.fn(),
    immersiveModeOff: jest.fn(),
  };
  // v6.3.28 (review H1): the OAuth state must be FRESH per
  // call, as the native implementation is (SecRandomCopyBytes):
  // a constant here would let two different getRedirectUri
  // fetches share one state, hiding exactly the stale-redirect
  // redemption mismatch scenario P pins.
  let randomStateCounter = 0;
  RN.NativeModules.XalManager = {
    nextUUID: () => '00000000-0000-4000-8000-000000000000',
    getKeyX: () => 'perf-key-x',
    getKeyY: () => 'perf-key-y',
    sign: () => 'perf-signature',
    getCodeChallange: () => 'perf-challenge',
    getRandomState: () => 'perf-state-' + ++randomStateCounter,
  };

  if (opts.seedCatalog || opts.seedStaleCatalog) {
    const {saveCatalogCache} = require('../src/store/catalogCache');
    const cachedTitle = {
      productId: 'CACHED1',
      ProductTitle: 'Cached Game 0001',
      PublisherName: 'Perf Publisher',
      Categories: [],
      details: {productId: 'CACHED1', programs: ['GP']},
    };
    saveCatalogCache(
      [cachedTitle],
      {
        popular: [],
        leaving: [],
        mkb: [],
        touch: [],
        newIds: [],
        recentIds: ['CACHED1'],
      },
      UHS,
    );
    if (opts.seedStaleCatalog) {
      // Age the saved copy past the 6 h TTL by rewriting only the
      // meta timestamp (savedAt is not part of the fingerprint).
      const {storage} = require('../src/store/mmkv');
      const meta = JSON.parse(storage.getString('catalog.meta.v1'));
      meta.savedAt = Date.now() - 7 * 3600 * 1000;
      storage.set('catalog.meta.v1', JSON.stringify(meta));
    }
  }

  if (opts.seedMarkerOwner || opts.seedSnapshotOwner) {
    const snapshotStore = require('../src/store/startupSnapshot');
    if (opts.seedSnapshotOwner) {
      snapshotStore.saveStartupSnapshot(
        opts.seedSnapshotOwner,
        {Gamertag: 'PerfTester', GameDisplayName: 'Perf Tester'},
        [
          {
            id: 'snap-console-1',
            name: 'Snapshot Console',
            consoleType: 'XboxSeriesX',
            powerState: 'On',
          },
        ],
      );
    }
    if (opts.seedMarkerOwner) {
      snapshotStore.saveSessionMarker(opts.seedMarkerOwner);
    }
  }

  const React = require('react');
  const TestRenderer = require('react-test-renderer');
  const App = require('../src/App').default;
  const t0 = Date.now();
  let renderer: any;
  await TestRenderer.act(async () => {
    renderer = TestRenderer.create(React.createElement(App));
  });
  return {TestRenderer, renderer, root: renderer.root, t0};
}

async function endScenario(ctx: Ctx) {
  await ctx.TestRenderer.act(async () => {
    ctx.renderer.unmount();
  });
}

function findText(root: any, text: string): boolean {
  return (
    root.findAll(
      (n: any) => n.props && n.props.children === text,
      {deep: true},
    ).length > 0
  );
}

function findTextStartingWith(root: any, prefix: string): boolean {
  return (
    root.findAll(
      (n: any) =>
        n.props &&
        typeof n.props.children === 'string' &&
        n.props.children.startsWith(prefix),
      {deep: true},
    ).length > 0
  );
}

// The pressable ancestor of the node rendering `text` inside the
// given subtree (a Paper Button's label sits several layers
// below the element that carries onPress).
function findPressableWithText(scope: any, text: string): any {
  const textNodes = scope.findAll(
    (n: any) => n.props && n.props.children === text,
    {deep: true},
  );
  for (const node of textNodes) {
    let cur: any = node;
    while (cur) {
      if (cur.props && typeof cur.props.onPress === 'function') {
        return cur;
      }
      cur = cur.parent;
    }
  }
  return null;
}

// Poll (inside act) until findFn() is true; returns the elapsed
// wall clock since t0.
async function pollUntil(
  ctx: Ctx,
  findFn: () => boolean,
  timeoutMs = 15000,
): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await ctx.TestRenderer.act(async () => {
      await sleep(10);
    });
    if (findFn()) {
      return Date.now() - ctx.t0;
    }
    if (Date.now() > deadline) {
      throw new Error('pollUntil timed out');
    }
  }
}

// Longest chain of requests in which each request starts only
// after its predecessor ended (3 ms tolerance for timer jitter):
// the number of serial network rounds before the last of them
// could finish.
function criticalDepth(log: ReqEntry[]): number {
  const sorted = [...log].sort((a, b) => a.start - b.start);
  const depth = new Map<ReqEntry, number>();
  let max = 0;
  for (const r of sorted) {
    let d = 1;
    for (const q of sorted) {
      if (q === r) {
        break;
      }
      if (q.end <= r.start + 3) {
        d = Math.max(d, (depth.get(q) || 1) + 1);
      }
    }
    depth.set(r, d);
    max = Math.max(max, d);
  }
  return max;
}

function shortUrl(url: string): string {
  return url
    .replace('https://', '')
    .replace('xgpuweb.gssv-play-prod.xboxlive.com', 'gssv')
    .replace('xhome.gssv-play-prod.xboxlive.com', 'gssv-home')
    .slice(0, 72);
}

function printTimeline(ctx: Ctx, label: string, fromIndex = 0) {
  const entries = mockTransport.log.slice(fromIndex);
  console.log(
    `[profile] ${label}: ${entries.length} requests, critical depth ` +
      `${criticalDepth(entries)}, max in flight ${maxInFlight(entries)}`,
  );
  entries.forEach(e => {
    console.log(
      `[profile]   +${String(e.start - ctx.t0).padStart(5)}ms ` +
        `${e.method} ${shortUrl(e.url)} (${e.end - e.start}ms)`,
    );
  });
}

function maxInFlight(entries: ReqEntry[]): number {
  let max = 0;
  for (const e of entries) {
    const n = entries.filter(o => o.start <= e.start && o.end > e.start).length;
    max = Math.max(max, n);
  }
  return max;
}

function countRequests(substr: string, fromIndex = 0): number {
  return mockTransport.log
    .slice(fromIndex)
    .filter(e => e.url.includes(substr)).length;
}

function tabNavOf(ctx: Ctx): any {
  const HomeScreen = require('../src/pages/Home').default;
  return ctx.root.findByType(HomeScreen).props.navigation;
}

// ------------------------------------------------------------------
// Scenarios
// ------------------------------------------------------------------

describe('Performance profile (v6.3.26)', () => {
  jest.setTimeout(60000);

  it('A1: cold start, tokens fresh (<1h) -> Consoles content', async () => {
    const ctx = await startScenario({tokenUpdateTime: Date.now()});
    const elapsed = await pollUntil(ctx, () =>
      findText(ctx.root, 'Test Console'),
    );
    printTimeline(ctx, 'A1 cold start (fresh tokens)');
    console.log(`[profile] A1 time to consoles: ${elapsed}ms`);
    // Post-fix critical path: XSTS pair in parallel (1) -> GSSV
    // pair in parallel (2) -> profile+consoles in parallel (3).
    expectAtMost(
      criticalDepth(mockTransport.log),
      3,
      'A1 critical depth (rounds)',
    );
    await endScenario(ctx);
  });

  it('A2: cold start, tokens stale (>1h, refresh path) -> Consoles content', async () => {
    const ctx = await startScenario({
      tokenUpdateTime: Date.now() - 2 * 3600 * 1000,
    });
    const elapsed = await pollUntil(ctx, () =>
      findText(ctx.root, 'Test Console'),
    );
    printTimeline(ctx, 'A2 cold start (refresh path)');
    console.log(`[profile] A2 time to consoles: ${elapsed}ms`);
    // Post-fix: refresh pair (user+device in parallel, 1) -> sisu
    // (2) -> XSTS pair (3) -> GSSV pair (4) -> profile+consoles (5).
    expectAtMost(
      criticalDepth(mockTransport.log),
      5,
      'A2 critical depth (rounds)',
    );
    await endScenario(ctx);
  });

  it('B1: Xcloud opened immediately at cold start (catalog cache miss)', async () => {
    const ctx = await startScenario({tokenUpdateTime: Date.now()});
    // Switch to the Xcloud tab before the auth flow has finished —
    // the state in Glenda's first screenshot.
    await ctx.TestRenderer.act(async () => {
      tabNavOf(ctx).navigate('Cloud');
    });
    const elapsed = await pollUntil(ctx, () =>
      findText(ctx.root, 'Game 0001'),
    );
    printTimeline(ctx, 'B1 Xcloud immediate (cache miss)');
    console.log(`[profile] B1 time to first catalogue title: ${elapsed}ms`);
    // Token at depth 2 (XSTS+GSSV), then getTitles (3), then the
    // hydration batch (4).
    expectAtMost(
      criticalDepth(mockTransport.log),
      4,
      'B1 critical depth (rounds)',
    );
    await endScenario(ctx);
  });

  it('B2: Xcloud with a fresh catalog cache -> cached content, no catalog fetch first', async () => {
    const ctx = await startScenario({
      tokenUpdateTime: Date.now(),
      seedCatalog: true,
    });
    // Let the auth flow complete on Consoles first.
    await pollUntil(ctx, () => findText(ctx.root, 'Test Console'));
    const logAtSwitch = mockTransport.log.length;
    await ctx.TestRenderer.act(async () => {
      tabNavOf(ctx).navigate('Cloud');
    });
    const elapsed = await pollUntil(ctx, () =>
      findText(ctx.root, 'Cached Game 0001'),
    );
    printTimeline(ctx, 'B2 Xcloud (cache hit)', logAtSwitch);
    console.log(`[profile] B2 time to cached title after switch: ${elapsed}ms`);
    // The cached catalogue must be what renders: no titles or
    // product-hydration request may precede it.
    const catalogRequests = mockTransport.log.filter(
      e =>
        e.url.includes('/v2/titles') ||
        e.url.includes('catalog.gamepass.com/v3/products'),
    );
    expectAtMost(
      catalogRequests.length,
      0,
      'B2 catalog requests on a fresh cache hit',
    );
    await endScenario(ctx);
  });

  it('C: return from a stream -> console list stays on screen during the refresh', async () => {
    const ctx = await startScenario({
      tokenUpdateTime: Date.now(),
      latencyMs: 120,
    });
    await pollUntil(ctx, () => findText(ctx.root, 'Test Console'));
    const tabNav = tabNavOf(ctx);
    const stackNav = tabNav.getParent();

    await ctx.TestRenderer.act(async () => {
      stackNav.navigate('Stream', {
        sessionId: 'console-1',
        streamType: 'cloud',
      });
    });

    // Wait for the stream screen's quick menu (the stream page is
    // up by then, as on device).
    const StreamScreen = require('../src/pages/Stream').default;
    const {IconButton, List} = require('react-native-paper');
    await pollUntil(
      ctx,
      () => {
        const streams = ctx.root.findAllByType(StreamScreen);
        if (streams.length === 0) {
          return false;
        }
        return (
          streams[0]
            .findAllByType(IconButton)
            .filter((b: any) => b.props.icon === 'menu').length === 1
        );
      },
      20000,
    );
    const stream = ctx.root.findByType(StreamScreen);
    const menuButton = stream
      .findAllByType(IconButton)
      .filter((b: any) => b.props.icon === 'menu')[0];
    await ctx.TestRenderer.act(async () => {
      menuButton.props.onPress();
    });
    const disconnectItem = ctx.root
      .findAllByType(List.Item)
      .filter((i: any) => i.props.title === 'Disconnect')[0];
    expect(disconnectItem).toBeDefined();
    const logAtExit = mockTransport.log.length;
    await ctx.TestRenderer.act(async () => {
      disconnectItem.props.onPress();
    });

    // Wait until we are back on Main (2 s fallback + exit chain).
    await pollUntil(
      ctx,
      () => stackNav.getState().routes.map((r: any) => r.name).join() === 'Main',
      20000,
    );

    // Sample the whole refresh window: the already-loaded console
    // list must never blank out from under the user.
    let alwaysPresent = true;
    const sampleUntil = Date.now() + 600;
    while (Date.now() < sampleUntil) {
      await ctx.TestRenderer.act(async () => {
        await sleep(10);
      });
      if (!findText(ctx.root, 'Test Console')) {
        alwaysPresent = false;
      }
    }
    printTimeline(ctx, 'C return-from-stream', logAtExit);
    expectPresent(alwaysPresent, 'C console list visible throughout refresh');
    // ...and the refresh itself must still happen (freshness is
    // not the thing being optimised away).
    expect(countRequests('xccs.xboxlive.com', logAtExit)).toBeGreaterThan(0);
    await endScenario(ctx);
  });

  it('D: connectivity flap -> no blank, no redundant profile/consoles refetch', async () => {
    const ctx = await startScenario({tokenUpdateTime: Date.now()});
    await pollUntil(ctx, () => findText(ctx.root, 'Test Console'));
    const logAtFlap = mockTransport.log.length;

    // Wi-Fi flap: down, then back up — the pattern that used to
    // re-run Home's whole sign-in check.
    await ctx.TestRenderer.act(async () => {
      mockNetInfoListeners.forEach(cb => cb({isConnected: false}));
    });
    await ctx.TestRenderer.act(async () => {
      await sleep(30);
    });
    await ctx.TestRenderer.act(async () => {
      mockNetInfoListeners.forEach(cb => cb({isConnected: true}));
    });

    let alwaysPresent = true;
    const sampleUntil = Date.now() + 800;
    while (Date.now() < sampleUntil) {
      await ctx.TestRenderer.act(async () => {
        await sleep(10);
      });
      if (!findText(ctx.root, 'Test Console')) {
        alwaysPresent = false;
      }
    }
    printTimeline(ctx, 'D connectivity flap', logAtFlap);
    expectPresent(alwaysPresent, 'D console list visible throughout flap');
    expectAtMost(
      countRequests('xccs.xboxlive.com', logAtFlap),
      0,
      'D consoles refetches after flap (unchanged web token)',
    );
    expectAtMost(
      countRequests('profile.xboxlive.com', logAtFlap),
      0,
      'D profile refetches after flap (unchanged web token)',
    );
    await endScenario(ctx);
  });

  it('E: expired session + re-login check -> loading feedback is never absent (review B-1)', async () => {
    // Regression guard for the independent review's blocking
    // finding: when the session expires, Home drops to logged-out
    // but KEEPS the loaded consoles in state. A later check (the
    // re-login path runs the same loading state) must still show
    // the spinner + status text — an early v6.3.26 draft gated the
    // overlay on the console list, which left exactly this state
    // as a blank screen with no feedback at all.
    const realDateNow = Date.now.bind(Date);
    let nowOffset = 0;
    const nowSpy = jest
      .spyOn(Date, 'now')
      .mockImplementation(() => realDateNow() + nowOffset);
    try {
      const ctx = await startScenario({
        tokenUpdateTime: Date.now(),
        latencyMs: 120,
      });
      const RN = require('react-native');
      jest.spyOn(RN.Alert, 'alert').mockImplementation(() => {});
      await pollUntil(ctx, () => findText(ctx.root, 'Test Console'));

      const findNoConsoles = () =>
        ctx.root.findAll(
          (n: any) =>
            n.props &&
            typeof n.props.children === 'string' &&
            n.props.children.startsWith('No consoles found'),
          {deep: true},
        ).length > 0;
      const flap = async () => {
        await ctx.TestRenderer.act(async () => {
          mockNetInfoListeners.forEach(cb => cb({isConnected: false}));
        });
        await ctx.TestRenderer.act(async () => {
          await sleep(30);
        });
        await ctx.TestRenderer.act(async () => {
          mockNetInfoListeners.forEach(cb => cb({isConnected: true}));
        });
      };

      // Expire the stored session and revoke the refresh token,
      // then flap: the silent refresh fails and the app drops to
      // logged-out — with the console list still in Home's state.
      mockTransport.failOauth = true;
      mockKeychainBlob = buildExpiredTokenBlob();
      await flap();
      await pollUntil(ctx, () => findNoConsoles());

      // Step past the 30 s first-failure cooldown (P5-09) so the
      // next check starts a real, slow refresh flow again, then
      // flap once more and sample DURING that flow: Home is
      // logged out, loading, consoles retained — the spinner text
      // must be on screen.
      nowOffset += 31 * 1000;
      await flap();
      await ctx.TestRenderer.act(async () => {
        await sleep(50);
      });
      expectPresent(
        findText(ctx.root, 'Checking login status...'),
        'E loading feedback visible during re-login check (logged out, consoles retained)',
      );

      // Let the second flow fail and settle before teardown —
      // including promptLogin's getRedirectUri chain (device +
      // sisu rounds still in flight when the logged-out UI first
      // appears); draining it here keeps its completion from
      // landing after the renderer unmounts.
      await pollUntil(ctx, () => findNoConsoles());
      await ctx.TestRenderer.act(async () => {
        await sleep(800);
      });
      await endScenario(ctx);
    } finally {
      nowSpy.mockRestore();
    }
  });
});

// ------------------------------------------------------------------
// v6.3.27: the startup snapshot. The .26 pass shortened the auth
// chain; on Glenda's 4G each remaining round still costs seconds,
// so the screens she photographed were gated on the chain itself.
// These scenarios pin the structural fix: first paint is LOCAL
// (zero completed network rounds), the snapshot is account-gated,
// the failure route drops it, and the banner stays live-verified.
// ------------------------------------------------------------------

describe('Startup snapshot (v6.3.27)', () => {
  jest.setTimeout(60000);

  it('F: cold start with snapshot -> content paints before any network round completes', async () => {
    const ctx = await startScenario({
      tokenUpdateTime: Date.now(),
      latencyMs: 1000,
      seedMarkerOwner: UHS,
      seedSnapshotOwner: UHS,
    });
    // Far less than one 1000 ms round: whatever is on screen now
    // was painted locally.
    await ctx.TestRenderer.act(async () => {
      await sleep(80);
    });
    expectPresent(
      findText(ctx.root, 'Snapshot Console'),
      'F snapshot console painted at first paint',
    );
    expectPresent(
      !findText(ctx.root, 'Checking login status...'),
      'F login-check overlay absent over snapshot content',
    );
    const completedRounds = mockTransport.log.filter(
      e => e.end > e.start,
    ).length;
    expectAtMost(
      completedRounds,
      0,
      'F completed network rounds before first content',
    );
    // Fresh data still lands in the background and replaces the
    // snapshot — and becomes the new persisted snapshot.
    await pollUntil(ctx, () => findText(ctx.root, 'Test Console'), 20000);
    expectPresent(
      !findText(ctx.root, 'Snapshot Console'),
      'F snapshot replaced by fresh data',
    );
    const snap =
      require('../src/store/startupSnapshot').loadStartupSnapshot();
    expect(snap && snap.consoles[0] && snap.consoles[0].name).toBe(
      'Test Console',
    );
    printTimeline(ctx, 'F cold start (snapshot)');
    await endScenario(ctx);
  });

  it('G: snapshot/marker owner disagreement -> snapshot never renders', async () => {
    const ctx = await startScenario({
      tokenUpdateTime: Date.now(),
      seedMarkerOwner: 'OTHER-UHS',
      seedSnapshotOwner: UHS,
    });
    let snapshotSeen = false;
    const deadline = Date.now() + 12000;
    while (!findText(ctx.root, 'Test Console') && Date.now() < deadline) {
      await ctx.TestRenderer.act(async () => {
        await sleep(10);
      });
      if (findText(ctx.root, 'Snapshot Console')) {
        snapshotSeen = true;
      }
    }
    expectPresent(
      findText(ctx.root, 'Test Console'),
      'G fresh consoles load normally',
    );
    expect(snapshotSeen).toBe(false);
    await endScenario(ctx);
  });

  it('G2: auth completes for a different account -> snapshot dropped, fresh data lands', async () => {
    const ctx = await startScenario({
      tokenUpdateTime: Date.now(),
      latencyMs: 200,
      seedMarkerOwner: 'OLD-UHS',
      seedSnapshotOwner: 'OLD-UHS',
      claimsUhs: 'NEW-UHS',
    });
    // The OLD account's snapshot paints first — at mount it IS
    // the stored session, per the marker's attestation...
    await pollUntil(ctx, () => findText(ctx.root, 'Snapshot Console'));
    // ...then the completion for NEW-UHS drops it BEFORE the
    // fresh fetch lands: the drop is pinned by ordering, not just
    // by the end state (a fetch-replaces-it implementation would
    // leave the foreign snapshot up for the whole fetch window).
    await pollUntil(ctx, () => !findText(ctx.root, 'Snapshot Console'));
    expectPresent(
      !findText(ctx.root, 'Test Console'),
      'G2 snapshot dropped before fresh data lands',
    );
    await pollUntil(ctx, () => findText(ctx.root, 'Test Console'));
    const snap =
      require('../src/store/startupSnapshot').loadStartupSnapshot();
    expect(snap && snap.owner).toBe('NEW-UHS');
    await endScenario(ctx);
  });

  it('H: logout wipes the snapshot, the marker and the catalog cache', async () => {
    const ctx = await startScenario({
      tokenUpdateTime: Date.now(),
      seedMarkerOwner: UHS,
      seedSnapshotOwner: UHS,
      seedCatalog: true,
    });
    const RN = require('react-native');
    const alertSpy = jest
      .spyOn(RN.Alert, 'alert')
      .mockImplementation(() => {});
    await pollUntil(ctx, () => findText(ctx.root, 'Test Console'));
    await ctx.TestRenderer.act(async () => {
      tabNavOf(ctx).navigate('Settings');
    });
    const SettingItem = require('../src/components/SettingItem').default;
    const logoutRow = ctx.root
      .findAllByType(SettingItem)
      .find((i: any) => i.props.title === 'Logout');
    expect(logoutRow).toBeDefined();
    await ctx.TestRenderer.act(async () => {
      logoutRow.props.onPress();
    });
    const alertCall = alertSpy.mock.calls.find(
      c => c[1] === 'Do you want to logout?',
    );
    expect(alertCall).toBeDefined();
    const confirm = (alertCall![2] as any[]).find(b => b.text === 'Confirm');
    await ctx.TestRenderer.act(async () => {
      await confirm.onPress();
    });
    const snapshotStore = require('../src/store/startupSnapshot');
    expect(snapshotStore.loadStartupSnapshot()).toBeNull();
    expect(snapshotStore.loadSessionMarker()).toBeNull();
    const {loadCatalogCache} = require('../src/store/catalogCache');
    expect(loadCatalogCache()).toBeNull();
    await endScenario(ctx);
  });

  it('I: snapshot paints, session definitively fails -> logged-out UI, snapshot dropped', async () => {
    const ctx = await startScenario({
      tokenUpdateTime: Date.now(),
      latencyMs: 120,
      seedMarkerOwner: UHS,
      seedSnapshotOwner: UHS,
      expiredSession: true,
    });
    const RN = require('react-native');
    jest.spyOn(RN.Alert, 'alert').mockImplementation(() => {});
    // The snapshot paints first — the failure is not known yet.
    await pollUntil(ctx, () => findText(ctx.root, 'Snapshot Console'));
    const findNoConsoles = () =>
      ctx.root.findAll(
        (n: any) =>
          n.props &&
          typeof n.props.children === 'string' &&
          n.props.children.startsWith('No consoles found'),
        {deep: true},
      ).length > 0;
    // The revoked refresh fails -> the failure route drops the
    // snapshot view and the logged-out UI is what remains.
    await pollUntil(ctx, findNoConsoles);
    expectPresent(
      !findText(ctx.root, 'Snapshot Console'),
      'I snapshot content dropped on the failure route',
    );
    expectPresent(findNoConsoles(), 'I logged-out UI shown');
    printTimeline(ctx, 'I failure route (snapshot seeded)');
    // Drain the login-prompt chain before teardown (as in E).
    await ctx.TestRenderer.act(async () => {
      await sleep(800);
    });
    await endScenario(ctx);
  });

  it('J: Xcloud stale catalog + marker -> paints from cache pre-token; banner stays live-verified', async () => {
    const ctx = await startScenario({
      tokenUpdateTime: Date.now(),
      latencyMs: 1000,
      seedMarkerOwner: UHS,
      seedStaleCatalog: true,
    });
    // Open the Xcloud tab immediately at cold start — the state
    // in Glenda's second screenshot.
    await ctx.TestRenderer.act(async () => {
      tabNavOf(ctx).navigate('Cloud');
    });
    await ctx.TestRenderer.act(async () => {
      await sleep(60);
    });
    expectPresent(
      findText(ctx.root, 'Cached Game 0001'),
      'J cached catalogue painted pre-token',
    );
    const completedRounds = mockTransport.log.filter(
      e => e.end > e.start,
    ).length;
    expectAtMost(
      completedRounds,
      0,
      'J completed network rounds before catalogue paint',
    );
    // The banner must NOT present snapshot/stale state: it stays
    // absent until the live emerald check resolves.
    expectPresent(
      !findText(ctx.root, 'No active Game Pass plan'),
      'J banner absent until the live emerald check resolves',
    );
    await pollUntil(
      ctx,
      () => findText(ctx.root, 'No active Game Pass plan'),
      25000,
    );
    // The stale cache triggers background revalidation once the
    // token exists (the TTL still governs the refresh decision).
    await pollUntil(ctx, () => countRequests('/v2/titles') > 0, 25000);
    printTimeline(ctx, 'J Xcloud stale-cache pre-token paint');
    await endScenario(ctx);
  });

  it('K: pre-token serve + session definitively fails -> catalogue dropped, signed-out state follows (review B1; end state corrected in v6.3.28)', async () => {
    const ctx = await startScenario({
      tokenUpdateTime: Date.now(),
      latencyMs: 120,
      seedMarkerOwner: UHS,
      seedCatalog: true,
      expiredSession: true,
    });
    const RN = require('react-native');
    jest.spyOn(RN.Alert, 'alert').mockImplementation(() => {});
    // Open Xcloud immediately: the verified cache paints
    // pre-token, before the failure is known.
    await ctx.TestRenderer.act(async () => {
      tabNavOf(ctx).navigate('Cloud');
    });
    await pollUntil(ctx, () => findText(ctx.root, 'Cached Game 0001'));
    // The revoked refresh fails -> the concluded check (SET_LOGIN
    // false + authChecked) retracts the serve: the catalogue must
    // go, even though no token ever arrives to trigger the
    // foreign-owner drop.
    await pollUntil(
      ctx,
      () => !findText(ctx.root, 'Cached Game 0001'),
      20000,
    );
    expectPresent(
      !findText(ctx.root, 'Cached Game 0001'),
      'K served catalogue dropped on the failure route',
    );
    // And with the serve retracted, the tab's end state is the
    // v6.3.28 signed-out view — NOT the limited (NoXGP) view
    // this scenario asserted before v6.3.28: the check has
    // CONCLUDED logged-out, so the XGPU-permission text would
    // be a false claim about the account (Glenda's device
    // report). The signed-out view also needs no grace wait:
    // no token can arrive from a concluded check.
    await pollUntil(
      ctx,
      () =>
        findText(
          ctx.root,
          'You are not signed in. Sign in to browse the cloud game library and start playing.',
        ),
      25000,
    );
    expectPresent(
      findText(
        ctx.root,
        'You are not signed in. Sign in to browse the cloud game library and start playing.',
      ),
      'K signed-out view shown after the drop',
    );
    expectPresent(
      !findTextStartingWith(ctx.root, 'You have not activated XGPU'),
      'K NoXGP text absent for a concluded signed-out state',
    );
    printTimeline(ctx, 'K Cloud failure drop');
    await endScenario(ctx);
  });

  it('K2: marker and catalog owners disagree -> no pre-token serve; token-gated serve still works', async () => {
    const ctx = await startScenario({
      tokenUpdateTime: Date.now(),
      latencyMs: 300,
      seedMarkerOwner: 'OTHER-UHS',
      seedCatalog: true,
    });
    await ctx.TestRenderer.act(async () => {
      tabNavOf(ctx).navigate('Cloud');
    });
    // Structural pre-token window (delta review, Finding 2 —
    // a wall-clock window flakes on slow machines): sample until
    // the xCloud token mint COMPLETES in the transport log; that
    // completion is what ends the pre-token era at any machine
    // speed. The cached title must not appear before it — only
    // the foreign marker could attest it, and the strict owner
    // gate refuses exactly that. (The pre-token serve is
    // mount-only, so any appearance after the mint is the
    // token-gated serve by construction.)
    let seenPreToken = false;
    const deadline = Date.now() + 25000;
    const tokenMinted = () =>
      mockTransport.log.some(
        e =>
          e.url.includes('xgpuweb.gssv-play-prod.xboxlive.com') &&
          e.end > e.start,
      );
    while (!tokenMinted()) {
      if (Date.now() > deadline) {
        throw new Error('K2: xCloud token mint never completed');
      }
      await ctx.TestRenderer.act(async () => {
        await sleep(10);
      });
      if (findText(ctx.root, 'Cached Game 0001')) {
        // A sighting counts as pre-token only if the mint still
        // has not completed at the moment of the sighting: one
        // slow sampling iteration can span the mint's completion
        // AND the token-gated serve that follows it, and that
        // sighting is the legitimate serve, not the pre-token
        // one. (A genuine pre-token serve is mount-only — it
        // would be sighted in the first iterations, long before
        // the mint.)
        if (!tokenMinted()) {
          seenPreToken = true;
        }
        break;
      }
    }
    expect(seenPreToken).toBe(false);
    // Once the real token lands, the token-gated serve (owner
    // matches the token) puts the same cache on screen as before.
    await pollUntil(
      ctx,
      () => findText(ctx.root, 'Cached Game 0001'),
      20000,
    );
    expectPresent(
      findText(ctx.root, 'Cached Game 0001'),
      'K2 token-gated serve still serves the matching cache',
    );
    await endScenario(ctx);
  });

  it('L: pre-token serve taken over by the token, then a transient failure -> catalogue STAYS (delta review Finding 1)', async () => {
    const ctx = await startScenario({
      tokenUpdateTime: Date.now(),
      latencyMs: 120,
      seedMarkerOwner: UHS,
      seedCatalog: true,
    });
    const RN = require('react-native');
    jest.spyOn(RN.Alert, 'alert').mockImplementation(() => {});
    // Pre-token serve paints first...
    await ctx.TestRenderer.act(async () => {
      tabNavOf(ctx).navigate('Cloud');
    });
    await pollUntil(ctx, () => findText(ctx.root, 'Cached Game 0001'));
    // ...then the token arrives and the token-gated path takes
    // over the display (its cache serve disarms the B1 drop).
    const tokenMinted = () =>
      mockTransport.log.some(
        e =>
          e.url.includes('xgpuweb.gssv-play-prod.xboxlive.com') &&
          e.end > e.start,
      );
    await pollUntil(ctx, tokenMinted, 20000);
    for (let i = 0; i < 6; i++) {
      await ctx.TestRenderer.act(async () => {
        await sleep(50);
      });
    }
    expectPresent(
      findText(ctx.root, 'Cached Game 0001'),
      'L catalogue up after the token-gated takeover',
    );
    // Now the stored session dies mid-run (expired blob +
    // revoked refresh) and a connectivity flap drives the
    // recheck that concludes logged-out — scenario E's recipe.
    // The B1 drop must NOT fire: the catalogue on screen belongs
    // to the token-gated path now, and a transient failure later
    // in a healthy session never retracted it before v6.3.27.
    const flipAt = Date.now();
    mockTransport.failOauth = true;
    mockKeychainBlob = buildExpiredTokenBlob();
    await ctx.TestRenderer.act(async () => {
      mockNetInfoListeners.forEach(cb => cb({isConnected: false}));
    });
    await ctx.TestRenderer.act(async () => {
      await sleep(30);
    });
    await ctx.TestRenderer.act(async () => {
      mockNetInfoListeners.forEach(cb => cb({isConnected: true}));
    });
    // Wait for the doomed refresh round to complete, then sample:
    // the title must remain on screen throughout.
    await pollUntil(
      ctx,
      () =>
        mockTransport.log.some(
          e =>
            e.url.includes('oauth20_token.srf') &&
            e.start >= flipAt &&
            e.end > e.start,
        ),
      20000,
    );
    let stayedUp = true;
    for (let i = 0; i < 12; i++) {
      await ctx.TestRenderer.act(async () => {
        await sleep(100);
      });
      if (!findText(ctx.root, 'Cached Game 0001')) {
        stayedUp = false;
      }
    }
    expect(stayedUp).toBe(true);
    printTimeline(ctx, 'L takeover disarms the B1 drop');
    await endScenario(ctx);
  });
});

// ------------------------------------------------------------------
// v6.3.28: the Cloud tab's four sign-in states. The bug (Glenda,
// 2026-12-09): after LOGGING OUT she opened the Xcloud tab and,
// once the token grace expired, got "You have not activated XGPU
// or do not have XGPU permission in your region" — a false claim
// about her account; she was simply signed out. The tab's end
// states are now keyed on the v6.3.27 authChecked flag:
//   (a) no check concluded yet      -> grace spinner (unchanged)
//   (b) check concluded signed-out -> signed-out view + Login
//   (c) not signed out, no token after the grace -> the NoXGP
//       view + Retry (unchanged; the token may be slow, or its
//       mint may have failed for a signed-in account)
//   (d) token present               -> the catalogue (unchanged,
//       pinned by B1/B2/J above)
// Scenario K (updated) pins (b) via the failure route; M pins
// (b) from a cold start with no stored session at all — the
// post-logout restart Glenda actually performed — including the
// Login button reaching the login flow; O pins (a) -> (c) -> (d)
// with the xcloud mint hung past the grace, then released.
// P pins the review-H1 redemption contract behind the button's
// fetch path: a redirect CLOUD fetches (because Home's prompt
// could not store one) must be the very object Home redeems
// after the WebView return — Home redeems against its
// _redirect ref, which since v6.3.28 tracks the redux redirect.
// ------------------------------------------------------------------

const SIGNED_OUT_TEXT =
  'You are not signed in. Sign in to browse the cloud game library and start playing.';
const XGPU_TEXT_PREFIX = 'You have not activated XGPU';

describe('Cloud sign-in states (v6.3.28)', () => {
  jest.setTimeout(90000);

  it('M: no stored session -> Cloud shows the signed-out view (not NoXGP), and its Login button reaches the login flow', async () => {
    const ctx = await startScenario({
      tokenUpdateTime: Date.now(),
      latencyMs: 120,
      noSession: true,
    });
    const RN = require('react-native');
    jest.spyOn(RN.Alert, 'alert').mockImplementation(() => {});
    const navAt = Date.now();
    await ctx.TestRenderer.act(async () => {
      tabNavOf(ctx).navigate('Cloud');
    });
    // The check concludes quickly (no tokens -> no network
    // rounds on the check itself), and the signed-out view must
    // appear WITHOUT waiting out the 10 s token grace: no token
    // can arrive from a concluded check. The 8 s bound sits
    // strictly inside the grace, so passing it cannot be the
    // grace path firing.
    await pollUntil(ctx, () => findText(ctx.root, SIGNED_OUT_TEXT), 8000);
    expect(Date.now() - navAt).toBeLessThan(8000);
    expectPresent(
      findText(ctx.root, SIGNED_OUT_TEXT),
      'M signed-out view shown for a concluded signed-out state',
    );
    expectPresent(
      !findTextStartingWith(ctx.root, XGPU_TEXT_PREFIX),
      'M NoXGP text absent — the account was never the problem',
    );
    // The sign-in action: Home's prompt has stored the redirect
    // by now, so the button navigates straight to the Login
    // screen (root stack), like Home's own Login button.
    const CloudScreen = require('../src/pages/Cloud').default;
    const cloudScope = ctx.root.findByType(CloudScreen);
    const loginButton = findPressableWithText(cloudScope, 'Login');
    expectPresent(!!loginButton, 'M Login button present on the Cloud tab');
    await ctx.TestRenderer.act(async () => {
      loginButton.props.onPress();
    });
    const LoginScreen = require('../src/pages/Login').default;
    await pollUntil(
      ctx,
      () => ctx.root.findAllByType(LoginScreen).length > 0,
      10000,
    );
    expectPresent(
      ctx.root.findAllByType(LoginScreen).length > 0,
      'M Login screen reached from the Cloud tab',
    );
    printTimeline(ctx, 'M Cloud signed-out view');
    await endScenario(ctx);
  });

  it('O: xcloud mint hung past the grace -> NoXGP + Retry (not the signed-out view); released, the token lands and the catalogue follows', async () => {
    const ctx = await startScenario({
      tokenUpdateTime: Date.now(),
      latencyMs: 120,
      hangXcloudMint: true,
    });
    const RN = require('react-native');
    jest.spyOn(RN.Alert, 'alert').mockImplementation(() => {});
    await ctx.TestRenderer.act(async () => {
      tabNavOf(ctx).navigate('Cloud');
    });
    // State (a): the flow has not concluded and the grace has
    // not expired — neither end-state text may be up yet.
    await ctx.TestRenderer.act(async () => {
      await sleep(600);
    });
    expectPresent(
      !findTextStartingWith(ctx.root, XGPU_TEXT_PREFIX) &&
        !findText(ctx.root, SIGNED_OUT_TEXT),
      'O neither end state during the grace wait',
    );
    // The grace expires with the mint still hung: the check has
    // NOT concluded signed-out (it has not concluded at all), so
    // the tab keeps the pre-v6.3.28 behaviour — the NoXGP view
    // with its Retry — and must not claim the user is signed
    // out: their session is fine, the token is just stuck.
    await pollUntil(
      ctx,
      () => findTextStartingWith(ctx.root, XGPU_TEXT_PREFIX),
      30000,
    );
    expectPresent(
      findTextStartingWith(ctx.root, XGPU_TEXT_PREFIX),
      'O NoXGP view after the grace with an unconcluded check',
    );
    expectPresent(
      !findText(ctx.root, SIGNED_OUT_TEXT),
      'O signed-out view absent — no check concluded signed-out',
    );
    const CloudScreen = require('../src/pages/Cloud').default;
    const cloudScope = ctx.root.findByType(CloudScreen);
    expectPresent(
      !!findPressableWithText(cloudScope, 'Retry'),
      'O Retry still offered on the NoXGP view',
    );
    // Release the mint: the flow completes, the token lands,
    // and the tab moves on to the catalogue (state d) — the
    // NoXGP view must clear.
    mockTransport.hangXcloudMint = false;
    await pollUntil(ctx, () => findText(ctx.root, 'Game 0001'), 30000);
    expectPresent(
      findText(ctx.root, 'Game 0001'),
      'O catalogue follows once the token lands',
    );
    expectPresent(
      !findTextStartingWith(ctx.root, XGPU_TEXT_PREFIX),
      'O NoXGP view cleared by the token',
    );
    printTimeline(ctx, 'O hung mint -> limited -> token');
    await endScenario(ctx);
  });

  it('P: no stored redirect (Home prompt fetch failed) -> Cloud Login fetches one, and Home redeems THAT object on the WebView return (review H1)', async () => {
    const ctx = await startScenario({
      tokenUpdateTime: Date.now(),
      latencyMs: 120,
      noSession: true,
      failSisuAuthenticate: true,
    });
    const RN = require('react-native');
    jest.spyOn(RN.Alert, 'alert').mockImplementation(() => {});
    const store = require('../src/store').default;
    // Home's check concludes signed-out, and its promptLogin
    // tries to fetch a redirect — which fails while the Sisu
    // arm is on. Wait for that failed attempt to COMPLETE (a
    // completed authenticate entry in the transport log) so
    // the precondition is stable, not mid-flight: redux holds
    // no redirect at all.
    await pollUntil(
      ctx,
      () =>
        store.getState().authChecked === true &&
        mockTransport.log.some(
          e =>
            e.url === 'https://sisu.xboxlive.com/authenticate' &&
            e.end > e.start,
        ),
      20000,
    );
    expect(store.getState().isLogined).toBe(false);
    expect(store.getState().redirect).toBeNull();
    // Release the endpoint and go to the Cloud tab: the
    // signed-out view is up, with no stored redirect behind
    // its button.
    mockTransport.failSisuAuthenticate = false;
    await ctx.TestRenderer.act(async () => {
      tabNavOf(ctx).navigate('Cloud');
    });
    await pollUntil(ctx, () => findText(ctx.root, SIGNED_OUT_TEXT));
    const CloudScreen = require('../src/pages/Cloud').default;
    const cloudScope = ctx.root.findByType(CloudScreen);
    const loginButton = findPressableWithText(cloudScope, 'Login');
    expectPresent(!!loginButton, 'P Login button present');
    await ctx.TestRenderer.act(async () => {
      loginButton.props.onPress();
    });
    // The fetch path runs: Cloud's own getRedirectUri stores a
    // redirect (with a FRESH state — the mocked native now
    // returns a unique value per call, as the real one does)
    // and the Login screen opens on its URL.
    const LoginScreen = require('../src/pages/Login').default;
    await pollUntil(
      ctx,
      () =>
        !!store.getState().redirect &&
        ctx.root.findAllByType(LoginScreen).length > 0,
      20000,
    );
    const fetchedState = store.getState().redirect.state;
    expect(typeof fetchedState).toBe('string');
    expect(fetchedState.length).toBeGreaterThan(0);
    // Simulate the WebView return exactly as Login.jsx
    // performs it — the root-stack navigate to Main/Home with
    // the xalUrl, pop:true — the URL carrying a code and THE
    // FETCHED OBJECT's state. Home redeems against its
    // _redirect ref: only because the ref now tracks redux is
    // the redeemed object this one, the state matches, and
    // the interactive flow completes. (Pre-fix, the ref held
    // null — its prompt fetch had failed — and redemption
    // threw/mismatched its way back to a fresh login prompt:
    // isLogined never became true.)
    const loginNav = ctx.root.findByType(LoginScreen).props.navigation;
    const xalUrl =
      'https://login.live.com/oauth20_authorize.srf?code=MOCKCODE&state=' +
      fetchedState;
    await ctx.TestRenderer.act(async () => {
      loginNav.navigate(
        'Main',
        {screen: 'Home', params: {xalUrl}},
        {pop: true},
      );
    });
    await pollUntil(ctx, () => store.getState().isLogined === true, 30000);
    expectPresent(
      store.getState().isLogined === true,
      'P Cloud-fetched redirect redeemed — sign-in completed',
    );
    expectPresent(
      !findText(ctx.root, SIGNED_OUT_TEXT),
      'P signed-out view gone after the completed sign-in',
    );
    printTimeline(ctx, 'P Cloud fetch -> Home redemption');
    await endScenario(ctx);
  });
});
