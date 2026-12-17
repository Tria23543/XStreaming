import axios from 'axios';

// Every request this module makes carries a hard timeout.
// Axios's default is 0 (never), and a connection that stalls
// without erroring would otherwise leave sign-in checks,
// session starts, state polls and catalog fetches unsettled
// forever. (A per-call timeout, where one exists, still wins.)
// Response size is capped like src/utils/http.ts (audit A-06 /
// §3.1 Info residual): an oversized body fails the request instead
// of being buffered and parsed whole on the JS thread. 10 MB is
// far above anything these APIs legitimately return.
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const http = axios.create({
  timeout: 15000,
  maxContentLength: MAX_BODY_BYTES,
  maxBodyLength: MAX_BODY_BYTES,
});
import {getSettings} from '../store/settingStore';
import {debugFactory} from '../utils/debug';
import {noteRateLimited, rateLimitWaitMs} from '../utils/rateLimit';
import {Address6} from 'ip-address';
import type Authentication from '../Authentication';
import bundledTitles from '../../titles.json';

const log = debugFactory('xCloud/index.js');

// A-07: the gsToken Bearer is attached to every request this class
// makes against `host`, and `host` comes from the server-supplied
// region baseUri (GSSV). Refuse anything that is not xboxlive.com
// or a subdomain of it before a token can be sent off-domain: an
// off-domain baseUri would be both unpinned and token-bearing.
// (Hostname parsing is manual — no URL polyfill is loaded in this
// module — and follows URL semantics for userinfo: the host is
// what follows the last '@'.)
export function isAllowedStreamingHost(host: string): boolean {
  if (typeof host !== 'string' || host.trim() === '') {
    return false;
  }
  let rest = host.trim().toLowerCase();
  const schemeIdx = rest.indexOf('://');
  if (schemeIdx >= 0) {
    // A scheme, when present, must be https: the token must never
    // travel in cleartext.
    if (rest.slice(0, schemeIdx) !== 'https') {
      return false;
    }
    rest = rest.slice(schemeIdx + 3);
  }
  const atIdx = rest.lastIndexOf('@');
  if (atIdx >= 0) {
    rest = rest.slice(atIdx + 1);
  }
  let hostname = rest.split('/')[0].split('?')[0].split('#')[0];
  const colonIdx = hostname.indexOf(':');
  if (colonIdx >= 0) {
    hostname = hostname.slice(0, colonIdx);
  }
  if (!hostname) {
    return false;
  }
  return hostname === 'xboxlive.com' || hostname.endsWith('.xboxlive.com');
}

// The titles.json shape actually consumed by getGamePassProducts:
// an object whose Products is a list of product-id strings.
// Returns the validated id list, or null when the shape is wrong
// (audit A-06: a compromised or drifted remote response must not
// inject non-id entries into the catalogue merge).
export function validatedTitleIds(data: any): string[] | null {
  if (!data || typeof data !== 'object' || !Array.isArray(data.Products)) {
    return null;
  }
  return data.Products.filter(
    (id: any) => typeof id === 'string' && id.length > 0,
  );
}

// True when a rejected request was a 429, in either axios shape
// (rejection carrying a response, or a status on the error itself).
function isRateLimitError(error: any): boolean {
  return (
    error?.response?.status === 429 ||
    error?.status === 429 ||
    error?.statuscode === 429
  );
}

export default class XcloudApi {
  sessionId: string;
  host: string;
  gsToken: string;
  type: string; // home | cloud
  authentication: Authentication | undefined;
  isStoped: boolean;
  _waitStateTimer: ReturnType<typeof setTimeout> | null;
  _iceTimer: ReturnType<typeof setTimeout> | null;
  _sdpInterval: ReturnType<typeof setInterval> | null;
  _stopHandlers: Set<() => void>;
  hostRefused: boolean;

  constructor(
    host: string,
    gsToken: string,
    type: string,
    authentication?: Authentication,
  ) {
    this.sessionId = '';
    this.host = host;
    this.gsToken = gsToken;
    this.type = type; // home | cloud
    this.authentication = authentication;
    this.isStoped = false;
    // P3-14: the pending poll timers of waitState/checkIceResponse,
    // stored on the instance so stopStream() can cancel them — a
    // stopped session must not fire one more state/ICE GET from a
    // timer that was armed before the stop.
    this._waitStateTimer = null;
    this._iceTimer = null;
    // C-03: the SDP poll interval, stored like the other timers so
    // stopStream() can clear it, and the registry of teardown
    // handlers for promises that are still polling when the stream
    // is stopped (see _registerStopHandler).
    this._sdpInterval = null;
    this._stopHandlers = new Set();
    // A-07: a refused host is STORED, not thrown — Stream.jsx
    // constructs this class inside its session effect, where a
    // constructor throw would escape the effect and break the
    // screen. Instead every token-bearing method below checks
    // hostRefused and settles the way its existing callers already
    // handle (startSession & friends reject with a clear error;
    // stopStream resolves, as for a session that never started).
    this.hostRefused = !isAllowedStreamingHost(host);
    if (this.hostRefused) {
      log.error(
        '[XcloudApi] refusing streaming host that is not an xboxlive.com host:',
        host,
      );
    }
  }

