import uuid from 'react-native-uuid';
import XstsToken from '../tokens/xststoken';
import Http from '../utils/http';
import {getSettings} from '../store/settingStore';
import {debugFactory} from '../utils/debug';
import {scrubSensitiveText, containsSensitiveText} from '../utils/scrub';
import {
  parseSubscriptionPlan,
  extractEntitlements,
  describeResponseShape,
  describeEntitlementsDetail,
  describeErrorBody,
  PLAN_PRODUCTS,
  PlanResult,
  EntitlementsDetail,
} from '../subscription/plan';

// One emerald attempt, recorded for the plan banner's on-device
// diagnostics. Contains NO headers and NO tokens. A successful
// response contributes only its shape (top-level type, key names,
// entitlement count); a FAILED one also contributes a whitelisted
// error-body snippet (code/description/message/error/reason values
// only — see describeErrorBody) so Microsoft's own reason for a
// rejection can be read off the device.
export type PlanAttemptDiagnostic = {
  variant: string;
  // The API-version mechanism this attempt used, e.g. 'hdr:1.0',
  // 'none', 'qry:1.0' — v6.3.14's sweep varied exactly this, so the
  // diagnostics said which mechanism each line belonged to.
  // v6.3.15 always sends 'hdr:1.0' (the mechanism the device
  // evidence proved passes the version gate); the field stays so
  // the rendering is unchanged.
  version: string;
  // Which token authorized the attempt: 'mp' (a marketplace-RP
  // XSTS token) or 'web' (the xboxlive.com web token). v6.3.15
  // varies exactly this, so each line names it. Null on the MINT
  // diagnostic line, which is not an emerald attempt.
  token: string | null;
  // 'parsed-diagnostic' (v6.3.17, P5-10): the {} control attempt (C)
  // returned a parseable response. It is recorded for diagnostics
  // ONLY — a control request must never decide the plan result, so
  // its outcome is named separately from a real 'parsed'.
  outcome:
    | 'parsed'
    | 'parsed-diagnostic'
    | 'unparseable'
    | 'http-error'
    | 'network-error';
  status: number | null;
  message: string | null;
  topType: string;
  keys: string[];
  count: number | null;
  errorSnippet: string | null;
  errorKeys: string[];
  // v6.3.16: where the entitlements sat in the response and what
  // shape they had (wrapper key, value type, raw entry count,
  // dict entry keys = public productIds, first entry's field
  // NAMES — never values). Null on the MINT line, which never
  // received an emerald response.
  entDetail: EntitlementsDetail | null;
};

export type SubscriptionPlanOutcome = {
  result: PlanResult;
  diagnostics: PlanAttemptDiagnostic[];
};

const log = debugFactory('web/index.ts');

// The Http wrapper's single contract (v6.3.17, P1-05/P5-02): HTTP
// failures RESOLVE as {statuscode, headers, body, message} instead
// of rejecting. The WebApi methods below predate that contract —
// their callers expect non-2xx to arrive via .catch — so each one
// runs its resolved value through this guard, which re-creates the
// rejection (an Error carrying the status) for a statuscode object
// and passes real data through untouched.
function throwIfStatuscode(res: any): any {
  if (
    res &&
    typeof res === 'object' &&
    !Array.isArray(res) &&
    (res as any).statuscode !== undefined
  ) {
    const err: any = new Error(
      typeof (res as any).message === 'string'
        ? (res as any).message
        : 'HTTP ' + (res as any).statuscode,
    );
    err.statuscode = (res as any).statuscode;
    err.status = (res as any).statuscode;
    err.headers = (res as any).headers;
    err.body = (res as any).body;
    throw err;
  }
  return res;
}

