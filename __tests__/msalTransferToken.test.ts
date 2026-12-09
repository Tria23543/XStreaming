// v6.3.22: Xal.getMsalToken — the xCloud console-transfer-token
// exchange behind the ReadyToConnect handshake (Stream -> waitState
// -> getMsalToken -> sendMSALAuth(msalToken.data.lpt)).
//
// Device evidence (v6.3.21, 2026-12-08): session start reached
// ReadyToConnect, then died with "[StartSession] Fail: Invalid token
// response: MsalToken is missing required field 'access_token'".
//
// The response-shape fixtures here are NOT invented: the Live ID
// reply to the PURPOSE_XBOX_CLOUD_CONSOLE_TRANSFER_TOKEN exchange
// carries {lpt, refresh_token, user_id} — no access_token. That is
// the shape modelled by the OpenXbox reference implementation
// (xcloud-python's XCloudTokenResponse) and by this app's own
// pre-audit msaltoken.js interface comment ({lpt, refresh_token,
// user_id}). The product of this exchange is the lpt; access_token
// is never issued for the purpose scope and nothing in the app
// consumes one from a MsalToken (waitState forwards data.lpt only).
//
// The HTTP layer and native modules are mocked (the established
// pattern from marketplaceToken.test.ts / tokenstore.test.ts); the
// TokenStore is the REAL one over mocked keychain/MMKV backends, so
// the stored-token round-trip into the exchange is covered too.

const mockPost = jest.fn();

// The response-interceptor handlers src/xal registers on its axios
// instance (P5-09 residual: 429s feed the shared rate-limit hint),
// captured so tests can drive them directly.
const mockResponseInterceptors: {
  onFulfilled?: (res: any) => any;
  onRejected?: (error: any) => any;
} = {};

jest.mock('axios', () => ({
  __esModule: true,
  default: {
    create: () => ({
      post: mockPost,
      interceptors: {
        response: {
          use: (onFulfilled: any, onRejected: any) => {
            mockResponseInterceptors.onFulfilled = onFulfilled;
            mockResponseInterceptors.onRejected = onRejected;
            return 0;
          },
        },
      },
    }),
  },
}));

jest.mock('react-native-url-polyfill/auto', () => ({}));

jest.mock('../src/store/settingStore', () => ({
  getSettings: () => ({force_region_ip: ''}),
}));

jest.mock('../src/utils/debug', () => ({
  debugFactory: () => ({
    info: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
  }),
}));

const mockKeychainData = new Map<string, string>();
const mockKeychainFail = {set: false};

