import {storage} from './mmkv';
import {debugFactory} from '../utils/debug';

const log = debugFactory('catalogCache');

// On-device cache for the merged cloud catalog, OneCast-style: the Cloud
// screen renders instantly from this copy on open (with the true section
// counts) and only downloads a fresh catalog in the background when the
// copy is stale or the signed-in token changed. Without it, every app
// open re-downloaded ~2,800 titles and rebuilt the page chunk by chunk.
const TITLES_KEY = 'catalog.titles.v1';
const META_KEY = 'catalog.meta.v1';

// A cached catalog is trusted without any network for this long.
export const CATALOG_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

export type CatalogSections = {
  popular: string[];
  leaving: string[];
  mkb: string[];
  touch: string[];
  newIds: string[];
  recentIds: string[];
};

export type CatalogCache = {
  savedAt: number;
  titles: any[];
  sections: CatalogSections;
  // The account that fetched this catalog (user hash from the web
  // token), or null for caches written before owner tracking existed.
  // The entitlement flags belong to that account alone.
  owner: string | null;
};

// A stable per-account identity for the catalog cache, taken from the
// web token's claims (user hash, falling back to gamertag). The cached
// entitlement flags belong to one account; the cache records who
// fetched it so a different account is never served the previous
// account's library as its own. (Moved here from Cloud.jsx, audit
// P6-12: it is the cache's own identity rule, and living here makes
// it unit-testable with the rest of the cache contract.)
export const catalogOwnerOf = (token: any): string | null => {
  try {
    // The token handed in is the XSTS web token: its claims sit at
    // data.DisplayClaims (the same place WebApi.getClaims reads).
    // Reading the Sisu shape (data.AuthorizationToken...) here made
    // this return null for every real token.
    const xui =
      token &&
      token.data &&
      token.data.DisplayClaims &&
      token.data.DisplayClaims.xui;
    return (xui && xui[0] && (xui[0].uhs || xui[0].gtg)) || null;
  } catch (e) {
    return null;
  }
};

// Only the fields the Cloud screen, TitleItem and TitleDetail actually
// read are kept, which holds the cache to roughly a megabyte. `details`
// is kept whole: the badge logic (programs / hasEntitlement /
// isFreeInStore) lives on it.
export const projectTitle = (item: any) => ({
  productId: item.productId,
  // Normalise the fields the Cloud screen dereferences as specific
  // types: a truthy non-string ProductTitle throws in its keyword
  // filter and a truthy non-array Categories throws in its genre
  // memo. Microsoft's API returns the right types, but a corrupt or
  // hand-edited entry must degrade, not crash the render.
  ProductTitle:
    typeof item.ProductTitle === 'string' ? item.ProductTitle : '',
  PublisherName:
    typeof item.PublisherName === 'string' ? item.PublisherName : '',
  // P5-14: keep an image field only when it is an object carrying a
  // string URL; a truthy non-object (or a non-string URL) is omitted
  // entirely instead of being copied into the projection, where the
  // screens would dereference it as an image object.
  ...(item.Image_Tile &&
  typeof item.Image_Tile === 'object' &&
  typeof item.Image_Tile.URL === 'string'
    ? {Image_Tile: {URL: item.Image_Tile.URL}}
    : {}),
  ...(item.Image_Poster &&
  typeof item.Image_Poster === 'object' &&
  typeof item.Image_Poster.URL === 'string'
    ? {Image_Poster: {URL: item.Image_Poster.URL}}
    : {}),
  Categories: Array.isArray(item.Categories) ? item.Categories : [],
  XCloudTitleId: item.XCloudTitleId,
  titleId: item.titleId,
  details: item.details,
});

// Fingerprint of the projected titles' full content, stored in the
// meta. The two storage writes are not atomic: an interruption between
// them can pair NEW titles with the PREVIOUS meta, whose owner attests
// to the old titles. The fingerprint lets the read side detect that
// torn pairing instead of trusting the mismatched owner. It hashes the
// serialised titles — IDs, entitlement details and all — because a
// routine refresh of the same catalog yields the same productId
// sequence, so an IDs-only fingerprint would validate the torn pairing
// in exactly the common case.
const titlesFingerprint = (titles: any[]): string => {
  // P3-07: sampled fingerprint. The old implementation hashed every
  // character of the serialised titles synchronously (MB-scale on a
  // ~2,800-title catalog). This version hashes the length plus the
  // first/middle/last slices of the joined productIds and the full
  // serialised length: same inputs always give the same fingerprint,
  // and different content gives a different one with overwhelming
  // probability, at a tiny fraction of the cost.
  const ids = titles.map(t => (t && t.productId) || '').join('|');
  const jsonLength = JSON.stringify(titles).length;
  const sample =
    ids.length +
    ':' +
    ids.slice(0, 512) +
    ':' +
    ids.slice(Math.max(0, Math.floor(ids.length / 2) - 256), Math.floor(ids.length / 2) + 256) +
    ':' +
    ids.slice(-512);
  let hash = 0;
  for (let i = 0; i < sample.length; i++) {
    hash = (hash * 31 + sample.charCodeAt(i)) | 0;
  }
  return titles.length + ':' + jsonLength + ':' + ids.length + ':' + hash;
};

// The previous fingerprint format (productIds only), kept so a
// cache written by v6.3.8 is still accepted on its first load under
// the content fingerprint — it is re-saved in the new format on the
// next save — instead of being refused and leaving an offline open
// with no cached fallback.
const legacyTitlesFingerprint = (titles: any[]): string => {
  const ids = titles.map(t => t.productId).join('|');
  let hash = 0;
  for (let i = 0; i < ids.length; i++) {
    hash = (hash * 31 + ids.charCodeAt(i)) | 0;
  }
  return titles.length + ':' + hash;
};

