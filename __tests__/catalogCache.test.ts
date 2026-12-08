// P6-18: catalogCache had no test coverage at all. These tests pin
// the save/load contract the Cloud screen relies on, including the
// P5-13/P5-14 hardening from the v6.3.17 audit pass. The MMKV store
// is mocked with an in-memory map, following tokenstore.test.ts.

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
  saveCatalogCache,
  loadCatalogCache,
  clearCatalogCache,
  projectTitle,
  emptySections,
  CATALOG_TTL_MS,
  catalogOwnerOf,
} = require('../src/store/catalogCache');
const {storage} = require('../src/store/mmkv');

const META_KEY = 'catalog.meta.v1';

const sampleTitle = (id: string) => ({
  productId: id,
  ProductTitle: 'Game ' + id,
  PublisherName: 'Publisher',
  Image_Tile: {URL: '//example.com/tile.jpg'},
  Image_Poster: {URL: '//example.com/poster.jpg'},
  Categories: ['Action'],
  XCloudTitleId: 'x' + id,
  titleId: 123,
  details: {hasEntitlement: true},
});

const sampleSections = () => ({
  ...emptySections(),
  popular: ['a', 'b'],
  recentIds: ['a'],
});

beforeEach(() => {
  clearCatalogCache();
});

describe('catalogCache', () => {
  it('save -> load round-trip returns the same sections', () => {
    saveCatalogCache(
      [sampleTitle('a'), sampleTitle('b')],
      sampleSections(),
      'owner1',
    );
    const loaded = loadCatalogCache();
    expect(loaded).not.toBeNull();
    expect(loaded.sections).toEqual(sampleSections());
    expect(loaded.titles.map((t: any) => t.productId)).toEqual(['a', 'b']);
    expect(loaded.owner).toBe('owner1');
  });

  it('refuses to save (and load) an empty catalog', () => {
    saveCatalogCache([], sampleSections(), 'owner1');
    expect(loadCatalogCache()).toBeNull();
    // An empty save must not destroy a good cached catalog either.
    saveCatalogCache([sampleTitle('a')], sampleSections(), 'owner1');
    saveCatalogCache([], sampleSections(), 'owner1');
    const loaded = loadCatalogCache();
    expect(loaded).not.toBeNull();
    expect(loaded.titles).toHaveLength(1);
  });

  it('does not load an expired cache entry past its TTL handling', () => {
    // The module itself does not enforce the TTL on load (the Cloud
    // screen compares savedAt against CATALOG_TTL_MS); pin that the
    // savedAt survives the round-trip so the screen can judge it.
    saveCatalogCache([sampleTitle('a')], sampleSections(), 'owner1');
    const loaded = loadCatalogCache();
    expect(loaded).not.toBeNull();
    expect(Date.now() - loaded.savedAt).toBeLessThan(CATALOG_TTL_MS);
    // A hand-aged meta is still returned with its true (old) savedAt.
    const meta = JSON.parse(storage.getString(META_KEY));
    meta.savedAt = Date.now() - CATALOG_TTL_MS - 1000;
    storage.set(META_KEY, JSON.stringify(meta));
    const aged = loadCatalogCache();
    expect(aged).not.toBeNull();
    expect(Date.now() - aged.savedAt).toBeGreaterThan(CATALOG_TTL_MS);
  });

  it('treats a savedAt far in the future as stale (P5-13)', () => {
    saveCatalogCache([sampleTitle('a')], sampleSections(), 'owner1');
    const meta = JSON.parse(storage.getString(META_KEY));
    meta.savedAt = Date.now() + 60 * 60 * 1000; // 1 hour in the future
    storage.set(META_KEY, JSON.stringify(meta));
    expect(loadCatalogCache()).toBeNull();
  });

  it('filters non-string section elements on save and on load (P5-13)', () => {
    const dirty: any = {...sampleSections(), popular: ['a', 42, null, 'b']};
    saveCatalogCache([sampleTitle('a')], dirty, 'owner1');
    const loaded = loadCatalogCache();
    expect(loaded.sections.popular).toEqual(['a', 'b']);
    // And a hand-corrupted stored meta is filtered on load too.
    const meta = JSON.parse(storage.getString(META_KEY));
    meta.sections.popular = ['a', 7, 'b'];
    storage.set(META_KEY, JSON.stringify(meta));
    // The fingerprint covers titles only, so the meta edit loads.
    const reloaded = loadCatalogCache();
    expect(reloaded.sections.popular).toEqual(['a', 'b']);
  });

  it('projectTitle drops a non-string-URL image field (P5-14)', () => {
    const projected = projectTitle({
      productId: 'a',
      ProductTitle: 'Game',
      PublisherName: 'Pub',
      Image_Tile: {URL: 123},
      Image_Poster: 'not-an-object',
      Categories: ['Action'],
    });
    expect('Image_Tile' in projected).toBe(false);
    expect('Image_Poster' in projected).toBe(false);
    const good = projectTitle(sampleTitle('a'));
    expect(good.Image_Tile).toEqual({URL: '//example.com/tile.jpg'});
    expect(good.Image_Poster).toEqual({URL: '//example.com/poster.jpg'});
  });
});

// catalogOwnerOf moved here from Cloud.jsx under P6-12; it decides
// which account a cached catalog belongs to, so its claim-reading
// rules are pinned: web-token shape (data.DisplayClaims.xui), uhs
// preferred, gamertag as fallback, null for anything else.
describe('catalogOwnerOf', () => {
  it('reads the user hash from the web token claims', () => {
    const token = {
      data: {DisplayClaims: {xui: [{uhs: 'hash123', gtg: 'Tag'}]}},
    };
    expect(catalogOwnerOf(token)).toBe('hash123');
  });

  it('falls back to the gamertag when no user hash is present', () => {
    const token = {data: {DisplayClaims: {xui: [{gtg: 'SomeTag'}]}}};
    expect(catalogOwnerOf(token)).toBe('SomeTag');
  });

  it('returns null for missing or malformed tokens', () => {
    expect(catalogOwnerOf(null)).toBeNull();
    expect(catalogOwnerOf(undefined)).toBeNull();
    expect(catalogOwnerOf({})).toBeNull();
    expect(catalogOwnerOf({data: {}})).toBeNull();
    expect(catalogOwnerOf({data: {DisplayClaims: {xui: []}}})).toBeNull();
  });
});
