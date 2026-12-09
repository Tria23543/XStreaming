import {NativeModules} from 'react-native';
import axios from 'axios';

// Every request this module makes carries a hard timeout.
// Axios's default is 0 (never), and a connection that stalls
// without erroring would otherwise leave the sign-in and token
// requests below unsettled forever. (A per-call timeout, where
// one exists, still wins.)
// Response size is capped like utils/http.ts (audit §3.1 Info
// residual): an oversized body fails the request instead of being
// buffered and parsed whole on the JS thread. 10 MB is far above
// anything these token endpoints legitimately return.
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const http = axios.create({
  timeout: 15000,
  maxContentLength: MAX_BODY_BYTES,
  maxBodyLength: MAX_BODY_BYTES,
});

// P5-09 residual: token-endpoint 429s feed the shared rate-limit
// hint, exactly as utils/http.ts records them for the Http layer —
// Authentication's refresh cooldown consults rateLimitWaitMs()
// before starting another flow, and getDeviceTokenHack's retry
// delay honours it below. A 429 can arrive as a resolved response
// or as a rejection carrying one; both shapes are recorded. The
// guard only matters for the mocked axios instances in tests —
// the real instance always has interceptors.
function noteIfRateLimited(status: unknown, headers: any): void {
  if (status === 429) {
    noteRateLimited(headers?.['retry-after']);
  }
}

if (http.interceptors && http.interceptors.response) {
  http.interceptors.response.use(
    (res: any) => {
      noteIfRateLimited(res?.status, res?.headers);
      return res;
    },
    (error: any) => {
      noteIfRateLimited(error?.response?.status, error?.response?.headers);
      throw error;
    },
  );
}

import UserToken from '../tokens/usertoken';
import SisuToken from '../tokens/sisutoken';
import DeviceToken from '../tokens/devicetoken';
import XstsToken from '../tokens/xststoken';
import MsalToken from '../tokens/msaltoken';
import StreamingToken from '../tokens/streamingtoken';
import type TokenStore from './tokenstore';

// The pair getStreamingToken resolves with: the two GSSV streaming
// tokens, plus the xhome failure message when that mint failed but
// the flow continued (audit P1-06).
export interface StreamingTokensResult {
  xHomeToken: StreamingToken | undefined;
  xCloudToken: StreamingToken | undefined;
  xHomeError?: string;
}

import {getSettings} from '../store/settingStore';
import {debugFactory} from '../utils/debug';
import {noteRateLimited, rateLimitWaitMs} from '../utils/rateLimit';
import {setLastAuthError} from '../utils/authError';

import 'react-native-url-polyfill/auto';

const log = debugFactory('xal/index.js');

const {XalManager} = NativeModules as unknown as {XalManager: any};

// Response validation at the network boundary (audit P5-05). A 200
// body that is missing the fields a token is made of (an error JSON,
// a captive-portal page, schema drift) used to be wrapped and cached
// as if valid: its validity math then read "expired" forever, so
// every caller re-minted over the network with no error surfaced,
// and downstream code built auth headers out of undefined fields.
// These helpers throw a typed, message-only Error instead, and the
// mint methods validate BEFORE any assignment to a cache slot, so
// an invalid token is never cached.
function invalidTokenError(what: string, field: string): Error {
  const error = new Error(
    `Invalid token response: ${what} is missing required field '${field}'`,
  );
  error.name = 'InvalidTokenResponseError';
  return error;
}

function isNonEmptyString(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0;
}

// OAuth-style responses (UserToken): the access token is
// the product; the user token additionally carries the refresh token
// the whole login persists on. The MsalToken transfer exchange is
// NOT validated here — see validateMsalTokenData below.
function validateOAuthTokenData(
  data: any,
  what: string,
  requireRefreshToken: boolean,
): any {
  if (
    !data ||
    typeof data !== 'object' ||
    !isNonEmptyString(data.access_token)
  ) {
    throw invalidTokenError(what, 'access_token');
  }
  if (requireRefreshToken && !isNonEmptyString(data.refresh_token)) {
    throw invalidTokenError(what, 'refresh_token');
  }
  return data;
}

function isParseableDateString(value: unknown): boolean {
  return (
    isNonEmptyString(value) && !isNaN(new Date(value as string).getTime())
  );
}

// JWT-style responses (DeviceToken, XstsToken): the Token string is
// the product. NotAfter is required too (audit A-08): both token
// classes derive their validity from it (JwtTokenPart in
// src/tokens/base.ts models it, and DeviceToken/XstsToken
// getSecondsValid parse exactly this field), so a response without
// a parseable one would read permanently invalid and be re-minted
// on every call instead of failing once, here.
function validateJwtTokenData(data: any, what: string): any {
  if (!data || typeof data !== 'object' || !isNonEmptyString(data.Token)) {
    throw invalidTokenError(what, 'Token');
  }
  if (!isParseableDateString(data.NotAfter)) {
    throw invalidTokenError(what, 'NotAfter');
  }
  return data;
}

