import axios from 'axios';

// Every request this module makes carries a hard timeout.
// Axios's default is 0 (never), and a connection that stalls
// without erroring would otherwise leave sign-in checks,
// session starts, state polls and catalog fetches unsettled
// forever. (A per-call timeout, where one exists, still wins.)
const http = axios.create({timeout: 15000});
import {getSettings} from '../store/settingStore';
import {debugFactory} from '../utils/debug';
import {Address6} from 'ip-address';
import type Authentication from '../Authentication';

const log = debugFactory('xCloud/index.js');

export default class XcloudApi {
  sessionId: string;
  host: string;
  gsToken: string;
  type: string; // home | cloud
  authentication: Authentication | undefined;
  isStoped: boolean;
  _waitStateTimer: ReturnType<typeof setTimeout> | null;
  _iceTimer: ReturnType<typeof setTimeout> | null;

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
  }

  startSession(consoleId: string, resolution?: number): Promise<any> {
    log.info('[startSession] consoleId:', consoleId);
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
              // P3-14: timer id stored so stopStream can cancel.
              this._waitStateTimer = setTimeout(() => {
                this._waitStateTimer = null;
                this.authentication!._xal.getMsalToken(
                  this.authentication!._tokenStore,
                )
                  .then(msalToken => {
                    this.sendMSALAuth(msalToken.data.lpt)
                      .then(() => {
                        this.waitState(attempts + 1)
                          .then(state => {
                            resolve(state);
                          })
                          .catch(error => {
                            reject(error);
                          });
                      })
                      .catch(error => {
                        reject(error);
                      });
                  })
                  .catch(error => {
                    reject(error);
                  });
              }, 1000);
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
    return new Promise((resolve, reject) => {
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
                const checkInterval = setInterval(() => {
                  if (this.isStoped) {
                    clearInterval(checkInterval);
                    return;
                  }
                  sdpPolls += 1;
                  if (sdpPolls > 120) {
                    // Mirror checkIceResponse's cap: a session that keeps
                    // answering without an exchangeResponse must surface
                    // an error instead of polling forever. (The isStoped
                    // branch above still leaves the promise unsettled on
                    // purpose after teardown.)
                    clearInterval(checkInterval);
                    reject(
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
                        resolve(res2.data);
                        clearInterval(checkInterval);
                      }
                    })
                    .catch(e => {
                      reject(e);
                      clearInterval(checkInterval);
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
    return new Promise((resolve, reject) => {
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
              // The stream was stopped: end the polling here. The promise
              // is deliberately left unsettled — the caller has already
              // torn the stream down, and settling either way would
              // surface as a spurious result/error after exit.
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
      if (!this.sessionId) {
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
      let officialTitles: any[] = [];
      http
        .get('https://cdn.jsdelivr.net/gh/Geocld/XStreaming@main/titles.json', {
          // Axios timeouts are milliseconds: 30ms made this fetch fail
          // every time, silently disabling the official-titles merge.
          timeout: 30000,
        })
        .then(res => {
          if (
            res.status === 200 &&
            res.data &&
            Array.isArray(res.data.Products)
          ) {
            officialTitles = res.data.Products;
          }
          resolve(officialTitles);
        })
        .catch(() => {
          resolve([]);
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
      if (signal && signal.aborted) {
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
