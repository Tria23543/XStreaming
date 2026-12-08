// v6.3.23 regression test: stream quick-menu vs virtual gamepad
// geometry — the v6.3.22 device defect and the v6.3.16 restoration.
//
// Device failure (v6.3.22, Glenda's screenshot 2026-12-08 22:32 PKT,
// iPhone 14 Pro Max landscape, 932x430 pt): the stream's floating
// quick-menu (hamburger) button overlapped the virtual gamepad's A
// button at the bottom-right corner — the hamburger glyph sat inside
// A's box (measured from the screenshot: glyph at right-offsets
// [79,103] x bottom-offsets [45,59]; A's box is [70,110] x [50,90]).
//
// Cause, proven by diffing v6.3.16 (commit 4b0e38e) against v6.3.22:
// the gamepad did not move at all (VirtualGamepad.tsx is
// geometry-identical across .16 -> .22; GamepadButton and the
// Joystick wrapper size are likewise unchanged, and Paper resolved
// to 5.13.1 in both, so the IconButton box is 44x44 in both). The
// ONLY layout change in the whole stream screen was the v6.3.17
// audit fix P4-17, which added an inline safe-area offset to the
// quick-menu button: right: 5 + insets.right, bottom: 5 +
// insets.bottom. On Glenda's phone in landscape the insets are
// right 59 / bottom 21, so the 44x44 button moved from .16's
// right-offsets [5,49] x bottom-offsets [5,49] to [64,108] x
// [26,70] — a 38x20 pt positive-area overlap with A
// ([70,110] x [50,90]). In .16 the clearance was 21 pt horizontally
// (and the vertical ranges are disjoint too: [5,49] vs [50,90]).
//
// Fix (v6.3.23, at Glenda's direction "make it the same like in
// version .16"): Stream.jsx restored to the exact .16 form — the
// quick menu is positioned by styles.quickMenu alone
// (right: 5, bottom: 5), and the useSafeAreaInsets hook/import that
// P4-17 added are gone (Stream.jsx was their only consumer).
//
// This test pins the restored geometry so the overlap class cannot
// regress silently:
//  - the quick-menu style equals the .16 values exactly;
//  - a source guard proves Stream.jsx applies NO inline override to
//    it (the P4-17 bug lived in the JSX override, invisible to a
//    style-object assertion) and still renders the menu IconButton
//    at size 28 (the input to the measured 44x44 box);
//  - the real VirtualGamepad is rendered at 932x430 (her phone) and
//    667x375 (smallest landscape iPhone class) and every element's
//    anchor values are asserted against the .16 table;
//  - bounding boxes computed from the RENDERED styles plus the
//    MEASURED Paper IconButton box (rendered for real below) must
//    show zero positive-area overlap between the quick menu and
//    every gamepad element, with the .16 A-button clearance of
//    21 pt restored, and no overlaps inside the ABXY cluster.
//
// The mock preamble follows __tests__/appRender.test.tsx (the repo's
// established pattern): native leaf modules mocked, real app code
// everywhere else.

import React from 'react';
import TestRenderer, {act} from 'react-test-renderer';
import {StyleSheet, Dimensions, TouchableOpacity, View} from 'react-native';
import * as fs from 'fs';
import * as path from 'path';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

// ------------------------------------------------------------------
// Native leaf-module mocks (same set as appRender.test.tsx)
// ------------------------------------------------------------------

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
  const {View: V} = require('react-native');
  return {WebView: (props: any) => <V {...props} />};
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

const mockVectorIcon = () => {
  const {Text: T} = require('react-native');
  const Icon = (props: any) => <T {...props}>icon</T>;
  (Icon as any).getImageSource = jest.fn(async () => ({}));
  (Icon as any).getImageSourceSync = jest.fn(() => ({}));
  (Icon as any).loadFont = jest.fn(async () => true);
  (Icon as any).hasIcon = jest.fn(() => true);
  return {__esModule: true, default: Icon};
};
jest.mock('react-native-vector-icons/Ionicons', () => mockVectorIcon());
jest.mock('react-native-vector-icons/MaterialCommunityIcons', () =>
  mockVectorIcon(),
);
jest.mock('react-native-vector-icons/MaterialIcons', () => mockVectorIcon());

// Stream.jsx touches the custom native GamepadManager module at
// module scope; register the same stub appRender uses before the
// module graph is required below.
import {NativeModules} from 'react-native';
(NativeModules as any).GamepadManager = {
  addListener: jest.fn(),
  removeListeners: jest.fn(),
};

// Required AFTER the mocks so the graph resolves against them.
const VirtualGamepad = require('../src/components/VirtualGamepad').default;
const GamepadButton = require('../src/components/GamepadButton').default;
const {ReactNativeJoystick} = require('../src/components/Joystick');
const {quickMenuStyle} = require('../src/pages/Stream.jsx');
const {PaperProvider, IconButton} = require('react-native-paper');