  // C-03: promises that poll until stopStream() (the SDP answer
  // poll, the ICE candidate poll) register a teardown handler
  // here; stopStream() runs every registered handler so those
  // promises REJECT on stop instead of never settling. Returns the
  // unregister function, called when the promise settles naturally.
  _registerStopHandler(handler: () => void): () => void {
    this._stopHandlers.add(handler);
    return () => {
      this._stopHandlers.delete(handler);
    };
  }

  _hostRefusalError(): Error {
    return new Error(
      'Streaming failed: the streaming server address is not an Xbox Live (xboxlive.com) host; refusing to send the session token to it',
    );
  }

  // Tracking-session overwrite recovery (owner-hit on web
  // 2026-12-17, same hole here): a stale session from a lost
  // DELETE (app killed, another device/tab played last) makes
  // the new session Fail with 'Attempted to overwrite current
  // tracking session'. Delete active sessions for this offering
  // and retry create ONCE; the user never sees that error for
  // their own stale session.
  async startSession(consoleId: string, resolution?: number): Promise<any> {
    try {
      return await this._startSessionOnce(consoleId, resolution);
    } catch (e) {
      const msg = typeof e === 'string' ? e : ((e && (e as any).message) || '');
      if (this.isStoped
          || !/overwrite current tracking session|-2089418751/.test(msg)) {
        throw e;
      }
      const failedId = this.sessionId;
      this.sessionId = '';
      const active = await this.getActiveSessions();
      const list = Array.isArray(active) ? active
        : (active && Array.isArray(active.sessions) ? active.sessions : []);
      const ids = new Set<string>();
      if (failedId) ids.add(failedId);
      for (const entry of list) {
        if (!entry) continue;
        if (typeof entry === 'string') ids.add(entry);
        else if (typeof entry.sessionPath === 'string') {
          const id = entry.sessionPath.split('/')[3];
          if (id) ids.add(id);
        } else if (entry.sessionId || entry.id) {
          ids.add(String(entry.sessionId || entry.id));
        }
      }
      for (const id of ids) {
        try {
          await http.delete(
            `${this.host}/v5/sessions/${this.type}/${id}`,
            {headers: {'Content-Type': 'application/json',
              Authorization: 'Bearer ' + this.gsToken}});
        } catch (err) { /* already gone is fine */ }
      }
      await new Promise(r => setTimeout(r, 1000));
      if (this.isStoped) throw '';
      return this._startSessionOnce(consoleId, resolution);
    }
  }

  _startSessionOnce(consoleId: string, resolution?: number): Promise<any> {
    log.info('[startSession] consoleId:', consoleId);
    if (this.hostRefused) {
      // A-07: reject before the gsToken can be attached to a
      // request against the refused host. Stream's startSession
      // failure path already surfaces a rejection as an alert +
      // handleExit, so this flows through the existing handling.
      return Promise.reject(this._hostRefusalError());
    }
    this.isStoped = false;
    let osName = 'android';

    if (resolution === 1080) {
      osName = 'windows';
    } else if (resolution === 1081) {
      // 1080p-HQ
      osName = 'tizen';
    } else {
      osName = 'android';
    }
    return new Promise((resolve, reject) => {
      const _settings = getSettings();
      const deviceInfo = JSON.stringify({
        appInfo: {
          env: {
            // clientAppId: 'Microsoft.GamingApp',
            // clientAppType: 'native',
            // clientAppVersion: '2203.1001.4.0',
            // clientSdkVersion: '8.5.2',
            // httpEnvironment: 'prod',
            // sdkInstallId: '',
            clientAppId: 'www.xbox.com',
            clientAppType: 'browser',
            clientAppVersion: '26.1.97',
            clientSdkVersion: '10.3.7',
            httpEnvironment: 'prod',
            sdkInstallId: '',
          },
        },
        dev: {
          hw: {
            make: 'Microsoft',
            // 'model': 'Surface Pro',
            model: 'unknown',
            // 'sdktype': 'native',
            sdktype: 'web',
          },
          os: {
            // name: 'android', // 720P
            // name: 'windows', // 1080P
            // name: 'tizen', // 1080 hq ?
            // For console streaming
            name: osName,
            ver: '22631.2715',
            platform: 'desktop',
          },
          displayInfo: {
            dimensions: {
              widthInPixels: 1920,
              heightInPixels: 1080,
            },
            pixelDensity: {
              dpiX: 1,
              dpiY: 1,
            },
          },
          browser: {
            browserName: 'chrome',
            browserVersion: '130.0',
          },
        },
      });

      const body = JSON.stringify({
        clientSessionId: '',
        titleId: this.type === 'cloud' ? consoleId : '',
        systemUpdateGroup: '',
        settings: {
          nanoVersion: 'V3;WebrtcTransport.dll',
          enableTextToSpeech: false,
          highContrast: 0,
          locale: _settings.preferred_game_language
            ? _settings.preferred_game_language
            : 'en-US',
          useIceConnection: false,
          timezoneOffsetMinutes: 120,
          sdkType: 'web',
          // For xCloud streaming
          // osName: resolution === 720 ? 'android' : 'windows',
          osName,
        },
        serverId: this.type === 'home' ? consoleId : '',
        fallbackRegionNames: [],
      });

      http
        .post(`${this.host}/v5/sessions/${this.type}/play`, body, {
          headers: {
            'Content-Type': 'application/json',
            'X-MS-Device-Info': deviceInfo,
            Authorization: 'Bearer ' + this.gsToken,
          },
        })
        .then(res => {
          if (res.status === 200 || res.status === 202) {
            log.info(
              `[startSession] ${this.host}/v5/sessions/${this.type}/play res:`,
              res.data,
            );
            const sessionId = res.data.sessionPath.split('/')[3];
            this.sessionId = sessionId;

            this.waitState()
              .then(() => {
                http
                  .get(
                    `${this.host}/v5/sessions/${this.type}/${this.sessionId}/configuration`,
                    {
                      headers: {
                        'Content-Type': 'application/json',
                        Authorization: 'Bearer ' + this.gsToken,
                      },
                    },
                  )
                  .then(result => {
                    log.info(
                      '[startSession] /configuration res:',
                      JSON.stringify(result.data),
                    );
                    resolve(result.data);
                  })
                  .catch(error => {
                    // Without this the outer promise never settles when
                    // the configuration request fails.
                    reject(error);
                  });
              })
              .catch(error => {
                reject(error);
              });
          } else {
            // Axios resolves any 2xx; a status other than 200/202 must
            // not leave the outer promise unsettled forever.
            reject(
              new Error(
                'Streaming failed: unexpected session status ' + res.status,
              ),
            );
          }
        })
        .catch(e => {
          log.info('[startSession] error:', (e && e.message) || e);
          reject(e);
        });
    });
  }