// MsalToken (the xCloud console-transfer exchange): the product is
// the lpt — it is the only field any caller consumes
// (waitState -> sendMSALAuth(msalToken.data.lpt)). Live ID issues
// NO access_token for the PURPOSE_XBOX_CLOUD_CONSOLE_TRANSFER_TOKEN
// scope: the success reply is {lpt, refresh_token, user_id} (the
// shape modelled by the OpenXbox reference implementation's
// XCloudTokenResponse, and by this app's original msaltoken
// interface). The P5-05 pass originally ran this response through
// validateOAuthTokenData, whose access_token requirement therefore
// rejected EVERY successful transfer exchange — on device (v6.3.21)
// session start reached ReadyToConnect and then died with
// "MsalToken is missing required field 'access_token'". Validate
// the field that is actually issued instead: an error body or a
// schema-drifted reply still has no lpt and still throws here, so
// the P5-05 guarantee (never wrap a garbage body as a token) is
// preserved.
function validateMsalTokenData(data: any): any {
  if (!data || typeof data !== 'object' || !isNonEmptyString(data.lpt)) {
    throw invalidTokenError('MsalToken', 'lpt');
  }
  return data;
}

// Sisu responses wrap several JWTs; the user token inside is what
// doXstsAuthorization consumes, so it is the required field here.
// The remaining checks (audit A-09) validate precisely what
// SisuToken itself reads — no more: getSecondsValid() reads all
// three parts' NotAfter fields (a missing one reads validity 0, so
// a malformed token persisted and re-ran the full refresh every
// launch), and the Title/Authorization Token strings are part of
// the same JwtTokenPart shape (src/tokens/sisutoken.ts) the
// endpoint returns. DisplayClaims are NOT required: nothing in the
// validity path reads them, and demanding fields beyond the
// consumer's reads is the v6.3.22 mistake in the other direction.
function validateSisuTokenData(data: any): any {
  if (
    !data ||
    typeof data !== 'object' ||
    !isNonEmptyString(data.UserToken?.Token)
  ) {
    throw invalidTokenError('SisuToken', 'UserToken.Token');
  }
  if (!isNonEmptyString(data.TitleToken?.Token)) {
    throw invalidTokenError('SisuToken', 'TitleToken.Token');
  }
  if (!isNonEmptyString(data.AuthorizationToken?.Token)) {
    throw invalidTokenError('SisuToken', 'AuthorizationToken.Token');
  }
  if (!isParseableDateString(data.TitleToken?.NotAfter)) {
    throw invalidTokenError('SisuToken', 'TitleToken.NotAfter');
  }
  if (!isParseableDateString(data.UserToken?.NotAfter)) {
    throw invalidTokenError('SisuToken', 'UserToken.NotAfter');
  }
  if (!isParseableDateString(data.AuthorizationToken?.NotAfter)) {
    throw invalidTokenError('SisuToken', 'AuthorizationToken.NotAfter');
  }
  return data;
}

// GSSV streaming-login responses: gsToken is what the streaming
// session is opened with. durationInSeconds is required too
// (audit A-10): StreamingToken.getSecondsValid() derives the
// token's whole validity from it (StreamingTokenData in
// src/tokens/streamingtoken.ts models it as returned by GSSV), so
// a missing/non-positive value would read validity 0 and re-mint
// in a loop instead of failing once, here.
function validateStreamingTokenData(data: any): any {
  if (!data || typeof data !== 'object' || !isNonEmptyString(data.gsToken)) {
    throw invalidTokenError('StreamingToken', 'gsToken');
  }
  if (
    typeof data.durationInSeconds !== 'number' ||
    !isFinite(data.durationInSeconds) ||
    data.durationInSeconds <= 0
  ) {
    throw invalidTokenError('StreamingToken', 'durationInSeconds');
  }
  return data;
}

// The Sisu *authentication* reply (audit A-11): the last token
// endpoint with no validator. Its sole consumer — the interactive
// login prompt in Home (and the Cloud tab's sign-in button, which
// navigates to the same URL) — uses exactly one field,
// MsaOauthRedirect, the Microsoft OAuth URL the WebView opens.
// Validate that field and only that field (the .22 lesson in both
// directions): a 200 body without it (error JSON, schema drift)
// used to be accepted as success and surfaced downstream as a
// misleading "no network connection" alert.
function validateSisuAuthenticationData(data: any): any {
  if (
    !data ||
    typeof data !== 'object' ||
    !isNonEmptyString(data.MsaOauthRedirect)
  ) {
    throw invalidTokenError('SisuAuthentication', 'MsaOauthRedirect');
  }
  return data;
}

export default class Xal {
  keys: any;
  jwtKeys: any;
  codeChallange: any;

  _webToken: XstsToken | undefined;
  _marketplaceToken: XstsToken | undefined;
  _xhomeToken: StreamingToken | undefined;
  _xcloudToken: StreamingToken | undefined;
  _msalToken: MsalToken | undefined;

