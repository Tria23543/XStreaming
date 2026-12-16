// v6.3.20: root-component render smoke test.
//
// Why this exists: v6.3.19 shipped with the whole unit suite green
// (139/139) while the app itself could not mount on a device at all
// (permanent black screen — that failure was native, an unintended
// New-Architecture build, and is fixed in the Podfile; see
// FIXES-V6320-2026-12-08.md). The suite's blind spot was that no
// test ever rendered the real root component, so any JS-level
// failure in the App -> navigation -> first-screen mount path would
// also have shipped silently. This test closes that gap: it renders
// the REAL src/App with the native leaf modules mocked, and proves
// the mount path completes — the navigation tree comes up and the
// first screen (Home) mounts and runs its first effect (observed
// via the SplashScreen.hide call that only Home's mount effect
// makes).
//
// The mocks follow the repo's established pattern (see
// tokenstore.test.ts / pinning.test.ts): in-memory stand-ins for
// native modules, real app code everywhere else.

import React from 'react';
import TestRenderer, {act} from 'react-test-renderer';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

// ------------------------------------------------------------------
// Native leaf-module mocks
// ------------------------------------------------------------------

const mockSplashHide = jest.fn();

jest.mock('react-native-splash-screen', () => ({
  hide: () => mockSplashHide(),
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
  getGenericPassword: jest.fn(async () => false),
  resetGenericPassword: jest.fn(async () => true),
  getSupportedBiometryType: jest.fn(async () => null),
}));

jest.mock('react-native-ssl-public-key-pinning', () => ({
  initializeSslPinning: jest.fn(() => Promise.resolve()),
  addSslPinningErrorListener: jest.fn(() => ({remove: jest.fn()})),
  isSslPinningAvailable: jest.fn(() => true),
}));

