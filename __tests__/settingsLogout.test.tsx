// Pages/state pass: Settings logout hardening —
//   B-1: the durable token clear must not depend on the redux
//     Authentication instance: with no instance in redux, logout
//     constructs a TokenStore directly and clears it; with an
//     instance, its own store is used and none is constructed.
//   C-09: if RNRestart.restart() fails or is delayed, the logout
//     spinner stands down via the 3 s fallback timer instead of
//     sitting forever.
//
// SettingsScreen is rendered for real over the real redux store;
// only native leaf modules and the TokenStore class (the unit
// whose construction B-1 is about) are mocked.

import React from 'react';
import TestRenderer, {act} from 'react-test-renderer';
import {Alert} from 'react-native';
import {Provider as PaperProvider} from 'react-native-paper';
import {Provider as ReduxProvider} from 'react-redux';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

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

// The B-1 observable: every TokenStore construction is recorded,
// and each instance's clear() is a spy.
const mockTokenStoreInstances: any[] = [];
jest.mock('../src/xal/tokenstore', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => {
    const instance = {clear: jest.fn(async () => ({ok: true}))};
    mockTokenStoreInstances.push(instance);
    return instance;
  }),
}));

const mockRestart = jest.fn();
jest.mock('react-native-restart', () => ({
  __esModule: true,
  default: {Restart: mockRestart, restart: mockRestart},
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

// The spinner's `visible` prop is the C-09 observable.
jest.mock('react-native-loading-spinner-overlay', () => {
  const {View: V} = require('react-native');
  return {
    __esModule: true,
    default: (props: any) => <V testID="logout-spinner" {...props} />,
  };
});

jest.mock('react-native-vector-icons/Ionicons', () => {
  const {Text: T} = require('react-native');
  const Icon = (props: any) => <T {...props}>icon</T>;
  (Icon as any).getImageSource = jest.fn(async () => ({}));
  return {__esModule: true, default: Icon};
});

// The plan banner is not under test here (its own suites cover
// it); it would otherwise pull the whole plan/emerald stack in.
jest.mock('../src/components/PlanBanner', () => ({
  __esModule: true,
  default: () => null,
}));

const store = require('../src/store').default;
const SettingsScreen = require('../src/pages/Settings').default;

function renderSettings() {
  let renderer: any;
  act(() => {
    renderer = TestRenderer.create(
      <ReduxProvider store={store}>
        <PaperProvider>
          <SettingsScreen navigation={{navigate: jest.fn()}} />
        </PaperProvider>
      </ReduxProvider>,
    );
  });
  return renderer;
}

async function pressLogoutAndConfirm(root: any) {
  const alertSpy = jest
    .spyOn(Alert, 'alert')
    .mockImplementation(() => {});
  const logoutRow = root.find(
    (n: any) => n.props && n.props.title === 'Logout',
  );
  await act(async () => {
    logoutRow.props.onPress();
  });
  expect(alertSpy).toHaveBeenCalled();
  const buttons = (alertSpy.mock.calls[0] as any[])[2] as any[];
  const confirm = buttons.find(b => b.text === 'Confirm');
  expect(confirm).toBeTruthy();
  await act(async () => {
    confirm.onPress();
  });
  alertSpy.mockRestore();
}

describe('Settings logout (B-1, C-09)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockTokenStoreInstances.length = 0;
    jest.useFakeTimers();
    // hasLogin: a loaded profile renders the Logout row.
    act(() => {
      store.dispatch({
        type: 'SET_PROFILE',
        payload: {GameDisplayName: 'Test User'},
      });
      store.dispatch({type: 'SET_AUTHENTICATION', payload: null});
    });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('B-1: with NO Authentication instance in redux, logout still clears the durable tokens via a directly constructed TokenStore', async () => {
    const renderer = renderSettings();
    await pressLogoutAndConfirm(renderer.root);
    expect(mockTokenStoreInstances.length).toBe(1);
    expect(mockTokenStoreInstances[0].clear).toHaveBeenCalledTimes(1);
    await act(async () => {
      renderer.unmount();
    });
  });

  it('B-1: with an instance present, ITS store is cleared and no store is constructed', async () => {
    const instanceStore = {clear: jest.fn()};
    act(() => {
      store.dispatch({
        type: 'SET_AUTHENTICATION',
        payload: {
          clearSession: jest.fn(),
          _tokenStore: instanceStore,
        },
      });
    });
    const renderer = renderSettings();
    await pressLogoutAndConfirm(renderer.root);
    expect(instanceStore.clear).toHaveBeenCalledTimes(1);
    expect(mockTokenStoreInstances.length).toBe(0);
    await act(async () => {
      renderer.unmount();
    });
  });

  it('C-09: when the restart never lands, the fallback timer stands the spinner down', async () => {
    const renderer = renderSettings();
    const spinnerVisible = () =>
      renderer.root.findByProps({testID: 'logout-spinner'}).props.visible;
    expect(spinnerVisible()).toBe(false);
    await pressLogoutAndConfirm(renderer.root);
    expect(spinnerVisible()).toBe(true);
    // The restart is scheduled at 1 s; the mock never actually
    // restarts the app (the screen stays mounted), which is the
    // failure/delay case.
    await act(async () => {
      jest.advanceTimersByTime(1000);
    });
    expect(mockRestart).toHaveBeenCalledTimes(1);
    expect(spinnerVisible()).toBe(true);
    // At 3 s the fallback fires: the spinner stands down.
    await act(async () => {
      jest.advanceTimersByTime(2000);
    });
    expect(spinnerVisible()).toBe(false);
    await act(async () => {
      renderer.unmount();
    });
  });
});
