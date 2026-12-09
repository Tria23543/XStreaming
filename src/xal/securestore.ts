// Secure storage for the token store's persisted JSON (audit P2-01).
//
// The Microsoft refresh token (and the Sisu token set next to it) is
// the most valuable credential in the app: whoever holds it can renew
// a full Xbox account session with no password/MFA. It used to sit as
// plain JSON in MMKV (see tokenstore.js). This module moves that one
// blob into the OS-protected store — iOS Keychain / Android
// Keystore-backed storage via react-native-keychain — with the
// tightest accessibility the library offers: readable only after the
// first unlock, and never migratable to another device
// (AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY).
//
// Contract for every export: NEVER throws and NEVER logs a stored
// value (failures are logged message-only, like the rest of the auth
// layer). Callers treat a failure as "secure storage unavailable"
// and fall back to the MMKV copy rather than losing the login —
// TokenStore owns that policy; this module only reports outcomes.

import * as Keychain from 'react-native-keychain';
import {debugFactory} from '../utils/debug';

const log = debugFactory('xal/securestore.js');

// One generic-password entry holds the whole token-store JSON. The
// username is a fixed label, not a secret and not the user's
// account name.
const SERVICE = 'xstreaming.tokenstore';
const USERNAME = 'xstreaming';

export interface SecureResult {
  ok: boolean;
}

function keychainOptions(): Keychain.Options {
  return {
    service: SERVICE,
    accessible:
      Keychain.ACCESSIBLE &&
      Keychain.ACCESSIBLE.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
  };
}

export interface SecureGetResult {
  value: string | null;
  // True only when every read attempt THREW (audit A-02): the entry
  // may well exist — the keychain simply could not be read. That is
  // a different state from "no entry" (value null, readFailed
  // false), and the load path surfaces it so a failed read is not
  // presented to the user as signed-out.
  readFailed: boolean;
}

// The detailed read behind secureGet(). A failed read is retried
// once before giving up: a transient keychain error at launch would
// otherwise present a signed-in user as signed out for that whole
// launch, even though the stored copy is intact.
export async function secureGetDetailed(): Promise<SecureGetResult> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const result = await Keychain.getGenericPassword(keychainOptions());
      if (result && typeof result.password === 'string' && result.password) {
        return {value: result.password, readFailed: false};
      }
      return {value: null, readFailed: false};
    } catch (e: any) {
      log.error('[secureGet] keychain read failed:', e?.message || e);
    }
  }
  return {value: null, readFailed: true};
}

// Returns the stored string, or null when there is none OR the read
// failed (both mean "try the next source" to the existing callers).
// Callers that need the distinction use secureGetDetailed().
export async function secureGet(): Promise<string | null> {
  return (await secureGetDetailed()).value;
}

// Returns {ok: true} only when the library accepted the write. The
// value is never included in any log line.
export async function secureSet(value: string): Promise<SecureResult> {
  try {
    const result = await Keychain.setGenericPassword(
      USERNAME,
      value,
      keychainOptions(),
    );
    // v8 resolves with a result object on success and false when the
    // write was refused; anything else that resolves counts as
    // accepted, a rejection is caught below.
    return {ok: result !== false};
  } catch (e: any) {
    log.error('[secureSet] keychain write failed:', e?.message || e);
    return {ok: false};
  }
}

export async function secureDelete(): Promise<SecureResult> {
  try {
    await Keychain.resetGenericPassword(keychainOptions());
    return {ok: true};
  } catch (e: any) {
    log.error('[secureDelete] keychain delete failed:', e?.message || e);
    return {ok: false};
  }
}
