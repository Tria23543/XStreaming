// v6.3.19 (audit P2-06, publish track): SPKI certificate pinning for
// the app's own Microsoft API traffic.
//
// Design (see FIXES-V6319-2026-12-08.md for the full evidence trail):
// - Enforced by react-native-ssl-public-key-pinning (TrustKit) via its
//   NSURLSession swizzle, so EVERY axios/fetch call the app makes is
//   covered with no per-call-site changes. React Native's networking
//   (RCTNetworking -> NSURLSession) is the only HTTP stack the app
//   uses outside WebViews.
// - The sign-in WKWebView is deliberately NOT pinned: iOS gives apps
//   no supported way to pin inside a web view's own networking, and
//   the login pages are Microsoft's own (system CT enforcement still
//   applies there).
// - Every host carries at least two pins: the CURRENT issuing
//   intermediate's SPKI (primary) and the issuing ROOT's SPKI
//   (backup). Leaves rotate every ~100 days and are never pinned.
//   The Microsoft G2 roots are keyed identically in their cross-signed
//   and self-signed forms, so a root pin survives Microsoft's root
//   migration; roots are valid to 2029. Pins were derived from the
//   live chains on 2026-12-08 (openssl s_client -showcerts, SPKI
//   sha256) and cross-checked host by host.
// - A pin failure fails the request (TrustKit kills the connection,
//   axios rejects, the existing error UI shows it) — never a silent
//   hang — and is ALSO recorded via the library's error listener into
//   getPinningErrors() below, which the plan banner's long-press
//   diagnostics surfaces, so a mismatch is diagnosable from a
//   screenshot instead of bricking the app silently.
// - No expirationDate is set on purpose: TrustKit's expiration would
//   silently switch pinning OFF on a date, which trades a visible
//   failure for an invisible loss of the protection; the root-key
//   backup pins are the staleness mitigation instead.

import {
  initializeSslPinning,
  addSslPinningErrorListener,
  isSslPinningAvailable,
  PinningOptions,
  PinningError,
} from 'react-native-ssl-public-key-pinning';
import {debugFactory} from '../utils/debug';

const debug = debugFactory('pinning');

// Microsoft TLS G2 root SPKI pins (backup pins, valid to 2029).
const MS_RSA_ROOT_G2 = 'SwPJlmyGOywAipWl7ZJUBwRIx7IZ0oMQL2psW26OKs0=';
const MS_ECC_ROOT_G2 = '/iaJoX2sgHco2sluxlSWNmpO1d6/fSHGcMNwQGHqu6U=';
// DigiCert roots (anchor the Microsoft cross-signed roots / emerald).
const DIGICERT_GLOBAL_ROOT_G2 = 'i7WTqTvh0OioIruIfFR4kMPnBqrS2rdiVPl/s2uC/CY=';
const DIGICERT_GLOBAL_ROOT_G3 = 'uUwZgwDOxcBXrQcntwu+kYFpkiVkOaezL0WYEZ3anJc=';
// Issuing intermediates observed live 2026-12-08.
const MS_RSA_OCSP_16 = 'k8hnGa94Ch68AfKVLqnpxVyUQg+KzClS6foKRac9HI8=';
const MS_RSA_OCSP_10 = 'SbUYe80N5PUD3jhsoas+Cerx4jAWMp/rKd6dCI+gu5o=';
const MS_RSA_OCSP_04 = 'Cgcdqp4tWwaW/5zVT0SzM3JVarwR9qZzaApjgFqeVic=';
const MS_RSA_OCSP_02 = 'X0Ebh9Ff3DxzDz3NGauSLFLiPe8BsycRjoZbV+sFQ8Q=';
const MS_ECC_OCSP_02 = 'JfqbRDsGVJr7ytdGMjljQQR/pDP4BPgzTMx9ECN2FqM=';
const MS_ECC_OCSP_06 = 'eme/r3vqgVcNCluW5G00Myp2ijiTqbC5G5BSf8yrYyQ=';
const DIGICERT_G2_TLS_RSA_CA1 = 'Wec45nQiFwKvHtuHxSAMGkt19k+uPSw9JlEkxhvYPHk=';
const GEOTRUST_TLS_RSA_G1 = 'SDG5orEv8iX6MNenIAxa8nQFNpROB/6+llsZdXHZNqs=';

