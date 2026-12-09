// D-4 (audit v6.3.28): src/store/settingStore.ts parse cache
// (P3-09). getSettings() used to re-parse the stored JSON on every
// call — including during renders; the store now caches the parse
// keyed by the raw stored string and hands back the SAME object
// while the string is unchanged. Until now settingStore appeared
// in tests only as a stub in other suites, so neither the cache
// nor its invalidation was pinned.
//
// The MMKV backend is the established in-memory mock (same shape
// as tokenstore.test.ts / i18n.test.ts). Each test re-requires the
// modules under a fresh registry so the module-level cache starts
// empty, exactly like a fresh app launch.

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

const STORE_KEY = 'user.settings';

function loadStore() {
  jest.resetModules();
  const {storage} = require('../src/store/mmkv');
  const settingStore = require('../src/store/settingStore');
  return {storage, settingStore};
}

const storedSettings = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    locale: 'en',
    resolution: 1080,
    theme: 'dark',
    ...overrides,
  });

describe('settingStore parse cache (D-4 / P3-09)', () => {
  it('repeated getSettings() returns the cached parse — same object, parsed once', () => {
    const {storage, settingStore} = loadStore();
    storage.set(STORE_KEY, storedSettings());

    const parseSpy = jest.spyOn(JSON, 'parse');
    try {
      const first = settingStore.getSettings();
      const second = settingStore.getSettings();
      const third = settingStore.getSettings();
      // Same object identity: no re-parse, no fresh merge.
      expect(second).toBe(first);
      expect(third).toBe(first);
      expect(first.resolution).toBe(1080);
      // And the parse itself ran exactly once across the three
      // calls (the cache is keyed by the raw string, which the
      // store re-reads but does not re-parse).
      const parsesOfSettings = parseSpy.mock.calls.filter(
        ([text]) => text === storedSettings(),
      );
      expect(parsesOfSettings.length).toBe(1);
    } finally {
      parseSpy.mockRestore();
    }
  });

  it('saveSettings invalidates the cache: the next getSettings() re-parses and reflects the write', () => {
    const {storage, settingStore} = loadStore();
    storage.set(STORE_KEY, storedSettings());
    const before = settingStore.getSettings();
    expect(before.resolution).toBe(1080);

    settingStore.saveSettings({...before, resolution: 720});

    const after = settingStore.getSettings();
    expect(after).not.toBe(before);
    expect(after.resolution).toBe(720);
    // The write itself landed in storage (the cache is not a
    // write-back layer).
    expect(JSON.parse(storage.getString(STORE_KEY)).resolution).toBe(720);
    // And the new parse is itself cached again.
    expect(settingStore.getSettings()).toBe(after);
  });

  it('an external write to the stored string invalidates the cache (raw-string key)', () => {
    const {storage, settingStore} = loadStore();
    storage.set(STORE_KEY, storedSettings());
    const before = settingStore.getSettings();

    storage.set(STORE_KEY, storedSettings({resolution: 2160}));

    const after = settingStore.getSettings();
    expect(after).not.toBe(before);
    expect(after.resolution).toBe(2160);
  });

  it('with nothing stored, every call returns a fresh defaults copy (no shared object to corrupt)', () => {
    const {settingStore} = loadStore();
    const first = settingStore.getSettings();
    const second = settingStore.getSettings();
    expect(first).toEqual(second);
    expect(first).not.toBe(second);
    expect(first.display_options).not.toBe(second.display_options);
  });
});
