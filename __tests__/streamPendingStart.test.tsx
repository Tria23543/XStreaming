// Stream pending-start tests (v6.3.34; owner report 2026-12-17,
// Retro Classics: "Streaming is not ready yet. Please go back and
// try again.").
//
// Root cause pinned here: the bundle posts 'xcloudReady' exactly
// once, ~1.3 s after the Stream screen mounts. Since v6.3.33 the
// Home tab paints games from the catalogue cache at cold start
// and diverts Play to the game detail while the streaming token
// is still minting, but the detail's Start button has no token
// gate — so Stream is entered tokenless, the one-shot ready
// message was consumed with no API to start on, the alert fired
// instantly, and the token landing seconds later could not
// re-drive the start. The fix holds the start as pending and
// replays it when the API appears; only the wait expiring raises
// the original alert. A second, older hole in the same alert: the
// session effect's boolean token dep cannot see the second token
// kind arrive (cloud-only snapshot, xhome minted on a later
// re-check), so that kind's API was never built — a late-token
// effect now builds a missing kind without ever replacing an
// existing API.
//
// The pending-start state machine is exported pure logic and gets
// real behaviour tests; the in-component wiring (message handler,
// replay effect, late-token builder, exit cancel) is pinned with
// source guards in the established streamWatchdog style.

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

(NativeModules as any).GamepadManager = {
  addListener: jest.fn(),
  removeListeners: jest.fn(),
  rumble: jest.fn(),
};

const Stream = require('../src/pages/Stream');
const {createPendingStreamStart, STREAM_TOKEN_WAIT_MS} = Stream;

const streamSource = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'pages', 'Stream.jsx'),
  'utf8',
);

describe('v6.3.34 createPendingStreamStart', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('waits 30s by default before giving up', () => {
    expect(STREAM_TOKEN_WAIT_MS).toBe(30000);
  });

  it('with an API present the start proceeds immediately, nothing held', () => {
    const onTimeout = jest.fn();
    const pending = createPendingStreamStart({onTimeout});
    expect(pending.request({startSession: jest.fn()})).toBe(true);
    expect(pending.isPending()).toBe(false);
    expect(pending.apiReady()).toBe(false);
    jest.advanceTimersByTime(60000);
    expect(onTimeout).not.toHaveBeenCalled();
  });

  it('the reported race: ready before the token, token lands, start replays exactly once', () => {
    const onTimeout = jest.fn();
    const pending = createPendingStreamStart({onTimeout});
    // 'xcloudReady' at ~1.3s, no API yet: held, no instant failure.
    expect(pending.request(null)).toBe(false);
    expect(pending.isPending()).toBe(true);
    // The startup mint lands a few seconds later.
    jest.advanceTimersByTime(4000);
    expect(pending.apiReady()).toBe(true);
    // Exactly once: re-renders / later API changes cannot re-start.
    expect(pending.apiReady()).toBe(false);
    expect(pending.isPending()).toBe(false);
    jest.advanceTimersByTime(60000);
    expect(onTimeout).not.toHaveBeenCalled();
  });

  it('no API within the wait: timeout fires once and nothing replays after', () => {
    const onTimeout = jest.fn();
    const pending = createPendingStreamStart({onTimeout});
    expect(pending.request(null)).toBe(false);
    jest.advanceTimersByTime(29999);
    expect(onTimeout).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(pending.isPending()).toBe(false);
    expect(pending.apiReady()).toBe(false);
    jest.advanceTimersByTime(60000);
    expect(onTimeout).toHaveBeenCalledTimes(1);
  });

  it('a repeat request while pending keeps the original deadline', () => {
    const onTimeout = jest.fn();
    const pending = createPendingStreamStart({timeoutMs: 10000, onTimeout});
    expect(pending.request(null)).toBe(false);
    jest.advanceTimersByTime(9000);
    expect(pending.request(null)).toBe(false);
    jest.advanceTimersByTime(999);
    expect(onTimeout).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(onTimeout).toHaveBeenCalledTimes(1);
  });

  it('cancel (exit/unmount) drops the hold: no timeout, no replay', () => {
    const onTimeout = jest.fn();
    const pending = createPendingStreamStart({onTimeout});
    expect(pending.request(null)).toBe(false);
    pending.cancel();
    expect(pending.isPending()).toBe(false);
    expect(pending.apiReady()).toBe(false);
    jest.advanceTimersByTime(60000);
    expect(onTimeout).not.toHaveBeenCalled();
  });

  it('a start that arrives with its API clears an earlier hold', () => {
    const onTimeout = jest.fn();
    const pending = createPendingStreamStart({onTimeout});
    expect(pending.request(null)).toBe(false);
    expect(pending.request({startSession: jest.fn()})).toBe(true);
    expect(pending.isPending()).toBe(false);
    expect(pending.apiReady()).toBe(false);
    jest.advanceTimersByTime(60000);
    expect(onTimeout).not.toHaveBeenCalled();
  });
});

describe('v6.3.34 Stream.jsx wiring (source guards)', () => {
  it('xcloudReady is held pending instead of alerting instantly', () => {
    expect(streamSource).toContain(
      'pendingStartRef.current.request(streamApi)',
    );
    expect(streamSource).toContain(
      'xcloudReady before streaming API ready; holding start for token',
    );
    // The "not ready" alert now lives only in the wait-expired
    // path (plus its language entries, which are other files).
    const alertSites =
      streamSource.split(
        "t('Streaming is not ready yet. Please go back and try again.')",
      ).length - 1;
    expect(alertSites).toBe(1);
    expect(streamSource).toContain(
      'Stream API still not ready after ',
    );
  });

  it('the held start replays through the shared startSession flow when the API appears', () => {
    expect(streamSource).toContain('pendingStartRef.current.apiReady()');
    expect(streamSource).toContain('startSessionFlow(streamApi)');
    expect(streamSource).toContain(
      'Streaming API arrived after xcloudReady; starting held session',
    );
  });

  it('a missing token kind is built late, an existing API never replaced', () => {
    expect(streamSource).toContain('if (!builtApisRef.current.home)');
    expect(streamSource).toContain('if (!builtApisRef.current.cloud)');
    // The session cleanup stops late-built APIs too.
    expect(streamSource).toContain(
      '[builtApis.cloud, builtApis.home].forEach(api => {',
    );
  });

  it('exit cancels the hold and a regionless token is logged distinctly', () => {
    expect(streamSource).toContain('pendingStartRef.current.cancel()');
    expect(streamSource).toContain(
      "' streaming token present but no region; API not built'",
    );
  });
});
