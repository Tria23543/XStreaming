// D-5 (audit v6.3.28): authentication.test.ts mocks Xal and
// TokenStore wholesale, so its failure tests prove that
// Authentication RECORDS an error — not that a real Xal failure
// shape survives the trip through the real layers and is what
// gets recorded. This suite is the complement: the REAL
// Authentication, REAL Xal and REAL TokenStore, with only the
// outermost boundaries mocked — axios (Xal's HTTP boundary, the
// msalTransferToken.test.ts pattern), the Keychain/MMKV backends
// (the tokenstore.test.ts pattern), the native XalManager, and
// the pinning gate. The failures below are therefore the shapes
// production actually produces: Live ID's invalid_grant rejection
// of a revoked refresh token, and the P5-05 Sisu validator's
// InvalidTokenResponseError for a malformed 200 body.

const mockPost = jest.fn();

jest.mock('axios', () => ({
  __esModule: true,
  default: {
    create: () => ({
      post: mockPost,
      interceptors: {
        request: {use: jest.fn(), eject: jest.fn()},
        response: {use: jest.fn(), eject: jest.fn()},
      },
    }),
  },
}));

jest.mock('react-native-url-polyfill/auto', () => ({}));

jest.mock('../src/utils/debug', () => ({
  debugFactory: () => ({
    info: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
  }),
}));

// The pinning gate is not the layer under test here (it has its
// own suite, and authentication.test.ts pins Authentication's use
// of it); resolve it ready so the flow proceeds to the network.
jest.mock('../src/security/pinning', () => ({
  whenPinningReady: jest.fn(async () => true),
}));

const mockKeychainData = new Map<string, string>();

jest.mock(
  'react-native-keychain',
  () => ({
    ACCESSIBLE: {
      AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 'AfterFirstUnlockThisDeviceOnly',
    },
    setGenericPassword: jest.fn(
      async (_username: string, password: string, options: any) => {
        mockKeychainData.set(options?.service || 'default', password);
        return {service: options?.service};
      },
    ),
    getGenericPassword: jest.fn(async (options: any) => {
      const password = mockKeychainData.get(options?.service || 'default');
      return password ? {username: 'xstreaming', password} : false;
    }),
    resetGenericPassword: jest.fn(async (options: any) => {
      mockKeychainData.delete(options?.service || 'default');
      return true;
    }),
  }),
  {virtual: true},
);

jest.mock('../src/store/mmkv', () => {
  class MockMMKV {
    _map = new Map<string, string>();
    getString(key: string) {
      return this._map.get(key);
    }
    set(key: string, value: string) {
      this._map.set(key, value);
    }
    delete(key: string) {
      this._map.delete(key);
    }
  }
  return {storage: new MockMMKV(), tokenStorage: new MockMMKV()};
});

// NativeModules injection before the xal module loads (it
// destructures XalManager at module scope) — counter-based state,
// per audit D-2.
import {NativeModules} from 'react-native';

let mockRandomStateCounter = 0;
(NativeModules as any).XalManager = {
  init: jest.fn(),
  sign: jest.fn(() => 'SIGNATURE'),
  getKeyX: () => 'keyx',
  getKeyY: () => 'keyy',
  nextUUID: () => '00000000-0000-0000-0000-000000000001',
  getCodeChallange: () => ({}),
  getRandomState: () => 'state-' + ++mockRandomStateCounter,
};

const Authentication = require('../src/Authentication').default;
const {
  getLastAuthError,
  clearLastAuthError,
} = require('../src/utils/authError');
const {clearRateLimit} = require('../src/utils/rateLimit');
const {tokenStorage} = require('../src/store/mmkv');

const KEYCHAIN_SERVICE = 'xstreaming.tokenstore';
const futureIso = () => new Date(Date.now() + 3600 * 1000).toISOString();
const pastIso = () => new Date(Date.now() - 3600 * 1000).toISOString();

// A stored session whose tokens have ALL expired and whose last
// update is over an hour old: checkAuthentication must take the
// silent-refresh branch (the branch the mocked suite gates with
// the P5-09 cooldown), driving the real Xal.refreshTokens.
function seedExpiredSession() {
  const part = (token: string) => ({Token: token, NotAfter: pastIso()});
  mockKeychainData.set(
    KEYCHAIN_SERVICE,
    JSON.stringify({
      userToken: {
        access_token: 'STORED-ACCESS-TOKEN',
        refresh_token: 'STORED-REFRESH-TOKEN',
        expires_in: 3600,
        expires_on: pastIso(),
      },
      sisuToken: {
        DeviceToken: 'd',
        TitleToken: part('t'),
        UserToken: {
          ...part('u'),
          DisplayClaims: {xui: [{uhs: 'uhs0', gtg: 'Gamer'}]},
        },
        AuthorizationToken: part('a'),
      },
      tokenUpdateTime: Date.now() - 2 * 3600 * 1000,
    }),
  );
}

