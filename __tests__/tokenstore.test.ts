// v6.3.17: TokenStore keychain migration (audit P2-01), never-throw
// save (P5-08) and stored-data guards (P5-17).
//
// react-native-keychain is mocked with an in-memory map plus a
// failure-mode flag; ../src/store/mmkv is mocked with in-memory
// instances, so the migration policy is tested end to end without
// any native module. Modules under test are require()d AFTER the
// mocks (same pattern as marketplaceToken.test.ts) so the mock
// factories run against already-initialised mock state.

const mockKeychainData = new Map<string, string>();
const mockKeychainFail = {get: false, set: false, del: false};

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
      if (mockKeychainFail.get) {
        throw new Error('keychain get failed');
      }
      const password = mockKeychainData.get(options?.service || 'default');
      return password ? {username: 'xstreaming', password} : false;
    }),
    resetGenericPassword: jest.fn(async (options: any) => {
      if (mockKeychainFail.del) {
        throw new Error('keychain delete failed');
      }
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

jest.mock('../src/utils/debug', () => ({
  debugFactory: () => ({
    info: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
  }),
}));

const TokenStore = require('../src/xal/tokenstore').default;
const UserToken = require('../src/tokens/usertoken').default;
const {storage, tokenStorage} = require('../src/store/mmkv');

const STORE_KEY = 'user.tokenstore';
const KEYCHAIN_SERVICE = 'xstreaming.tokenstore';

const futureIso = () => new Date(Date.now() + 3600 * 1000).toISOString();

const storedJson = () =>
  JSON.stringify({
    userToken: {
      access_token: 'ACCESS',
      refresh_token: 'REFRESH',
      expires_in: 3600,
      expires_on: futureIso(),
    },
    sisuToken: {
      UserToken: {Token: 'SISU-U', NotAfter: futureIso()},
      TitleToken: {NotAfter: futureIso()},
      AuthorizationToken: {
        Token: 'SISU-A',
        NotAfter: futureIso(),
        DisplayClaims: {xui: [{uhs: 'uhs0', gtg: 'Gamer'}]},
      },
    },
    tokenUpdateTime: 12345,
  });

const mmkvSet = Object.getPrototypeOf(tokenStorage).set;

beforeEach(() => {
  mockKeychainData.clear();
  mockKeychainFail.get = false;
  mockKeychainFail.set = false;
  mockKeychainFail.del = false;
  tokenStorage._map.clear();
  storage._map.clear();
  // Undo any per-test replacement of the MMKV set method.
  tokenStorage.set = mmkvSet;
});

describe('TokenStore.loadAsync keychain migration (P2-01)', () => {
  it('migrates plaintext MMKV tokens into the keychain, verifies by read-back, then deletes the plaintext copies', async () => {
    const value = storedJson();
    tokenStorage.set(STORE_KEY, value);
    storage.set(STORE_KEY, value);

    const store = new TokenStore();
    await store.loadAsync();

    expect(store.getUserToken()).toBeDefined();
    expect(store.getUserToken().data.refresh_token).toBe('REFRESH');
    expect(store.getSisuToken()).toBeDefined();
    expect(store.getPersistenceMode()).toBe('keychain');
    // The value landed in the keychain...
    expect(mockKeychainData.get(KEYCHAIN_SERVICE)).toBe(value);
    // ...and both plaintext copies are gone.
    expect(tokenStorage.getString(STORE_KEY)).toBeUndefined();
    expect(storage.getString(STORE_KEY)).toBeUndefined();
    // A later sync load() must not wipe the keychain-loaded state.
    store.load();
    expect(store.getUserToken()).toBeDefined();
  });

  it('loads tokens straight from the keychain when it is populated', async () => {
    mockKeychainData.set(KEYCHAIN_SERVICE, storedJson());

    const store = new TokenStore();
    await store.loadAsync();

    expect(store.getUserToken()).toBeDefined();
    expect(store.getSisuToken()).toBeDefined();
    expect(store.getPersistenceMode()).toBe('keychain');
  });

  it('keeps the MMKV value and the login when the keychain write fails during migration', async () => {
    const value = storedJson();
    tokenStorage.set(STORE_KEY, value);
    mockKeychainFail.set = true;

    const store = new TokenStore();
    await store.loadAsync();

    // Login preserved: tokens loaded, mode fell back, copy untouched.
    expect(store.getUserToken()).toBeDefined();
    expect(store.getSisuToken()).toBeDefined();
    expect(store.getPersistenceMode()).toBe('mmkv');
    expect(tokenStorage.getString(STORE_KEY)).toBe(value);
    expect(mockKeychainData.has(KEYCHAIN_SERVICE)).toBe(false);
  });
});

describe('TokenStore.save (P2-01 fallback, P5-08 never throws)', () => {
  it('falls back to an MMKV write when the keychain write fails mid-save', async () => {
    const store = new TokenStore();
    await store.loadAsync(); // nothing stored anywhere -> keychain mode
    expect(store.getPersistenceMode()).toBe('keychain');
    store.loadJson(storedJson());

    mockKeychainFail.set = true;
    await expect(store.save()).resolves.toBeUndefined();

    expect(store.getPersistenceMode()).toBe('mmkv');
    const persisted = tokenStorage.getString(STORE_KEY);
    expect(persisted).toBeDefined();
    expect(JSON.parse(persisted).userToken.refresh_token).toBe('REFRESH');
  });

  it('never throws when the MMKV write itself throws', async () => {
    tokenStorage.set(STORE_KEY, storedJson());
    mockKeychainFail.set = true; // force mmkv mode via failed migration
    const store = new TokenStore();
    await store.loadAsync();
    expect(store.getPersistenceMode()).toBe('mmkv');

    tokenStorage.set = () => {
      throw new Error('disk full');
    };
    await expect(store.save()).resolves.toBeUndefined();
    await expect(store.clearTokenUpdateTime()).resolves.toBeUndefined();
  });
});

describe('TokenStore two-copy resolution (review B2)', () => {
  const jsonWith = (refresh: string, updateTime: number) =>
    JSON.stringify({
      userToken: {
        access_token: 'ACCESS',
        refresh_token: refresh,
        expires_in: 3600,
        expires_on: futureIso(),
      },
      tokenUpdateTime: updateTime,
    });

  it('loads the NEWER MMKV copy over a stale keychain copy and re-migrates it', async () => {
    mockKeychainData.set(KEYCHAIN_SERVICE, jsonWith('OLD-REFRESH', 1000));
    const newer = jsonWith('NEW-REFRESH', 2000);
    tokenStorage.set(STORE_KEY, newer);

    const store = new TokenStore();
    await store.loadAsync();

    expect(store.getUserToken()).toBeDefined();
    expect(store.getUserToken().data.refresh_token).toBe('NEW-REFRESH');
    expect(store.getPersistenceMode()).toBe('keychain');
    // Re-migrated: the keychain now holds the newer value and the
    // plaintext copy is gone.
    expect(mockKeychainData.get(KEYCHAIN_SERVICE)).toBe(newer);
    expect(tokenStorage.getString(STORE_KEY)).toBeUndefined();
  });

  it('keeps the keychain copy when it is the newer of the two', async () => {
    mockKeychainData.set(KEYCHAIN_SERVICE, jsonWith('NEW-REFRESH', 2000));
    tokenStorage.set(STORE_KEY, jsonWith('OLD-REFRESH', 1000));

    const store = new TokenStore();
    await store.loadAsync();

    expect(store.getUserToken()).toBeDefined();
    expect(store.getUserToken().data.refresh_token).toBe('NEW-REFRESH');
    expect(store.getPersistenceMode()).toBe('keychain');
    expect(tokenStorage.getString(STORE_KEY)).toBeUndefined();
  });

  it('a save that falls back to MMKV deletes the stale keychain copy', async () => {
    mockKeychainData.set(KEYCHAIN_SERVICE, storedJson());
    const store = new TokenStore();
    await store.loadAsync();
    expect(store.getPersistenceMode()).toBe('keychain');
    store.loadJson(storedJson());

    mockKeychainFail.set = true;
    await store.save();

    expect(store.getPersistenceMode()).toBe('mmkv');
    expect(tokenStorage.getString(STORE_KEY)).toBeDefined();
    // The previous keychain copy must not survive to be
    // resurrected by a later load.
    expect(mockKeychainData.has(KEYCHAIN_SERVICE)).toBe(false);
  });
});

describe('TokenStore stored-data guards (P5-17)', () => {
  it('loadJson with scalar token fields does not crash and yields no tokens', () => {
    const store = new TokenStore();
    const ok = store.loadJson(
      JSON.stringify({
        userToken: 'not-an-object',
        sisuToken: 42,
        tokenUpdateTime: 7,
      }),
    );
    expect(ok).toBe(true);
    expect(store.getUserToken()).toBeUndefined();
    expect(store.getSisuToken()).toBeUndefined();
  });

  it('base Token `in` checks survive non-object data', () => {
    const token = new UserToken('a-string');
    expect(() => token.getUserHash()).not.toThrow();
    expect(token.getUserHash()).toBe(false);
    expect(token.getGamertag()).toBe(false);
  });
});

describe('TokenStore.clearInMemory (P1-04)', () => {
  it('drops the in-memory tokens without touching storage', async () => {
    const value = storedJson();
    tokenStorage.set(STORE_KEY, value);
    mockKeychainFail.set = true; // stay observable in MMKV mode
    const store = new TokenStore();
    await store.loadAsync();
    expect(store.getUserToken()).toBeDefined();

    store.clearInMemory();

    expect(store.getUserToken()).toBeUndefined();
    expect(store.getSisuToken()).toBeUndefined();
    expect(store.getTokenUpdateTime()).toBe(0);
    expect(tokenStorage.getString(STORE_KEY)).toBe(value);
  });
});
