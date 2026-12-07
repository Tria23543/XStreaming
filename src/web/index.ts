import uuid from 'react-native-uuid';
import XstsToken from '../tokens/xststoken';
import Http from '../utils/http';
import {getSettings} from '../store/settingStore';
import {debugFactory} from '../utils/debug';
import {
  parseSubscriptionPlan,
  extractEntitlements,
  describeResponseShape,
  describeErrorBody,
  extractErrorCode,
  PLAN_PRODUCTS,
  PlanResult,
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
  // 'none', 'qry:1.0' — v6.3.14's sweep varies exactly this, so the
  // diagnostics must say which mechanism each line belongs to.
  version: string;
  outcome: 'parsed' | 'unparseable' | 'http-error' | 'network-error';
  status: number | null;
  message: string | null;
  topType: string;
  keys: string[];
  count: number | null;
  errorSnippet: string | null;
  errorKeys: string[];
};

export type SubscriptionPlanOutcome = {
  result: PlanResult;
  diagnostics: PlanAttemptDiagnostic[];
};

const log = debugFactory('web/index.ts');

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

  constructor(webToken: XstsToken) {
    this.webToken = webToken;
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

    return new Promise((resolve, reject) => {
      http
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
          log.info('[sendCommand] /commands/ response:', JSON.stringify(res));
          if (res.result) {
            resolve(res.result);
          } else {
            resolve([]);
          }
        })
        .catch(e => {
          log.error('[sendCommand] error:', e?.message || e);
          reject(e);
        });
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
    return new Promise((resolve, reject) => {
      http
        .get('xccs.xboxlive.com', '/consoles/' + consoleId, {
          Authorization:
            this.getAuthHeader(),
          'Accept-Language': 'en-US',
          skillplatform: 'RemoteManagement',
          'x-xbl-contract-version': '4',
          'x-xbl-client-name': 'XboxApp',
          'x-xbl-client-type': 'UWA',
          'x-xbl-client-version': '39.39.22001.0',
        })
        .then((res: any) => {
          log.info(
            '[getConsoleStatus] /consoles/ response:',
            JSON.stringify(res),
          );
          if (res.result) {
            resolve(res.result);
          } else {
            resolve([]);
          }
        })
        .catch(e => {
          reject(e);
        });
    });
  }

  getConsoles() {
    const http = new Http();
    return new Promise((resolve, reject) => {
      http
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
          log.info(
            '[getConsoles] /lists/devices response:',
            JSON.stringify(res),
          );
          if (res.result) {
            resolve(res.result);
          } else {
            resolve([]);
          }
        })
        .catch(e => {
          reject(e);
        });
    });
  }

  getUserProfile() {
    const http = new Http();
    return new Promise((resolve, reject) => {
      http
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
          log.info(
            '[getUserProfile] /users/me/profile response:',
            JSON.stringify(res),
          );
          if (res.profileUsers && res.profileUsers.length > 0) {
            const infos: any = {};
            res.profileUsers[0].settings.forEach((item: any) => {
              infos[item.id] = item.value;
            });
            resolve(infos);
          } else {
            resolve({});
          }
        })
        .catch(e => {
          reject(e);
        });
    });
  }

  // The user's Game Pass plan, from Microsoft's emerald
  // entitlements check — the same service xbox.com itself queries,
  // which returned this account's Ultimate record (productId
  // CFQ7TTC0KHS0, Active, endDate) when captured in Nov 2026.
  //
  // v6.3.14 fetch strategy, rebuilt on REAL device evidence from
  // v6.3.13's diagnostics (Glenda's phone, 2026-12-08 00:37):
  // ALL SEVEN v6.3.13 attempts — every body shape, with/without
  // ?locale, with/without ms-cv — returned HTTP 400 with the
  // identical server error:
  //   code: UnsupportedApiVersion
  //   message: "The HTTP resource that matches the request URI
  //   'http://xbs-prod.southeastasia.cloudapp.azure.com/xboxcomfd/
  //   entitlements/..." (truncated by the old 120-char snippet cap)
  // So the body, locale and CV were never even evaluated: the API
  // VERSION mechanism was rejected at routing. Every attempt sent
  // header 'x-ms-api-version': '1.1'. That made this a one-variable
  // problem, and research (see REVIEW-V6314) then found the answer
  // in the wild: a working open-source client of THIS endpoint
  // (psbox-cloud-gaming) sends header 'X-MS-API-Version': '1.0'
  // with body {"ProductIds":[...]} — 1.0, not 1.1. (The catalog
  // front door's search/browse endpoints do accept 1.1; the
  // entitlements service behind xbs-prod is a separate ASP.NET
  // API-Versioning service, whose default version reader is the
  // `api-version` QUERY parameter and which can also be configured
  // to assume a default version when none is sent.)
  //
  // TWO PHASES, at most NINE requests total:
  // Phase 1 — VERSION SWEEP (5 attempts, variants A–E): the body
  // is FIXED to the observed working shape {"ProductIds":[...]}
  // and ONLY the version mechanism varies, ordered by evidence:
  // header 1.0 (observed working) · no version at all (default-
  // version assumption; v6.3.12's headerless UWA attempt got 401,
  // not UnsupportedApiVersion) · query api-version=1.0 (the
  // framework's default reader, the observed value) · query
  // api-version=1.1 · header 1.1 + query 1.1 (combined reader).
  // An UnsupportedApiVersion reply continues the sweep; the first
  // attempt that gets PAST the version gate (parseable, a
  // different error, anything else) ends it.
  // Phase 2 — BODY SWEEP (up to 4 attempts, variants F–I): only
  // when phase 1 found a version mechanism that passed the gate
  // but the fixed body did not parse: the remaining body shapes
  // under the winning mechanism ({productSkuIds}, {}, [ids],
  // {products:[{productId}]}).
  // If every phase-1 attempt is UnsupportedApiVersion, there is
  // no phase 2. The first parseable response wins anywhere (a
  // parsed empty list is a real answer: no plan). ANY overall
  // failure still resolves as {kind: 'unknown'}.
  async getSubscriptionPlanWithDiagnostics(): Promise<SubscriptionPlanOutcome> {
    const http = new Http();
    const host = 'emerald.xboxservices.com';
    const basePath = '/xboxcomfd/entitlements/bulk?locale=en-US';
    const planIds = PLAN_PRODUCTS.map(p => p.productId);
    const productSkuIds = PLAN_PRODUCTS.map(p =>
      p.skuId
        ? {productId: p.productId, skuId: p.skuId}
        : {productId: p.productId},
    );
    const authHeader = this.getAuthHeader();
    const correlationVector = makeCorrelationVector();

    // A version mechanism: how the API version is presented to
    // the entitlements service. The value goes in the
    // x-ms-api-version header when `inHeader`, in the api-version
    // query parameter when `inQuery`; a null value sends no
    // version at all, letting the service assume its default.
    // Ordered by research evidence — see the strategy comment
    // above and REVIEW-V6314.
    type VersionMechanism = {
      label: string;
      versionValue: string | null;
      inHeader: boolean;
      inQuery: boolean;
    };
    const versionMechanisms: VersionMechanism[] = [
      {label: 'hdr:1.0', versionValue: '1.0', inHeader: true, inQuery: false},
      {label: 'none', versionValue: null, inHeader: false, inQuery: false},
      {label: 'qry:1.0', versionValue: '1.0', inHeader: false, inQuery: true},
      {label: 'qry:1.1', versionValue: '1.1', inHeader: false, inQuery: true},
      {
        label: 'hdr:1.1+qry:1.1',
        versionValue: '1.1',
        inHeader: true,
        inQuery: true,
      },
    ];
    const headersFor = (mech: VersionMechanism): {[key: string]: string} => {
      const headers: {[key: string]: string} = {
        Authorization: authHeader,
        'Accept-Language': 'en-US',
        'Content-Type': 'application/json',
        'ms-cv': correlationVector,
      };
      if (mech.inHeader && mech.versionValue !== null) {
        headers['x-ms-api-version'] = mech.versionValue;
      }
      return headers;
    };
    const pathFor = (mech: VersionMechanism): string =>
      mech.inQuery && mech.versionValue !== null
        ? basePath + '&api-version=' + mech.versionValue
        : basePath;

    // Phase 1's fixed body is the exact shape a working client of
    // this endpoint sends (PascalCase ProductIds); phase 2 walks
    // the remaining shapes under the winning mechanism.
    const phase1Body = {ProductIds: planIds};
    const phase2Bodies: any[] = [
      {productSkuIds},
      {},
      planIds,
      {products: planIds.map(productId => ({productId}))},
    ];

    type AttemptOutcome = {
      diagnostic: PlanAttemptDiagnostic;
      result: PlanResult | null;
      errorCode: string | null;
    };
    const runAttempt = async (
      variant: string,
      mech: VersionMechanism,
      body: any,
    ): Promise<AttemptOutcome> => {
      let res: any;
      try {
        res = await http.post(host, pathFor(mech), headersFor(mech), body);
      } catch (e) {
        // axios rejection: the HTTP status and the server's error
        // body ride on e.response — v6.3.12 discarded both the body
        // and (except in the message text) the status.
        let status: number | null = null;
        if (typeof (e as any)?.response?.status === 'number') {
          status = (e as any).response.status;
        } else if (typeof (e as any)?.status === 'number') {
          status = (e as any).status;
        }
        const errorData = (e as any)?.response?.data;
        const errorBody = describeErrorBody(errorData);
        const rawMessage = (e as any)?.message;
        log.error(
          '[getSubscriptionPlan] attempt ' + variant + ' failed:',
          rawMessage || e,
        );
        return {
          diagnostic: {
            variant,
            version: mech.label,
            outcome: 'network-error',
            status,
            message:
              typeof rawMessage === 'string'
                ? rawMessage.slice(0, 120)
                : 'request failed',
            topType: 'none',
            keys: [],
            count: null,
            errorSnippet: errorBody.snippet,
            errorKeys: errorBody.keys,
          },
          result: null,
          errorCode: extractErrorCode(errorData),
        };
      }
      const shape = describeResponseShape(res);
      // The Http util resolves HTTP failures as a plain object with
      // a `statuscode` field instead of rejecting: its `body` field
      // is the server's error body.
      if (
        res &&
        typeof res === 'object' &&
        !Array.isArray(res) &&
        (res as any).statuscode !== undefined
      ) {
        const errorBody = describeErrorBody((res as any).body);
        return {
          diagnostic: {
            variant,
            version: mech.label,
            outcome: 'http-error',
            status:
              typeof (res as any).statuscode === 'number'
                ? (res as any).statuscode
                : null,
            message: null,
            topType: shape.topType,
            keys: shape.keys,
            count: null,
            errorSnippet: errorBody.snippet,
            errorKeys: errorBody.keys,
          },
          result: null,
          errorCode: extractErrorCode((res as any).body),
        };
      }
      if (extractEntitlements(res) !== null) {
        return {
          diagnostic: {
            variant,
            version: mech.label,
            outcome: 'parsed',
            status: null,
            message: null,
            topType: shape.topType,
            keys: shape.keys,
            count: shape.count,
            errorSnippet: null,
            errorKeys: [],
          },
          result: parseSubscriptionPlan(res),
          errorCode: null,
        };
      }
      return {
        diagnostic: {
          variant,
          version: mech.label,
          outcome: 'unparseable',
          status: null,
          message: null,
          topType: shape.topType,
          keys: shape.keys,
          count: null,
          errorSnippet: null,
          errorKeys: [],
        },
        result: null,
        errorCode: null,
      };
    };
    const diagnostics: PlanAttemptDiagnostic[] = [];
    // Phase 1 — the version sweep. An UnsupportedApiVersion reply
    // (the code is the one thing the server told us verbatim;
    // compared case-insensitively) moves to the next mechanism.
    // The first attempt that gets PAST the version gate ends the
    // sweep: a parsed result finishes everything; anything else
    // (a different error, an unparseable success) makes its
    // mechanism the phase-2 winner.
    const variantLetters = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I'];
    let letterIndex = 0;
    let winner: VersionMechanism | null = null;
    for (const mech of versionMechanisms) {
      const outcome = await runAttempt(
        variantLetters[letterIndex++],
        mech,
        phase1Body,
      );
      diagnostics.push(outcome.diagnostic);
      if (outcome.result !== null) {
        return {result: outcome.result, diagnostics};
      }
      if (
        outcome.errorCode !== null &&
        outcome.errorCode.toLowerCase() === 'unsupportedapiversion'
      ) {
        continue;
      }
      winner = mech;
      break;
    }
    // Phase 2 — the body sweep under the winning mechanism. Runs
    // only when a mechanism passed the version gate, so the total
    // stays within 5 + 4 = 9 requests.
    if (winner !== null) {
      // Phase-2 variants are always lettered F–I (phase 1 owns
      // A–E), so a diagnostic line's letter names its phase as
      // well as its order within it.
      let phase2Index = 0;
      for (const body of phase2Bodies) {
        const outcome = await runAttempt(
          variantLetters[5 + phase2Index++],
          winner,
          body,
        );
        diagnostics.push(outcome.diagnostic);
        if (outcome.result !== null) {
          return {result: outcome.result, diagnostics};
        }
      }
    }
    return {result: {kind: 'unknown'}, diagnostics};
  }

  async getSubscriptionPlan(): Promise<PlanResult> {
    const outcome = await this.getSubscriptionPlanWithDiagnostics();
    return outcome.result;
  }

  getFriends() {
    const http = new Http();
    return new Promise((resolve, reject) => {
      const params = [
        'preferredcolor',
        'detail',
        'multiplayersummary',
        'presencedetail',
      ];
      http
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
          // log.info('[getFriends] response:', JSON.stringify(res));
          if (res.people) {
            resolve(res.people);
          } else {
            resolve([]);
          }
        })
        .catch(e => {
          log.error('[getFriends] error:', e?.message || e);
          reject(e);
        });
    });
  }

  getHistoryAchivements() {
    const http = new Http();
    return new Promise((resolve, reject) => {
      const claims = this.getClaims();
      const uhs = claims.uhs;
      const xid = claims.xid;

      http
        .get(
          'achievements.xboxlive.com',
          `/users/xuid(${xid})/history/titles?orderBy=unlockTime`,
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
          // log.info('[getHistoryAchivements] getHistoryAchivements:', JSON.stringify(res));
          if (res.titles) {
            resolve(res.titles);
          } else {
            resolve([]);
          }
        })
        .catch(e => {
          log.error('[getHistoryAchivements] error:', e?.message || e);
          reject(e);
        });
    });
  }

  getAchivementDetail(titleId: string) {
    const http = new Http();
    return new Promise((resolve, reject) => {
      const claims = this.getClaims();
      const uhs = claims.uhs;
      const xid = claims.xid;

      http
        .get(
          'achievements.xboxlive.com',
          `/users/xuid(${xid})/achievements?titleId=${titleId}&maxItems=1000`,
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
          // log.info('[getAchivementDetail] getAchivementDetail:', JSON.stringify(res));
          if (res.achievements) {
            resolve(res.achievements);
          } else {
            resolve([]);
          }
        })
        .catch(e => {
          log.error('[getAchivementDetail] error:', e?.message || e);
          reject(e);
        });
    });
  }
}
