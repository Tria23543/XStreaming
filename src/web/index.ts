import uuid from 'react-native-uuid';
import XstsToken from '../tokens/xststoken';
import Http from '../utils/http';
import {getSettings} from '../store/settingStore';
import {debugFactory} from '../utils/debug';
import {
  parseSubscriptionPlan,
  extractEntitlements,
  describeResponseShape,
  PLAN_PRODUCTS,
  PlanResult,
} from '../subscription/plan';

// One emerald attempt, recorded for the plan banner's on-device
// diagnostics. Deliberately contains NO response values, NO headers
// and NO tokens — only the variant letter, how it ended, the HTTP
// status when the Http util reported one, and the response's shape
// (top-level type, key names, entitlement count).
export type PlanAttemptDiagnostic = {
  variant: string;
  outcome: 'parsed' | 'unparseable' | 'http-error' | 'network-error';
  status: number | null;
  message: string | null;
  topType: string;
  keys: string[];
  count: number | null;
};

export type SubscriptionPlanOutcome = {
  result: PlanResult;
  diagnostics: PlanAttemptDiagnostic[];
};

const log = debugFactory('web/index.ts');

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
  // Bounded fetch strategy (v6.3.12): FOUR attempts, in order,
  // accepting the first response extractEntitlements() can parse
  // (a parsed empty list is a real answer: no plan). No retries
  // beyond these four, no polling.
  //
  // Why four: v6.3.11 used only the XboxApp UWA header set (C/D
  // below) and returned 'unknown' on a real lapsed account — the
  // banner never appeared. emerald is xbox.com's front door, whose
  // sibling endpoints are POST with x-ms-api-version / ms-cv
  // headers, so the emerald-style attempts (A/B) now go first; the
  // v6.3.11 behaviour is kept as fallbacks (C/D).
  //
  // ANY overall failure still resolves as {kind: 'unknown'} — a
  // plan is only ever reported from a successfully parsed response.
  // Every attempt also leaves a diagnostic record (variant, status,
  // response shape) with no sensitive values, which the banner can
  // show on tap when the result is 'unknown'.
  async getSubscriptionPlanWithDiagnostics(): Promise<SubscriptionPlanOutcome> {
    const http = new Http();
    const host = 'emerald.xboxservices.com';
    const path = '/xboxcomfd/entitlements/bulk';
    const planIds = PLAN_PRODUCTS.map(p => p.productId);
    const authHeader = this.getAuthHeader();
    // A correlation-vector-like value, as emerald's sibling
    // endpoints send: an opaque base string plus a counter suffix.
    const cv = String(uuid.v4()).replace(/-/g, '').slice(0, 22) + '.0';
    const emeraldHeaders = {
      Authorization: authHeader,
      'Accept-Language': 'en-US',
      'Content-Type': 'application/json',
      'x-ms-api-version': '1.1',
      'ms-cv': cv,
    };
    const uwaHeaders = {
      Authorization: authHeader,
      'Accept-Language': 'en-US',
      'Content-Type': 'application/json',
      'x-xbl-contract-version': '2',
      'x-xbl-client-name': 'XboxApp',
      'x-xbl-client-type': 'UWA',
      'x-xbl-client-version': '39.39.22001.0',
    };
    type Attempt = {
      variant: string;
      run: () => Promise<any>;
    };
    const attempts: Attempt[] = [
      {
        variant: 'A',
        run: () => http.post(host, path, emeraldHeaders, {}),
      },
      {
        variant: 'B',
        run: () => http.post(host, path, emeraldHeaders, {productIds: planIds}),
      },
      {variant: 'C', run: () => http.get(host, path, uwaHeaders)},
      {
        variant: 'D',
        run: () => http.post(host, path, uwaHeaders, {productIds: planIds}),
      },
    ];
    const diagnostics: PlanAttemptDiagnostic[] = [];
    for (const attempt of attempts) {
      let res: any;
      try {
        res = await attempt.run();
      } catch (e) {
        // Only the error's message text (truncated) — axios error
        // messages carry no header values.
        const rawMessage = (e as any)?.message;
        diagnostics.push({
          variant: attempt.variant,
          outcome: 'network-error',
          status: null,
          message:
            typeof rawMessage === 'string'
              ? rawMessage.slice(0, 120)
              : 'request failed',
          topType: 'none',
          keys: [],
          count: null,
        });
        log.error(
          '[getSubscriptionPlan] attempt ' + attempt.variant + ' failed:',
          rawMessage || e,
        );
        continue;
      }
      const shape = describeResponseShape(res);
      // The Http util resolves HTTP failures as a plain object with
      // a `statuscode` field instead of rejecting.
      if (
        res &&
        typeof res === 'object' &&
        !Array.isArray(res) &&
        (res as any).statuscode !== undefined
      ) {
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