  // Check host streaming status is ready or not
  waitState(attempts: number = 0): Promise<any> {
    if (this.hostRefused) {
      return Promise.reject(this._hostRefusalError());
    }
    return new Promise((resolve, reject) => {
      http
        .get(`${this.host}/v5/sessions/${this.type}/${this.sessionId}/state`, {
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + this.gsToken,
          },
        })
        .then(res => {
          log.info('[waitState] res:', res.data);
          const _state = res.data;
          switch (_state.state) {
            // Streaming ready
            case 'Provisioned':
              resolve(_state);
              break;
            // Connecting
            case 'WaitingForResources':
            case 'Provisioning':
              if (this.isStoped) {
                // Canceled
                // reject('Streaming canceled');
                reject('');
              } else if (attempts >= 180) {
                // ~3 minutes of 1s polls: give up instead of looping
                // forever on a session that will never become ready.
                reject(
                  'Streaming failed: timed out waiting for the session to become ready',
                );
              } else {
                // P3-14: timer id stored so stopStream can cancel.
                this._waitStateTimer = setTimeout(() => {
                  this._waitStateTimer = null;
                  // Continue
                  this.waitState(attempts + 1)
                    .then(state => {
                      resolve(state);
                    })
                    .catch(error => {
                      reject(error);
                    });
                }, 1000);
              }
              break;
            case 'ReadyToConnect':
              // P1-12: this branch dereferences this.authentication
              // below. Cloud constructs an XcloudApi with no
              // authentication, so state the requirement and reject
              // (which rejects startSession) instead of throwing
              // inside a timer with no path that settles the caller.
              if (!this.authentication || !this.authentication._xal) {
                reject(
                  new Error(
                    'Streaming failed: authentication is required to complete the ReadyToConnect handshake',
                  ),
                );
                break;
              }
              if (this.isStoped) {
                reject('');
                break;
              }
              if (attempts >= 180) {
                // Same cap as the provisioning branch: a session parked
                // in ReadyToConnect must not loop forever, repeatedly
                // exchanging the account's refresh token.
                reject(
                  'Streaming failed: timed out waiting for the session to become ready',
                );
                break;
              }
              // Do MSAL Auth. Pace the retry with the same 1s delay
              // the provisioning branch uses: recursing immediately
              // would fire up to 180 back-to-back MSAL refresh-token
              // exchanges as fast as the network allows.
              // A-12 remainder: a 429 from either exchange (or a
              // shared rate-limit hint recorded by any layer — the
              // xal instance notes its own 429s into the same hint)
              // paces the NEXT attempt by rateLimitWaitMs() instead
              // of the fixed 1s, and the attempt is retried rather
              // than failing the whole session start: a throttled
              // transfer-token mint is transient, and this poll is
              // exactly the retry loop the hint exists for. 429
              // retries count against the same 180-attempt cap, and
              // every non-429 failure rejects exactly as before.
              // P3-14: timer id stored so stopStream can cancel.
              const attemptMsal = (msalAttempts: number, delay: number) => {
                this._waitStateTimer = setTimeout(() => {
                  this._waitStateTimer = null;
                  if (this.isStoped) {
                    reject('');
                    return;
                  }
                  this.authentication!._xal
                    .getMsalToken(this.authentication!._tokenStore)
                    .then(msalToken => this.sendMSALAuth(msalToken.data.lpt))
                    .then(() => {
                      this.waitState(msalAttempts + 1)
                        .then(state => {
                          resolve(state);
                        })
                        .catch(error => {
                          reject(error);
                        });
                    })
                    .catch(error => {
                      // sendMSALAuth goes through THIS module's
                      // axios instance, which has no interceptor:
                      // record its 429s into the shared hint here
                      // (getMsalToken's 429s are already recorded
                      // by the xal instance's interceptor).
                      if (isRateLimitError(error)) {
                        noteRateLimited(
                          error?.response?.headers?.['retry-after'],
                        );
                      }
                      if (
                        isRateLimitError(error) ||
                        rateLimitWaitMs() > 0
                      ) {
                        if (msalAttempts >= 180) {
                          reject(
                            'Streaming failed: timed out waiting for the session to become ready',
                          );
                          return;
                        }
                        attemptMsal(
                          msalAttempts + 1,
                          Math.max(1000, rateLimitWaitMs()),
                        );
                        return;
                      }
                      reject(error);
                    });
                }, delay);
              };
              attemptMsal(attempts, Math.max(1000, rateLimitWaitMs()));
              break;
            case 'Failed':
              reject(
                'Streaming failed: ' +
                  ((_state.errorDetails && _state.errorDetails.message) ||
                    'unknown error'),
              );
              break;
            default:
              log.info('unknown state:', _state);
              reject('Streaming failed');
              break;
          }
        })
        .catch(e => {
          log.info('[waitState] error:', (e && e.message) || e);
          reject(e);
        });
    });
  }

  // sendSDPOffer
  sendSDPOffer(sdpOffer: {sdp: string}): Promise<any> {
    if (this.hostRefused) {
      return Promise.reject(this._hostRefusalError());
    }
    return new Promise((resolve0, reject0) => {
      // C-03: settle through these wrappers so the promise ALWAYS
      // settles — including on stopStream(), which runs the
      // registered teardown handler and rejects. (The pre-fix code
      // deliberately left the promise unsettled after teardown;
      // the first future caller to await SDP during an exit would
      // have re-created the v6.3.24 hang shape inside the session
      // layer. A teardown rejection is information; silence is a
      // hang.)
      let settled = false;
      let unregisterStop = () => {};
      const clearSdpIntervalOnSettle = () => {
        if (this._sdpInterval) {
          clearInterval(this._sdpInterval);
          this._sdpInterval = null;
        }
      };
      const settleResolve = (value: any) => {
        if (settled) {
          return;
        }
        settled = true;
        clearSdpIntervalOnSettle();
        unregisterStop();
        resolve0(value);
      };
      const settleReject = (error: any) => {
        if (settled) {
          return;
        }
        settled = true;
        clearSdpIntervalOnSettle();
        unregisterStop();
        reject0(error);
      };
      const resolve = settleResolve;
      const reject = settleReject;
      unregisterStop = this._registerStopHandler(() => {
        settleReject(
          new Error('[sendSDPOffer] canceled: the stream was stopped'),
        );
      });
      const body = JSON.stringify({
        messageType: 'offer',
        sdp: sdpOffer.sdp,
        configuration: {
          chatConfiguration: {
            bytesPerSample: 2,
            expectedClipDurationMs: 20,
            format: {
              codec: 'opus',
              container: 'webm',
            },
            numChannels: 1,
            sampleFrequencyHz: 24000,
          },
          chat: {
            minVersion: 1,
            maxVersion: 1,
          },
          control: {
            minVersion: 1,
            maxVersion: 3,
          },
          input: {
            minVersion: 1,
            maxVersion: 8,
          },
          message: {
            minVersion: 1,
            maxVersion: 1,
          },
        },
      });
      http
        .post(
          `${this.host}/v5/sessions/${this.type}/${this.sessionId}/sdp`,
          body,
          {
            headers: {
              Accept: 'application/json',
              'Content-Type': 'application/json',
              Authorization: 'Bearer ' + this.gsToken,
            },
          },
        )
        .then(() => {
          // The first post for SDP did not return, so a GET request for SDP response needs to be initiated.
          http
            .get(
              `${this.host}/v5/sessions/${this.type}/${this.sessionId}/sdp`,
              {
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: 'Bearer ' + this.gsToken,
                },
              },
            )
            .then(res => {
              log.info('[sendSDPOffer] res.data:', res.data);
              if (res.data.exchangeResponse) {
                resolve(res.data);
              } else {
                let sdpPolls = 0;
                // C-03: the interval id is stored on the instance
                // (like _waitStateTimer/_iceTimer) so stopStream()
                // can clear it; settling — by answer, by cap, by
                // error or by the teardown handler above — always
                // clears it too.
                const clearSdpInterval = () => {
                  if (this._sdpInterval) {
                    clearInterval(this._sdpInterval);
                    this._sdpInterval = null;
                  }
                };
                const intervalResolve = settleResolve;
                const intervalReject = settleReject;
                this._sdpInterval = setInterval(() => {
                  if (this.isStoped) {
                    // Belt-and-braces: stopStream() normally
                    // rejects via the teardown handler first.
                    clearSdpInterval();
                    intervalReject(
                      new Error(
                        '[sendSDPOffer] canceled: the stream was stopped',
                      ),
                    );
                    return;
                  }
                  sdpPolls += 1;
                  if (sdpPolls > 120) {
                    // Mirror checkIceResponse's cap: a session that keeps
                    // answering without an exchangeResponse must surface
                    // an error instead of polling forever.
                    clearSdpInterval();
                    intervalReject(
                      new Error(
                        '[sendSDPOffer] timed out waiting for the SDP answer',
                      ),
                    );
                    return;
                  }
                  http
                    .get(
                      `${this.host}/v5/sessions/${this.type}/${this.sessionId}/sdp`,
                      {
                        headers: {
                          'Content-Type': 'application/json',
                          Authorization: 'Bearer ' + this.gsToken,
                        },
                      },
                    )
                    .then(res2 => {
                      if (res2.data.exchangeResponse) {
                        clearSdpInterval();
                        intervalResolve(res2.data);
                      }
                    })
                    .catch(e => {
                      clearSdpInterval();
                      intervalReject(e);
                    });
                }, 1000);
              }
              // resolve(sdpResponse.exchangeResponse);
            })
            .catch(e => {
              reject(e);
            });
        })
        .catch(e => {
          reject(e);
        });
    });
  }

  checkIceResponse(attempts: number = 0): Promise<any> {
    if (this.hostRefused) {
      return Promise.reject(this._hostRefusalError());
    }
    return new Promise((resolve0, reject0) => {
      // C-03: same settlement discipline as sendSDPOffer — settle
      // through the wrappers, and stopStream() rejects a pending
      // poll via the teardown handler instead of leaving it
      // unsettled. (Each recursive level registers its own handler;
      // a stop rejects the innermost pending level and the
      // rejection propagates up the chain, with the settled guards
      // making the outer levels' handlers no-ops.)
      let settled = false;
      let unregisterStop = () => {};
      const settleResolve = (value: any) => {
        if (settled) {
          return;
        }
        settled = true;
        unregisterStop();
        resolve0(value);
      };
      const settleReject = (error: any) => {
        if (settled) {
          return;
        }
        settled = true;
        unregisterStop();
        reject0(error);
      };
      const resolve = settleResolve;
      const reject = settleReject;
      unregisterStop = this._registerStopHandler(() => {
        settleReject(
          new Error('[checkIceResponse] canceled: the stream was stopped'),
        );
      });
      http
        .get(`${this.host}/v5/sessions/${this.type}/${this.sessionId}/ice`, {
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + this.gsToken,
          },
        })
        .then(iceResponse => {
          const iceResult = iceResponse.data;
          // P2-03: ICE candidates carry IP addresses — log only
          // whether any arrived, never the payload itself.
          log.info(
            '[checkIceResponse] candidates present:',
            iceResult !== '' && iceResult !== null && iceResult !== undefined,
          );

          if (iceResult === '') {
            if (this.isStoped) {
              // C-03: the stream was stopped — settle with a
              // teardown rejection instead of the pre-fix
              // deliberate non-settlement (see sendSDPOffer).
              reject(
                new Error(
                  '[checkIceResponse] canceled: the stream was stopped',
                ),
              );
              return;
            }
            if (attempts >= 120) {
              reject(
                new Error(
                  '[checkIceResponse] timed out waiting for ICE candidates',
                ),
              );
              return;
            }
            // P3-14: timer id stored so stopStream can cancel.
            this._iceTimer = setTimeout(() => {
              this._iceTimer = null;
              // Continue check
              this.checkIceResponse(attempts + 1)
                .then(state => {
                  resolve(state);
                })
                .catch(error => {
                  reject(error);
                });
            }, 1000);
          } else {
            const exchangeIce = JSON.parse(iceResult.exchangeResponse);
            const computedCandidates: any[] = [];

            // Find Teredo Address and extract remote ip
            for (const candidate in exchangeIce) {
              const rawCandidate = exchangeIce[candidate]
                ? exchangeIce[candidate].candidate
                : null;
              if (typeof rawCandidate !== 'string') {
                // Entries without a candidate string can't be parsed;
                // they are still passed through below.
                computedCandidates.push(exchangeIce[candidate]);
                continue;
              }
              const candidateAddress = rawCandidate.split(' ');
              if (
                candidateAddress.length > 4 &&
                candidateAddress[4].substr(0, 4) === '2001'
              ) {
                let teredo;
                try {
                  const address = new Address6(candidateAddress[4]);
                  teredo = address.inspectTeredo();
                } catch (e) {
                  continue;
                }
                // The dereferences below sit outside the try: a
                // candidate that merely starts with 2001 is not
                // necessarily Teredo (2001:0000::/32), and inspect
                // can return nothing for those — skip the candidate
                // instead of throwing into the outer catch and
                // failing the whole ICE exchange.
                if (!teredo || !teredo.client4) {
                  continue;
                }

                computedCandidates.push({
                  candidate:
                    'a=candidate:10 1 UDP 1 ' +
                    teredo.client4 +
                    ' 9002 typ host ',
                  messageType: 'iceCandidate',
                  sdpMLineIndex: '0',
                  sdpMid: '0',
                });
                computedCandidates.push({
                  candidate:
                    'a=candidate:11 1 UDP 1 ' +
                    teredo.client4 +
                    ' ' +
                    teredo.udpPort +
                    ' typ host ',
                  messageType: 'iceCandidate',
                  sdpMLineIndex: '0',
                  sdpMid: '0',
                });
              }

              computedCandidates.push(exchangeIce[candidate]);
            }

            const pattern = new RegExp(
              /^(?:a=)?candidate:(?<foundation>\d+) (?<component>\d+) (?<protocol>\w+) (?<priority>\d+) (?<ip>[^\s]+) (?<port>\d+) (?<the_rest>.*)/,
            );

            const lst: any[] = [];
            for (let item of computedCandidates) {
              if (!item || typeof item.candidate !== 'string') {
                continue;
              }
              if (item.candidate === 'a=end-of-candidates') {
                continue;
              }

              const match = pattern.exec(item.candidate);
              if (!match) {
                // One malformed candidate must not reject the whole
                // exchange; skip it and keep the usable candidates.
                continue;
              }
              lst.push(match.groups);
            }

            // PerferIPV6
            const _settings = getSettings();
            if (_settings.ipv6) {
              lst.sort((a, b) => {
                const firstIsV6 = a.ip.includes(':');
                const secondIsV6 = b.ip.includes(':');

                // A comparator must return 0 for equal keys and be
                // antisymmetric; the previous version returned -1
                // for same-family pairs in both directions, leaving
                // their order implementation-defined.
                if (firstIsV6 === secondIsV6) {
                  return 0;
                }
                return firstIsV6 ? -1 : 1;
              });
            }

            const newCandidates: any[] = [];
            let foundation = 1;

            const newCandidate = (candidate: string) => {
              return {
                candidate: candidate,
                messageType: 'iceCandidate',
                sdpMLineIndex: '0',
                sdpMid: '0',
              };
            };

            lst.forEach(item => {
              item.foundation = foundation;
              item.priority = foundation === 1 ? 2130706431 : 1;

              newCandidates.push(
                newCandidate(
                  `a=candidate:${item.foundation} 1 UDP ${item.priority} ${item.ip} ${item.port} ${item.the_rest}`,
                ),
              );
              ++foundation;
            });

            newCandidates.push(newCandidate('a=end-of-candidates'));

            resolve(newCandidates);
          }
        })
        .catch(e => {
          log.info('[checkIceResponse] error:', (e && e.message) || e);
          reject(e);
        });
    });
  }

  sendICECandidates(iceCandidates: any): Promise<any> {
    if (this.hostRefused) {
      return Promise.reject(this._hostRefusalError());
    }
    log.info(
      '[sendICECandidates] iceCandidates:',
      JSON.stringify(iceCandidates),
    );
    return new Promise((resolve, reject) => {
      const postData = {
        messageType: 'iceCandidate',
        candidate: iceCandidates,
      };
      http
        .post(
          `${this.host}/v5/sessions/${this.type}/${this.sessionId}/ice`,
          JSON.stringify(postData),
          {
            headers: {
              'Content-Type': 'application/json',
              Authorization: 'Bearer ' + this.gsToken,
            },
          },
        )
        .then(() => {
          // Check ICE result
          this.checkIceResponse()
            .then(candidates => {
              resolve(candidates);
            })
            .catch(error => {
              reject(error);
            });
        })
        .catch(error => {
          reject(error);
        });
    });
  }

  sendMSALAuth(userToken: any): Promise<void> {
    if (this.hostRefused) {
      return Promise.reject(this._hostRefusalError());
    }
    return new Promise((resolve, reject) => {
      http
        .post(
          `${this.host}/v5/sessions/${this.type}/${this.sessionId}/connect`,
          {
            userToken,
          },
          {
            headers: {
              'Content-Type': 'application/json',
              Authorization: 'Bearer ' + this.gsToken,
            },
          },
        )
        .then(() => {
          resolve();
        })
        .catch(e => {
          reject(e);
        });
    });
  }

  sendKeepalive(): Promise<any> {
    if (this.hostRefused) {
      return Promise.reject(this._hostRefusalError());
    }
    return new Promise((resolve, reject) => {
      http
        .post(
          `${this.host}/v5/sessions/${this.type}/${this.sessionId}/keepalive`,
          {},
          {
            headers: {
              'Content-Type': 'application/json',
              Authorization: 'Bearer ' + this.gsToken,
            },
          },
        )
        .then(res => {
          resolve(res.data);
        })
        .catch(e => {
          // reject() takes a single argument; embed the cause in an Error
          // instead of dropping it.
          reject(
            new Error(
              '[sendKeepalive] error: ' + ((e && e.message) || String(e)),
            ),
          );
        });
    });
  }

  stopStream(): Promise<any> {
    return new Promise((resolve, reject) => {
      this.isStoped = true;
      // P3-14: cancel any pending waitState/checkIceResponse poll
      // so a stopped session fires no further state/ICE GET.
      if (this._waitStateTimer) {
        clearTimeout(this._waitStateTimer);
        this._waitStateTimer = null;
      }
      if (this._iceTimer) {
        clearTimeout(this._iceTimer);
        this._iceTimer = null;
      }
      // C-03: cancel the SDP answer poll too, and run every
      // registered teardown handler so promises still polling
      // (SDP, ICE) REJECT on stop instead of never settling.
      if (this._sdpInterval) {
        clearInterval(this._sdpInterval);
        this._sdpInterval = null;
      }
      if (this._stopHandlers.size > 0) {
        const handlers = Array.from(this._stopHandlers);
        this._stopHandlers.clear();
        handlers.forEach(handler => {
          try {
            handler();
          } catch (e) {}
        });
      }
      if (this.hostRefused || !this.sessionId) {
        resolve(undefined);
        return;
      }
      http
        .delete(`${this.host}/v5/sessions/${this.type}/${this.sessionId}`, {
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + this.gsToken,
          },
        })
        .then(res => {
          // Status only: the whole response object carries the
          // request config — including the live Authorization
          // header — and must not reach the console.
          log.info('Stream stop status:', res && res.status);
          resolve(res.data);
        })
        .catch(e => {
          reject(e);
        });
    });
  }

  getActiveSessions(): Promise<any> {
    if (this.hostRefused) {
      // A-07: this method's failure shape is resolve([]).
      return Promise.resolve([]);
    }
    return new Promise((resolve, _reject) => {
      http
        .get(`${this.host}/v5/sessions/${this.type}/active`, {
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + this.gsToken,
          },
        })
        .then(res => {
          resolve(res.data);
        })
        .catch(e => {
          log.info('getActiveSessions error: ', (e && e.message) || e);
          resolve([]);
        });
    });
  }

  getOfficialTitles(): Promise<any[]> {
    return new Promise(resolve => {
      // A-06: the jsDelivr copy of titles.json is unpinned and
      // unauthenticated, so it is treated as a REFRESH ONLY: the
      // remote file is the same titles.json the repo carries at
      // its root, just newer — a response that passes strict
      // shape validation (an object whose Products is a list of
      // product-id strings — see validatedTitleIds) supersedes
      // the bundled copy, and a failed or malformed refresh falls
      // back to the bundled copy (titles.json at the repo root,
      // shipped in the app bundle) instead of the pre-fix empty
      // list. A union merge was considered and rejected: it would
      // add a full hydration round for every bundled id the v2
      // list does not cover (measured: perfProfile B1's critical
      // depth 4 → 5), for ids the newer remote file has already
      // decided to drop.
      const bundled = validatedTitleIds(bundledTitles) || [];
      http
        .get('https://cdn.jsdelivr.net/gh/Geocld/XStreaming@main/titles.json', {
          // Axios timeouts are milliseconds: 30ms made this fetch fail
          // every time, silently disabling the official-titles merge.
          timeout: 30000,
        })
        .then(res => {
          const remote =
            res.status === 200 ? validatedTitleIds(res.data) : null;
          resolve(remote !== null ? remote : bundled);
        })
        .catch(() => {
          resolve(bundled);
        });
    });
  }

  // P5-19: the optional trailing `signal` (AbortSignal) lets the
  // caller (Cloud's effect AbortController) stop the remaining
  // chunk work on unmount/token change. It is checked between
  // batches; on abort the promise resolves quietly with whatever
  // was hydrated so far — Cloud's existing discard logic decides
  // whether that (stale) result is applied, exactly as it does for
  // a completed-but-superseded fetch.
  getGamePassProducts(
    titles: any,
    onProgress?: (titles: any[]) => void,
    signal?: AbortSignal,
  ): Promise<any> {
    return new Promise((resolve, reject) => {
      const productIdQueue: string[] = [];
      const v2TitleMap: Record<string, any> = {};
      if (!Array.isArray(titles)) {
        log.info('[getGamePassProducts] error titles is not a array');
        resolve([]);
        return;
      }
      titles.forEach(title => {
        if (title.details && title.details.productId) {
          productIdQueue.push(title.details.productId);
          v2TitleMap[title.details.productId] = title;
        }
      });

      // P3-12.5: official titles are only a merge supplement, so
      // hydration no longer WAITS for them. The official-titles
      // fetch starts now, in parallel, and hydration of the v2
      // titles begins immediately; the official ids are merged in
      // when they arrive (after the primary hydration — see the
      // merge step below), instead of gating the whole catalogue
      // behind a remote jsdelivr fetch with a 30 s timeout.
      const officialTitlesPromise = this.getOfficialTitles();

      // Hydrate in chunks of 200, fetched in parallel batches of 4,
      // reporting progress after each batch so the library screen can
      // fill in progressively. A chunk that fails is retried once; a
      // chunk that fails twice is skipped and hydration continues with
      // the rest instead of failing the whole library.
      const mergedById: Record<string, any> = {};
      const CHUNK_SIZE = 200;
      const BATCH_SIZE = 4;
      const fetchChunk = async (chunk: string[]) => {
        let lastError = null;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const res = await http.post(
              'https://catalog.gamepass.com/v3/products?market=US&language=en-US&hydration=RemoteLowJade0',
              {
                Products: chunk,
              },
              {
                headers: {
                  Accept: 'application/json',
                  'Content-Type': 'application/json',
                  'ms-cv': 0,
                  'calling-app-name': 'Xbox Cloud Gaming Web',
                  'calling-app-version': '24.17.63',
                },
              },
            );
            return res;
          } catch (e) {
            lastError = e;
          }
        }
        throw lastError;
      };
      const hydrateIds = async (
        ids: string[],
        reportProgress: boolean,
      ): Promise<boolean> => {
        const chunks = [];
        for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
          chunks.push(ids.slice(i, i + CHUNK_SIZE));
        }
        for (let b = 0; b < chunks.length; b += BATCH_SIZE) {
          // P5-19: stop quietly between batches once aborted.
          if (signal && signal.aborted) {
            return false;
          }
          const batch = chunks.slice(b, b + BATCH_SIZE);
          const results = await Promise.all(
            batch.map(chunk =>
              fetchChunk(chunk).catch(e => {
                log.info(
                  'getGamePassProducts chunk failed twice, skipping:',
                  (e && e.message) || e,
                );
                return null;
              }),
            ),
          );
          for (const res of results) {
            if (res && res.data && res.data.Products) {
              const products = res.data.Products;
              for (const key in products) {
                if (v2TitleMap[key]) {
                  mergedById[key] = {
                    productId: key,
                    ...products[key],
                    ...v2TitleMap[key],
                  };
                } else {
                  mergedById[key] = {
                    productId: key,
                    ...products[key],
                  };
                }
              }
            }
          }
          if (reportProgress && onProgress) {
            // P3-07: progressive batches are delivered UNSORTED —
            // the one and only sort happens at the end, instead of
            // a full sort (and the re-renders it caused) per batch.
            onProgress(Object.values(mergedById));
          }
        }
        return true;
      };

      (async () => {
        try {
          // Primary hydration first (the first-paint path): it does
          // not wait for the official titles at all.
          const completed = await hydrateIds(productIdQueue, true);
          if (completed && !(signal && signal.aborted)) {
            // Merge-on-arrival for the official supplement: the
            // fetch has been running in parallel since the top of
            // this method, so by now it has normally resolved; only
            // ids the v2 list did not already cover are hydrated.
            const officialTitles = await officialTitlesPromise;
            const safeOfficialTitles = Array.isArray(officialTitles)
              ? officialTitles
              : [];
            const extraIds = safeOfficialTitles.filter(
              id => !mergedById[id] && !v2TitleMap[id],
            );
            if (extraIds.length > 0) {
              await hydrateIds(extraIds, false);
            }
          }
        } catch (e: any) {
          log.info('getGamePassProducts error:', (e && e.message) || e);
          reject(e);
          return;
        }
        // P3-07: the single, final sort.
        const mergedTitles = Object.values(mergedById);
        mergedTitles.sort((a, b) =>
          (a.ProductTitle || '').localeCompare(b.ProductTitle || ''),
        );
        resolve(mergedTitles);
      })();
    });
  }

  // Get all games of XGPU
  // P5-19: optional trailing `signal` (AbortSignal) from the
  // caller's effect; it is passed through to axios so an aborted
  // fetch stops at the network layer, and an already-aborted
  // signal resolves [] — this method's existing failure shape,
  // which Cloud already treats as a load failure and discards /
  // retries through its normal paths.
  getTitles(signal?: AbortSignal): Promise<any> {
    return new Promise((resolve, _reject) => {
      if (this.hostRefused || (signal && signal.aborted)) {
        // A-07: resolve([]) is this method's existing failure
        // shape, which Cloud already treats as a load failure.
        resolve([]);
        return;
      }
      http
        .get(`${this.host}/v2/titles`, {
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + this.gsToken,
          },
          signal: signal || undefined,
        })
        .then(res => {
          resolve(res.data);
        })
        .catch(e => {
          log.info('getTitles error: ', (e && e.message) || e);
          resolve([]);
        });
    });
  }

  // Get recently add games of XGPU
  // P5-19: optional `signal` (AbortSignal), as in getTitles.
  getNewTitles(signal?: AbortSignal): Promise<any> {
    return new Promise((resolve, reject) => {
      http
        .get(
          'https://catalog.gamepass.com/sigls/v2?id=f13cf6b4-57e6-4459-89df-6aec18cf0538&market=US&language=en-US',
          {signal: signal || undefined},
        )
        .then(res => {
          resolve(res.data);
        })
        .catch(e => {
          // Reject, never resolve-empty: the Cloud screen's
          // per-section fallback can only tell "failed" from
          // "genuinely empty" if a failure rejects.
          reject(e);
        });
    });
  }

  // Get a curated catalog gallery list (same gallery system xbox.com/play
  // uses for Popular, Leaving soon, Mouse and keyboard, ...)
  // P5-19: optional trailing `signal` (AbortSignal), as in getTitles.
  getSiglTitles(siglId: string, signal?: AbortSignal): Promise<any> {
    return new Promise((resolve, reject) => {
      http
        .get(
          'https://catalog.gamepass.com/sigls/v2?id=' +
            siglId +
            '&market=US&language=en-US',
          {signal: signal || undefined},
        )
        .then(res => {
          resolve(res.data);
        })
        .catch(e => {
          // Reject, never resolve-empty: the Cloud screen's
          // per-section fallback can only tell "failed" from
          // "genuinely empty" if a failure rejects.
          reject(e);
        });
    });
  }

  // Get recently play games of user
  // P5-19: optional `signal` (AbortSignal), as in getTitles.
  getRecentTitles(signal?: AbortSignal): Promise<any> {
    if (this.hostRefused) {
      // A-07: reject, matching this method's failure contract.
      return Promise.reject(this._hostRefusalError());
    }
    return new Promise((resolve, reject) => {
      http
        .get(`${this.host}/v2/titles/mru?mr=25`, {
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + this.gsToken,
          },
          signal: signal || undefined,
        })
        .then(res => {
          // log.info('getRecentTitles res:', res.data);
          resolve(res.data);
        })
        .catch(e => {
          // Reject, never resolve-empty: the Cloud screen's
          // per-section fallback can only tell "failed" from
          // "genuinely empty" if a failure rejects.
          reject(e);
        });
    });
  }
}