jest.mock('@react-native-community/netinfo', () => ({
  __esModule: true,
  default: {
    fetch: jest.fn(async () => ({isConnected: true, type: 'wifi'})),
    addEventListener: jest.fn(() => () => {}),
    configure: jest.fn(),
    useNetInfo: () => ({isConnected: true}),
  },
  useNetInfo: () => ({isConnected: true}),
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
  // Chainable gesture stub: Gesture.Pan().onStart(...).onUpdate(...)
  // must survive arbitrary chaining at render time.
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
  // v6.3.25: a class stand-in, not a plain View — Stream.jsx keeps a
  // ref to the WebView and calls postMessage()/requestFocus() on it
  // (postData2Webview, the mount focus timer). A host View instance
  // has neither method, so the Disconnect path (requestExit ->
  // postData2Webview('disconnect')) would throw in the harness while
  // working on device. The class records the imperative calls so
  // tests can also assert what was posted.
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

// Stream.jsx touches the app's CUSTOM native GamepadManager module
// at module scope (new NativeEventEmitter(NativeModules.GamepadManager)).
// The Jest preset has no such module, so register a stub on
// NativeModules before the App graph is required below.
import {NativeModules} from 'react-native';
(NativeModules as any).GamepadManager = {
  addListener: jest.fn(),
  removeListeners: jest.fn(),
};
// CustomGamepad.jsx destructures NativeModules.FullScreenManager at
// module scope and calls immersiveModeOn/Off in its mount effect —
// same stub treatment (v6.3.25, for the CustomGamepad exit test).
(NativeModules as any).FullScreenManager = {
  immersiveModeOn: jest.fn(),
  immersiveModeOff: jest.fn(),
};

// Required AFTER the mocks and the stub above so the module graph
// resolves against them (same pattern as tokenstore.test.ts).
const App = require('../src/App').default;

describe('App root render (smoke)', () => {
  it('mounts the navigation tree and the first screen (Home)', async () => {
    let renderer: TestRenderer.ReactTestRenderer | undefined;
    await act(async () => {
      renderer = TestRenderer.create(<App />);
    });
    // Let mount effects and the first async auth check settle.
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
    });

    expect(renderer).toBeDefined();
    const root = renderer!.root;

    // The root stack's Main screen is registered and present.
    const mainScreens = root.findAllByProps({name: 'Main'});
    expect(mainScreens.length).toBeGreaterThan(0);

    // Home is the initial tab: its mount effect calls
    // SplashScreen.hide() — proof the first screen actually mounted
    // and ran effects, i.e. the first-frame path completed.
    expect(mockSplashHide).toHaveBeenCalled();

    await act(async () => {
      renderer!.unmount();
    });
  });
});

// v6.3.24: @react-navigation 6 -> 7 migration proof. The migration
// (native 7.5.3 / bottom-tabs 7.22.1 / stack 7.12.3 / core 7.25.1)
// must leave navigation BEHAVIOUR identical: same route structure,
// same initial routes, tab switching and stack push/pop working
// through the real navigators, and the NavigationContainer theme
// carrying the v7-required fonts (App.tsx restores them from the
// v7 base themes after the Paper deepmerge — see the comment there).
describe('Navigation behaviour (@react-navigation 7)', () => {
  it('keeps the route structure and drives tab + stack navigation', async () => {
    let renderer: TestRenderer.ReactTestRenderer | undefined;
    await act(async () => {
      renderer = TestRenderer.create(<App />);
    });
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
    });
    const root = renderer!.root;

    // The theme handed to NavigationContainer is a valid v7 theme:
    // fonts.regular/medium/bold/heavy present with real values.
    const {NavigationContainer} = require('@react-navigation/native');
    const container = root.findByType(NavigationContainer);
    const theme = container.props.theme;
    expect(theme).toBeDefined();
    expect(theme.dark).toBe(true);
    expect(theme.colors.primary).toBeTruthy();
    for (const k of ['regular', 'medium', 'bold', 'heavy']) {
      expect(theme.fonts[k]).toBeDefined();
      expect(typeof theme.fonts[k].fontFamily).toBe('string');
    }

    // Home screen instance -> its (tab) navigation object.
    const HomeScreen = require('../src/pages/Home').default;
    const home = root.findByType(HomeScreen);
    const tabNav = home.props.navigation;
    expect(tabNav).toBeDefined();

    const tabState = () => tabNav.getState();
    expect(tabState().type).toBe('tab');
    // v6.3.33: the mock's Home tab is first and the default
    // landing; 'Home' remains the Consoles route name (Stream
    // exit / Login return nested-navigate to it).
    expect(tabState().routeNames).toEqual([
      'HomeTab',
      'Home',
      'Cloud',
      'Settings',
    ]);
    expect(tabState().index).toBe(0);
    expect(tabState().routes[tabState().index].name).toBe('HomeTab');
    const HomeTabScreen = require('../src/pages/HomeTab').default;
    expect(root.findAllByType(HomeTabScreen).length).toBeGreaterThan(0);

    // Tab switch: HomeTab -> Cloud -> Settings -> Home (Consoles).
    await act(async () => {
      tabNav.navigate('Cloud');
    });
    expect(tabState().index).toBe(2);
    expect(tabState().routes[tabState().index].name).toBe('Cloud');
    const CloudScreen = require('../src/pages/Cloud').default;
    expect(root.findAllByType(CloudScreen).length).toBeGreaterThan(0);

    await act(async () => {
      tabNav.navigate('Settings');
    });
    expect(tabState().index).toBe(3);
    expect(tabState().routes[tabState().index].name).toBe('Settings');

    await act(async () => {
      tabNav.navigate('Home');
    });
    expect(tabState().index).toBe(1);
    expect(tabState().routes[tabState().index].name).toBe('Home');

    // Root stack via the parent navigation: initial route Main,
    // push Login, pop back.
    const stackNav = tabNav.getParent();
    expect(stackNav).toBeDefined();
    const stackState = () => stackNav.getState();
    expect(stackState().type).toBe('stack');
    expect(stackState().routes.map((r: any) => r.name)).toEqual(['Main']);
    expect(stackState().routeNames).toEqual(
      expect.arrayContaining([
        'Main',
        'Login',
        'Stream',
        'Friends',
        'Achievements',
        'About',
        'Feedback',
        'SettingDetail',
        'TitleDetail',
        'AchievementDetail',
      ]),
    );

    await act(async () => {
      stackNav.navigate('Login');
    });
    expect(stackState().routes.map((r: any) => r.name)).toEqual([
      'Main',
      'Login',
    ]);
    expect(stackState().index).toBe(1);
    const LoginScreen = require('../src/pages/Login').default;
    expect(root.findAllByType(LoginScreen).length).toBeGreaterThan(0);

    await act(async () => {
      stackNav.goBack();
    });
    expect(stackState().routes.map((r: any) => r.name)).toEqual(['Main']);
    expect(stackState().index).toBe(0);

    await act(async () => {
      renderer!.unmount();
    });
  });
});

