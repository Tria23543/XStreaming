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
  // v6.3.13 fetch strategy, rebuilt on REAL device evidence from
  // v6.3.12's diagnostics (Glenda's phone, 2026-12-07 23:06):
  //   A POST emerald-style {}                 -> HTTP 400
  //   B POST emerald-style {productIds}       -> HTTP 400
  //   C GET  UWA headers                      -> HTTP 405 (POST-only)
  //   D POST UWA {productIds}                 -> HTTP 401 (auth rejected)
  // So: the endpoint is POST-only (GET is dropped), the UWA header
  // family is dropped, and with emerald-style headers the XBL3.0
  // auth is ACCEPTED (400, not 401) — the body/params are wrong.
  //
  // Research for this version (see REVIEW-V6313): no public source
  // documents this endpoint's body, but two conventions converge:
  // (1) every emerald sibling endpoint (search/games, browse,
  // wishlist) takes a ?locale= query param, which v6.3.12 never
  // sent; (2) Microsoft's canonical entitlement query (Collections
  // publisherQuery) names its product list "productSkuIds":
  // [{productId, skuId?}] — and the correlation vector emerald
  // expects is a base64 22-char base plus a ".N" suffix (v6.3.12
  // sent a hex-only base).
  //
  // SEVEN bounded POST attempts, emerald-style headers, ordered by
  // evidence strength; the first parseable response wins (a parsed
  // empty list is a real answer: no plan). No retries, no polling.
  // ANY overall failure still resolves as {kind: 'unknown'}.
  // Diagnostics v2 also capture a whitelisted snippet of the
  // server's error body, so a rejection can be read off the device
  // in Microsoft's own words.
  async getSubscriptionPlanWithDiagnostics(): Promise<SubscriptionPlanOutcome> {
    const http = new Http();
    const host = 'emerald.xboxservices.com';
    const basePath = '/xboxcomfd/entitlements/bulk';
    const localePath = basePath + '?locale=en-US';
    const planIds = PLAN_PRODUCTS.map(p => p.productId);
    const productSkuIds = PLAN_PRODUCTS.map(p =>
      p.skuId
        ? {productId: p.productId, skuId: p.skuId}
        : {productId: p.productId},
    );
    const authHeader = this.getAuthHeader();
    const emeraldHeaders = {
      Authorization: authHeader,
      'Accept-Language': 'en-US',
      'Content-Type': 'application/json',
      'x-ms-api-version': '1.1',
      'ms-cv': makeCorrelationVector(),
    };
    const emeraldHeadersNoCv = {
      Authorization: emeraldHeaders.Authorization,
      'Accept-Language': 'en-US',
      'Content-Type': 'application/json',
      'x-ms-api-version': '1.1',
    };
    type Attempt = {
      variant: string;
      run: () => Promise<any>;
    };
    const attempts: Attempt[] = [
      {
        // Strongest: Collections-style body + locale + proper CV.
        variant: 'A',
        run: () => http.post(host, localePath, emeraldHeaders, {productSkuIds}),
      },
      {
        // v6.3.12's A, with only the locale param (and CV) fixed.
        variant: 'B',
        run: () => http.post(host, localePath, emeraldHeaders, {}),
      },
      {
        // A bare JSON array of productId strings.
        variant: 'C',
        run: () => http.post(host, localePath, emeraldHeaders, planIds),
      },
      {
        // {products: [{productId}, ...]} wrapper.
        variant: 'D',
        run: () =>
          http.post(host, localePath, emeraldHeaders, {
            products: planIds.map(productId => ({productId})),
          }),
      },
      {
        // A's body without the locale param: isolates locale if A
        // failed for a different reason.
        variant: 'E',
        run: () => http.post(host, basePath, emeraldHeaders, {productSkuIds}),
      },
      {
        // v6.3.12's B, with locale (and CV) fixed.
        variant: 'F',
        run: () =>
          http.post(host, localePath, emeraldHeaders, {productIds: planIds}),
      },
      {
        // A's request without the ms-cv header: isolates the CV if
        // the server validates it strictly and rejects ours.
        variant: 'G',
        run: () =>
          http.post(host, localePath, emeraldHeadersNoCv, {productSkuIds}),
      },
    ];
    const diagnostics: PlanAttemptDiagnostic[] = [];
    for (const attempt of attempts) {
      let res: any;
      try {
        res = await attempt.run();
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
        const errorBody = describeErrorBody((e as any)?.response?.data);
        const rawMessage = (e as any)?.message;
        diagnostics.push({
          variant: attempt.variant,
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
        });
        log.error(
          '[getSubscriptionPlan] attempt ' + attempt.variant + ' failed:',
          rawMessage || e,
        );
        continue;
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
        diagnostics.push({
          variant: attempt.variant,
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
        });
        continue;
      }
      if (extractEntitlements(res) !== null) {
        diagnostics.push({
          variant: attempt.variant,
          outcome: 'parsed',
          status: null,
          message: null,
          topType: shape.topType,
          keys: shape.keys,
          count: shape.count,
          errorSnippet: null,
          errorKeys: [],
        });
        return {result: parseSubscriptionPlan(res), diagnostics};
      }
      diagnostics.push({
        variant: attempt.variant,
        outcome: 'unparseable',
        status: null,
        message: null,
        topType: shape.topType,
        keys: shape.keys,
        count: null,
        errorSnippet: null,
        errorKeys: [],
      });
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
