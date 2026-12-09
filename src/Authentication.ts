import Xal from './xal';
import TokenStore from './xal/tokenstore';
import { whenPinningReady } from './security/pinning';
import { debugFactory } from './utils/debug';
import {
  setLastAuthError,
  clearLastAuthError,
} from './utils/authError';
import { rateLimitWaitMs } from './utils/rateLimit';

const log = debugFactory('Authentication.ts');

// Auth retry cooldown (audit P5-09): after a failed flow, NetInfo
// connectivity flaps used to relaunch the whole token chain the
// moment the failure landed, with no minimum interval — in a
// VPN/Wi-Fi-flapping environment that hammers Microsoft's token
// endpoints and invites the 429 throttling that then has no honoured
// backoff either. The gate: 30 s after the first consecutive
// failure, doubling per further consecutive failure, capped at
// 300 s. Exported as a pure helper so the schedule is testable
// without driving a whole flow.
export function computeCooldownMs(consecutiveFailures: number): number {
  if (!consecutiveFailures || consecutiveFailures < 1) {
    return 0;
  }
  return Math.min(30 * 1000 * Math.pow(2, consecutiveFailures - 1), 300 * 1000);
}

export default class Authentication {
  _xal: Xal;
  _tokenStore: TokenStore;
  _isAuthenticating: boolean = false;
  _authenticationCompleted: any;
  _authenticationFailed: any;

  constructor(authenticationCompleted: any, authenticationFailed?: any) {
    this._tokenStore = new TokenStore();
    this._xal = new Xal();
    this._authenticationCompleted = authenticationCompleted;
    this._authenticationFailed = authenticationFailed;
  }

  _pendingCheckResolve: ((value: boolean) => void) | null = null;

  // Single-flight bookkeeping. Without it, two overlapping checks could
  // run duelling silent flows: the second overwrote the first check's
  // resolver (whose promise then never settled), and two refreshTokens
  // calls raced on the same stored refresh token — Microsoft rotates
  // refresh tokens on use, so one flow could fail purely because the
  // other redeemed it first, and its failure notification could fire the
  // login prompt even when the other flow succeeded. Each flow now gets
  // a generation number; only the newest generation may notify.
  _inflightCheck: Promise<boolean> | null = null;
  _flowGeneration: number = 0;
  _flowRunning: number = 0;

  // Cooldown bookkeeping for the P5-09 gate in checkAuthentication:
  // when the last flow failed and how many flows have failed in a
  // row. Reset by every completed flow.
  _lastFlowFailedAt: number = 0;
  _consecutiveFlowFailures: number = 0;

  // Milliseconds checkAuthentication must still wait before starting
  // another flow: the longer of the shared 429/Retry-After hint
  // (rateLimit.ts, fed by the HTTP layers) and this instance's own
  // failure cooldown above.
  _authCooldownWaitMs(now: number = Date.now()): number {
    let wait = rateLimitWaitMs(now);
    if (this._consecutiveFlowFailures >= 1 && this._lastFlowFailedAt > 0) {
      const cooldownWait =
        computeCooldownMs(this._consecutiveFlowFailures) -
        (now - this._lastFlowFailedAt);
      if (cooldownWait > wait) {
        wait = cooldownWait;
      }
    }
    return Math.max(0, wait);
  }

  _notifyFailed(error: any, generation?: number) {
    if (generation !== undefined && generation !== this._flowGeneration) {
      // A superseded flow finished late: its outcome no longer counts.
      return;
    }
    // Record the failure for the cooldown gate before anything else.
    this._lastFlowFailedAt = Date.now();
    this._consecutiveFlowFailures += 1;
    // Keep the failure readable in the UI (the Cloud tab shows it):
    // a sign-in that fails silently cannot be told apart from one
    // that never ran.
    setLastAuthError(error);
    this._isAuthenticating = false;
    this._flowRunning = 0;
    this._inflightCheck = null;
    if (this._pendingCheckResolve) {
      this._pendingCheckResolve(false);
      this._pendingCheckResolve = null;
    }
    if (this._authenticationFailed) {
      this._authenticationFailed(error);
    }
  }