// The device mint runs in parallel with the user refresh
// (v6.3.26) and succeeds in both tests below; the user refresh is
// the failure under test.
function mockDeviceMintSucceeds() {
  return (url: string) => {
    if (url.includes('device.auth.xboxlive.com')) {
      return Promise.resolve({
        status: 200,
        headers: {},
        data: {Token: 'DEVICE-JWT', NotAfter: futureIso()},
      });
    }
    return undefined;
  };
}

beforeEach(() => {
  mockPost.mockReset();
  mockKeychainData.clear();
  tokenStorage._map.clear();
  clearLastAuthError();
  clearRateLimit();
});

describe('Authentication silent flow over the real Xal/TokenStore (D-5)', () => {
  it('refresh rejected with invalid_grant: the real axios error shape propagates to the failure callback and is recorded', async () => {
    seedExpiredSession();
    const device = mockDeviceMintSucceeds();
    const grantError: any = new Error(
      'Request failed with status code 400',
    );
    grantError.response = {
      status: 400,
      data: {error: 'invalid_grant', error_description: 'token revoked'},
    };
    grantError.config = {url: 'https://login.live.com/oauth20_token.srf'};
    mockPost.mockImplementation((url: string) => {
      const handled = device(url);
      if (handled) {
        return handled;
      }
      if (url.includes('oauth20_token.srf')) {
        return Promise.reject(grantError);
      }
      return Promise.reject(new Error('unexpected POST ' + url));
    });

    const completed = jest.fn();
    const failed = jest.fn();
    const auth = new Authentication(completed, failed);

    await expect(auth.checkAuthentication()).resolves.toBe(false);
    expect(completed).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledTimes(1);
    // The propagated error is the REAL Xal-layer rejection — the
    // axios error object itself, with Live ID's invalid_grant body
    // intact — not a shape Authentication invented.
    const propagated = failed.mock.calls[0][0];
    expect(propagated).toBe(grantError);
    expect(propagated.response.status).toBe(400);
    expect(propagated.response.data.error).toBe('invalid_grant');
    // And the recorded error line (what the Cloud tab shows)
    // carries the status and the endpoint that answered.
    const recorded = getLastAuthError();
    expect(recorded).toContain('HTTP 400');
    expect(recorded).toContain('login.live.com/oauth20_token.srf');
    // A failed silent flow must not destroy the saved login: the
    // stored refresh token is still in the Keychain afterwards.
    const stored = JSON.parse(mockKeychainData.get(KEYCHAIN_SERVICE)!);
    expect(stored.userToken.refresh_token).toBe('STORED-REFRESH-TOKEN');
  });

  it('Sisu authorize answering a malformed 200: the real P5-05 validator error propagates and is recorded', async () => {
    seedExpiredSession();
    const device = mockDeviceMintSucceeds();
    mockPost.mockImplementation((url: string) => {
      const handled = device(url);
      if (handled) {
        return handled;
      }
      if (url.includes('oauth20_token.srf')) {
        // The refresh itself succeeds (and rotates the token)...
        return Promise.resolve({
          status: 200,
          headers: {},
          data: {
            access_token: 'NEW-ACCESS-TOKEN',
            refresh_token: 'NEW-REFRESH-TOKEN',
            expires_in: 3600,
          },
        });
      }
      if (url === 'https://sisu.xboxlive.com/authorize') {
        // ...but Sisu answers 200 with an error-shaped body that
        // has no UserToken at all: the real validator must reject
        // it instead of wrapping it as a Sisu token.
        return Promise.resolve({
          status: 200,
          headers: {},
          data: {error: 'invalid_request'},
        });
      }
      return Promise.reject(new Error('unexpected POST ' + url));
    });

    const completed = jest.fn();
    const failed = jest.fn();
    const auth = new Authentication(completed, failed);

    await expect(auth.checkAuthentication()).resolves.toBe(false);
    expect(completed).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledTimes(1);
    const propagated = failed.mock.calls[0][0];
    expect(propagated.name).toBe('InvalidTokenResponseError');
    expect(propagated.message).toBe(
      "Invalid token response: SisuToken is missing required field 'UserToken.Token'",
    );
    expect(getLastAuthError()).toContain('Invalid token response: SisuToken');
    // The rotation WAS persisted before the Sisu step failed (the
    // intermediate save in refreshTokens): the dead stored token
    // must not be what survives.
    const stored = JSON.parse(mockKeychainData.get(KEYCHAIN_SERVICE)!);
    expect(stored.userToken.refresh_token).toBe('NEW-REFRESH-TOKEN');
  });
});
