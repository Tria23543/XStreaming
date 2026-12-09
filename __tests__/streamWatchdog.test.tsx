// Stream screen streaming-layer tests (audit C-01, C-02, C-04,
// C-05, C-06, C-07, C-08, C-10, C-11).
//
// The pure logic Stream.jsx exports for testability — the
// dead-session watchdog (C-11), the exit guard (C-01), the rumble
// sanitiser (C-08) and the WebView navigation gate (C-10) — is
// covered with real behaviour tests below. The remaining fixes
// live inside the component's closures (message handler, exit
// flow, WebView props) where this harness cannot reach them
// without rendering the full stream screen against a live
// navigation + WebView stack; those are pinned with source guards
// in the established style of streamGamepadLayout.test.tsx, which
// uses fs source assertions for exactly the parts a render cannot
// prove.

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

jest.mock('react-native-webview', () => {
  const {View} = require('react-native');
  return {WebView: View};
});

jest.mock('react-native-orientation-locker', () => ({
  __esModule: true,
  default: {
    lockToLandscape: jest.fn(),
    unlockAllOrientations: jest.fn(),
  },
}));

jest.mock('react-native-restart', () => ({
  __esModule: true,
  default: {restart: jest.fn()},
}));

// Same gesture-handler/svg mocks as streamGamepadLayout.test.tsx:
// VirtualGamepad (imported by Stream.jsx) pulls both in at load.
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

jest.mock('react-native-svg', () => {
  const {View: V} = require('react-native');
  return {
    __esModule: true,
    default: V,
    SvgXml: V,
    Svg: V,
    Path: V,
    Circle: V,
    Rect: V,
    G: V,
  };
});

import * as fs from 'fs';
import * as path from 'path';
import {NativeModules} from 'react-native';

// Stream.jsx touches the custom native GamepadManager module at
// module scope (new NativeEventEmitter(...)); register the same
// stub appRender/streamGamepadLayout use, before the require.
(NativeModules as any).GamepadManager = {
  addListener: jest.fn(),
  removeListeners: jest.fn(),
  rumble: jest.fn(),
};

const Stream = require('../src/pages/Stream');
const {
  createStreamWatchdog,
  createStreamExitGuard,
  sanitiseRumbleData,
  isStreamBundleUrl,
  STREAM_SILENCE_LIMIT_MS,
  KEEPALIVE_FAILURE_LIMIT,
} = Stream;

const streamSource = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'pages', 'Stream.jsx'),
  'utf8',
);

// ---------------------------------------------------------------------
// C-11: dead-session watchdog
// ---------------------------------------------------------------------