  _notifyCompleted(
    streamingTokens: any,
    webToken: any,
    generation?: number,
    partialErrorText?: string | null,
  ) {
    if (generation !== undefined && generation !== this._flowGeneration) {
      return;
    }
    // A completed flow clears the failure bookkeeping (P5-09 gate).
    this._lastFlowFailedAt = 0;
    this._consecutiveFlowFailures = 0;
    clearLastAuthError();
    if (partialErrorText) {
      // Partial success (audit P1-06): the flow completed — cloud
      // sign-in works — but a sub-part failed (the xhome/console
      // streaming token). Record that AFTER the clear above, so the
      // UI can show "console streaming unavailable" instead of the
      // completion silently erasing the only diagnosable signal.
      setLastAuthError(new Error(partialErrorText));
    }
    this._isAuthenticating = false;
    this._flowRunning = 0;
    this._inflightCheck = null;
    if (this._pendingCheckResolve) {
      this._pendingCheckResolve(true);
      this._pendingCheckResolve = null;
    }
    this._authenticationCompleted(streamingTokens, webToken);
  }

  // The partial-failure text for a completed silent flow whose
  // streaming tokens lack the xhome (console) token (audit P1-06):
  // Xal.getStreamingToken carries the mint's failure message on the
  // result as xHomeError; without one the cause is simply unknown.
  _xhomePartialErrorText(streamingTokens: any): string | null {
    if (streamingTokens && streamingTokens.xHomeToken === undefined) {
      return (
        'Console streaming unavailable (xhome token): ' +
        (streamingTokens.xHomeError || 'unknown error')
      );
    }
    return null;
  }

  /**
   * Drop this session's in-memory auth state (audit P1-04): bump the
   * flow generation so any in-flight flow's late completion is
   * ignored, reset the flow bookkeeping, drop the Xal token caches
   * and the token store's in-memory tokens. Durable storage is NOT
   * touched here — logout clears it separately via
   * TokenStore.clear(); this is the half that makes the running app
   * stop acting as the signed-out user immediately, without waiting
   * for the restart Settings schedules afterwards.
   */
  clearSession() {
    this._flowGeneration += 1;
    this._flowRunning = 0;
    this._isAuthenticating = false;
    this._inflightCheck = null;
    if (this._pendingCheckResolve) {
      // Settle a joined check rather than leaving its promise
      // hanging on a flow that will now never notify.
      this._pendingCheckResolve(false);
      this._pendingCheckResolve = null;
    }
    this._xal.clearCaches();
    this._tokenStore.clearInMemory();
  }

