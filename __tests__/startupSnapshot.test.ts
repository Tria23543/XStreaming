// v6.3.27: the startup snapshot + session marker contract.
// The snapshot is what lets a cold start paint the stored
// account's own profile/consoles locally; the marker is the
// attestation that a stored session for that account exists.
// These tests pin the safety contract the screens rely on:
// owner gating, shape validation, and the logout wipe.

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

const {
  saveSessionMarker,
  loadSessionMarker,
  clearSessionMarker,
  saveStartupSnapshot,
  loadStartupSnapshot,
  clearStartupSnapshot,
  clearStartupData,
} = require('../src/store/startupSnapshot');
const {storage} = require('../src/store/mmkv');

const PROFILE = {Gamertag: 'Tester', GameDisplayName: 'Test User'};
const CONSOLES = [
  {id: 'console-1', name: 'Living Room', consoleType: 'XboxSeriesX'},
  {id: 'console-2', name: 'Bedroom', consoleType: 'XboxSeriesS'},
];

beforeEach(() => {
  storage._map.clear();
});

describe('session marker', () => {
  it('round-trips a valid owner', () => {
    saveSessionMarker('uhs-a');
    const marker = loadSessionMarker();
    expect(marker).not.toBeNull();
    expect(marker.owner).toBe('uhs-a');
    expect(typeof marker.savedAt).toBe('number');
  });

  it('refuses empty / non-string owners on save', () => {
    saveSessionMarker('');
    saveSessionMarker(null);
    saveSessionMarker(undefined);
    expect(loadSessionMarker()).toBeNull();
  });

  it('clear removes it', () => {
    saveSessionMarker('uhs-a');
    clearSessionMarker();
    expect(loadSessionMarker()).toBeNull();
  });
});

describe('startup snapshot', () => {
  it('round-trips profile + consoles for the marked account', () => {
    saveSessionMarker('uhs-a');
    saveStartupSnapshot('uhs-a', PROFILE, CONSOLES);
    const snap = loadStartupSnapshot();
    expect(snap).not.toBeNull();
    expect(snap.owner).toBe('uhs-a');
    expect(snap.profile).toEqual(PROFILE);
    expect(snap.consoles).toEqual(CONSOLES);
  });

  it('never loads without a session marker', () => {
    saveStartupSnapshot('uhs-a', PROFILE, CONSOLES);
    expect(loadStartupSnapshot()).toBeNull();
  });

  it('never loads when the marker names a different account', () => {
    // The account-switch case: B's session was established (marker
    // re-stamped) but B has no snapshot yet — A's snapshot must
    // not be served as B's.
    saveStartupSnapshot('uhs-a', PROFILE, CONSOLES);
    saveSessionMarker('uhs-b');
    expect(loadStartupSnapshot()).toBeNull();
  });

  it('never loads after the marker is cleared (logout)', () => {
    saveSessionMarker('uhs-a');
    saveStartupSnapshot('uhs-a', PROFILE, CONSOLES);
    clearSessionMarker();
    expect(loadStartupSnapshot()).toBeNull();
  });

  it('refuses a snapshot whose consoles contain a malformed entry', () => {
    saveSessionMarker('uhs-a');
    storage.set(
      'snapshot.startup.v1',
      JSON.stringify({
        owner: 'uhs-a',
        savedAt: Date.now(),
        profile: PROFILE,
        consoles: [{name: 'no id here'}],
      }),
    );
    expect(loadStartupSnapshot()).toBeNull();
  });

  it('drops malformed console entries on save instead of writing them', () => {
    saveSessionMarker('uhs-a');
    saveStartupSnapshot('uhs-a', PROFILE, [
      CONSOLES[0],
      {name: 'no id here'},
      null,
      CONSOLES[1],
    ]);
    const snap = loadStartupSnapshot();
    expect(snap).not.toBeNull();
    expect(snap.consoles).toEqual(CONSOLES);
  });

  it('refuses to save without a profile object or an owner', () => {
    saveSessionMarker('uhs-a');
    saveStartupSnapshot('uhs-a', null, CONSOLES);
    expect(loadStartupSnapshot()).toBeNull();
    saveStartupSnapshot(null, PROFILE, CONSOLES);
    expect(loadStartupSnapshot()).toBeNull();
    saveStartupSnapshot('', PROFILE, CONSOLES);
    expect(loadStartupSnapshot()).toBeNull();
  });

  it('accepts an empty console list (an account with no consoles)', () => {
    saveSessionMarker('uhs-a');
    saveStartupSnapshot('uhs-a', PROFILE, []);
    const snap = loadStartupSnapshot();
    expect(snap).not.toBeNull();
    expect(snap.consoles).toEqual([]);
  });

  it('refuses corrupt JSON and future-dated records', () => {
    saveSessionMarker('uhs-a');
    storage.set('snapshot.startup.v1', '{not json');
    expect(loadStartupSnapshot()).toBeNull();
    storage.set(
      'snapshot.startup.v1',
      JSON.stringify({
        owner: 'uhs-a',
        savedAt: Date.now() + 60 * 60 * 1000,
        profile: PROFILE,
        consoles: CONSOLES,
      }),
    );
    expect(loadStartupSnapshot()).toBeNull();
  });

  it('clearStartupSnapshot removes the snapshot but keeps the marker', () => {
    saveSessionMarker('uhs-a');
    saveStartupSnapshot('uhs-a', PROFILE, CONSOLES);
    clearStartupSnapshot();
    expect(loadStartupSnapshot()).toBeNull();
    expect(loadSessionMarker()).not.toBeNull();
  });

  it('clearStartupData (logout) wipes both records', () => {
    saveSessionMarker('uhs-a');
    saveStartupSnapshot('uhs-a', PROFILE, CONSOLES);
    clearStartupData();
    expect(loadSessionMarker()).toBeNull();
    expect(loadStartupSnapshot()).toBeNull();
    expect(storage.getString('snapshot.startup.v1')).toBeUndefined();
    expect(storage.getString('session.marker.v1')).toBeUndefined();
  });
});