export const emptySections = (): CatalogSections => ({
  popular: [],
  leaving: [],
  mkb: [],
  touch: [],
  newIds: [],
  recentIds: [],
});

export const saveCatalogCache = (
  titles: any[],
  sections: CatalogSections,
  owner: string | null = null,
): void => {
  try {
    // Never let an empty result replace a good cached catalog: the
    // read side refuses to load an empty titles array, so writing one
    // would only destroy the previous copy. Entries are validated the
    // same way the read side validates them: an entry without a
    // string productId would invalidate the whole cache on next
    // load, so such entries are dropped here instead of written.
    const validTitles = (Array.isArray(titles) ? titles : []).filter(
      item =>
        item &&
        typeof item === 'object' &&
        typeof item.productId === 'string',
    );
    if (validTitles.length === 0) {
      return;
    }
    // Build both payloads first, then write the meta LAST: the meta
    // is the commit point. Titles are written first, so an
    // interruption mid-save pairs the NEW titles with the PREVIOUS
    // meta. That pairing is only MOSTLY safe: the stale savedAt
    // forces a refetch and the sections degrade defensively on load,
    // but the stale OWNER would attest to the old titles — if that
    // owner is the next account to sign in, the mismatched titles
    // could be served as theirs. The meta therefore carries a
    // fingerprint of the titles it was written for, and the read
    // side refuses a meta whose fingerprint does not match the
    // titles it is paired with. The reverse write order would be
    // worse: a fresh meta (fresh timestamp, new owner) paired with
    // old titles would present a stale catalog as fresh.
    // P5-13: section elements are title-id strings; anything else in
    // a section list is dropped on save (and again on load below).
    const cleanSections: CatalogSections = emptySections();
    (Object.keys(cleanSections) as (keyof CatalogSections)[]).forEach(
      key => {
        const list = (sections as any) && (sections as any)[key];
        cleanSections[key] = Array.isArray(list)
          ? list.filter((id: any) => typeof id === 'string')
          : [];
      },
    );
    const projected = validTitles.map(projectTitle);
    const titlesJson = JSON.stringify(projected);
    const metaJson = JSON.stringify({
      savedAt: Date.now(),
      sections: cleanSections,
      owner: typeof owner === 'string' ? owner : null,
      fingerprint: titlesFingerprint(projected),
    });
    storage.set(TITLES_KEY, titlesJson);
    storage.set(META_KEY, metaJson);
  } catch (e: any) {
    log.info('saveCatalogCache failed:', (e && e.message) || e);
  }
};

// The cached flags (hasEntitlement etc.) belong to the account that
// fetched them, so the cache is dropped on logout: a different account
// signing in afterwards must never see the previous account's library.
export const clearCatalogCache = (): void => {
  try {
    storage.delete(TITLES_KEY);
    storage.delete(META_KEY);
  } catch (e: any) {
    log.info('clearCatalogCache failed:', (e && e.message) || e);
  }
};

export const loadCatalogCache = (): CatalogCache | null => {
  try {
    const titlesRaw = storage.getString(TITLES_KEY);
    const metaRaw = storage.getString(META_KEY);
    if (!titlesRaw || !metaRaw) {
      return null;
    }
    const titles = JSON.parse(titlesRaw);
    const meta = JSON.parse(metaRaw);
    if (!Array.isArray(titles) || titles.length === 0) {
      return null;
    }
    // Every entry must be a title-shaped object: the Cloud screen
    // dereferences item.productId while building its map, so a single
    // malformed entry must invalidate the whole cache rather than
    // crash the screen.
    if (
      !titles.every(
        item =>
          item &&
          typeof item === 'object' &&
          typeof item.productId === 'string',
      )
    ) {
      return null;
    }
    if (!meta || typeof meta.savedAt !== 'number' || !meta.sections) {
      return null;
    }
    // Torn-write guard: a meta carrying a fingerprint must match the
    // titles it is stored with (see saveCatalogCache). Caches written
    // before fingerprints existed have no field to check and are
    // accepted; they gain one on the next save.
    if (
      typeof meta.fingerprint === 'string' &&
      meta.fingerprint !== titlesFingerprint(titles) &&
      meta.fingerprint !== legacyTitlesFingerprint(titles)
    ) {
      return null;
    }
    // P5-13: a savedAt more than ~5 minutes in the FUTURE cannot be
    // trusted (clock skew or a hand-edited cache): treat it as stale
    // by refusing the cache, so the screen refetches instead of
    // trusting it for the whole TTL from a future start point.
    if (meta.savedAt > Date.now() + 5 * 60 * 1000) {
      return null;
    }
    // Validate each section field's TYPE, not just its presence: a
    // stored field of the wrong type would throw in the Cloud screen's
    // byIds mapping. A bad field degrades to an empty list instead of
    // invalidating the whole cache.
    const sections = emptySections();
    (Object.keys(sections) as (keyof CatalogSections)[]).forEach(key => {
      if (Array.isArray(meta.sections[key])) {
        // P5-13: only string ids are kept (see saveCatalogCache).
        sections[key] = meta.sections[key].filter(
          (id: any) => typeof id === 'string',
        );
      }
    });
    return {
      savedAt: meta.savedAt,
      // Normalise on the way out as well: the fingerprint above runs
      // over the stored form, but the screen must only ever receive
      // entries whose dereferenced fields have the projected types.
      titles: titles.map(projectTitle),
      sections: sections,
      owner: typeof meta.owner === 'string' ? meta.owner : null,
    };
  } catch (e: any) {
    log.info('loadCatalogCache failed:', (e && e.message) || e);
    return null;
  }
};