  // In-flight mint promises (audit P1-07): two callers arriving on
  // an empty/expired cache slot share ONE network mint instead of
  // both POSTing and racing the assignment. Each slot's promise is
  // cleared in a finally once it settles.
  _webTokenPromise: Promise<XstsToken> | undefined;
  _marketplaceTokenPromise: Promise<XstsToken> | undefined;
  _streamingTokenPromise: Promise<StreamingTokensResult> | undefined;
  _msalTokenPromise: Promise<MsalToken> | undefined;

  _app = {
    AppId: '000000004c20a908',
    TitleId: '328178078',
    RedirectUri: 'ms-xal-000000004c20a908://auth',
  };

  constructor() {
    XalManager && XalManager.init && XalManager.init();
  }

  // Drop every in-memory token cache and any in-flight mint
  // (audit P1-04): used on logout (via Authentication.clearSession)
  // so a session that was just ended cannot keep acting on the
  // previous account's XSTS/streaming tokens from memory. Promises
  // already handed to callers still settle for those callers; only
  // the slots are forgotten.
  clearCaches(): void {
    this._webToken = undefined;
    this._marketplaceToken = undefined;
    this._xhomeToken = undefined;
    this._xcloudToken = undefined;
    this._msalToken = undefined;
    this._webTokenPromise = undefined;
    this._marketplaceTokenPromise = undefined;
    this._streamingTokenPromise = undefined;
    this._msalTokenPromise = undefined;
  }

  // 获取设备 token（遇 400 自动重试，最多 2 次，避免无限递归）
  // Audit P5-11: a deterministic 400 (bad proof key, clock skew)
  // used to cost 6 signed requests at a fixed delay before the real
  // error surfaced; 2 retries (3 attempts) is enough for the
  // transient cases this hack exists for.
  getDeviceTokenHack(retriesLeft: number = 2): Promise<DeviceToken> {
    return new Promise((resolve, reject) => {
      this.getDeviceToken()
        .then(resolve)
        .catch(error => {
          const status = error?.response?.status || error?.statuscode;
          if (status === 400 && retriesLeft > 0) {
            // P5-09 residual: the fixed 300 ms became the floor,
            // not the delay — when a token endpoint has recently
            // answered 429, the retry waits out the shared
            // Retry-After hint instead of firing into the throttle.
            const delayMs = Math.max(300, rateLimitWaitMs());
            log.info(
              `getDeviceToken error 400, retrying (${retriesLeft} left) after ${delayMs}ms...`,
            );
            setTimeout(() => {
              this.getDeviceTokenHack(retriesLeft - 1)
                .then(resolve)
                .catch(reject);
            }, delayMs);
            return;
          }
          reject(error);
        });
    });
  }

  // 获取设备 Token
  getDeviceToken(): Promise<DeviceToken> {
    return new Promise((resolve, reject) => {
      const payload = {
        Properties: {
          AuthMethod: 'ProofOfPossession',
          Id: `{${XalManager.nextUUID()}}`,
          DeviceType: 'Android',
          SerialNumber: `{${XalManager.nextUUID()}}`,
          Version: '15.0',
          ProofKey: {
            use: 'sig',
            alg: 'ES256',
            kty: 'EC',
            crv: 'P-256',
            x: XalManager.getKeyX(),
            y: XalManager.getKeyY(),
          },
        },
        RelyingParty: 'http://auth.xboxlive.com',
        TokenType: 'JWT',
      };

      const body = JSON.stringify(payload);
      const signature = XalManager.sign(
        'https://device.auth.xboxlive.com/device/authenticate',
        '',
        body,
      );
      const headers = {
        'x-xbl-contract-version': '1',
        'Cache-Control': 'no-store, must-revalidate, no-cache',
        Signature: signature,
      };

      http
        .post('https://device.auth.xboxlive.com/device/authenticate', body, {
          headers,
        })
        .then(res => {
          try {
            resolve(
              new DeviceToken(validateJwtTokenData(res.data, 'DeviceToken')),
            );
          } catch (validationError) {
            reject(validationError);
          }
        })
        .catch(e => {
          log.error('[getDeviceToken] error:', e?.message || e);
          reject(e);
        });
    });
  }

  // 获取 Code Challenge
  getCodeChallange(): Promise<any> {
    return new Promise(resolve => {
      if (this.codeChallange === undefined) {
        this.codeChallange = XalManager.getCodeChallange();
      }
      resolve(this.codeChallange);
    });
  }

  getRandomState(): string {
    return XalManager?.getRandomState() || '';
  }

