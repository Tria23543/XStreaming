// Shared rate-limit state for Microsoft's token/API endpoints.
//
// When any shared HTTP layer sees a 429, it records the server's
// Retry-After hint here (noteRateLimited). Callers that are about
// to start a fresh auth flow or retry loop consult
// rateLimitWaitMs() and hold off until the hint expires, instead
// of hammering an already-throttling endpoint (audit P5-09).
// Deliberately tiny and dependency-free: both the axios layers and
// the auth layer import it, and it must never create an import
// cycle.

let notBeforeMs = 0;

export function noteRateLimited(
  retryAfter?: string | number | null,
  now: number = Date.now(),
): void {
  let seconds = 0;
  if (typeof retryAfter === 'number' && isFinite(retryAfter)) {
    seconds = retryAfter;
  } else if (typeof retryAfter === 'string' && retryAfter.trim() !== '') {
    const asNumber = Number(retryAfter);
    if (isFinite(asNumber)) {
      seconds = asNumber;
    } else {
      // HTTP-date form: "Wed, 21 Oct 2015 07:28:00 GMT"
      const when = Date.parse(retryAfter);
      if (!isNaN(when)) {
        seconds = Math.max(0, (when - now) / 1000);
      }
    }
  }
  // No usable hint: fall back to a conservative 30 s so a bare 429
  // still backs callers off instead of being retried instantly.
  if (seconds <= 0) {
    seconds = 30;
  }
  const until = now + seconds * 1000;
  if (until > notBeforeMs) {
    notBeforeMs = until;
  }
}

export function rateLimitWaitMs(now: number = Date.now()): number {
  return Math.max(0, notBeforeMs - now);
}

export function clearRateLimit(): void {
  notBeforeMs = 0;
}