// ------------------------------------------------------------------
// Geometry helpers
// ------------------------------------------------------------------

type Box = {x1: number; y1: number; x2: number; y2: number};

// A box from a flattened absolute-position style + a known size, in a
// W x H landscape window. y is measured from the TOP.
function boxFromStyle(
  style: any,
  w: number,
  h: number,
  W: number,
  H: number,
): Box {
  const x1 = style.left != null ? style.left : W - style.right - w;
  const y1 = style.top != null ? style.top : H - style.bottom - h;
  return {x1, y1, x2: x1 + w, y2: y1 + h};
}

// Positive-area intersection only: sharing an edge or a corner point
// (the ABXY diamond's buttons meet at corners by design) is not an
// overlap.
function overlaps(a: Box, b: Box): boolean {
  return a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2;
}

const flat = (style: any) => StyleSheet.flatten(style) as any;

// The v6.3.16 anchor table for every VirtualGamepad element
// (identical in 4b0e38e and in the current tree — asserted here so a
// future "fix" cannot quietly move the gamepad instead of the
// button, or vice versa). lefts for View/Nexus/Menu are computed
// from the window width W by the component.
function expectedAnchors(W: number): Record<string, any> {
  return {
    LeftTrigger: {left: 20, top: 40},
    RightTrigger: {right: 20, top: 40},
    LeftShoulder: {left: 20, top: 100},
    RightShoulder: {right: 20, top: 100},
    A: {right: 70, bottom: 50},
    B: {right: 30, bottom: 90},
    X: {right: 110, bottom: 90},
    Y: {right: 70, bottom: 130},
    LeftThumb: {left: 130, bottom: 50},
    RightThumb: {right: 210, bottom: 20},
    View: {left: W / 2 - 100, bottom: 10},
    Nexus: {left: W / 2 - 20, bottom: 10},
    Menu: {left: W / 2 + 60, bottom: 10},
  };
}

async function renderGamepad(W: number, H: number) {
  Dimensions.set({
    window: {width: W, height: H, scale: 3, fontScale: 1},
    screen: {width: W, height: H, scale: 3, fontScale: 1},
  });
  let renderer: TestRenderer.ReactTestRenderer | undefined;
  await act(async () => {
    renderer = TestRenderer.create(
      <VirtualGamepad
        opacity={0.6}
        onPressIn={() => {}}
        onPressOut={() => {}}
        onStickMove={() => {}}
      />,
    );
  });
  const root = renderer!.root;

  const boxes: Record<string, Box> = {};
  const anchors: Record<string, any> = {};

  // GamepadButtons: size from their width/height props (default 40).
  for (const btn of root.findAllByType(GamepadButton)) {
    const style = flat(btn.props.style);
    const w = btn.props.width ?? 40;
    const h = btn.props.height ?? 40;
    anchors[btn.props.name] = style;
    boxes[btn.props.name] = boxFromStyle(style, w, h, W, H);
  }

  // Sticks: the container View is the joystick's parent; its size is
  // 2 * radius by the Joystick component's own style.
  for (const stick of root.findAllByType(ReactNativeJoystick)) {
    const style = flat(stick.parent?.props.style);
    const size = 2 * (stick.props.radius ?? 50);
    const key = style.left != null ? 'leftJs' : 'rightJs';
    anchors[key] = style;
    boxes[key] = boxFromStyle(style, size, size, W, H);
  }

  // D-pad outline (the visible plus): the only View with an explicit
  // 76x80 size.
  const outline = root
    .findAllByType(View)
    .map(v => flat(v.props.style))
    .find(s => s && s.width === 76 && s.height === 80);
  expect(outline).toBeDefined();
  anchors.dpadOutline = outline;
  boxes.dpadOutline = boxFromStyle(outline, 76, 80, W, H);

  // D-pad touch segments: the TouchableOpacities whose flattened
  // style carries an explicit width/height (GamepadButton's own
  // TouchableOpacity carries none — its size lives on the icon).
  const segments = root
    .findAllByType(TouchableOpacity)
    .map(t => flat(t.props.style))
    .filter(s => s && typeof s.width === 'number');
  expect(segments).toHaveLength(4);
  segments.forEach((s, i) => {
    boxes[`dpadSegment${i}`] = boxFromStyle(s, s.width, s.height, W, H);
  });

  return {renderer: renderer!, boxes, anchors, segments};
}