// A Microsoft correlation vector (ms-cv) in the format emerald's
// sibling endpoints send, e.g. "74MfNOYt08eu9y3zHzzlGm.10": a
// base64-encoded 16-byte base (22 chars, padding dropped) plus a
// ".N" sequence suffix. v6.3.12 sent a hex-only base sliced from a
// UUID string, which a strict CV parser can reject. The bytes here
// come from a UUID v4 (random in practice), encoded with the real
// base64 alphabet.
const CV_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function makeCorrelationVector(): string {
  const hex = String(uuid.v4()).replace(/-/g, '');
  const bytes: number[] = [];
  for (let i = 0; i + 1 < hex.length && bytes.length < 16; i += 2) {
    bytes.push(parseInt(hex.slice(i, i + 2), 16));
  }
  while (bytes.length < 16) {
    bytes.push(0);
  }
  // Base64-encode with plain arithmetic (no bitwise ops, which
  // the project's lint rules flag): each 3-byte group is a 24-bit
  // number split into four 6-bit characters; the final single byte
  // yields two characters.
  let base = '';
  for (let i = 0; i < 16; i += 3) {
    const remaining = 16 - i;
    const b0 = bytes[i];
    const b1 = remaining > 1 ? bytes[i + 1] : 0;
    const b2 = remaining > 2 ? bytes[i + 2] : 0;
    const n = b0 * 65536 + b1 * 256 + b2;
    base += CV_ALPHABET[Math.floor(n / 262144) % 64];
    base += CV_ALPHABET[Math.floor(n / 4096) % 64];
    if (remaining > 1) {
      base += CV_ALPHABET[Math.floor(n / 64) % 64];
    }
    if (remaining > 2) {
      base += CV_ALPHABET[n % 64];
    }
  }
  return base.slice(0, 22) + '.1';
}

export default class WebApi {
  webToken: XstsToken;
  // Optional (plan banner only): mints the marketplace-RP XSTS
  // token for the current session. Supplied by PlanBanner from
  // the Authentication instance; every other WebApi caller omits
  // it and the plan fetch falls back to the web token.
  marketplaceTokenProvider?: () => Promise<XstsToken>;

  constructor(
    webToken: XstsToken,
    marketplaceTokenProvider?: () => Promise<XstsToken>,
  ) {
    this.webToken = webToken;
    this.marketplaceTokenProvider = marketplaceTokenProvider;
  }

  // Read the preferred language fresh on every call: a constructor
  // snapshot goes stale the moment the user changes the setting.
  getPreferredLanguage() {
    const settings = getSettings();
    return settings.preferred_game_language
      ? settings.preferred_game_language
      : 'en-US';
  }

  getClaims() {
    const xui = this.webToken?.data?.DisplayClaims?.xui;
    if (!xui || !xui[0]) {
      throw new Error('Web token is not ready, please log in again');
    }
    return xui[0];
  }

  getAuthHeader() {
    return 'XBL3.0 x=' + this.getClaims().uhs + ';' + this.webToken.data.Token;
  }

  sendCommand(
    consoleId: string,
    commandType: string,
    command: string,
    params?: any,
  ) {
    log.info('[sendCommand]:', consoleId, commandType, command);
    const http = new Http();

    if (params === undefined) {
      params = [];
    }

    const postParams = {
      destination: 'Xbox',
      type: commandType,
      command: command,
      sessionId: uuid.v4(),
      sourceId: 'com.microsoft.smartglass',
      parameters: params,
      linkedXboxId: consoleId,
    };

    // No hand-built Promise wrapper (audit P5-01): returning the
    // http chain directly means a throw inside the success callback
    // rejects the caller's promise instead of hanging it forever.
    return http
      .post(
        'xccs.xboxlive.com',
        '/commands',
        {
          Authorization:
            this.getAuthHeader(),
          'Accept-Language': 'en-US',
          skillplatform: 'RemoteManagement',
          'x-xbl-contract-version': '4',
          'x-xbl-client-name': 'XboxApp',
          'x-xbl-client-type': 'UWA',
          'x-xbl-client-version': '39.39.22001.0',
        },
        postParams,
      )
      .then((res: any) => {
        // Count only, never the full response (audit P2-03).
        log.info(
          '[sendCommand] /commands/ responded, hasResult:',
          res && res.result ? 'yes' : 'no',
        );
        throwIfStatuscode(res);
        if (res.result) {
          return res.result;
        }
        return [];
      })
      .catch(e => {
        log.error('[sendCommand] error:', e?.message || e);
        throw e;
      });
  }

  powerOn(consoleId: string) {
    return this.sendCommand(consoleId, 'Power', 'WakeUp');
  }

  powerOff(consoleId: string) {
    return this.sendCommand(consoleId, 'Power', 'TurnOff');
  }

  sendText(consoleId: string, text: string) {
    return this.sendCommand(consoleId, 'Shell', 'InjectString', [
      {
        replacementString: text,
      },
    ]);
  }

