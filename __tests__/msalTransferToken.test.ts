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

jest.mock('axios', () => ({
  __esModule: true,
  default: {create: () => ({post: mockPost})},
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
// destructures XalManager at module scope).
import {NativeModules} from 'react-native';

(NativeModules as any).XalManager = {
  init: jest.fn(),
  sign: jest.fn(() => 'SIGNATURE'),
  getKeyX: () => 'keyx',
  getKeyY: () => 'keyy',
  nextUUID: () => '00000000-0000-0000-0000-000000000001',
  getCodeChallange: () => ({}),
  getRandomState: () => 'state',
};

const Xal = require('../src/xal').default;
const TokenStore = require('../src/xal/tokenstore').default;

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