// v6.3.25: device regression — in v6.3.24, tapping Disconnect in a
// stream left the WebView's "Disconnecting..." spinner up forever.
// Root cause (proven from the installed @react-navigation sources):
// Stream's handleExit ends with
//   navigation.navigate({name: 'Home', params: {needRefresh: true}})
// and 'Home' lives in the Tab navigator nested inside the stack's
// 'Main' route — no ancestor of Stream owns it. @react-navigation
// core 6 (useOnAction) offered an action no ancestor could handle to
// CHILD navigators unconditionally, so the Tab navigator handled it
// and focus followed. Core 7 gates that downward bubbling behind
// `action.target` being set, the deprecated NAVIGATE_DEPRECATED
// action type, or the NavigationContainer prop
// `navigationInChildEnabled` (default false; the app does not set
// it, and @react-navigation/native does not set it either). The
// targetless NAVIGATE that navigate() dispatches is therefore
// silently unhandled in production: stopStream settles, the timers
// fire, and the navigation simply never happens — the user stays on
// the Stream screen in front of the dead stream page.
// Login.jsx's post-login redirect used the identical pattern
// (navigate({name: 'Home', params: {xalUrl}, merge: true}) from the
// Login stack screen) and was broken by the same mechanism.
// The fix navigates the v7 way — to the owning route with nested
// screen params: navigate('Main', {screen: 'Home', params}).
// These tests drive the REAL App + navigators + screens through
// both flows and fail on the pre-fix code at the final assertions:
// the stack still shows the Stream (resp. Login) route.
describe('Exit-to-Home flows (navigation 7 regression)', () => {
  jest.setTimeout(30000);

  const wait = async (ms: number) => {
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, ms));
    });
  };

  it('Stream: Disconnect leaves the stream and lands on Home with needRefresh', async () => {
    let renderer: TestRenderer.ReactTestRenderer | undefined;
    await act(async () => {
      renderer = TestRenderer.create(<App />);
    });
    await wait(50);
    const root = renderer!.root;

    const HomeScreen = require('../src/pages/Home').default;
    const tabNav = root.findByType(HomeScreen).props.navigation;
    const stackNav = tabNav.getParent();
    const stackState = () => stackNav.getState();
    const tabState = () => tabNav.getState();

    // Enter a stream the way the app does.
    await act(async () => {
      stackNav.navigate('Stream', {
        sessionId: 'disconnect-test',
        streamType: 'cloud',
      });
    });
    expect(stackState().routes.map((r: any) => r.name)).toEqual([
      'Main',
      'Stream',
    ]);
    expect(stackState().index).toBe(1);

    // Let the stream screen settle (its mount chain shows the
    // WebView at ~1.3 s) so the ref postData2Webview uses is live,
    // mirroring the device state when Disconnect is tapped.
    await wait(1800);

    const StreamScreen = require('../src/pages/Stream').default;
    const stream = root.findByType(StreamScreen);
    const {IconButton, List} = require('react-native-paper');

    // Open the quick menu (the floating hamburger button).
    const menuButtons = stream
      .findAllByType(IconButton)
      .filter((b: any) => b.props.icon === 'menu');
    expect(menuButtons.length).toBe(1);
    await act(async () => {
      menuButtons[0].props.onPress();
    });

    // Tap Disconnect: requestExit posts 'disconnect' to the WebView
    // and arms the 2 s fallback timer that runs handleExit (the
    // mocked WebView never answers with streamingClosed, so the
    // fallback is the path under test — it ends in the same
    // handleExit -> navigate as the alert-Confirm path).
    const disconnectItems = root
      .findAllByType(List.Item)
      .filter((i: any) => i.props.title === 'Disconnect');
    expect(disconnectItems.length).toBe(1);
    await act(async () => {
      disconnectItems[0].props.onPress();
    });

    // 2 s fallback + handleExit's 500 ms navigation timer + slack.
    await wait(3200);

    // The exit must complete: Stream popped, Main focused, and the
    // Consoles tab (route 'Home', index 1 since v6.3.33) holding
    // the needRefresh param handleExit sent.
    expect(stackState().routes.map((r: any) => r.name)).toEqual(['Main']);
    expect(stackState().index).toBe(0);
    expect(tabState().index).toBe(1);
    expect(tabState().routes[1].params?.needRefresh).toBe(true);

    await act(async () => {
      renderer!.unmount();
    });
  });

  it('Login: the ms-xal redirect lands on Home with the xalUrl param', async () => {
    let renderer: TestRenderer.ReactTestRenderer | undefined;
    await act(async () => {
      renderer = TestRenderer.create(<App />);
    });
    await wait(50);
    const root = renderer!.root;

    const HomeScreen = require('../src/pages/Home').default;
    const tabNav = root.findByType(HomeScreen).props.navigation;
    const stackNav = tabNav.getParent();
    const stackState = () => stackNav.getState();
    const tabState = () => tabNav.getState();

    await act(async () => {
      stackNav.navigate('Login', {
        authUrl: 'https://login.live.com/oauth20_authorize.srf?client_id=test',
      });
    });
    expect(stackState().routes.map((r: any) => r.name)).toEqual([
      'Main',
      'Login',
    ]);
    // Let the params effect set authUrl so the WebView renders.
    await wait(300);

    const LoginScreen = require('../src/pages/Login').default;
    const login = root.findByType(LoginScreen);
    const {WebView} = require('react-native-webview');
    const webview = login.findByType(WebView);
    const redirectUrl = 'ms-xal-000000004c20a908://auth?code=test-code';
    await act(async () => {
      webview.props.onNavigationStateChange({url: redirectUrl});
    });

    // The redirect must complete: Login popped, Main focused, and
    // the Consoles tab (route 'Home', index 1 since v6.3.33)
    // holding the xalUrl the redirect carried.
    expect(stackState().routes.map((r: any) => r.name)).toEqual(['Main']);
    expect(stackState().index).toBe(0);
    expect(tabState().routes[1].params?.xalUrl).toBe(redirectUrl);

    await act(async () => {
      renderer!.unmount();
    });
  });

  // The independent review's catch: CustomGamepad is reachable ONLY
  // from VirtualGamepadSettings, and its Save/Delete/Exit-without-
  // saving actions navigate('VirtualGamepadSettings') to LEAVE the
  // editor. That relied on the other half of the v6 behaviour —
  // the stack's pop-to-existing: v6 found the existing settings
  // route and sliced back to it. V7 pushes a duplicate instead
  // (['Main','VirtualGamepadSettings','CustomGamepad',
  // 'VirtualGamepadSettings']), so Back from the "returned" settings
  // screen lands in the editor again and every edit->save cycle
  // grows the stack. The fix passes {pop: true} at those three
  // sites. This test drives the real flow: settings -> editor ->
  // menu -> Save, and asserts the editor is gone afterwards.
  it('CustomGamepad: Save returns to the existing VirtualGamepadSettings (no duplicate)', async () => {
    let renderer: TestRenderer.ReactTestRenderer | undefined;
    await act(async () => {
      renderer = TestRenderer.create(<App />);
    });
    await wait(50);
    const root = renderer!.root;

    const HomeScreen = require('../src/pages/Home').default;
    const tabNav = root.findByType(HomeScreen).props.navigation;
    const stackNav = tabNav.getParent();
    const stackState = () => stackNav.getState();

    await act(async () => {
      stackNav.navigate('VirtualGamepadSettings');
    });
    await act(async () => {
      stackNav.navigate('CustomGamepad', {name: 'TestLayout'});
    });
    expect(stackState().routes.map((r: any) => r.name)).toEqual([
      'Main',
      'VirtualGamepadSettings',
      'CustomGamepad',
    ]);
    expect(stackState().index).toBe(2);

    // The editor's delayed init (500 ms) must complete: Save is
    // gated on ready && title.
    await wait(900);

    const CustomGamepadScreen =
      require('../src/pages/CustomGamepad').default;
    const editor = root.findByType(CustomGamepadScreen);
    const {IconButton, List} = require('react-native-paper');

    // Open the editor's action menu (its hamburger button carries
    // accessibilityLabel 'Save').
    const menuButtons = editor
      .findAllByType(IconButton)
      .filter((b: any) => b.props.icon === 'menu');
    expect(menuButtons.length).toBe(1);
    await act(async () => {
      menuButtons[0].props.onPress();
    });

    const saveItems = root
      .findAllByType(List.Item)
      .filter((i: any) => i.props.title === 'Save');
    expect(saveItems.length).toBe(1);
    await act(async () => {
      saveItems[0].props.onPress();
    });
    await wait(300);

    // Back at the EXISTING settings route — editor popped, no
    // duplicate settings route pushed on top of it.
    expect(stackState().routes.map((r: any) => r.name)).toEqual([
      'Main',
      'VirtualGamepadSettings',
    ]);
    expect(stackState().index).toBe(1);

    await act(async () => {
      renderer!.unmount();
    });
  });
});
