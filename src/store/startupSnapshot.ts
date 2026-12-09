import {storage} from './mmkv';
import {debugFactory} from '../utils/debug';

const log = debugFactory('startupSnapshot');

// v6.3.27: per-account startup snapshot — the persistence design
// v6.3.26 deliberately deferred (see FIXES-V6326, "Deliberate
// non-changes"). The problem it solves is structural: at cold start
// the app had nothing to show until the Microsoft auth chain
// finished, because the profile and the console list lived only in
// component state. On a slow connection (Glenda's 4G) every round
// trip costs seconds, so shaving rounds (v6.3.26) could not change
// the felt experience — the screens in her screenshots are gated on
// the chain itself, not on its length. First paint must be local.
//
// Two records, both in the app's default MMKV store:
//
//   session.marker.v1 — {owner, savedAt}: the identity of the
//     account whose session is currently stored (the Keychain token
//     store's account), written on every successful authentication
//     completion and cleared on logout. It is the cold-start
//     attestation "a stored session for account X exists": the
//     snapshot below is only ever rendered while the marker agrees
//     with it, so a snapshot can never outlive the session it
//     belongs to into a different account's hands.
//
//   snapshot.startup.v1 — {owner, savedAt, profile, consoles}: the
//     last-known profile summary and console list for that account,
//     saved whenever fresh data lands in Home. Single-key JSON, so
//     a write is one storage operation — there is no torn pairing
//     to guard against (contrast the catalog cache's two keys and
//     its fingerprint).
//
// The owner is the same identity the catalog cache uses
// (catalogOwnerOf: the web token's uhs, falling back to gamertag),
// so the marker, the snapshot and the catalog cache all speak
// about accounts in one vocabulary.
//
// Safety contract (enforced here and in the screens):
//   - loadStartupSnapshot returns data ONLY when a marker exists
//     and its owner equals the snapshot's owner.
//   - Logout clears both records (Settings), together with the
//     token store and the catalog cache.
//   - An authentication completion for a DIFFERENT owner drops the
//     snapshot (Home) before any of the new account's data lands.
//   - The snapshot is a display cache only: tokens never touch it,
//     and the plan banner never reads it (the banner stays on the
//     live emerald check, exactly as before).

const MARKER_KEY = 'session.marker.v1';
const SNAPSHOT_KEY = 'snapshot.startup.v1';

export type SessionMarker = {
  owner: string;
  savedAt: number;
};

export type StartupSnapshot = {
  owner: string;
  savedAt: number;
  profile: any;
  consoles: any[];
};

const isValidOwner = (owner: any): owner is string =>
  typeof owner === 'string' && owner.length > 0;

const isValidSavedAt = (savedAt: any): savedAt is number =>
  // Mirrors the catalog cache's P5-13 rule: a timestamp more than
  // ~5 minutes in the future cannot be trusted (clock skew or a
  // hand-edited store).
  typeof savedAt === 'number' &&
  Number.isFinite(savedAt) &&
  savedAt <= Date.now() + 5 * 60 * 1000;

// A console entry is only safe to persist/render when it is an
// object carrying a string id: the console list dereferences
// item.id for its keys, exactly like the catalog screen does for
// productId. One malformed entry must refuse the whole snapshot
// rather than crash the first paint it exists to enable.
const isValidConsole = (item: any): boolean =>
  !!item && typeof item === 'object' && typeof item.id === 'string';

const isValidProfile = (profile: any): boolean =>
  !!profile && typeof profile === 'object' && !Array.isArray(profile);

export const saveSessionMarker = (owner: string | null): void => {
  if (!isValidOwner(owner)) {
    return;
  }
  try {
    storage.set(
      MARKER_KEY,
      JSON.stringify({owner, savedAt: Date.now()}),
    );
  } catch (e: any) {
    log.info('saveSessionMarker failed:', (e && e.message) || e);
  }
};

export const loadSessionMarker = (): SessionMarker | null => {
  try {
    const raw = storage.getString(MARKER_KEY);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw);
    if (!parsed || !isValidOwner(parsed.owner) || !isValidSavedAt(parsed.savedAt)) {
      return null;
    }
    return {owner: parsed.owner, savedAt: parsed.savedAt};
  } catch (e: any) {
    log.info('loadSessionMarker failed:', (e && e.message) || e);
    return null;
  }
};

export const clearSessionMarker = (): void => {
  try {
    storage.delete(MARKER_KEY);
  } catch (e: any) {
    log.info('clearSessionMarker failed:', (e && e.message) || e);
  }
};

export const saveStartupSnapshot = (
  owner: string | null,
  profile: any,
  consoles: any[],
): void => {
  if (!isValidOwner(owner) || !isValidProfile(profile)) {
    return;
  }
  try {
    // Entries are validated the same way the read side validates
    // them; malformed entries are dropped here instead of written,
    // so a bad entry can never invalidate the whole snapshot on
    // the next launch (the catalog cache's save-side rule).
    const validConsoles = (Array.isArray(consoles) ? consoles : []).filter(
      isValidConsole,
    );
    storage.set(
      SNAPSHOT_KEY,
      JSON.stringify({
        owner,
        savedAt: Date.now(),
        profile,
        consoles: validConsoles,
      }),
    );
  } catch (e: any) {
    log.info('saveStartupSnapshot failed:', (e && e.message) || e);
  }
};

export const loadStartupSnapshot = (): StartupSnapshot | null => {
  try {
    // The marker is the gate: no stored-session attestation, no
    // snapshot — whatever bytes sit under the snapshot key.
    const marker = loadSessionMarker();
    if (!marker) {
      return null;
    }
    const raw = storage.getString(SNAPSHOT_KEY);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      !isValidOwner(parsed.owner) ||
      parsed.owner !== marker.owner ||
      !isValidSavedAt(parsed.savedAt) ||
      !isValidProfile(parsed.profile) ||
      !Array.isArray(parsed.consoles) ||
      !parsed.consoles.every(isValidConsole)
    ) {
      return null;
    }
    return {
      owner: parsed.owner,
      savedAt: parsed.savedAt,
      profile: parsed.profile,
      consoles: parsed.consoles,
    };
  } catch (e: any) {
    log.info('loadStartupSnapshot failed:', (e && e.message) || e);
    return null;
  }
};

export const clearStartupSnapshot = (): void => {
  try {
    storage.delete(SNAPSHOT_KEY);
  } catch (e: any) {
    log.info('clearStartupSnapshot failed:', (e && e.message) || e);
  }
};

// Logout: the snapshot AND the marker go, together with the token
// store and the catalog cache (cleared by the same Settings
// handler), so the next account — or the same account signing in
// fresh — starts from today's behaviour, never from a previous
// account's last-known data.
export const clearStartupData = (): void => {
  clearStartupSnapshot();
  clearSessionMarker();
};