  // Sisu 初始认证（获取 code / session）
  doSisuAuthentication(
    deviceToken: DeviceToken,
    codeChallange: any,
    state: string,
  ): Promise<any> {
    return new Promise((resolve, reject) => {
      const payload = {
        AppId: this._app.AppId,
        TitleId: this._app.TitleId,
        RedirectUri: this._app.RedirectUri,
        DeviceToken: deviceToken.data.Token,
        Sandbox: 'RETAIL',
        TokenType: 'code',
        Offers: ['service::user.auth.xboxlive.com::MBI_SSL'],
        Query: {
          display: 'android_phone',
          code_challenge: codeChallange.value,
          code_challenge_method: codeChallange.method,
          state: state,
        },
      };

      const body = JSON.stringify(payload);
      const signature = XalManager.sign(
        'https://sisu.xboxlive.com/authenticate',
        '',
        body,
      );
      const headers = {
        'x-xbl-contract-version': '1',
        'Cache-Control': 'no-store, must-revalidate, no-cache',
        Signature: signature,
      };

      http
        .post('https://sisu.xboxlive.com/authenticate', body, {
          headers,
        })
        .then(res => {
          try {
            resolve({
              SessionId: res.headers['x-sessionid'],
              ...validateSisuAuthenticationData(res.data),
            });
          } catch (validationError) {
            reject(validationError);
          }
        })
        .catch(e => {
          log.error('[doSisuAuthentication] error:', e?.message || e);
          reject(e);
        });
    });
  }

  async getRedirectUri(): Promise<{
    sisuAuth: any;
    state: string;
    codeChallange: any;
  }> {
    const deviceToken = await this.getDeviceTokenHack();
    const codeChallange = await this.getCodeChallange();
    const state = this.getRandomState();
    const sisuAuth = await this.doSisuAuthentication(
      deviceToken,
      codeChallange,
      state,
    );
    return {
      sisuAuth,
      state,
      codeChallange,
    };
  }

  async authenticateUser(
    tokenStore: TokenStore,
    redirectObject: any,
    redirectUri: string,
  ): Promise<boolean> {
    const url = new URL(redirectUri);
    const error = url.searchParams.get('error');
    if (error) {
      return false;
    }
    const code = url.searchParams.get('code');
    if (code) {
      const state = url.searchParams.get('state');
      if (state) {
        return this.authenticateUserUsingCode(
          tokenStore,
          redirectObject,
          code,
          state,
        );
      }
    }
    return false;
  }

  async authenticateUserUsingCode(
    tokenStore: TokenStore,
    redirectObject: any,
    code: string,
    state: string,
  ): Promise<boolean> {
    if (state !== redirectObject.state) {
      return false;
    }
    const codeChallange = await this.getCodeChallange();
    const userToken = await this.exchangeCodeForToken(
      code,
      codeChallange.verifier,
    );
    tokenStore.setUserToken(userToken);
    // Drop any Sisu token already in the store before saving: it was
    // derived from the PREVIOUS user token, and save() would otherwise
    // persist it next to the new user token with a fresh timestamp. The
    // silent flow would then trust it ("usable Sisu, skip refresh") and
    // mint streaming tokens for the previous account when a different
    // account just signed in. refreshTokens recreates the Sisu token
    // from the new user token, so dropping it here is safe.
    tokenStore.clearSisuToken();
    // The in-memory token caches belong to the previous session too:
    // getWebToken/getStreamingToken reuse them for as long as they
    // stay valid (hours), so without this a different account signing
    // in interactively would keep running on the previous account's
    // web and streaming tokens while the stored tokens are the new
    // account's. They are re-minted from the new Sisu token on demand.
    this.clearCaches();
    // The login also replaces the store for any silent refresh still
    // in flight: invalidate the revision it captured, or its saves
    // race this one last-writer-wins — persisting the previous
    // account's tokens, or a mixed user/Sisu pairing, over the login
    // that just completed.
    tokenStore.invalidate();
    // Awaited (audit P5-08): save() is async since the keychain
    // migration, and this login is only durable once it lands.
    // Audit A-04: if BOTH stores failed, the login lives only in
    // memory — surface that instead of reporting an unqualified
    // success, or the next launch's missing login is undiagnosable.
    const persisted = await tokenStore.save();
    if (!persisted) {
      log.error(
        '[authenticateUserUsingCode] login could not be persisted to any store; it will not survive a restart',
      );
      setLastAuthError(
        new Error(
          'Sign-in succeeded but could not be saved to device storage; you may need to sign in again next launch',
        ),
      );
    }
    return true;
  }

  // Code 换取 User Token
  exchangeCodeForToken(code: string, codeVerifier: string): Promise<UserToken> {
    return new Promise((resolve, reject) => {
      const payload = {
        client_id: this._app.AppId,
        code: code,
        code_verifier: codeVerifier,
        grant_type: 'authorization_code',
        redirect_uri: this._app.RedirectUri,
        scope: 'service::user.auth.xboxlive.com::MBI_SSL',
      };
      const body = new URLSearchParams(payload).toString();
      const headers = {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Cache-Control': 'no-store, must-revalidate, no-cache',
      };

      http
        .post('https://login.live.com/oauth20_token.srf', body, {
          headers,
        })
        .then(res => {
          try {
            resolve(
              new UserToken(
                validateOAuthTokenData(res.data, 'UserToken', true),
              ),
            );
          } catch (validationError) {
            reject(validationError);
          }
        })
        .catch(e => {
          log.error('[exchangeCodeForToken] error:', e?.message || e);
          reject(e);
        });
    });
  }