  getConsoleStatus(consoleId: string) {
    const http = new Http();
    return http
      .get(
        'xccs.xboxlive.com',
        '/consoles/' + encodeURIComponent(consoleId),
        {
          Authorization:
            this.getAuthHeader(),
          'Accept-Language': 'en-US',
          skillplatform: 'RemoteManagement',
          'x-xbl-contract-version': '4',
          'x-xbl-client-name': 'XboxApp',
          'x-xbl-client-type': 'UWA',
          'x-xbl-client-version': '39.39.22001.0',
        },
      )
      .then((res: any) => {
        // Count/status only, never the full response (P2-03).
        log.info(
          '[getConsoleStatus] /consoles/ responded, hasResult:',
          res && res.result ? 'yes' : 'no',
        );
        throwIfStatuscode(res);
        if (res.result) {
          return res.result;
        }
        return [];
      });
  }

  getConsoles() {
    const http = new Http();
    return http
      .get(
        'xccs.xboxlive.com',
        '/lists/devices?queryCurrentDevice=false&includeStorageDevices=true',
        {
          Authorization:
            this.getAuthHeader(),
          'Accept-Language': 'en-US',
          'x-xbl-contract-version': '2',
          'x-xbl-client-name': 'XboxApp',
          'x-xbl-client-type': 'UWA',
          'x-xbl-client-version': '39.39.22001.0',
        },
      )
      .then((res: any) => {
        // Count only, never the full response (P2-03): the result
        // carries console ids and device details.
        log.info(
          '[getConsoles] /lists/devices responded, count:',
          res && Array.isArray(res.result) ? res.result.length : 0,
        );
        throwIfStatuscode(res);
        if (res.result) {
          return res.result;
        }
        return [];
      });
  }

  getUserProfile() {
    const http = new Http();
    return http
      .get(
        'profile.xboxlive.com',
        '/users/me/profile/settings?settings=GameDisplayName,GameDisplayPicRaw,Gamerscore,Gamertag',
        {
          Authorization:
            this.getAuthHeader(),
          'Accept-Language': 'en-US',
          'x-xbl-contract-version': '3',
          'x-xbl-client-name': 'XboxApp',
          'x-xbl-client-type': 'UWA',
          'x-xbl-client-version': '39.39.22001.0',
        },
      )
      .then((res: any) => {
        // Count only, never the full response (P2-03): it carries
        // the gamertag, avatar URL and gamerscore.
        log.info(
          '[getUserProfile] /users/me/profile responded, users:',
          res && Array.isArray(res.profileUsers)
            ? res.profileUsers.length
            : 0,
        );
        throwIfStatuscode(res);
        // Guarded iteration (P5-01): a missing or non-array
        // `settings` yields an empty profile, never a throw that
        // (under the old hand-built wrapper) hung the caller.
        const settings = res?.profileUsers?.[0]?.settings;
        if (Array.isArray(settings)) {
          const infos: any = {};
          settings.forEach((item: any) => {
            infos[item.id] = item.value;
          });
          return infos;
        }
        return {};
      });
  }