describe('C-11 createStreamWatchdog', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('uses a 30s silence window by default', () => {
    expect(STREAM_SILENCE_LIMIT_MS).toBe(30000);
    const onDead = jest.fn();
    const wd = createStreamWatchdog({onDead});
    wd.start();
    jest.advanceTimersByTime(29999);
    expect(onDead).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(onDead).toHaveBeenCalledTimes(1);
  });

  it('any message re-arms the window', () => {
    const onDead = jest.fn();
    const wd = createStreamWatchdog({timeoutMs: 30000, onDead});
    wd.start();
    jest.advanceTimersByTime(25000);
    wd.noteMessage();
    jest.advanceTimersByTime(25000);
    expect(onDead).not.toHaveBeenCalled();
    jest.advanceTimersByTime(5000);
    expect(onDead).toHaveBeenCalledTimes(1);
  });

  it('does not fire before start, after stop, or twice', () => {
    const onDead = jest.fn();
    const wd = createStreamWatchdog({timeoutMs: 1000, onDead});
    jest.advanceTimersByTime(5000);
    expect(onDead).not.toHaveBeenCalled();
    wd.start();
    wd.stop();
    jest.advanceTimersByTime(5000);
    expect(onDead).not.toHaveBeenCalled();
    wd.start();
    jest.advanceTimersByTime(1000);
    expect(onDead).toHaveBeenCalledTimes(1);
    // A late message after death must not re-arm or re-fire.
    wd.noteMessage();
    jest.advanceTimersByTime(5000);
    expect(onDead).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------
// C-01: exit guard
// ---------------------------------------------------------------------

describe('C-01 createStreamExitGuard', () => {
  it('a non-deliberate exit is prevented and re-run through the exit flow', () => {
    const runExit = jest.fn();
    const guard = createStreamExitGuard({
      isDeliberateExit: () => false,
      runExit,
    });
    const event = {preventDefault: jest.fn()};
    guard(event);
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(runExit).toHaveBeenCalledTimes(1);
  });

  it('the deliberate exit (handleExit’s own navigate) passes through untouched', () => {
    const runExit = jest.fn();
    const guard = createStreamExitGuard({
      isDeliberateExit: () => true,
      runExit,
    });
    const event = {preventDefault: jest.fn()};
    guard(event);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(runExit).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------
// C-08: rumble payload sanitisation
// ---------------------------------------------------------------------

describe('C-08 sanitiseRumbleData', () => {
  it('passes valid payloads through unchanged', () => {
    expect(
      sanitiseRumbleData({
        duration: 400,
        weakMagnitude: 0.5,
        strongMagnitude: 1,
        leftTrigger: 0,
        rightTrigger: 0.25,
      }),
    ).toEqual({
      duration: 400,
      weakMagnitude: 0.5,
      strongMagnitude: 1,
      leftTrigger: 0,
      rightTrigger: 0.25,
    });
  });

  it('malformed fields become 0, never NaN', () => {
    const out = sanitiseRumbleData({
      duration: 'fast',
      weakMagnitude: NaN,
      strongMagnitude: undefined,
      leftTrigger: null,
      rightTrigger: {},
    });
    expect(out).toEqual({
      duration: 0,
      weakMagnitude: 0,
      strongMagnitude: 0,
      leftTrigger: 0,
      rightTrigger: 0,
    });
    for (const v of Object.values(out)) {
      expect(Number.isFinite(v as number)).toBe(true);
    }
    expect(sanitiseRumbleData(null)).toEqual({
      duration: 0,
      weakMagnitude: 0,
      strongMagnitude: 0,
      leftTrigger: 0,
      rightTrigger: 0,
    });
  });

  it('out-of-range values are clamped to the native contract', () => {
    const out = sanitiseRumbleData({
      duration: -50,
      weakMagnitude: 7,
      strongMagnitude: -2,
      leftTrigger: Infinity,
      rightTrigger: 1.5,
    });
    expect(out.duration).toBe(0);
    expect(out.weakMagnitude).toBe(1);
    expect(out.strongMagnitude).toBe(0);
    expect(out.leftTrigger).toBe(0);
    expect(out.rightTrigger).toBe(1);
  });
});

// ---------------------------------------------------------------------
// C-10: WebView navigation gate
// ---------------------------------------------------------------------

describe('C-10 isStreamBundleUrl', () => {
  it('allows the local bundle and inline schemes', () => {
    expect(isStreamBundleUrl('file:///android_asset/stream/index.html')).toBe(
      true,
    );
    expect(isStreamBundleUrl('about:blank')).toBe(true);
    expect(isStreamBundleUrl('data:text/html;base64,AAAA')).toBe(true);
  });
  it('flags remote URLs for the log-only branch', () => {
    expect(isStreamBundleUrl('https://example.com/page')).toBe(false);
    expect(isStreamBundleUrl('')).toBe(false);
    expect(isStreamBundleUrl(undefined)).toBe(false);
  });
});

// ---------------------------------------------------------------------
// Source guards for the in-component wiring
// ---------------------------------------------------------------------

describe('Stream.jsx wiring (source guards)', () => {
  it('C-01: a beforeRemove listener is registered through the guard', () => {
    expect(streamSource).toContain(
      "navigation.addListener('beforeRemove', guard)",
    );
    expect(streamSource).toContain('createStreamExitGuard');
    // The deliberate-exit flag is set inside handleExit.
    expect(streamSource).toContain('deliberateExitRef.current = true');
  });

  it('C-02: postData2Webview returns a boolean and the bridge gates the sent-ref on it', () => {
    expect(streamSource).toContain('if (!webviewRef.current) {\n      return false;\n    }');
    expect(streamSource).toContain(
      "if (postData2Webview('gamepad', next)) {\n          lastSentGpRef.current = next;\n        }",
    );
  });

  it('C-04: both WebView process-death handlers route to the error view', () => {
    expect(streamSource).toContain('onRenderProcessGone=');
    expect(streamSource).toContain('onContentProcessDidTerminate=');
  });

  it('C-05: handleExit arms its own 3s fallback timer', () => {
    expect(streamSource).toContain(
      'exitStopFallbackTimer.current = setTimeout(finishExit, 3000)',
    );
  });

  it('C-06: keepalive failures escalate at the limit through surfaceStreamDead', () => {
    expect(KEEPALIVE_FAILURE_LIMIT).toBe(3);
    expect(streamSource).toContain(
      'keepaliveFailuresRef.current >= KEEPALIVE_FAILURE_LIMIT',
    );
    expect(streamSource).toContain('keepaliveFailuresRef.current = 0');
  });

  it('C-07: the virtual-gamepad open branch clears the bridge timer before overwriting it', () => {
    // Scope to the requestVirtualGamepad function body: BOTH the
    // close branch and the open branch must clear timer.current,
    // and the open branch's clear must precede its assignment.
    const fnStart = streamSource.indexOf('const requestVirtualGamepad');
    const fnEnd = streamSource.indexOf('const requestExit', fnStart);
    expect(fnStart).toBeGreaterThan(-1);
    expect(fnEnd).toBeGreaterThan(fnStart);
    const body = streamSource.slice(fnStart, fnEnd);
    const clears = body.split('timer.current && clearInterval(timer.current);')
      .length - 1;
    // Pre-fix the body contains exactly one clear (close branch).
    expect(clears).toBe(2);
    const openIdx = body.indexOf('setShowVirtualGamepad(true);');
    const clearInOpen = body.indexOf(
      'timer.current && clearInterval(timer.current);',
      openIdx,
    );
    const assignIdx = body.indexOf('timer.current = startGamepadBridge();');
    expect(clearInOpen).toBeGreaterThan(openIdx);
    expect(assignIdx).toBeGreaterThan(clearInOpen);
  });

  it('C-10: the WebView carries the navigation gate', () => {
    expect(streamSource).toContain('onShouldStartLoadWithRequest=');
    expect(streamSource).toContain('isStreamBundleUrl(url)');
  });

  it('C-11: the watchdog is armed on connect and fed by every message', () => {
    expect(streamSource).toContain('watchdogRef.current.start()');
    expect(streamSource).toContain('watchdogRef.current.noteMessage()');
    expect(streamSource).toContain('createStreamWatchdog');
  });
});