jest.mock(
  'react-native-keychain',
  () => ({
    ACCESSIBLE: {
      AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 'AfterFirstUnlockThisDeviceOnly',
    },
    setGenericPassword: jest.fn(
      async (_username: string, password: string, options: any) => {
        if (mockKeychainFail.set) {
          throw new Error('keychain set failed');
        }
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
// destructures XalManager at module scope).
import {NativeModules} from 'react-native';

(NativeModules as any).XalManager = {
  init: jest.fn(),
  sign: jest.fn(() => 'SIGNATURE'),
  getKeyX: () => 'keyx',
  getKeyY: () => 'keyy',
  nextUUID: () => '00000000-0000-0000-0000-000000000001',
  getCodeChallange: () => ({}),
  // Counter-based, never constant (audit D-2): see
  // marketplaceToken.test.ts — state comparisons in the tests
  // below are relative (redirectObject.state vs the returned
  // state), so per-call values keep them passing while making a
  // stale-state mix-up detectable.
  getRandomState: () => 'state-' + ++mockRandomStateCounter,
};

let mockRandomStateCounter = 0;

const Xal = require('../src/xal').default;
const TokenStore = require('../src/xal/tokenstore').default;
const {
  noteRateLimited,
  rateLimitWaitMs,
  clearRateLimit,
} = require('../src/utils/rateLimit');
const {
  getLastAuthError,
  clearLastAuthError,
} = require('../src/utils/authError');
const {tokenStorage} = require('../src/store/mmkv');

// A realistic persisted token store blob, as save() writes it after
// a silent refresh: full OAuth user token (rotated refresh token
// included) plus a Sisu token.
const storedJson = () =>
  JSON.stringify({
    userToken: {
      access_token: 'STORED-ACCESS-TOKEN',
      refresh_token: 'STORED-REFRESH-TOKEN',
      expires_in: 3600,
      expires_on: new Date(Date.now() + 3600 * 1000).toISOString(),
    },
    sisuToken: {
      DeviceToken: 'd',
      TitleToken: {Token: 't'},
      UserToken: {Token: 'SISU-USER-TOKEN'},
      AuthorizationToken: {Token: 'a'},
    },
    tokenUpdateTime: Date.now(),
  });

// The REAL Live ID success reply for the transfer-token purpose
// exchange (OpenXbox XCloudTokenResponse): lpt + refresh_token +
// user_id. Deliberately NO access_token — none is issued.
const transferSuccessResponse = {
  data: {
    lpt: 'LPT-PAYLOAD',
    refresh_token: 'TRANSFER-REFRESH-TOKEN',
    user_id: 'user-id-1',
  },
};

async function storeLoadedFromKeychain() {
  mockKeychainData.set('xstreaming.tokenstore', storedJson());
  const store = new TokenStore();
  await store.loadAsync();
  return store;
}

describe('Xal.getMsalToken (xCloud transfer token exchange)', () => {
  beforeEach(() => {
    mockPost.mockReset();
    mockKeychainData.clear();
    mockKeychainFail.set = false;
    clearRateLimit();
    clearLastAuthError();
  });

  it('accepts the real transfer-token response (lpt, no access_token) and forwards the lpt', async () => {
    const store = await storeLoadedFromKeychain();
    // Round-trip fidelity: the refresh token the exchange consumes
    // survived the keychain save/load byte-for-byte.
    expect(store.getUserToken().data.refresh_token).toBe(
      'STORED-REFRESH-TOKEN',
    );

    mockPost.mockResolvedValue(transferSuccessResponse);
    const xal: any = new (Xal as any)();
    const msalToken = await xal.getMsalToken(store);

    expect(msalToken.data.lpt).toBe('LPT-PAYLOAD');
    expect(mockPost).toHaveBeenCalledTimes(1);
    const [url, body, config] = mockPost.mock.calls[0];
    expect(url).toBe('https://login.live.com/oauth20_token.srf');
    const params = new URLSearchParams(body);
    expect(params.get('grant_type')).toBe('refresh_token');
    expect(params.get('refresh_token')).toBe('STORED-REFRESH-TOKEN');
    expect(params.get('scope')).toBe(
      'service::http://Passport.NET/purpose::PURPOSE_XBOX_CLOUD_CONSOLE_TRANSFER_TOKEN',
    );
    expect(config.headers['Content-Type']).toBe(
      'application/x-www-form-urlencoded',
    );
  });

  it('still rejects a 200 body that is an OAuth error shape (no lpt)', async () => {
    const store = await storeLoadedFromKeychain();
    mockPost.mockResolvedValue({
      data: {
        error: 'invalid_grant',
        error_description: 'The provided value for the input parameter',
      },
    });
    const xal: any = new (Xal as any)();
    await expect(xal.getMsalToken(store)).rejects.toMatchObject({
      name: 'InvalidTokenResponseError',
      message:
        "Invalid token response: MsalToken is missing required field 'lpt'",
    });
  });

  it('still rejects an empty 200 body', async () => {
    const store = await storeLoadedFromKeychain();
    mockPost.mockResolvedValue({data: {}});
    const xal: any = new (Xal as any)();
    await expect(xal.getMsalToken(store)).rejects.toMatchObject({
      name: 'InvalidTokenResponseError',
    });
  });

  it('propagates an HTTP-layer rejection unchanged (no masking)', async () => {
    const store = await storeLoadedFromKeychain();
    const httpError: any = new Error('Request failed with status code 400');
    httpError.response = {status: 400, data: {error: 'invalid_grant'}};
    mockPost.mockRejectedValue(httpError);
    const xal: any = new (Xal as any)();
    await expect(xal.getMsalToken(store)).rejects.toBe(httpError);
  });

  it('rejects without any request when the store has no user token', async () => {
    const store = new TokenStore();
    await store.loadAsync();
    const xal: any = new (Xal as any)();
    await expect(xal.getMsalToken(store)).rejects.toThrow(
      'User token missing',
    );
    expect(mockPost).not.toHaveBeenCalled();
  });
});

const futureIso = () => new Date(Date.now() + 3600 * 1000).toISOString();
const jwtPart = (token: string) => ({Token: token, NotAfter: futureIso()});
const fullSisu = () => ({
  TitleToken: jwtPart('SISU-TITLE'),
  UserToken: jwtPart('SISU-USER'),
  AuthorizationToken: jwtPart('SISU-AUTH'),
});

describe('Xal.getMsalToken hardening (A-12)', () => {
  beforeEach(() => {
    mockPost.mockReset();
    mockKeychainData.clear();
    mockKeychainFail.set = false;
    clearRateLimit();
    clearLastAuthError();
  });

  it('single-flights concurrent callers into one exchange', async () => {
    const store = await storeLoadedFromKeychain();
    let resolvePost: (value: any) => void = () => {};
    mockPost.mockImplementation(
      () =>
        new Promise(resolve => {
          resolvePost = resolve;
        }),
    );
    const xal: any = new (Xal as any)();
    const first = xal.getMsalToken(store);
    const second = xal.getMsalToken(store);
    expect(mockPost).toHaveBeenCalledTimes(1);
    resolvePost({
      data: {...transferSuccessResponse.data, expires_in: 3600},
    });
    const [t1, t2] = await Promise.all([first, second]);
    expect(t1).toBe(t2);
    expect(t1.data.lpt).toBe('LPT-PAYLOAD');
  });

  it('reuses the cached token while it is still valid, and re-mints after clearCaches', async () => {
    const store = await storeLoadedFromKeychain();
    mockPost.mockResolvedValue({
      data: {...transferSuccessResponse.data, expires_in: 3600},
    });
    const xal: any = new (Xal as any)();
    const first = await xal.getMsalToken(store);
    const second = await xal.getMsalToken(store);
    expect(second).toBe(first);
    expect(mockPost).toHaveBeenCalledTimes(1);

    xal.clearCaches();
    await xal.getMsalToken(store);
    expect(mockPost).toHaveBeenCalledTimes(2);
  });

  it('persists a rotated refresh token from the exchange, preserving the access token and its expiry', async () => {
    const store = await storeLoadedFromKeychain();
    const before = store.getUserToken().data;
    mockPost.mockResolvedValue(transferSuccessResponse);
    const xal: any = new (Xal as any)();
    await xal.getMsalToken(store);

    const after = store.getUserToken().data;
    expect(after.refresh_token).toBe('TRANSFER-REFRESH-TOKEN');
    expect(after.access_token).toBe(before.access_token);
    expect(after.expires_on).toBe(before.expires_on);
    // And it is durable: the keychain blob now carries the rotation.
    const persisted = JSON.parse(
      mockKeychainData.get('xstreaming.tokenstore'),
    );
    expect(persisted.userToken.refresh_token).toBe(
      'TRANSFER-REFRESH-TOKEN',
    );
  });

  it('does not persist the rotation when the store was replaced mid-exchange', async () => {
    const store = await storeLoadedFromKeychain();
    let resolvePost: (value: any) => void = () => {};
    mockPost.mockImplementation(
      () =>
        new Promise(resolve => {
          resolvePost = resolve;
        }),
    );
    const xal: any = new (Xal as any)();
    const pending = xal.getMsalToken(store);
    // A login/logout replaced the store while the exchange was in
    // flight: the revision guard must keep this exchange's rotated
    // token out of the replacement store.
    store.invalidate();
    resolvePost(transferSuccessResponse);
    await pending;
    expect(store.getUserToken().data.refresh_token).toBe(
      'STORED-REFRESH-TOKEN',
    );
  });

  it('does not rewrite the store when the exchange returns the same refresh token', async () => {
    const original = storedJson();
    mockKeychainData.set('xstreaming.tokenstore', original);
    const store = new TokenStore();
    await store.loadAsync();
    mockPost.mockResolvedValue({
      data: {
        lpt: 'LPT-PAYLOAD',
        refresh_token: 'STORED-REFRESH-TOKEN',
        user_id: 'user-id-1',
      },
    });
    const xal: any = new (Xal as any)();
    await xal.getMsalToken(store);
    expect(mockKeychainData.get('xstreaming.tokenstore')).toBe(original);
  });
});

describe('Xal response validators (A-11, A-08/A-09/A-10)', () => {
  beforeEach(() => {
    mockPost.mockReset();
    mockKeychainData.clear();
    mockKeychainFail.set = false;
    clearRateLimit();
    clearLastAuthError();
  });

  it('doSisuAuthentication rejects a 200 body without MsaOauthRedirect (A-11)', async () => {
    mockPost.mockResolvedValue({data: {}, headers: {}});
    const xal: any = new (Xal as any)();
    await expect(
      xal.doSisuAuthentication(
        {data: {Token: 'DEVICE'}},
        {value: 'challenge', method: 'S256'},
        'state',
      ),
    ).rejects.toMatchObject({
      name: 'InvalidTokenResponseError',
      message:
        "Invalid token response: SisuAuthentication is missing required field 'MsaOauthRedirect'",
    });
  });

  it('doSisuAuthentication resolves SessionId + redirect for a valid reply (A-11)', async () => {
    mockPost.mockResolvedValue({
      data: {
        MsaOauthRedirect:
          'https://login.live.com/oauth20_authorize.srf?mock=1',
      },
      headers: {'x-sessionid': 'SID-1'},
    });
    const xal: any = new (Xal as any)();
    await expect(
      xal.doSisuAuthentication(
        {data: {Token: 'DEVICE'}},
        {value: 'challenge', method: 'S256'},
        'state',
      ),
    ).resolves.toEqual({
      SessionId: 'SID-1',
      MsaOauthRedirect:
        'https://login.live.com/oauth20_authorize.srf?mock=1',
    });
  });

  it('getDeviceToken rejects a JWT reply without a parseable NotAfter (A-08)', async () => {
    const xal: any = new (Xal as any)();
    mockPost.mockResolvedValue({data: {Token: 'DT'}});
    await expect(xal.getDeviceToken()).rejects.toMatchObject({
      name: 'InvalidTokenResponseError',
      message:
        "Invalid token response: DeviceToken is missing required field 'NotAfter'",
    });
    mockPost.mockResolvedValue({
      data: {Token: 'DT', NotAfter: 'not-a-date'},
    });
    await expect(xal.getDeviceToken()).rejects.toMatchObject({
      name: 'InvalidTokenResponseError',
    });
    mockPost.mockResolvedValue({data: jwtPart('DT')});
    await expect(xal.getDeviceToken()).resolves.toMatchObject({
      data: {Token: 'DT'},
    });
  });

  it('doXstsAuthorization rejects a JWT reply without NotAfter (A-08)', async () => {
    mockPost.mockResolvedValue({data: {Token: 'XSTS'}});
    const xal: any = new (Xal as any)();
    await expect(
      xal.doXstsAuthorization(
        {data: {UserToken: {Token: 'SISU-USER'}}},
        'http://xboxlive.com',
      ),
    ).rejects.toMatchObject({
      name: 'InvalidTokenResponseError',
      message:
        "Invalid token response: XstsToken is missing required field 'NotAfter'",
    });
  });

  it('doSisuAuthorization requires every part SisuToken reads (A-09)', async () => {
    const xal: any = new (Xal as any)();
    const userToken: any = {data: {access_token: 'ACCESS'}};
    const deviceToken: any = {data: {Token: 'DEVICE'}};

    const missingTitleToken = fullSisu();
    (missingTitleToken.TitleToken as any).Token = undefined;
    mockPost.mockResolvedValue({data: missingTitleToken});
    await expect(
      xal.doSisuAuthorization(userToken, deviceToken),
    ).rejects.toMatchObject({
      name: 'InvalidTokenResponseError',
      message:
        "Invalid token response: SisuToken is missing required field 'TitleToken.Token'",
    });

    const missingAuthNotAfter = fullSisu();
    (missingAuthNotAfter.AuthorizationToken as any).NotAfter = undefined;
    mockPost.mockResolvedValue({data: missingAuthNotAfter});
    await expect(
      xal.doSisuAuthorization(userToken, deviceToken),
    ).rejects.toMatchObject({
      name: 'InvalidTokenResponseError',
      message:
        "Invalid token response: SisuToken is missing required field 'AuthorizationToken.NotAfter'",
    });

    mockPost.mockResolvedValue({data: fullSisu()});
    await expect(
      xal.doSisuAuthorization(userToken, deviceToken),
    ).resolves.toMatchObject({data: {UserToken: {Token: 'SISU-USER'}}});
  });

  it('getStreamToken requires a positive numeric durationInSeconds (A-10)', async () => {
    const xal: any = new (Xal as any)();
    const xstsToken: any = {data: {Token: 'XSTS'}};

    mockPost.mockResolvedValue({data: {gsToken: 'GS'}});
    await expect(
      xal.getStreamToken(xstsToken, 'xgpuweb'),
    ).rejects.toMatchObject({
      name: 'InvalidTokenResponseError',
      message:
        "Invalid token response: StreamingToken is missing required field 'durationInSeconds'",
    });

    mockPost.mockResolvedValue({
      data: {gsToken: 'GS', durationInSeconds: 0},
    });
    await expect(
      xal.getStreamToken(xstsToken, 'xgpuweb'),
    ).rejects.toMatchObject({name: 'InvalidTokenResponseError'});

    mockPost.mockResolvedValue({
      data: {gsToken: 'GS', durationInSeconds: 3600},
    });
    await expect(
      xal.getStreamToken(xstsToken, 'xgpuweb'),
    ).resolves.toMatchObject({data: {gsToken: 'GS'}});
  });
});

describe('Xal rate-limit wiring (P5-09 residual)', () => {
  beforeEach(() => {
    mockPost.mockReset();
    mockKeychainData.clear();
    mockKeychainFail.set = false;
    clearRateLimit();
    clearLastAuthError();
  });

  it('records the Retry-After hint from a rejected 429 response', () => {
    expect(mockResponseInterceptors.onRejected).toBeDefined();
    const error: any = new Error('Request failed with status code 429');
    error.response = {status: 429, headers: {'retry-after': '45'}};
    let thrown: any;
    try {
      mockResponseInterceptors.onRejected!(error);
    } catch (e) {
      thrown = e;
    }
    // The rejection is rethrown unchanged, and the hint is recorded.
    expect(thrown).toBe(error);
    expect(rateLimitWaitMs()).toBeGreaterThan(40 * 1000);
  });

  it('records the hint from a resolved 429 response and ignores other statuses', () => {
    expect(mockResponseInterceptors.onFulfilled).toBeDefined();
    const okRes = {status: 200, headers: {}};
    expect(mockResponseInterceptors.onFulfilled!(okRes)).toBe(okRes);
    expect(rateLimitWaitMs()).toBe(0);
    const limitedRes = {status: 429, headers: {'retry-after': '20'}};
    expect(mockResponseInterceptors.onFulfilled!(limitedRes)).toBe(
      limitedRes,
    );
    expect(rateLimitWaitMs()).toBeGreaterThan(15 * 1000);
  });

  it('getDeviceTokenHack waits out the rate-limit hint instead of the fixed 300 ms', async () => {
    noteRateLimited(5);
    const error400: any = new Error('Request failed with status code 400');
    error400.response = {status: 400};
    mockPost
      .mockRejectedValueOnce(error400)
      .mockResolvedValue({data: jwtPart('DT')});
    jest.useFakeTimers();
    try {
      const xal: any = new (Xal as any)();
      const pending = xal.getDeviceTokenHack();
      // Let the first attempt fail and the retry get scheduled.
      for (let i = 0; i < 10; i++) {
        await Promise.resolve();
      }
      expect(mockPost).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(1000);
      for (let i = 0; i < 10; i++) {
        await Promise.resolve();
      }
      // Pre-fix the fixed 300 ms delay had already fired the retry.
      expect(mockPost).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(5000);
      await expect(pending).resolves.toMatchObject({
        data: {Token: 'DT'},
      });
      expect(mockPost).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('Xal.refreshTokens persistence failure (A-04)', () => {
  beforeEach(() => {
    mockPost.mockReset();
    mockKeychainData.clear();
    mockKeychainFail.set = false;
    clearRateLimit();
    clearLastAuthError();
  });

  it('surfaces a total persistence failure instead of proceeding as if persisted', async () => {
    const store = await storeLoadedFromKeychain();
    mockKeychainFail.set = true;
    const originalSet = tokenStorage.set;
    tokenStorage.set = () => {
      throw new Error('disk full');
    };
    try {
      mockPost.mockImplementation(async (url: string) => {
        if (url.includes('login.live.com')) {
          return {
            data: {
              access_token: 'NEW-ACCESS',
              refresh_token: 'ROTATED-REFRESH',
              expires_in: 3600,
            },
          };
        }
        if (url.includes('device.auth.xboxlive.com')) {
          return {data: jwtPart('DEVICE')};
        }
        if (url.includes('sisu.xboxlive.com/authorize')) {
          return {data: fullSisu()};
        }
        throw new Error('unexpected url: ' + url);
      });
      const xal: any = new (Xal as any)();
      const result = await xal.refreshTokens(store);
      // The flow completes on the in-memory tokens…
      expect(result.userToken.data.refresh_token).toBe('ROTATED-REFRESH');
      // …but the double persistence failure is surfaced, not silent.
      expect(getLastAuthError()).toContain('could not be saved');
    } finally {
      tokenStorage.set = originalSet;
    }
  });
});