  refreshUserToken(userToken: UserToken): Promise<UserToken> {
    return new Promise((resolve, reject) => {
      const payload = {
        client_id: this._app.AppId,
        grant_type: 'refresh_token',
        refresh_token: userToken.data.refresh_token,
        scope: 'service::user.auth.xboxlive.com::MBI_SSL',
      };
      const body = new URLSearchParams(
        payload as Record<string, string>,
      ).toString();
      const headers = {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Cache-Control': 'no-store, must-revalidate, no-cache',
      };

      http
        .post('https://login.live.com/oauth20_token.srf', body, {
          headers,
        })
        .then(res => {
          try {
            resolve(
              new UserToken(
                validateOAuthTokenData(res.data, 'UserToken', true),
              ),
            );
          } catch (validationError) {
            reject(validationError);
          }
        })
        .catch(e => reject(e));
    });
  }

  // 修复后的 XSTS 授权（去除废弃字段 DeviceToken / TitleToken）
  doXstsAuthorization(
    sisuToken: SisuToken,
    relyingParty: string,
  ): Promise<XstsToken> {
    return new Promise((resolve, reject) => {
      const payload = {
        Properties: {
          SandboxId: 'RETAIL',
          UserTokens: [sisuToken.data.UserToken!.Token],
        },
        RelyingParty: relyingParty,
        TokenType: 'JWT',
      };

      const body = JSON.stringify(payload);
      const signature = XalManager.sign(
        'https://xsts.auth.xboxlive.com/xsts/authorize',
        '',
        body,
      );
      const headers = {
        'x-xbl-contract-version': '1',
        'Cache-Control': 'no-store, must-revalidate, no-cache',
        Signature: signature,
      };

      http
        .post('https://xsts.auth.xboxlive.com/xsts/authorize', body, {
          headers,
        })
        .then(res => {
          try {
            resolve(new XstsToken(validateJwtTokenData(res.data, 'XstsToken')));
          } catch (validationError) {
            reject(validationError);
          }
        })
        .catch(e => reject(e));
    });
  }

  // Sisu 授权（用于刷新等流程）
  doSisuAuthorization(
    userToken: UserToken,
    deviceToken: DeviceToken,
    SessionId?: string,
  ): Promise<SisuToken> {
    return new Promise((resolve, reject) => {
      const payload = {
        AccessToken: 't=' + userToken.data.access_token,
        AppId: this._app.AppId,
        DeviceToken: deviceToken.data.Token,
        Sandbox: 'RETAIL',
        SiteName: 'user.auth.xboxlive.com',
        UseModernGamertag: true,
        ProofKey: {
          use: 'sig',
          alg: 'ES256',
          kty: 'EC',
          crv: 'P-256',
          x: XalManager.getKeyX(),
          y: XalManager.getKeyY(),
        },
        ...(SessionId ? {SessionId} : {}),
      };

      const body = JSON.stringify(payload);
      const signature = XalManager.sign(
        'https://sisu.xboxlive.com/authorize',
        '',
        body,
      );
      const headers = {
        'x-xbl-contract-version': '1',
        'Cache-Control': 'no-store, must-revalidate, no-cache',
        signature: signature,
      };

      http
        .post('https://sisu.xboxlive.com/authorize', body, {
          headers,
        })
        .then(res => {
          try {
            resolve(new SisuToken(validateSisuTokenData(res.data)));
          } catch (validationError) {
            reject(validationError);
          }
        })
        .catch(e => reject(e));
    });
  }