export const PINNING_OPTIONS: PinningOptions = {
  // Tier 1 — credential/token endpoints.
  'login.live.com': {
    publicKeyHashes: [DIGICERT_G2_TLS_RSA_CA1, DIGICERT_GLOBAL_ROOT_G2],
  },
  'device.auth.xboxlive.com': {
    publicKeyHashes: [MS_RSA_OCSP_16, MS_RSA_ROOT_G2],
  },
  'sisu.xboxlive.com': {
    publicKeyHashes: [MS_ECC_OCSP_02, MS_ECC_ROOT_G2, DIGICERT_GLOBAL_ROOT_G3],
  },
  'xsts.auth.xboxlive.com': {
    publicKeyHashes: [MS_RSA_OCSP_16, MS_RSA_ROOT_G2],
  },
  'user.auth.xboxlive.com': {
    publicKeyHashes: [MS_RSA_OCSP_16, MS_RSA_ROOT_G2],
  },
  'emerald.xboxservices.com': {
    publicKeyHashes: [GEOTRUST_TLS_RSA_G1, DIGICERT_GLOBAL_ROOT_G2],
  },
  // Tier 2 — first-party data endpoints.
  'profile.xboxlive.com': {
    publicKeyHashes: [MS_RSA_OCSP_10, MS_RSA_ROOT_G2],
  },
  'xccs.xboxlive.com': {
    publicKeyHashes: [MS_RSA_OCSP_02, MS_RSA_ROOT_G2],
  },
  'achievements.xboxlive.com': {
    publicKeyHashes: [MS_RSA_OCSP_16, MS_RSA_ROOT_G2],
  },
  'peoplehub.xboxlive.com': {
    publicKeyHashes: [MS_ECC_OCSP_02, MS_ECC_ROOT_G2, DIGICERT_GLOBAL_ROOT_G3],
  },
  'catalog.gamepass.com': {
    publicKeyHashes: [MS_ECC_OCSP_06, MS_ECC_ROOT_G2, DIGICERT_GLOBAL_ROOT_G3],
  },
  // Streaming session hosts are supplied by the server at runtime
  // (<name>.gssv-play-prod.xboxlive.com); pin the parent domain with
  // both intermediates observed on those hosts plus the root.
  'gssv-play-prod.xboxlive.com': {
    includeSubdomains: true,
    publicKeyHashes: [MS_RSA_OCSP_16, MS_RSA_OCSP_04, MS_RSA_ROOT_G2],
  },
  // Safety net for any other xboxlive.com subdomain the app is sent
  // to: root-key strength only (the per-host entries above win for
  // their hosts — TrustKit uses the most specific domain match).
  'xboxlive.com': {
    includeSubdomains: true,
    publicKeyHashes: [MS_RSA_ROOT_G2, MS_ECC_ROOT_G2],
  },
};

export interface RecordedPinningError {
  serverHostname: string;
  message: string;
  at: string;
}

const MAX_RECORDED_ERRORS = 5;
const recordedErrors: RecordedPinningError[] = [];
let initialised = false;
let listenerRegistered = false;

/** Errors TrustKit has reported since app start, newest first. */
export function getPinningErrors(): RecordedPinningError[] {
  return [...recordedErrors];
}

export function recordPinningError(error: PinningError): void {
  const entry: RecordedPinningError = {
    serverHostname: error.serverHostname || 'unknown host',
    message: error.message || 'pin validation failed',
    at: new Date().toISOString(),
  };
  recordedErrors.unshift(entry);
  if (recordedErrors.length > MAX_RECORDED_ERRORS) {
    recordedErrors.length = MAX_RECORDED_ERRORS;
  }
  debug.error(
    `pin validation failed for ${entry.serverHostname}: ${entry.message}`,
  );
}

let initInFlight: Promise<boolean> | null = null;

/**
 * Enables pinning. Idempotent and never throws: if the native module
 * is unavailable the app keeps working unpinned (and logs it) rather
 * than failing startup — pinning must not become a new way for the
 * app to break before it can even report the problem.
 *
 * Concurrent calls share one in-flight attempt. A FAILED attempt
 * does not latch: the in-flight slot is cleared as it settles, so
 * a later call retries (an unavailable-module outcome is logged at
 * error level — audit A-05 — because release logging drops warn,
 * and running unpinned must stay visible there).
 */
export function initPinning(): Promise<boolean> {
  if (initialised) {
    return Promise.resolve(true);
  }
  if (initInFlight) {
    return initInFlight;
  }
  const attempt = doInitPinning();
  initInFlight = attempt;
  const clearIfCurrent = () => {
    if (initInFlight === attempt) {
      initInFlight = null;
    }
  };
  attempt.then(clearIfCurrent, clearIfCurrent);
  return attempt;
}

/**
 * Audit A-05: the promise a first-API-call gate awaits. It resolves
 * with the outcome of the shared initialisation attempt — starting
 * one if none has begun — so a caller that awaits it before its
 * first request never races the fire-and-forget init in index.js.
 * Resolves false when pinning could not be enabled; the caller
 * decides whether to proceed unpinned (the app's standing policy
 * is to proceed, with the failure logged at error level).
 */
export function whenPinningReady(): Promise<boolean> {
  return initPinning();
}

async function doInitPinning(): Promise<boolean> {
  try {
    if (!isSslPinningAvailable()) {
      debug.error(
        'ssl pinning native module unavailable; continuing UNPINNED',
      );
      return false;
    }
    if (!listenerRegistered) {
      addSslPinningErrorListener(recordPinningError);
      listenerRegistered = true;
    }
    await initializeSslPinning(PINNING_OPTIONS);
    // Only a successful initialisation latches: a failed attempt
    // returns false and a later call may retry, instead of every
    // later call wrongly reporting success.
    initialised = true;
    debug.info('ssl pinning initialised');
    return true;
  } catch (e) {
    debug.error('ssl pinning failed to initialise', e);
    return false;
  }
}