  /**
   * 检查当前是否已经有有效 Token
   * 如果已过期但有 userToken -> 尝试静默刷新
   */
  checkAuthentication() {
    // Single-flight: a check that arrives while another check's flow is
    // still running joins that same promise instead of starting a
    // second, competing flow.
    if (this._inflightCheck) {
      return this._inflightCheck;
    }
    const promise = new Promise<boolean>(resolve => {
      // The token load is async since the keychain migration
      // (TokenStore.loadAsync, audit P2-01), so the body below runs
      // as an async flow inside the executor. The promise is stored
      // as the in-flight check SYNCHRONOUSLY, right after the
      // constructor (see below) — an earlier version stored it only
      // after the loadAsync() await (or not at all, when the
      // executor's synchronous tail ran first), which let a second
      // check arriving during the keychain read start its own load
      // and flow: the second load bumped the token revision under
      // the first flow, and its resolver overwrote the first one's,
      // leaving the first promise unsettled forever.
      void (async () => {
        try {
          if (this._flowRunning !== 0) {
            // A flow is already running on the store — including a
            // forced post-login flow, which never registers
            // _inflightCheck, so this check could not join it above.
            // Loading here would reload the store from disk underneath
            // that flow: the reload bumps the token revision (making
            // the flow skip its saves, so a just-rotated refresh token
            // would be lost) and wipes the in-memory tokens the flow
            // is using. Join the flow instead: its completion resolves
            // this check through the notify path (which also clears
            // _inflightCheck).
            this._pendingCheckResolve = resolve;
            return;
          }
          await this._tokenStore.loadAsync();
          log.info('[checkAuthentication] Starting token check...');
          const hasValidAuthTokens = this._tokenStore.hasValidAuthTokens();
          log.info(
            '[checkAuthentication] hasValidAuthTokens:',
            hasValidAuthTokens,
          );

          if (hasValidAuthTokens) {
            log.info('[checkAuthentication] Tokens are valid.');
          } else if (this._tokenStore.getUserToken() === undefined) {
            log.info('[checkAuthentication] No tokens are present.');
            if (this._inflightCheck === promise) {
              this._inflightCheck = null;
            }
            return resolve(false);
          } else {
            log.info(
              '[checkAuthentication] Tokens are expired but user token exists. Attempting refresh...',
            );
            // Cooldown gate (audit P5-09), scoped to this branch:
            // the refresh is the call that can hammer a throttling
            // endpoint when NetInfo flaps after a failure, so it is
            // the one that backs off. The valid-tokens path above
            // is NOT gated — it needs the flow only for fresh
            // streaming tokens, and resolving false there made Home
            // show a login prompt to a user whose tokens were
            // perfectly valid. Interactive login (startAuthflow)
            // and forced flows (startSilentFlow(true)) are likewise
            // never gated: a user explicitly signing in always gets
            // their attempt, which is also the way out of a gated
            // state.
            const cooldownWaitMs = this._authCooldownWaitMs();
            if (cooldownWaitMs > 0) {
              log.info(
                '[checkAuthentication] Auth cooldown active; not starting a flow for another',
                cooldownWaitMs,
                'ms',
              );
              if (this._inflightCheck === promise) {
                this._inflightCheck = null;
              }
              return resolve(false);
            }
          }

          // Audit A-05 (remainder): gate the flow's first API
          // call on certificate-pinning initialisation. index.js
          // starts initPinning() fire-and-forget at launch, so a
          // check that begins immediately could otherwise issue
          // its first requests before the pin latch lands and run
          // them unpinned. whenPinningReady() settles with the
          // shared init attempt's outcome; the value is NOT acted
          // on here — pinning could not be enabled (native module
          // unavailable) must never block sign-in, and the pinning
          // layer itself kills any request that fails a pin. The
          // catch is belt-and-braces for the same rule: a rejected
          // gate must not turn into a failed check.
          await whenPinningReady().catch(() => false);
          // Resolve from the silent flow's actual outcome (via
          // _notifyCompleted/_notifyFailed, which also clear
          // _inflightCheck), not before it is known.
          this._pendingCheckResolve = resolve;
          this.startSilentFlow();
          return;
        } catch (e: any) {
          log.error('[checkAuthentication] error:', (e && e.message) || e);
          // Clear the registered resolver before resolving, and the
          // in-flight tracking if it still points at this promise:
          // a settled promise must never remain stored as the
          // in-flight check, or every later check would join a
          // stale result instead of running.
          this._pendingCheckResolve = null;
          if (this._inflightCheck === promise) {
            this._inflightCheck = null;
          }
          return resolve(false);
        }
      })();
    });
    // Track unconditionally and synchronously (see the executor
    // comment): any check arriving from now on joins this promise,
    // including during the loadAsync() await. Every settle path
    // clears the tracking — the notify paths, clearSession(), and
    // the direct resolves above. (No settle can happen before this
    // line: the only pre-await branch registers the resolver and
    // returns without resolving.)
    this._inflightCheck = promise;
    return promise;
  }

  // Fetch the streaming tokens and the web token and complete the
  // flow with them. The two mints are INDEPENDENT — both derive
  // from the token store's Sisu token and write to separate Xal
  // cache slots — but they used to run strictly one after the
  // other, so the sign-in's critical path paid both round trips
  // serially (v6.3.26 profile: XSTS + GSSV + XSTS in sequence
  // before Home could fetch anything). They now run in parallel;
  // the completion/failure semantics are unchanged: the first
  // rejection fails the flow via the single catch below (a late
  // success on the other mint can no longer complete THIS flow —
  // the generation guards see to that — though its token still
  // lands in the Xal cache for the next flow, which is benign),
  // and the xhome partial-failure text is computed from the
  // streaming result as before.
  _fetchTokensAndComplete(generation: number) {
    Promise.all([
      this._xal.getStreamingToken(this._tokenStore),
      this._xal.getWebToken(this._tokenStore),
    ])
      .then(([streamingTokens, webToken]) => {
        // P1-06: a missing xHomeToken here is a partial success,
        // not a failure — complete the flow, but keep the xhome
        // failure visible via the partial-error text.
        const partialErrorText = this._xhomePartialErrorText(streamingTokens);
        this._notifyCompleted(
          streamingTokens,
          webToken,
          generation,
          partialErrorText,
        );
      })
      .catch(error => {
        // Log messages only, never whole error objects: an axios
        // error carries its request config (payload + auth header),
        // which for these calls means live tokens.
        log.error(
          '[startSilentFlow] Silent flow error:',
          (error && error.message) || error,
        );
        // Never clear the token store on a silent-flow failure: a
        // transient network error must not destroy a saved login. The
        // failure is surfaced so the UI can offer a fresh login instead.
        this._notifyFailed(error, generation);
      });
  }

