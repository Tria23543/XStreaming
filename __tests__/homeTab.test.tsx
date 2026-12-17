// v6.3.33: the Home tab from the owner-approved mock
// (xstreaming-new-ui-mock, 2026-12-16), which the v6.3.32 restyle
// shipped without. These tests render the REAL HomeTab screen over
// the real redux store, catalogue cache, session marker and
// PlanBanner; only native leaf modules and the plan fetch/cache
// boundary are mocked (the plan states are the banner's existing
// states, fed through its shared-cache seam).
//
// Tab order / default landing are pinned in appRender.test.tsx
// (routeNames ['HomeTab','Home','Cloud','Settings'], index 0).

import React from 'react';
import TestRenderer, {act} from 'react-test-renderer';
import {Provider as PaperProvider} from 'react-native-paper';
import {Provider as ReduxProvider} from 'react-redux';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

// One shared in-memory map behind every MMKV instance, so the test
// can seed the same storage the catalogue cache / marker /
// settings read.
jest.mock('react-native-mmkv', () => {
  const shared = new Map<string, unknown>();
  class MockMMKV {
    getString(key: string) {
      const v = shared.get(key);
      return typeof v === 'string' ? v : undefined;
    }
    getNumber(key: string) {
      const v = shared.get(key);
      return typeof v === 'number' ? v : undefined;
    }
    getBoolean(key: string) {
      const v = shared.get(key);
      return typeof v === 'boolean' ? v : undefined;
    }
    set(key: string, value: unknown) {
      shared.set(key, value);
    }
    delete(key: string) {
      shared.delete(key);
    }
    contains(key: string) {
      return shared.has(key);
    }
    getAllKeys() {
      return [...shared.keys()];
    }
    clearAll() {
      shared.clear();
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

jest.mock('react-native-fast-image', () => {
  const {View: V} = require('react-native');
  const FastImage = (props: any) => <V {...props} />;
  (FastImage as any).preload = jest.fn();
  (FastImage as any).resizeMode = {cover: 'cover', contain: 'contain'};
  (FastImage as any).cacheControl = {immutable: 'immutable'};
  return {__esModule: true, default: FastImage};
});

jest.mock('react-native-vector-icons/Ionicons', () => {
  const {Text: T} = require('react-native');
  const Icon = (props: any) => <T {...props}>icon</T>;
  (Icon as any).getImageSource = jest.fn(async () => ({}));
  return {__esModule: true, default: Icon};
});

jest.mock('@react-native-community/netinfo', () => ({
  __esModule: true,
  default: {
    fetch: jest.fn(async () => ({isConnected: true})),
    addEventListener: jest.fn(() => () => {}),
  },
}));

// The screen only asks whether it is focused (to re-read the
// cache/settings); in the harness it always is.
jest.mock('@react-navigation/native', () => ({
  useIsFocused: () => true,
}));

// The plan card is the real PlanBanner; its shared-cache seam is
// fed per test so each existing banner state can be rendered.
const mockGetCachedPlan = jest.fn();
jest.mock('../src/subscription/planCache', () => ({
  getCachedPlan: (...args: any[]) => mockGetCachedPlan(...args),
  getOrFetchPlan: jest.fn(async () => ({
    result: {kind: 'unknown'},
    diagnostics: [],
  })),
}));
jest.mock('../src/web', () => ({
  __esModule: true,
  default: class {
    getSubscriptionPlanWithDiagnostics = jest.fn(async () => ({
      result: {kind: 'unknown'},
      diagnostics: [],
    }));
  },
}));
jest.mock('../src/security/pinning', () => ({
  getPinningErrors: () => [],
}));

require('../src/i18n');
const store = require('../src/store').default;
const {storage} = require('../src/store/mmkv');
const HomeTabScreen = require('../src/pages/HomeTab').default;

const OWNER = 'owner-1';
const WEB_TOKEN = {
  data: {Token: 'token', DisplayClaims: {xui: [{uhs: OWNER}]}},
};

const TITLES = [
  {
    productId: 'GAME1',
    ProductTitle: 'Forza Horizon 5',
    PublisherName: 'Xbox Game Studios',
    Image_Tile: {URL: '//example.invalid/forza.jpg'},
    Categories: ['Racing'],
    XCloudTitleId: 'FORZA',
    titleId: 'FORZA',
    details: {hasEntitlement: true, programs: []},
  },
  {
    productId: 'GAME2',
    ProductTitle: 'Halo Infinite',
    PublisherName: 'Xbox Game Studios',
    Image_Tile: {URL: '//example.invalid/halo.jpg'},
    Categories: ['Shooter'],
    XCloudTitleId: 'HALO',
    titleId: 'HALO',
    details: {hasEntitlement: true, programs: []},
  },
  {
    productId: 'GAME3',
    ProductTitle: 'Starfield',
    PublisherName: 'Bethesda',
    Image_Tile: {URL: '//example.invalid/starfield.jpg'},
    Categories: ['RPG'],
    XCloudTitleId: 'STARFIELD',
    titleId: 'STARFIELD',
    details: {hasEntitlement: true, programs: []},
  },
];

function seedCatalog(owner: string | null, markerOwner: string | null) {
  storage.set('catalog.titles.v1', JSON.stringify(TITLES));
  storage.set(
    'catalog.meta.v1',
    JSON.stringify({
      savedAt: Date.now(),
      owner,
      sections: {
        popular: ['GAME2', 'GAME3'],
        leaving: [],
        mkb: [],
        touch: [],
        newIds: [],
        recentIds: ['GAME1', 'GAME2'],
      },
    }),
  );
  if (markerOwner) {
    storage.set(
      'session.marker.v1',
      JSON.stringify({owner: markerOwner, savedAt: Date.now()}),
    );
  } else {
    storage.delete('session.marker.v1');
  }
}

function seedSettings() {
  storage.set(
    'user.settings',
    JSON.stringify({
      resolution: 1081,
      force_region_ip: '168.126.63.1',
      xcloud_bitrate_mode: 'custom',
      xcloud_bitrate: 20,
      codec: '',
    }),
  );
}

function setSession({
  logined = true,
  checked = true,
  authentication = null,
  redirect = null,
}: any = {}) {
  act(() => {
    store.dispatch({type: 'SET_AUTHENTICATION', payload: authentication});
    store.dispatch({type: 'SET_REDIRECT', payload: redirect});
    store.dispatch({type: 'SET_WEB_TOKEN', payload: WEB_TOKEN});
    store.dispatch({
      type: 'SET_STREAMING_TOKEN',
      payload: {xCloudToken: {}},
    });
    store.dispatch({
      type: 'SET_PROFILE',
      payload: {GameDisplayName: 'Glenda'},
    });
    store.dispatch({type: 'SET_LOGIN', payload: logined});
    if (!checked) {
      // SET_LOGIN always concludes the check; reset the flag the
      // way a fresh app start presents it.
      (store.getState() as any).authChecked = false;
    }
  });
}

function renderHome(navigation: any = {navigate: jest.fn()}) {
  let renderer: any;
  act(() => {
    renderer = TestRenderer.create(
      <ReduxProvider store={store}>
        <PaperProvider>
          <HomeTabScreen navigation={navigation} />
        </PaperProvider>
      </ReduxProvider>,
    );
  });
  return {renderer, navigation};
}

// v6.3.36: background colours of every 8x8 status dot in the tree
// (the Home pill dot is the only one) — pill state by colour.
function pillDotColors(root: any): string[] {
  const colors: string[] = [];
  root.findAll((n: any) => {
    const style = n.props?.style;
    if (!Array.isArray(style)) {
      return false;
    }
    const flat = Object.assign({}, ...style.filter(Boolean));
    if (flat.width === 8 && flat.height === 8 && flat.backgroundColor) {
      colors.push(flat.backgroundColor);
      return true;
    }
    return false;
  });
  return [...new Set(colors)];
}

function allText(root: any): string {
  const parts: string[] = [];
  root.findAll((n: any) => typeof n.props?.children === 'string').forEach(
    (n: any) => parts.push(n.props.children),
  );
  root
    .findAll(
      (n: any) =>
        Array.isArray(n.props?.children) &&
        n.props.children.every((c: any) => typeof c === 'string'),
    )
    .forEach((n: any) => parts.push(n.props.children.join('')));
  return parts.join('\n');
}

describe('Home tab (v6.3.33, approved mock)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    storage.clearAll();
    seedSettings();
    mockGetCachedPlan.mockReturnValue(null);
  });

  it('renders the mock Home from MRU + settings: greeting, pills, hero, quick cards, sections', async () => {
    seedCatalog(OWNER, OWNER);
    setSession();
    const {renderer} = renderHome();
    await act(async () => {});
    const text = allText(renderer.root);

    // Greeting + sub, with the profile name.
    expect(text).toContain(', Glenda');
    expect(text).toContain(
      'Pick up right where you left off — cloud or your own console.',
    );
    // Status pills from real settings (Korea / 1080p HQ).
    expect(text).toContain('Korea');
    expect(text).toContain('1080p HQ');
    // Continue Playing hero = most-recent MRU title, stream line
    // from the saved quality + custom bitrate.
    expect(text).toContain('Continue playing');
    expect(text).toContain('Forza Horizon 5');
    expect(text).toContain('Your stream is set to');
    expect(text).toContain('20 Mbps');
    expect(text).toContain('Play now');
    expect(text).toContain('Browse cloud games');
    // Quick cards, with the real catalogue count.
    expect(text).toContain('Cloud gaming');
    expect(text).toContain('3 games, no downloads');
    expect(text).toContain('My console');
    expect(text).toContain('Remote play from home');
    expect(text).toContain('Stream quality');
    expect(text).toContain('Auto codec');
    // Sections: Jump back in (MRU) and Popular on cloud.
    expect(text).toContain('Jump back in');
    expect(text).toContain('Recently played');
    expect(text).toContain('Popular on cloud');
    expect(text).toContain('Halo Infinite');
    expect(text).toContain('Starfield');

    await act(async () => renderer.unmount());
  });

  it('hero Play now starts the MRU game stream; tiles open TitleDetail', async () => {
    seedCatalog(OWNER, OWNER);
    setSession();
    const navigation = {navigate: jest.fn()};
    const {renderer} = renderHome(navigation);
    await act(async () => {});

    const playButton = renderer.root.find(
      (n: any) =>
        n.props?.accessibilityLabel === undefined &&
        n.props?.children === 'Play now' &&
        typeof n.props?.onPress === 'function',
    );
    // Paper Button: press via its onPress-bearing ancestor chain —
    // find every node with onPress and a Play now descendant.
    const pressables = renderer.root.findAll(
      (n: any) => typeof n.props?.onPress === 'function',
    );
    const play = pressables.find((n: any) =>
      n.findAll((c: any) => c.props?.children === 'Play now').length > 0,
    );
    expect(playButton || play).toBeTruthy();
    await act(async () => {
      play.props.onPress();
    });
    expect(navigation.navigate).toHaveBeenCalledWith({
      name: 'Stream',
      params: {sessionId: 'FORZA', streamType: 'cloud'},
    });

    const haloTile = pressables.find(
      (n: any) => n.props?.accessibilityLabel === 'Halo Infinite',
    );
    expect(haloTile).toBeTruthy();
    await act(async () => {
      haloTile.props.onPress();
    });
    expect(navigation.navigate).toHaveBeenCalledWith('TitleDetail', {
      titleItem: expect.objectContaining({productId: 'GAME2'}),
    });

    await act(async () => renderer.unmount());
  });

  it('never paints another account’s cached catalogue (owner attestation)', async () => {
    // Cache belongs to a different owner than the session marker
    // and the live token: no hero game, no sections, no count.
    seedCatalog('someone-else', OWNER);
    setSession();
    const {renderer} = renderHome();
    await act(async () => {});
    const text = allText(renderer.root);
    expect(text).not.toContain('Forza Horizon 5');
    expect(text).not.toContain('Jump back in');
    expect(text).not.toContain('games, no downloads');
    // The honest empty hero instead.
    expect(text).toContain('Pick a game to play');
    await act(async () => renderer.unmount());
  });

  it('plan card renders the existing banner states (active / none / unknown)', async () => {
    seedCatalog(OWNER, OWNER);
    setSession();

    mockGetCachedPlan.mockReturnValue({
      result: {
        kind: 'active',
        planName: 'Game Pass Ultimate',
        productId: 'CFQ7TTC0KHS0',
        endDate: null,
        endLabel: '13 Dec 2026',
        daysLeft: 6,
      },
      diagnostics: [],
    });
    let view = renderHome();
    await act(async () => {});
    let text = allText(view.renderer.root);
    expect(text).toContain('Game Pass Ultimate • Active');
    expect(text).toContain('Ends 13 Dec 2026 • 6 days left');
    // v6.3.36: the status pill mirrors the same plan state —
    // active plan name, never the old hardcoded "Cloud".
    expect(text).toContain('Ultimate');
    expect(pillDotColors(view.renderer.root)).toEqual(['#16c60c']);
    await act(async () => view.renderer.unmount());

    mockGetCachedPlan.mockReturnValue({
      result: {kind: 'none', lastPlanName: null},
      diagnostics: [],
    });
    view = renderHome();
    await act(async () => {});
    text = allText(view.renderer.root);
    expect(text).toContain('No active Game Pass plan');
    expect(text).toContain('Not subscribed');
    // Pill agrees with the banner: red "No active plan" state.
    expect(text).toContain('No active plan');
    expect(pillDotColors(view.renderer.root)).toEqual(['#ff5c5c']);
    await act(async () => view.renderer.unmount());

    mockGetCachedPlan.mockReturnValue({
      result: {kind: 'unknown'},
      diagnostics: [],
    });
    view = renderHome();
    await act(async () => {});
    text = allText(view.renderer.root);
    expect(text).toContain('Game Pass plan');
    expect(text).toContain("Couldn't check • Tap to retry");
    // Pill agrees: grey unknown, never green "Cloud".
    expect(pillDotColors(view.renderer.root)).toEqual(['#9db3a1']);
    await act(async () => view.renderer.unmount());
  });

  it('signed-out state shows the mock sign-in card and routes via the stored redirect', async () => {
    seedCatalog(OWNER, OWNER);
    setSession({
      logined: false,
      redirect: {sisuAuth: {MsaOauthRedirect: 'https://example.invalid/auth'}},
    });
    const navigation = {navigate: jest.fn()};
    const {renderer} = renderHome(navigation);
    await act(async () => {});
    const text = allText(renderer.root);
    expect(text).toContain('Welcome to XStreaming');
    expect(text).toContain('Sign in with Microsoft');
    // No catalogue content leaks into the signed-out state.
    expect(text).not.toContain('Forza Horizon 5');

    const pressables = renderer.root.findAll(
      (n: any) => typeof n.props?.onPress === 'function',
    );
    const signIn = pressables.find((n: any) =>
      n.findAll((c: any) => c.props?.children === 'Sign in with Microsoft')
        .length > 0,
    );
    expect(signIn).toBeTruthy();
    await act(async () => {
      signIn.props.onPress();
    });
    expect(navigation.navigate).toHaveBeenCalledWith('Login', {
      authUrl: 'https://example.invalid/auth',
    });
    await act(async () => renderer.unmount());
  });

  it('concluded signed-out fetches and stores the login redirect (prompt parity)', async () => {
    seedCatalog(OWNER, OWNER);
    const redirectObj = {
      sisuAuth: {MsaOauthRedirect: 'https://example.invalid/auth'},
    };
    const authentication = {
      checkAuthentication: jest.fn(async () => false),
      _tokenStore: {hasSecureReadFailure: () => false},
      _xal: {getRedirectUri: jest.fn(async () => redirectObj)},
    };
    setSession({logined: false, checked: false, authentication});
    const {renderer} = renderHome();
    await act(async () => {});
    await act(async () => {});
    expect(authentication._xal.getRedirectUri).toHaveBeenCalledTimes(1);
    expect(store.getState().redirect).toBe(redirectObj);
    expect(store.getState().isLogined).toBe(false);
    // The signed-out card is up, ready to use that redirect.
    expect(allText(renderer.root)).toContain('Welcome to XStreaming');
    await act(async () => renderer.unmount());
  });

  it('A-02 secure-store read failure: no conclusion, retry-able error, Retry recovers', async () => {
    const {Alert} = require('react-native');
    const alertSpy = jest
      .spyOn(Alert, 'alert')
      .mockImplementation(() => {});
    try {
      let readable = false;
      const authentication = {
        checkAuthentication: jest.fn(async () => readable),
        _tokenStore: {hasSecureReadFailure: () => !readable},
        _xal: {getRedirectUri: jest.fn(async () => ({}))},
      };
      setSession({logined: false, checked: false, authentication});
      const {renderer} = renderHome();
      await act(async () => {});
      // No signed-out conclusion was published.
      expect(store.getState().authChecked).toBe(false);
      const text = allText(renderer.root);
      expect(text).not.toContain('Welcome to XStreaming');
      expect(text).toContain(
        'Failed to load. Please check your connection and try again.',
      );
      expect(text).toContain('Retry');
      // The Consoles screen's retry alert is offered too.
      expect(alertSpy).toHaveBeenCalled();
      // Store readable again: the inline Retry recovers.
      readable = true;
      const pressables = renderer.root.findAll(
        (n: any) => typeof n.props?.onPress === 'function',
      );
      const retry = pressables.find((n: any) =>
        n.findAll((c: any) => c.props?.children === 'Retry').length > 0,
      );
      expect(retry).toBeTruthy();
      await act(async () => {
        retry.props.onPress();
      });
      await act(async () => {});
      expect(store.getState().isLogined).toBe(true);
      await act(async () => renderer.unmount());
    } finally {
      alertSpy.mockRestore();
    }
  });

  it('asks the shared Authentication instance to run the check when none has concluded', async () => {
    seedCatalog(OWNER, OWNER);
    const authentication = {
      checkAuthentication: jest.fn(async () => true),
      _tokenStore: {hasSecureReadFailure: () => false},
    };
    setSession({logined: false, checked: false, authentication});
    const {renderer} = renderHome();
    await act(async () => {});
    expect(authentication.checkAuthentication).toHaveBeenCalledTimes(1);
    await act(async () => renderer.unmount());
  });
});