  async refreshTokens(tokenStore: TokenStore): Promise<{
    userToken: UserToken;
    deviceToken: DeviceToken;
    sisuToken: SisuToken;
  }> {
    const curUserToken = tokenStore.getUserToken();
    if (curUserToken === undefined) {
      throw new Error('User token is missing. Please authenticate first');
    }
    // Captured before the first await: if the store is cleared (a
    // logout) or reloaded while this refresh is in flight, the
    // revision moves on and nothing below may persist — writing the
    // refreshed token into a just-cleared store would silently undo
    // the logout on the next launch.
    const revision = tokenStore.getRevision();

    try {
      // v6.3.26: the device token is minted from the native proof
      // key alone — it does not depend on the user token — so its
      // mint starts NOW, in parallel with the user refresh below,
      // instead of after it (the profile showed the two as serial
      // rounds on the refresh path). The no-op catch only covers
      // the case where the user refresh throws first and this
      // promise is never awaited; the real await is below, after
      // the intermediate save. (On that failure path one device
      // request has been spent for nothing — harmless, and the
      // flow's outcome is unchanged.)
      const deviceTokenPromise = this.getDeviceTokenHack();
      deviceTokenPromise.catch(() => {});
      const userToken = await this.refreshUserToken(curUserToken);
      // Microsoft rotates refresh tokens on use: the stored token may
      // already be dead now that the refresh succeeded. Persist the new
      // user token IMMEDIATELY — if the device/Sisu steps below fail on
      // a transient error, discarding it would leave the dead token in
      // the store and force a full interactive re-login next time.
      // The save does not advance the update timestamp: this refresh
      // is not complete yet, and the freshness check must not treat
      // it as if it were.
      if (tokenStore.getRevision() === revision) {
        tokenStore.setUserToken(userToken);
        // Awaited (audit P5-08): this intermediate save is the one
        // that must not be lost — the old refresh token is already
        // dead, so the flow continues only once the new one is
        // durable (save() itself never throws).
        // Audit A-04: if BOTH stores failed, the rotated token
        // lives only in memory and the durable login is already
        // dead — surface that loudly instead of proceeding as if
        // persisted. The flow itself continues: this session's
        // in-memory tokens are valid, and failing the whole flow
        // would trade a working session for a login prompt.
        const persisted = await tokenStore.save({advanceUpdateTime: false});
        if (!persisted) {
          log.error(
            '[refreshTokens] rotated refresh token could not be persisted to any store; the saved login will not survive a restart',
          );
          setLastAuthError(
            new Error(
              'Refreshed sign-in could not be saved to device storage; you may need to sign in again next launch',
            ),
          );
        }
      }
      const deviceToken = await deviceTokenPromise;
      const sisuToken = await this.doSisuAuthorization(userToken, deviceToken);

      if (tokenStore.getRevision() === revision) {
        // No second setUserToken: the intermediate save already
        // stamped the token's expiry from the refresh response;
        // re-setting it here would re-stamp it as completion time +
        // expires_in, inflating its apparent validity by the whole
        // device/Sisu latency.
        tokenStore.setSisuToken(sisuToken);
        const persisted = await tokenStore.save();
        if (!persisted) {
          // Audit A-04, same treatment as the intermediate save.
          log.error(
            '[refreshTokens] refreshed tokens could not be persisted to any store; the saved login will not survive a restart',
          );
          setLastAuthError(
            new Error(
              'Refreshed sign-in could not be saved to device storage; you may need to sign in again next launch',
            ),
          );
        }
      }
      return {userToken, deviceToken, sisuToken};
    } catch (error: any) {
      log.error('[refreshTokens] error:', error?.message || error);
      throw error;
    }
  }

  exchangeRefreshTokenForXcloudTransferToken(
    userToken: UserToken,
  ): Promise<MsalToken> {
    return new Promise((resolve, reject) => {
      const payload = {
        client_id: this._app.AppId,
        grant_type: 'refresh_token',
        scope:
          'service::http://Passport.NET/purpose::PURPOSE_XBOX_CLOUD_CONSOLE_TRANSFER_TOKEN',
        refresh_token: userToken.data.refresh_token,
        code: '',
        code_verifier: '',
        redirect_uri: '',
      };

      const body = new URLSearchParams(
        payload as Record<string, string>,
      ).toString();
      const headers = {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Cache-Control': 'no-store, must-revalidate, no-cache',
      };

      http
        .post('https://login.live.com/oauth20_token.srf', body, {
          headers,
        })
        .then(res => {
          try {
            resolve(new MsalToken(validateMsalTokenData(res.data)));
          } catch (validationError) {
            reject(validationError);
          }
        })
        .catch(e => reject(e));
    });
  }

  async getMsalToken(tokenStore: TokenStore): Promise<MsalToken> {
    const userToken = tokenStore.getUserToken();
    if (!userToken) {
      throw new Error('User token missing');
    }

    // Audit A-12: this exchange redeems the account's stored
    // refresh token, and its only caller (xCloud's waitState poll)
    // can ask once a second for minutes. It was the one mint with
    // no cache and no single-flight — every poll redeemed the
    // refresh token again, racing the silent flow's refreshTokens
    // on the same stored token. Mirror the web-token pattern: a
    // cached token is reused while it is still valid with margin
    // (MsalToken's validity comes from the response's expires_in;
    // a response without one reads 0 and simply never caches, as
    // before), and concurrent callers share one in-flight mint.
    if (this._msalToken && this._msalToken.getSecondsValid() > 60) {
      return this._msalToken;
    }
    if (this._msalTokenPromise) {
      return this._msalTokenPromise;
    }
    const mintPromise = this._mintMsalToken(tokenStore, userToken);
    this._msalTokenPromise = mintPromise;
    try {
      return await mintPromise;
    } finally {
      if (this._msalTokenPromise === mintPromise) {
        this._msalTokenPromise = undefined;
      }
    }
  }