  /**
   * 静默刷新流程
   * 1. 如果距离上次刷新少于 1 小时，则直接获取 streaming/web token
   * 2. 否则先刷新 token 再获取
   */
  startSilentFlow(force: boolean = false) {
    if (this._flowRunning !== 0 && !force) {
      // A flow is already running; its completion will resolve any
      // pending check and fire the callbacks. Starting another one
      // would race it on the same stored refresh token.
      log.info('[startSilentFlow] A flow is already running; joining it.');
      return;
    }
    log.info('[startSilentFlow] Starting silent flow...');
    const generation = ++this._flowGeneration;
    this._flowRunning = generation;
    this._isAuthenticating = true;

    const oneHour = 60 * 60 * 1000;
    const timeSinceUpdate = Date.now() - this._tokenStore.getTokenUpdateTime();

    // Skipping the refresh is only safe when a usable Sisu token already
    // exists: it is created exclusively by refreshTokens, and the streaming
    // token request throws without one. A fresh interactive login saves
    // only a user token (with a fresh update timestamp), so the timestamp
    // alone must never skip the refresh.
    const sisuToken = this._tokenStore.getSisuToken();
    const hasUsableSisu = !!sisuToken && sisuToken.isValid();

    if (timeSinceUpdate < oneHour && hasUsableSisu) {
      log.info('[startSilentFlow] Skipping refreshTokens');
      this._fetchTokensAndComplete(generation);
      return;
    }

    // 超过 1 小时 -> 调用刷新 logic
    this._xal
      .refreshTokens(this._tokenStore)
      .then(() => {
        log.info('[startSilentFlow] Tokens have been refreshed');
        this._fetchTokensAndComplete(generation);
      })
      .catch(refreshError => {
        log.error('[startSilentFlow] refreshTokens failed:', (refreshError && refreshError.message) || refreshError);
        // Keep the saved tokens (see above): the UI offers a fresh login
        // on failure, and a successful interactive login overwrites them.
        this._notifyFailed(refreshError, generation);
      });
  }

  /**
   * The marketplace XSTS token (RP http://mp.microsoft.com/) for
   * the plan banner's entitlements check. A thin passthrough to
   * the Xal machinery over this instance's token store: the token
   * is minted from the stored Sisu token and cached only in
   * memory by Xal. No login/streaming/catalogue flow uses this.
   */
  getMarketplaceToken() {
    return this._xal.getMarketplaceToken(this._tokenStore);
  }

  /**
   * 开始交互式登录流程
   * @param redirect 数据（可能来自 App 或 WebView）
   * @param redirectUri 重定向 URI
   */
  startAuthflow(redirect: any, redirectUri: any) {
    log.info('[startAuthflow] starting interactive flow');
    // An explicit interactive login supersedes any silent flow still in
    // flight: bump the generation so the old flow's late completion is
    // ignored, and take over the running slot.
    const generation = ++this._flowGeneration;
    this._flowRunning = generation;
    this._isAuthenticating = true;

    this._xal
      .authenticateUser(this._tokenStore, redirect, redirectUri)
      .then(result => {
        log.info('[startAuthflow] authenticateUser result:', result);

        if (result) {
          // 用户成功授权 Microsoft 登录
          log.info('[startAuthflow] User authenticated, starting silent flow...');
          this.startSilentFlow(true);
        } else {
          // The user cancelled or dismissed the Microsoft login. Any
          // previously saved login must be kept — never clear the token
          // store here.
          log.warn(
            '[startAuthflow] Login cancelled or returned no auth code; keeping any saved login.',
          );
          this._notifyFailed(
            new Error(
              'Sign-in returned no authorisation code (cancelled at Microsoft, an error reply, or a state mismatch)',
            ),
            generation,
          );
        }
      })
      .catch(error => {
        // A failed login attempt must not destroy a previously saved login.
        log.error('[startAuthflow] Authentication failed:', (error && error.message) || error);
        this._notifyFailed(error, generation);
      });
  }
}