// The quick-menu button's real rendered box size, measured from
// Paper itself (IconButton at the size Stream.jsx passes: 28).
// Paper 5.13.1 (theme v3): box = size + 2 * PADDING(8) = 44.
async function measureIconButtonBox(): Promise<{w: number; h: number}> {
  let renderer: TestRenderer.ReactTestRenderer | undefined;
  await act(async () => {
    renderer = TestRenderer.create(
      <PaperProvider>
        <IconButton icon="menu" size={28} onPress={() => {}} />
      </PaperProvider>,
    );
  });
  const sizes = renderer!.root
    .findAll(node => {
      const s = node.props && flat(node.props.style);
      return s && typeof s.width === 'number' && s.width === s.height;
    })
    .map(node => flat(node.props.style).width as number);
  await act(async () => {
    renderer!.unmount();
  });
  expect(sizes.length).toBeGreaterThan(0);
  const box = Math.max(...sizes);
  return {w: box, h: box};
}

// ------------------------------------------------------------------
// Tests
// ------------------------------------------------------------------

describe('stream quick-menu / virtual gamepad geometry (.16 restoration)', () => {
  it('quick-menu style is exactly the v6.3.16 style', () => {
    expect(quickMenuStyle).toEqual({
      position: 'absolute',
      right: 5,
      bottom: 5,
      zIndex: 10,
    });
  });

  it('Stream.jsx applies no inline override to the quick menu (P4-17 guard)', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '..', 'src', 'pages', 'Stream.jsx'),
      'utf8',
    );
    // The .16 JSX form, verbatim:
    expect(src).toContain('<View style={styles.quickMenu}>');
    // The P4-17 mechanism must not come back in any form:
    expect(src).not.toContain('useSafeAreaInsets');
    expect(src).not.toContain('insets.right');
    expect(src).not.toContain('insets.bottom');
    // The geometry test's measured box assumes the size-28 icon:
    expect(src).toMatch(/icon="menu"\s+size=\{28\}/);
  });

  it('Paper IconButton (size 28) renders a 44x44 box', async () => {
    const {w, h} = await measureIconButtonBox();
    expect(w).toBe(44);
    expect(h).toBe(44);
  });

  it.each([
    [932, 430], // Glenda's iPhone 14 Pro Max, landscape
    [667, 375], // smallest landscape iPhone class (SE / 12-13 mini era)
  ])(
    'at %ix%i the quick menu clears every gamepad element, with the .16 anchors intact',
    async (W, H) => {
      const {renderer, boxes, anchors, segments} = await renderGamepad(W, H);

      // Every element sits at its .16 anchor.
      const expected = expectedAnchors(W);
      for (const [name, anchor] of Object.entries(expected)) {
        for (const [k, v] of Object.entries(anchor)) {
          expect({name, k, got: anchors[name]?.[k]}).toEqual({
            name,
            k,
            got: v,
          });
        }
      }
      expect(anchors.leftJs.left).toBe(100);
      expect(anchors.leftJs.bottom).toBe(110);
      expect(anchors.rightJs.right).toBe(180);
      expect(anchors.rightJs.bottom).toBe(80);
      expect(anchors.dpadOutline.left).toBe(30);
      expect(anchors.dpadOutline.bottom).toBe(50);
      expect(
        segments
          .map(s => `${s.left},${s.bottom},${s.width}x${s.height}`)
          .sort(),
      ).toEqual(
        [
          '30,80,38x20', // DPadLeft
          '58,90,20x40', // DPadUp
          '68,80,38x20', // DPadRight
          '58,50,20x40', // DPadDown
        ].sort(),
      );

      // The quick-menu box from the .16 style + the measured
      // IconButton box.
      const icon = await measureIconButtonBox();
      const quickMenu = boxFromStyle(quickMenuStyle, icon.w, icon.h, W, H);

      // Zero positive-area overlap with EVERY gamepad element.
      for (const [name, box] of Object.entries(boxes)) {
        expect({name, overlap: overlaps(quickMenu, box)}).toEqual({
          name,
          overlap: false,
        });
      }

      // The .16 clearance to A specifically: 21 pt horizontally
      // (A's right-offset span is [70,110]; the quick menu's is
      // [5,49] — width-independent, both right-anchored), plus the
      // vertical ranges are disjoint by 1 pt ([5,49] vs [50,90]
      // bottom-offsets).
      expect(quickMenu.x1 - boxes.A.x2).toBe(21);
      expect(quickMenu.y1 - boxes.A.y2).toBe(1);

      // No overlaps inside the ABXY cluster either.
      const cluster = ['A', 'B', 'X', 'Y'];
      for (let i = 0; i < cluster.length; i++) {
        for (let j = i + 1; j < cluster.length; j++) {
          expect({
            pair: `${cluster[i]}/${cluster[j]}`,
            overlap: overlaps(boxes[cluster[i]], boxes[cluster[j]]),
          }).toEqual({pair: `${cluster[i]}/${cluster[j]}`, overlap: false});
        }
      }

      await act(async () => {
        renderer.unmount();
      });
    },
  );
});