  async _mintMsalToken(
    tokenStore: TokenStore,
    userToken: UserToken,
  ): Promise<MsalToken> {
    // Captured before the exchange (same discipline as
    // refreshTokens): if the store is cleared, reloaded or
    // re-logged-in while the exchange is in flight, the revision
    // moves on and a rotated token from this exchange must not be
    // persisted into the replacement store.
    const revision = tokenStore.getRevision();
    const redeemedRefreshToken = userToken.data.refresh_token;
    const msalToken =
      await this.exchangeRefreshTokenForXcloudTransferToken(userToken);
    this._msalToken = msalToken;

    // Audit A-12: if Live ID rotated the refresh token on this
    // scope, the replacement arrives on this response — and the
    // stored token is dead from this moment. Persist the rotation
    // through the same revision-guarded path refreshTokens uses
    // (set + awaited save, only while the store is unchanged and
    // still holds the token that was redeemed), or the next launch
    // would present the dead stored token and force a full
    // interactive sign-in. Only the refresh token is swapped
    // (TokenStore.updateUserRefreshToken): this scope issues no
    // new access token, so the stored one's expiry must not move.
    const rotatedRefreshToken = msalToken.data.refresh_token;
    if (
      typeof rotatedRefreshToken === 'string' &&
      rotatedRefreshToken.length > 0 &&
      rotatedRefreshToken !== redeemedRefreshToken &&
      tokenStore.getRevision() === revision &&
      tokenStore.getUserToken()?.data.refresh_token ===
        redeemedRefreshToken &&
      tokenStore.updateUserRefreshToken(rotatedRefreshToken)
    ) {
      const persisted = await tokenStore.save({advanceUpdateTime: false});
      if (!persisted) {
        // Audit A-04 treatment, same as refreshTokens' saves.
        log.error(
          '[getMsalToken] rotated refresh token could not be persisted to any store; the saved login will not survive a restart',
        );
        setLastAuthError(
          new Error(
            'Refreshed sign-in could not be saved to device storage; you may need to sign in again next launch',
          ),
        );
      }
    }
    return msalToken;
  }

  async getWebToken(tokenStore: TokenStore): Promise<XstsToken> {
    const sisuToken = tokenStore.getSisuToken();
    if (!sisuToken) {
      throw new Error('Sisu token missing');
    }

    // Cached-token fast path, as before.
    if (this._webToken && this._webToken.getSecondsValid() > 60) {
      return this._webToken;
    }
    // Single-flight (audit P1-07): share the in-flight mint.
    if (this._webTokenPromise) {
      return this._webTokenPromise;
    }
    const mintPromise = (async () => {
      // Validation happens inside doXstsAuthorization, before this
      // assignment, so an invalid response is never cached (P5-05).
      const token = await this.doXstsAuthorization(
        sisuToken,
        'http://xboxlive.com',
      );
      this._webToken = token;
      return token;
    })();
    this._webTokenPromise = mintPromise;
    try {
      return await mintPromise;
    } finally {
      if (this._webTokenPromise === mintPromise) {
        this._webTokenPromise = undefined;
      }
    }
  }

  // The marketplace XSTS token (relying party
  // http://mp.microsoft.com/ — "store / subscriptions"). Emerald's
  // entitlements door rejects the xboxlive.com web token with 401
  // (v6.3.14 device evidence); the working client of that door
  // (psbox-cloud-gaming's fetchSubscription) authorizes with an
  // XSTS token minted for this RP. Mirrors getWebToken: the Sisu
  // token from the store plus doXstsAuthorization, cached ONLY in
  // memory on this instance (never persisted), reused while it
  // has more than a minute left, and dropped with the other
  // caches when a different account signs in interactively.
  async getMarketplaceToken(tokenStore: TokenStore): Promise<XstsToken> {
    const sisuToken = tokenStore.getSisuToken();
    if (!sisuToken) {
      throw new Error('Sisu token missing');
    }

    // Cached-token fast path, as before.
    if (
      this._marketplaceToken &&
      this._marketplaceToken.getSecondsValid() > 60
    ) {
      return this._marketplaceToken;
    }
    // Single-flight (audit P1-07): the two PlanBanner instances
    // (Cloud + Settings tabs) ask for this token at the same time
    // on first check; they now share one mint instead of racing
    // two POSTs into the same cache slot.
    if (this._marketplaceTokenPromise) {
      return this._marketplaceTokenPromise;
    }
    const mintPromise = (async () => {
      const token = await this.doXstsAuthorization(
        sisuToken,
        'http://mp.microsoft.com/',
      );
      this._marketplaceToken = token;
      return token;
    })();
    this._marketplaceTokenPromise = mintPromise;
    try {
      return await mintPromise;
    } finally {
      if (this._marketplaceTokenPromise === mintPromise) {
        this._marketplaceTokenPromise = undefined;
      }
    }
  }

