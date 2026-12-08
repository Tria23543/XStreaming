// Single-owner cache for the Game Pass plan check (audit P1-02 +
// P3-12.3, v6.3.17).
//
// Two PlanBanner instances are mounted at once (Cloud tab and
// Settings tab; bottom-tab screens stay mounted), and before this
// module each one ran the full marketplace mint + emerald attempts
// on every mount and every new webToken object identity — duplicate
// requests for the same account, a setPlan(null) flicker on every
// token-object change, and two banners that could transiently
// disagree. The cache lives here, at module level, keyed by the web
// token's uhs (the same identity WebApi binds its tokens to):
//
//   - getCachedPlan(uhs) returns the stored outcome while it is
//     younger than the TTL, so a second banner — or a remount, or a
//     fresh token OBJECT for the same account — renders instantly
//     with no fetch and no flicker.
//   - getOrFetchPlan(uhs, fetcher) is single-flight ACROSS
//     instances: concurrent callers for the same uhs share one
//     in-flight promise, so only the first banner actually fetches.
//   - A forced call (the banner's tap-to-retry) bypasses both the
//     cached value and any in-flight fetch, and its result replaces
//     the cache entry.
//
// Only the fetch OUTCOME is cached (a PlanResult plus its attempt
// diagnostics) — never a token. A different uhs never reads another
// account's entry, and clearPlanCache() drops everything.
import type {SubscriptionPlanOutcome} from '../web';

export const PLAN_CACHE_TTL_MS = 60 * 60 * 1000;

type CacheEntry = {
  uhs: string;
  outcome: SubscriptionPlanOutcome;
  savedAt: number;
};

let cacheEntry: CacheEntry | null = null;
let inFlight: {
  uhs: string;
  promise: Promise<SubscriptionPlanOutcome>;
} | null = null;

export function getCachedPlan(
  uhs: string | null | undefined,
  now: number = Date.now(),
): SubscriptionPlanOutcome | null {
  if (!uhs || cacheEntry === null || cacheEntry.uhs !== uhs) {
    return null;
  }
  if (now - cacheEntry.savedAt > PLAN_CACHE_TTL_MS) {
    cacheEntry = null;
    return null;
  }
  return cacheEntry.outcome;
}

export function setCachedPlan(
  uhs: string | null | undefined,
  outcome: SubscriptionPlanOutcome,
  now: number = Date.now(),
): void {
  if (!uhs) {
    return;
  }
  cacheEntry = {uhs, outcome, savedAt: now};
}

export function clearPlanCache(): void {
  cacheEntry = null;
  inFlight = null;
}

export function getOrFetchPlan(
  uhs: string,
  fetcher: () => Promise<SubscriptionPlanOutcome>,
  options?: {force?: boolean; now?: number},
): Promise<SubscriptionPlanOutcome> {
  const now =
    options && typeof options.now === 'number' ? options.now : Date.now();
  const force = !!(options && options.force);
  if (!force) {
    const hit = getCachedPlan(uhs, now);
    if (hit !== null) {
      return Promise.resolve(hit);
    }
    if (inFlight !== null && inFlight.uhs === uhs) {
      return inFlight.promise;
    }
  }
  const promise = fetcher();
  const record = {uhs, promise};
  inFlight = record;
  promise.then(
    outcome => {
      // Only the fetch that is still the current one may publish:
      // a superseded in-flight fetch (e.g. a forced retry started
      // over it) must not overwrite the newer result or clear the
      // newer fetch's slot.
      if (inFlight === record) {
        inFlight = null;
        setCachedPlan(uhs, outcome, now);
      }
    },
    () => {
      // Failures are never cached; the next caller retries.
      if (inFlight === record) {
        inFlight = null;
      }
    },
  );
  return promise;
}