  // The user's Game Pass plan, from Microsoft's emerald
  // entitlements check — the same service xbox.com itself queries,
  // which returned this account's Ultimate record (productId
  // CFQ7TTC0KHS0, Active, endDate) when captured in Nov 2026.
  //
  // v6.3.15 fetch strategy, rebuilt on REAL device evidence from
  // v6.3.14's diagnostics (Glenda's phone, 2026-12-08 01:10):
  // attempt A — header 'x-ms-api-version': '1.0', body
  // {"ProductIds":[...]}, ?locale=en-US, the app's WEB token —
  // returned HTTP 401, NOT UnsupportedApiVersion, and so did the
  // phase-2 body sweep under the same mechanism. So the version
  // gate is passed, the request format is right, and the rejected
  // variable is the TOKEN: the web token is an XSTS token minted
  // for relying party http://xboxlive.com, while the one working
  // client of this door (psbox-cloud-gaming, fetchSubscription)
  // authorizes with a dedicated XSTS token minted for
  // http://mp.microsoft.com/ ("store / subscriptions"). Research
  // details: REVIEW-V6315.
  //
  // THE FLOW (at most 3 requests to emerald, plus at most one
  // XSTS mint, which Xal caches in memory):
  // 1. Mint: when a marketplaceTokenProvider was supplied, ask it
  //    for the mp token. The minted token is accepted only if its
  //    uhs equals the web token's — a token from a different
  //    session is never sent. A mint failure is recorded as a
  //    MINT diagnostic (stage + message, NO token material) and
  //    the flow falls back to step 3.
  // 2. mp attempts (A/B/C): psbox's recipe — POST
  //    entitlements/bulk?locale=en-US, header x-ms-api-version
  //    1.0, the mp token, psbox's four-header set — with bodies
  //    {"ProductIds":[...]} · {productSkuIds} · {} (control).
  //    psbox's static 'PSBoxProfile.1' ms-cv is that app's own
  //    label; a correlation vector is not a credential and
  //    v6.3.14 proved our generated CV reaches the auth check,
  //    so attempts keep makeCorrelationVector().
  // 3. Fallback (mint failed, or no provider): v6.3.14's attempt
  //    A exactly — web token, hdr 1.0, {"ProductIds":[...]} — so
  //    behaviour never regresses when the mint is unavailable.
  // The first parseable response wins anywhere (a parsed empty
  // list is a real answer: no plan). ANY overall failure still
  // resolves as {kind: 'unknown'}.
  //
  // v6.3.16: this fetch is UNCHANGED — on device, attempt A came
  // back HTTP 200 with keys [entitlements, recurrences] and the
  // PARSER called it unparseable. The fix is in plan.ts (a named
  // wrapper's value now decides, empty included) plus the
  // entDetail diagnostic recorded per attempt below.
  //
  // v6.3.17 (audit P5-10): the attempt loop is no longer a retry
  // loop. It advances to the next body variant ONLY after a
  // parseable-but-unrecognised 200 or a 4xx other than 429; a 5xx,
  // a 429 or a network error stops it with 'unknown'. Variant C
  // (the {} control) is diagnostics-only: a parseable C is recorded
  // as 'parsed-diagnostic' and never decides the result. The
  // recipe order and the mp-first/web-fallback structure are
  // exactly as proven in v6.3.15/16.
  async getSubscriptionPlanWithDiagnostics(): Promise<SubscriptionPlanOutcome> {
    const http = new Http();
    const host = 'emerald.xboxservices.com';
    const path = '/xboxcomfd/entitlements/bulk?locale=en-US';
    const planIds = PLAN_PRODUCTS.map(p => p.productId);
    const productSkuIds = PLAN_PRODUCTS.map(p =>
      p.skuId
        ? {productId: p.productId, skuId: p.skuId}
        : {productId: p.productId},
    );
    const correlationVector = makeCorrelationVector();
    const diagnostics: PlanAttemptDiagnostic[] = [];

    // Attempt-loop control (audit P5-10, v6.3.17): the body
    // variants are alternative REQUEST SHAPES, not retries. The
    // loop may advance to the next variant only when the previous
    // attempt reached the server and came back readable-but-not-
    // decisive: a parseable-but-unrecognised 200, or a 4xx other
    // than 429 (the request itself was refused — a different body
    // shape may be accepted). A 5xx, a 429, or a network failure
    // STOPS the loop: hammering an erroring/throttling emerald
    // with more bodies helps nothing, and a later variant must
    // never override a server failure.
    const shouldStopAfter = (
      outcome: PlanAttemptDiagnostic['outcome'],
      status: number | null,
    ): boolean => {
      if (outcome === 'network-error') {
        return true;
      }
      if (outcome === 'http-error') {
        if (status === 429 || status === null || status >= 500) {
          return true;
        }
        return !(status >= 400 && status < 500);
      }
      return false;
    };

    const runAttempt = async (
      variant: string,
      tokenLabel: 'mp' | 'web',
      authHeader: string,
      body: any,
    ): Promise<{
      diagnostic: PlanAttemptDiagnostic;
      result: PlanResult | null;
      stop: boolean;
    }> => {
      // psbox's header set for this door: Authorization,
      // Content-Type, X-MS-API-Version, MS-CV — nothing else.
      const headers: {[key: string]: string} = {
        Authorization: authHeader,
        'Content-Type': 'application/json',
        'x-ms-api-version': '1.0',
        'ms-cv': correlationVector,
      };
      let res: any;
      try {
        res = await http.post(host, path, headers, body);
      } catch (e) {
        // A rejection WITH an HTTP status on it means the server
        // answered and refused: that is an 'http-error', named as
        // such (v6.3.17, P1-05 — with Http's one contract this
        // shape now normally arrives RESOLVED, below; the salvage
        // stays for transports that still reject). Only a
        // rejection with NO response at all is a 'network-error'.
        let status: number | null = null;
        if (typeof (e as any)?.response?.status === 'number') {
          status = (e as any).response.status;
        } else if (typeof (e as any)?.status === 'number') {
          status = (e as any).status;
        }
        const errorData = (e as any)?.response?.data;
        const errorBody = describeErrorBody(errorData);
        const rawMessage = (e as any)?.message;
        // Message only, never the error object: an axios error
        // carries its request config, whose headers here hold the
        // auth header. The stored diagnostic message is scrubbed
        // (P2-05): server/exception text is untrusted and this
        // string is rendered in a screenshot-able Alert.
        log.error(
          '[getSubscriptionPlan] attempt ' + variant + ' failed:',
          typeof rawMessage === 'string'
            ? scrubSensitiveText(rawMessage)
            : 'unknown error',
        );
        const outcome: PlanAttemptDiagnostic['outcome'] =
          status !== null ? 'http-error' : 'network-error';
        return {
          diagnostic: {
            variant,
            version: 'hdr:1.0',
            token: tokenLabel,
            outcome,
            status,
            message:
              typeof rawMessage === 'string'
                ? scrubSensitiveText(rawMessage).slice(0, 120)
                : 'request failed',
            topType: 'none',
            keys: [],
            count: null,
            errorSnippet: errorBody.snippet,
            errorKeys: errorBody.keys,
            entDetail: describeEntitlementsDetail(errorData),
          },
          result: null,
          stop: shouldStopAfter(outcome, status),
        };
      }
      const shape = describeResponseShape(res);
      // Http's one contract (P1-05/P5-02): an HTTP failure arrives
      // RESOLVED as a plain object with a `statuscode` field; its
      // `body` field is the server's error body. It is an
      // 'http-error' — never a 'network-error'.
      if (
        res &&
        typeof res === 'object' &&
        !Array.isArray(res) &&
        (res as any).statuscode !== undefined
      ) {
        const status =
          typeof (res as any).statuscode === 'number'
            ? (res as any).statuscode
            : null;
        const errorBody = describeErrorBody((res as any).body);
        return {
          diagnostic: {
            variant,
            version: 'hdr:1.0',
            token: tokenLabel,
            outcome: 'http-error',
            status,
            message: null,
            topType: shape.topType,
            keys: shape.keys,
            count: null,
            errorSnippet: errorBody.snippet,
            errorKeys: errorBody.keys,
            entDetail: describeEntitlementsDetail(
              (res as any).body !== undefined && (res as any).body !== null
                ? (res as any).body
                : res,
            ),
          },
          result: null,
          stop: shouldStopAfter('http-error', status),
        };
      }
      // One extraction per attempt (P5-18): the extracted list is
      // passed into the shape description, the entitlements detail
      // and the parser, instead of each re-walking the payload.
      const extracted = extractEntitlements(res);
      const parsedShape = describeResponseShape(res, extracted);
      const entDetail = describeEntitlementsDetail(res, extracted);
      if (extracted !== null) {
        // Variant C is the {} CONTROL (P5-10): its response is
        // diagnostics-only. If it parses, that is recorded as
        // 'parsed-diagnostic', but its plan is NEVER returned —
        // a control request issued because the real queries were
        // not decisive must not manufacture a result.
        if (variant === 'C') {
          return {
            diagnostic: {
              variant,
              version: 'hdr:1.0',
              token: tokenLabel,
              outcome: 'parsed-diagnostic',
              status: null,
              message: null,
              topType: parsedShape.topType,
              keys: parsedShape.keys,
              count: parsedShape.count,
              errorSnippet: null,
              errorKeys: [],
              entDetail,
            },
            result: null,
            stop: false,
          };
        }
        return {
          diagnostic: {
            variant,
            version: 'hdr:1.0',
            token: tokenLabel,
            outcome: 'parsed',
            status: null,
            message: null,
            topType: parsedShape.topType,
            keys: parsedShape.keys,
            count: parsedShape.count,
            errorSnippet: null,
            errorKeys: [],
            entDetail,
          },
          result: parseSubscriptionPlan(res, undefined, extracted),
          stop: false,
        };
      }
      return {
        diagnostic: {
          variant,
          version: 'hdr:1.0',
          token: tokenLabel,
          outcome: 'unparseable',
          status: null,
          message: null,
          topType: parsedShape.topType,
          keys: parsedShape.keys,
          count: null,
          errorSnippet: null,
          errorKeys: [],
          entDetail,
        },
        result: null,
        stop: false,
      };
    };

    // Step 1 — the marketplace mint. The provider is the app's
    // existing Xal machinery (see Authentication.getMarketplaceToken);
    // the token it returns is used only to build this fetch's auth
    // headers and is never stored here, persisted, or logged.
    let mpAuthHeader: string | null = null;
    if (this.marketplaceTokenProvider) {
      try {
        const mpToken = await this.marketplaceTokenProvider();
        // Session binding: the mp token must belong to the same
        // user as this WebApi's web token. Its uhs comes from the
        // same Sisu user token, so a mismatch means the mint ran
        // against a different session — refuse to send it.
        const webUhs = this.webToken?.data?.DisplayClaims?.xui?.[0]?.uhs;
        const mpUhs = mpToken?.data?.DisplayClaims?.xui?.[0]?.uhs;
        if (!mpToken?.data?.Token || !mpUhs) {
          const err: any = new Error(
            'marketplace token response was not usable',
          );
          err.planMintStage = 'xsts-authorize';
          throw err;
        }
        if (webUhs && mpUhs !== webUhs) {
          const err: any = new Error(
            'marketplace token belongs to a different session',
          );
          err.planMintStage = 'session-check';
          throw err;
        }
        mpAuthHeader = 'XBL3.0 x=' + mpUhs + ';' + mpToken.data.Token;
      } catch (e) {
        // The MINT diagnostic: stage + a truncated message, and
        // nothing else. The message is WITHHELD entirely if it
        // carries anything auth-looking — an error string is not
        // worth leaking token material for.
        let status: number | null = null;
        if (typeof (e as any)?.response?.status === 'number') {
          status = (e as any).response.status;
        } else if (typeof (e as any)?.statuscode === 'number') {
          status = (e as any).statuscode;
        } else if (typeof (e as any)?.status === 'number') {
          status = (e as any).status;
        }
        let stage = 'xsts-authorize';
        if (typeof (e as any)?.planMintStage === 'string') {
          stage = (e as any).planMintStage;
        } else if (
          typeof (e as any)?.message === 'string' &&
          (e as any).message.indexOf('Sisu token') !== -1
        ) {
          stage = 'sisu-token';
        }
        let message =
          typeof (e as any)?.message === 'string'
            ? (e as any).message
            : 'mint failed';
        // Scrub unification (P2-05): the shared scrubber replaces
        // the narrower local regex (which missed bare JWTs and
        // Bearer fragments). Anything sensitive withholds the
        // message whole, as before; a clean message is stored
        // scrubbed.
        if (containsSensitiveText(message)) {
          message = 'error details withheld';
        } else {
          message = scrubSensitiveText(message);
        }
        // Log the message only, never the error object: an axios
        // error carries its request config, and the mint request's
        // body holds the Sisu user token. (Logs the scrubbed
        // `message`, not the raw one.)
        log.error(
          '[getSubscriptionPlan] marketplace mint failed (' + stage + '):',
          message,
        );
        diagnostics.push({
          variant: 'MINT',
          version: '',
          token: null,
          outcome: 'network-error',
          status,
          message: stage + ': ' + message.slice(0, 120),
          topType: 'none',
          keys: [],
          count: null,
          errorSnippet: null,
          errorKeys: [],
          entDetail: null,
        });
      }
    }

    // Steps 2/3 — the emerald attempts. With an mp token: psbox's
    // recipe across the three body shapes. Without one (mint
    // failed or no provider): v6.3.14's attempt A on the web
    // token, so the check never does worse than the last build.
    // Building the web auth header can itself throw (a web token
    // without claims): that must still resolve as 'unknown', not
    // reject — this function's contract is total.
    let webAuthHeader: string | null = null;
    if (mpAuthHeader === null) {
      try {
        webAuthHeader = this.getAuthHeader();
      } catch (e) {
        log.error(
          '[getSubscriptionPlan] web auth header unavailable:',
          typeof (e as any)?.message === 'string'
            ? scrubSensitiveText((e as any).message)
            : 'unknown error',
        );
      }
    }
    const attempts: {
      variant: string;
      tokenLabel: 'mp' | 'web';
      authHeader: string;
      body: any;
    }[] = [];
    if (mpAuthHeader !== null) {
      attempts.push(
        {
          variant: 'A',
          tokenLabel: 'mp',
          authHeader: mpAuthHeader,
          body: {ProductIds: planIds},
        },
        {
          variant: 'B',
          tokenLabel: 'mp',
          authHeader: mpAuthHeader,
          body: {productSkuIds},
        },
        {
          variant: 'C',
          tokenLabel: 'mp',
          authHeader: mpAuthHeader,
          body: {},
        },
      );
    } else if (webAuthHeader !== null) {
      attempts.push({
        variant: 'A',
        tokenLabel: 'web',
        authHeader: webAuthHeader,
        body: {ProductIds: planIds},
      });
    }
    for (const attempt of attempts) {
      const outcome = await runAttempt(
        attempt.variant,
        attempt.tokenLabel,
        attempt.authHeader,
        attempt.body,
      );
      diagnostics.push(outcome.diagnostic);
      if (outcome.result !== null) {
        return {result: outcome.result, diagnostics};
      }
      // P5-10: a 5xx, a 429 or a network failure ends the loop —
      // the result stays 'unknown' with the diagnostics collected
      // so far, and no later variant (least of all the {} control)
      // may override a server failure.
      if (outcome.stop) {
        break;
      }
    }
    return {result: {kind: 'unknown'}, diagnostics};
  }