  getStreamToken(
    xstsToken: XstsToken,
    offering: string,
  ): Promise<StreamingToken> {
    return new Promise((resolve, reject) => {
      const _settings = getSettings();
      const payload = {
        token: xstsToken.data.Token,
        offeringId: offering,
      };

      const body = JSON.stringify(payload);
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store, must-revalidate, no-cache',
        'x-gssv-client': 'XboxComBrowser',
        // No manual Content-Length: body.length counts UTF-16 code
        // units, not bytes, so it would undercount any non-ASCII
        // payload — and the networking layer computes the real
        // length itself anyway.
      };

      if (_settings.force_region_ip.length > 0) {
        headers['x-forwarded-for'] = _settings.force_region_ip;
      }

      http
        .post(
          `https://${offering}.gssv-play-prod.xboxlive.com/v2/login/user`,
          body,
          {headers},
        )
        .then(res => {
          try {
            resolve(new StreamingToken(validateStreamingTokenData(res.data)));
          } catch (validationError) {
            reject(validationError);
          }
        })
        .catch(e => reject(e));
    });
  }

  async getStreamingToken(
    tokenStore: TokenStore,
  ): Promise<StreamingTokensResult> {
    const sisuToken = tokenStore.getSisuToken();
    if (!sisuToken) {
      throw new Error('Sisu token missing');
    }

    // Both cached streaming tokens still valid: return them as they
    // are. Minting a fresh XSTS first (as this used to) bought
    // nothing — the minted token was discarded — and an XSTS network
    // failure there rejected the whole silent flow despite the
    // fully usable cached pair.
    if (
      this._xhomeToken &&
      this._xhomeToken.getSecondsValid() > 60 &&
      this._xcloudToken &&
      this._xcloudToken.getSecondsValid() > 60
    ) {
      return {
        xHomeToken: this._xhomeToken,
        xCloudToken: this._xcloudToken,
      };
    }

    // Single-flight (audit P1-07): share the in-flight mint.
    if (this._streamingTokenPromise) {
      return this._streamingTokenPromise;
    }
    const mintPromise = this._mintStreamingTokens(sisuToken);
    this._streamingTokenPromise = mintPromise;
    try {
      return await mintPromise;
    } finally {
      if (this._streamingTokenPromise === mintPromise) {
        this._streamingTokenPromise = undefined;
      }
    }
  }

  async _mintStreamingTokens(
    sisuToken: SisuToken,
  ): Promise<StreamingTokensResult> {
    const xstsToken = await this.doXstsAuthorization(
      sisuToken,
      'http://gssv.xboxlive.com/',
    );

    // Audit P1-06: when the xhome mint fails but the flow continues
    // (the xcloud token below is what most of the app runs on), the
    // failure message is carried on the returned object as
    // xHomeError (message-only string) so Authentication can record
    // that console streaming is unavailable instead of the sign-in
    // "completing" with no diagnosable signal.
    let xHomeError: string | undefined;

    // v6.3.26: the two GSSV mints consume the same XSTS token and
    // write separate cache slots — they are independent, so they
    // run in parallel instead of serially (the profile showed them
    // as two consecutive rounds on the sign-in critical path).
    // Each mint keeps its exact previous semantics: xhome failure
    // is tolerated and carried as xHomeError; xcloud failure falls
    // back to xgpuwebf2p and only a fallback failure rejects the
    // pair. Promise.all rejects on that FIRST rejection: if the
    // xcloud fallback fails while an xhome mint is still in flight,
    // this method throws with the xhome mint outstanding — its
    // cache-slot assignment may still land afterwards, which is
    // harmless (same XSTS source, equivalent token; the next flow
    // re-checks the slot and finds it fresh). The returned/thrown
    // outcome is the same as the serial order produced; only the
    // timing of the throw differs.
    const mintXhome = async () => {
      if (!this._xhomeToken || this._xhomeToken.getSecondsValid() <= 60) {
        try {
          this._xhomeToken = await this.getStreamToken(xstsToken, 'xhome');
        } catch (error: any) {
          // The xhome (console streaming) token must not take the
          // whole sign-in down with it: a cloud-only user needs the
          // xcloud token, which was never attempted if this throw
          // escaped. Keep any existing xhome token (console
          // streaming will surface its own error if it is unusable).
          xHomeError = error?.message || String(error);
          log.error(
            '[getStreamingToken] xhome error:',
            error?.message || error,
          );
        }
      }
    };

    const mintXcloud = async () => {
      if (!this._xcloudToken || this._xcloudToken.getSecondsValid() <= 60) {
        try {
          this._xcloudToken = await this.getStreamToken(xstsToken, 'xgpuweb');
        } catch (error: any) {
          log.error(
            '[getStreamingToken] xgpuweb error:',
            error?.message || error,
          );
          try {
            this._xcloudToken = await this.getStreamToken(
              xstsToken,
              'xgpuwebf2p',
            );
          } catch (e: any) {
            log.error('[getStreamingToken] fallback error:', e?.message || e);
            throw e;
          }
        }
      }
    };

    await Promise.all([mintXhome(), mintXcloud()]);

    const result: StreamingTokensResult = {
      xHomeToken: this._xhomeToken,
      xCloudToken: this._xcloudToken,
    };
    if (xHomeError !== undefined) {
      result.xHomeError = xHomeError;
    }
    return result;
  }
}