  getFriends() {
    const http = new Http();
    const params = [
      'preferredcolor',
      'detail',
      'multiplayersummary',
      'presencedetail',
    ];
    return http
      .get(
        'peoplehub.xboxlive.com',
        '/users/me/people/social/decoration/' + params.join(','),
        {
          Authorization:
            this.getAuthHeader(),
          'Accept-Language': this.getPreferredLanguage(),
          'x-xbl-contract-version': 3,
          'x-xbl-client-name': 'XboxApp',
          'x-xbl-client-type': 'UWA',
          'x-xbl-client-version': '39.39.22001.0',
        },
      )
      .then((res: any) => {
        throwIfStatuscode(res);
        if (res.people) {
          return res.people;
        }
        return [];
      })
      .catch(e => {
        log.error('[getFriends] error:', e?.message || e);
        throw e;
      });
  }

  getHistoryAchivements() {
    const http = new Http();
    const claims = this.getClaims();
    const uhs = claims.uhs;
    const xid = claims.xid;

    return http
      .get(
        'achievements.xboxlive.com',
        `/users/xuid(${encodeURIComponent(
          String(xid),
        )})/history/titles?orderBy=unlockTime`,
        {
          Authorization: 'XBL3.0 x=' + uhs + ';' + this.webToken.data.Token,
          'Accept-Language': this.getPreferredLanguage(),
          'x-xbl-contract-version': 2,
          'x-xbl-client-name': 'XboxApp',
          'x-xbl-client-type': 'UWA',
          'x-xbl-client-version': '39.39.22001.0',
        },
      )
      .then((res: any) => {
        throwIfStatuscode(res);
        if (res.titles) {
          return res.titles;
        }
        return [];
      })
      .catch(e => {
        log.error('[getHistoryAchivements] error:', e?.message || e);
        throw e;
      });
  }

  getAchivementDetail(titleId: string) {
    const http = new Http();
    const claims = this.getClaims();
    const uhs = claims.uhs;
    const xid = claims.xid;

    return http
      .get(
        'achievements.xboxlive.com',
        `/users/xuid(${encodeURIComponent(
          String(xid),
        )})/achievements?titleId=${encodeURIComponent(
          titleId,
        )}&maxItems=1000`,
        {
          Authorization: 'XBL3.0 x=' + uhs + ';' + this.webToken.data.Token,
          'Accept-Language': this.getPreferredLanguage(),
          'x-xbl-contract-version': 2,
          'x-xbl-client-name': 'XboxApp',
          'x-xbl-client-type': 'UWA',
          'x-xbl-client-version': '39.39.22001.0',
        },
      )
      .then((res: any) => {
        throwIfStatuscode(res);
        if (res.achievements) {
          return res.achievements;
        }
        return [];
      })
      .catch(e => {
        log.error('[getAchivementDetail] error:', e?.message || e);
        throw e;
      });
  }
}
