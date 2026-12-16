// v6.3.15: the emerald plan fetch with the marketplace-token
// mint, Http layer mocked. Each queued entry is what one emerald
// request returns (or throws); the queue is consumed in attempt
// order. Design (see REVIEW-V6315):
//   Mint OK   → A mp/{ProductIds} · B mp/{productSkuIds} ·
//               C mp/{} — all hdr x-ms-api-version 1.0,
//               ?locale=en-US, psbox's four-header set.
//   Mint fail → one MINT diagnostic, then fallback A web/
//               {ProductIds} (v6.3.14's attempt A exactly).
//   No provider → the same single web fallback, no MINT line.
// Every call is also recorded in __httpCalls for shape assertions,
// and the provider's call count in the test's own jest.fn.

jest.mock('../src/utils/http', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => {
    const next = (...args: any[]) => {
      const calls = ((global as any).__httpCalls =
        (global as any).__httpCalls || []);
      calls.push(args);
      const queue = (global as any).__httpQueue || [];
      const item = queue.shift();
      if (!item) {
        return Promise.reject(new Error('no queued response'));
      }
      return item();
    };
    return {get: next, post: next};
  }),
}));

jest.mock('../src/store/settingStore', () => ({
  getSettings: () => ({}),
}));

jest.mock('react-native-uuid', () => ({
  __esModule: true,
  default: {v4: () => '12345678-1234-1234-1234-1234567890ab'},
}));

import WebApi from '../src/web';
import {
  getOrFetchPlan,
  getCachedPlan,
  clearPlanCache,
  PLAN_CACHE_TTL_MS,
} from '../src/subscription/planCache';

const FAKE_TOKEN: any = {
  data: {
    Token: 'FAKE-TOKEN-VALUE',
    DisplayClaims: {xui: [{uhs: 'uhs0', xid: '1', gtg: 'Tester'}]},
  },
};

// The marketplace XSTS token for the SAME session (uhs matches
// the web token's), as Xal.getMarketplaceToken would return it.
const MP_TOKEN: any = {
  data: {
    Token: 'MP-TOKEN-SECRET',
    DisplayClaims: {xui: [{uhs: 'uhs0', xid: '1', gtg: 'Tester'}]},
  },
};

// A marketplace token minted against a DIFFERENT session.
const MP_TOKEN_OTHER_SESSION: any = {
  data: {
    Token: 'MP-OTHER-SECRET',
    DisplayClaims: {xui: [{uhs: 'uhs-other', xid: '2', gtg: 'Other'}]},
  },
};

const CAPTURED_ULTIMATE = {
  productId: 'CFQ7TTC0KHS0',
  skuId: '0004',
  status: 'Active',
  endDate: '2026-12-13',
};

// The response shape psbox reads from this endpoint: an
// `entitlements` dict keyed by productId.
const PSBOX_SHAPE = {
  entitlements: {
    CFQ7TTC0KHS0: {status: 'Active', endDate: '2026-12-13'},
  },
};

const PLAN_IDS = [
  'CFQ7TTC0KHS0',
  'CFQ7TTC0P85B',
  'CFQ7TTC0KGQ8',
  'CFQ7TTC0K6L8',
  'CFQ7TTC0K5DJ',
  'CFQ7TTC10QFD',
];

const ok = (value: any) => () => Promise.resolve(value);
// An axios-style rejection: status and the server's error body ride
// on error.response, exactly as the real Http/axios stack delivers.
const failHttp = (status: number, body: any) => () =>
  Promise.reject({
    message: 'Request failed with status code ' + status,
    response: {status, data: body},
  });
// The v6.3.14 device rejection: 401 with no error body.
const unauthorized = () => failHttp(401, {});

const mpProvider = () => jest.fn(() => Promise.resolve(MP_TOKEN));

// Fixed clock (same as plan.test.ts): the captured entitlement
// ends 2026-12-13, so on the real clock these fixtures read as
// expired once that date passes. Pin "now" before it.
beforeAll(() => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date(Date.UTC(2026, 11, 7, 12, 0, 0)));
});
afterAll(() => {
  jest.useRealTimers();
});

describe('getSubscriptionPlanWithDiagnostics (v6.3.15 marketplace token)', () => {
  beforeEach(() => {
    (global as any).__httpQueue = [];
    (global as any).__httpCalls = [];
  });

  it('attempt A is the psbox recipe with the mp token and parses the dict shape', async () => {
    (global as any).__httpQueue = [ok(PSBOX_SHAPE)];
    const provider = mpProvider();
    const api = new WebApi(FAKE_TOKEN, provider);
    const outcome = await api.getSubscriptionPlanWithDiagnostics();
    expect(outcome.result.kind).toBe('active');
    expect(provider).toHaveBeenCalledTimes(1);
    const calls = (global as any).__httpCalls;
    expect(calls).toHaveLength(1);
    const [host, path, headers, body] = calls[0];
    expect(host).toBe('emerald.xboxservices.com');
    expect(path).toBe('/xboxcomfd/entitlements/bulk?locale=en-US');
    expect(headers.Authorization).toBe('XBL3.0 x=uhs0;MP-TOKEN-SECRET');
    expect(headers['x-ms-api-version']).toBe('1.0');
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers['ms-cv']).toMatch(/^[A-Za-z0-9+/]{22}\.\d+$/);
    // psbox's header set carries nothing else (no Accept-Language).
    expect(Object.keys(headers).sort()).toEqual([
      'Authorization',
      'Content-Type',
      'ms-cv',
      'x-ms-api-version',
    ]);
    expect(body).toEqual({ProductIds: PLAN_IDS});
    expect(outcome.diagnostics).toHaveLength(1);
    expect(outcome.diagnostics[0].variant).toBe('A');
    expect(outcome.diagnostics[0].token).toBe('mp');
    expect(outcome.diagnostics[0].version).toBe('hdr:1.0');
    expect(outcome.diagnostics[0].outcome).toBe('parsed');
    expect(outcome.diagnostics[0].count).toBe(1);
    // v6.3.16: the entitlements detail rides the diagnostic —
    // wrapper key, dict shape, the entry key (a public productId)
    // and the first entry's field NAMES, never its values.
    const detail = outcome.diagnostics[0].entDetail;
    expect(detail).not.toBeNull();
    expect(detail && detail.wrapperKey).toBe('entitlements');
    expect(detail && detail.valueType).toBe('dict');
    expect(detail && detail.count).toBe(1);
    expect(detail && detail.entryKeys).toEqual(['CFQ7TTC0KHS0']);
    expect(detail && detail.firstEntryFields).toEqual(['status', 'endDate']);
    expect(JSON.stringify(outcome.diagnostics)).not.toContain('2026-12-13');
  });

  it('mp attempts advance on 4xx: ProductIds → productSkuIds until one parses', async () => {
    // v6.3.17 (P5-10): a 4xx other than 429 is a request refusal —
    // the next body variant may be accepted, so the loop advances.
    // (Before v6.3.17 this walk continued into C and let the {}
    // control decide; C is diagnostics-only now, so the parse
    // lands on B here and the C case has its own test below.)
    (global as any).__httpQueue = [unauthorized(), ok(PSBOX_SHAPE)];
    const provider = mpProvider();
    const api = new WebApi(FAKE_TOKEN, provider);
    const outcome = await api.getSubscriptionPlanWithDiagnostics();
    expect(outcome.result.kind).toBe('active');
    // The mint is asked once, however many attempts follow.
    expect(provider).toHaveBeenCalledTimes(1);
    expect(outcome.diagnostics.map(d => d.variant)).toEqual(['A', 'B']);
    expect(outcome.diagnostics.map(d => d.token)).toEqual(['mp', 'mp']);
    const calls = (global as any).__httpCalls;
    expect(calls).toHaveLength(2);
    expect(calls[0][3]).toEqual({ProductIds: PLAN_IDS});
    expect(calls[1][3].productSkuIds[0]).toEqual({
      productId: 'CFQ7TTC0KHS0',
      skuId: '0004',
    });
    expect(calls[1][3].productSkuIds).toHaveLength(6);
    calls.forEach((c: any[]) => {
      expect(c[2].Authorization).toBe('XBL3.0 x=uhs0;MP-TOKEN-SECRET');
    });
  });

  it('401 on every mp attempt resolves unknown with tok:mp labels (the v6.3.14 web-token result, one token over)', async () => {
    (global as any).__httpQueue = [
      unauthorized(),
      unauthorized(),
      unauthorized(),
    ];
    const api = new WebApi(FAKE_TOKEN, mpProvider());
    const outcome = await api.getSubscriptionPlanWithDiagnostics();
    expect(outcome.result.kind).toBe('unknown');
    expect(outcome.diagnostics).toHaveLength(3);
    outcome.diagnostics.forEach(d => {
      expect(d.token).toBe('mp');
      expect(d.status).toBe(401);
    });
    expect((global as any).__httpCalls).toHaveLength(3);
  });

  it('a dict whose only plan is expired reads as no plan, with the last plan named', async () => {
    // The realistic lapsed-account shape: the plan is present in
    // the dict but no longer Active.
    (global as any).__httpQueue = [
      ok({
        entitlements: {
          CFQ7TTC0KHS0: {status: 'Expired', endDate: '2026-12-07'},
        },
      }),
    ];
    const api = new WebApi(FAKE_TOKEN, mpProvider());
    const outcome = await api.getSubscriptionPlanWithDiagnostics();
    expect(outcome.result).toEqual({
      kind: 'none',
      lastPlanName: 'Game Pass Ultimate',
    });
    expect(outcome.diagnostics[0].token).toBe('mp');
  });

  it('the REAL v6.3.15 device response (empty entitlements dict + recurrences) reads as no plan on attempt A', async () => {
    // Ground truth from Glenda's phone, 2026-12-08 02:10:
    // attempt A answered HTTP 200 with keys [entitlements,
    // recurrences] and v6.3.15 called it 'unparseable' — the
    // strict dict guard rejected the (empty) dict. v6.3.16: a
    // named wrapper's empty dict is Microsoft stating there are
    // no entitlements.
    (global as any).__httpQueue = [ok({entitlements: {}, recurrences: []})];
    const api = new WebApi(FAKE_TOKEN, mpProvider());
    const outcome = await api.getSubscriptionPlanWithDiagnostics();
    expect(outcome.result).toEqual({kind: 'none', lastPlanName: null});
    expect((global as any).__httpCalls).toHaveLength(1);
    expect(outcome.diagnostics).toHaveLength(1);
    expect(outcome.diagnostics[0].outcome).toBe('parsed');
    const detail = outcome.diagnostics[0].entDetail;
    expect(detail && detail.wrapperKey).toBe('entitlements');
    expect(detail && detail.valueType).toBe('dict');
    expect(detail && detail.count).toBe(0);
    expect(detail && detail.entryKeys).toEqual([]);
  });

  it('the real response family with an expired Ultimate entry names the last plan and leaks no values', async () => {
    (global as any).__httpQueue = [
      ok({
        entitlements: {
          CFQ7TTC0KHS0: {status: 'Expired', endDate: '2026-12-13'},
        },
        recurrences: [{nextRenewalDate: '2026-12-13'}],
      }),
    ];
    const api = new WebApi(FAKE_TOKEN, mpProvider());
    const outcome = await api.getSubscriptionPlanWithDiagnostics();
    expect(outcome.result).toEqual({
      kind: 'none',
      lastPlanName: 'Game Pass Ultimate',
    });
    const detail = outcome.diagnostics[0].entDetail;
    expect(detail && detail.entryKeys).toEqual(['CFQ7TTC0KHS0']);
    expect(detail && detail.firstEntryFields).toEqual(['status', 'endDate']);
    const asText = JSON.stringify(outcome.diagnostics);
    expect(asText).not.toContain('Expired');
    expect(asText).not.toContain('2026-12-13');
    expect(asText).not.toContain('MP-TOKEN-SECRET');
  });

  it('mint failure records a MINT line and falls back to the v6.3.14 web attempt', async () => {
    (global as any).__httpQueue = [ok([CAPTURED_ULTIMATE])];
    const provider = jest.fn(() =>
      Promise.reject(new Error('Sisu token missing')),
    );
    const api = new WebApi(FAKE_TOKEN, provider);
    const outcome = await api.getSubscriptionPlanWithDiagnostics();
    expect(outcome.result.kind).toBe('active');
    expect(outcome.diagnostics.map(d => d.variant)).toEqual(['MINT', 'A']);
    const mint = outcome.diagnostics[0];
    expect(mint.token).toBeNull();
    expect(mint.message).toContain('sisu-token');
    expect(mint.message).toContain('Sisu token missing');
    const fallback = outcome.diagnostics[1];
    expect(fallback.token).toBe('web');
    expect(fallback.version).toBe('hdr:1.0');
    const calls = (global as any).__httpCalls;
    expect(calls).toHaveLength(1);
    expect(calls[0][2].Authorization).toBe('XBL3.0 x=uhs0;FAKE-TOKEN-VALUE');
    expect(calls[0][3]).toEqual({ProductIds: PLAN_IDS});
  });

  it('an HTTP mint failure carries its status and the xsts-authorize stage', async () => {
    (global as any).__httpQueue = [unauthorized()];
    const provider = jest.fn(() =>
      Promise.reject({
        message: 'Request failed with status code 401',
        response: {status: 401},
      }),
    );
    const api = new WebApi(FAKE_TOKEN, provider);
    const outcome = await api.getSubscriptionPlanWithDiagnostics();
    expect(outcome.result.kind).toBe('unknown');
    expect(outcome.diagnostics.map(d => d.variant)).toEqual(['MINT', 'A']);
    expect(outcome.diagnostics[0].status).toBe(401);
    expect(outcome.diagnostics[0].message).toContain('xsts-authorize');
    expect(outcome.diagnostics[1].token).toBe('web');
    expect(outcome.diagnostics[1].status).toBe(401);
  });

  it('a marketplace token from a different session is refused and never sent', async () => {
    (global as any).__httpQueue = [ok(PSBOX_SHAPE)];
    const provider = jest.fn(() => Promise.resolve(MP_TOKEN_OTHER_SESSION));
    const api = new WebApi(FAKE_TOKEN, provider);
    const outcome = await api.getSubscriptionPlanWithDiagnostics();
    // The web fallback still answers the check.
    expect(outcome.result.kind).toBe('active');
    expect(outcome.diagnostics[0].variant).toBe('MINT');
    expect(outcome.diagnostics[0].message).toContain('session-check');
    const calls = (global as any).__httpCalls;
    expect(calls).toHaveLength(1);
    calls.forEach((c: any[]) => {
      expect(c[2].Authorization).toContain('FAKE-TOKEN-VALUE');
      expect(c[2].Authorization).not.toContain('MP-OTHER-SECRET');
    });
  });

  it('mint error text carrying auth-looking strings is withheld whole', async () => {
    (global as any).__httpQueue = [ok([])];
    const provider = jest.fn(() =>
      Promise.reject(new Error('bad header XBL3.0 x=leakvalue')),
    );
    const api = new WebApi(FAKE_TOKEN, provider);
    const outcome = await api.getSubscriptionPlanWithDiagnostics();
    expect(outcome.diagnostics[0].message).toContain('error details withheld');
    const asText = JSON.stringify(outcome.diagnostics);
    expect(asText).not.toContain('leakvalue');
    expect(asText).not.toContain('XBL3.0');
  });

  it('with no provider the fetch is the single web attempt, no MINT line', async () => {
    (global as any).__httpQueue = [unauthorized()];
    const api = new WebApi(FAKE_TOKEN);
    const outcome = await api.getSubscriptionPlanWithDiagnostics();
    expect(outcome.result.kind).toBe('unknown');
    expect(outcome.diagnostics).toHaveLength(1);
    expect(outcome.diagnostics[0].variant).toBe('A');
    expect(outcome.diagnostics[0].token).toBe('web');
    expect((global as any).__httpCalls).toHaveLength(1);
  });

  it('a claims-less web token still resolves unknown when the mint fails', async () => {
    // getAuthHeader() throws for a token without DisplayClaims:
    // the fetch must resolve 'unknown' (MINT line only, no emerald
    // request), never reject.
    const claimless: any = {data: {Token: 'FAKE-TOKEN-VALUE'}};
    const provider = jest.fn(() =>
      Promise.reject(new Error('Sisu token missing')),
    );
    const api = new WebApi(claimless, provider);
    const outcome = await api.getSubscriptionPlanWithDiagnostics();
    expect(outcome.result.kind).toBe('unknown');
    expect(outcome.diagnostics.map(d => d.variant)).toEqual(['MINT']);
    expect((global as any).__httpCalls).toHaveLength(0);
  });

  it('diagnostics never contain token values, auth headers or uhs', async () => {
    (global as any).__httpQueue = [
      failHttp(400, {
        error: {
          code: 'InvalidRequest',
          message: 'bad header XBL3.0 x=abc123',
          token: 'SECRET-VALUE',
        },
      }),
      unauthorized(),
      unauthorized(),
    ];
    const api = new WebApi(FAKE_TOKEN, mpProvider());
    const outcome = await api.getSubscriptionPlanWithDiagnostics();
    expect(outcome.result.kind).toBe('unknown');
    const asText = JSON.stringify(outcome.diagnostics);
    expect(asText).not.toContain('MP-TOKEN-SECRET');
    expect(asText).not.toContain('FAKE-TOKEN-VALUE');
    expect(asText).not.toContain('SECRET-VALUE');
    expect(asText).not.toContain('abc123');
    expect(asText).not.toContain('XBL3.0');
    expect(asText).not.toContain('Authorization');
    expect(asText).not.toContain('uhs0');
  });
});

// v6.3.17 (audit P5-10 + P1-05): the attempt loop is not a retry
// loop, and HTTP failures arrive as RESOLVED statuscode objects
// under Http's one contract — named 'http-error', never
// 'network-error'.
const okStatuscode = (status: number, body: any) => () =>
  Promise.resolve({
    statuscode: status,
    headers: {},
    body,
    message: 'Error fetching emerald.xboxservices.com',
  });
// A transport failure: a rejection with NO response on it.
const networkFail = () => () => Promise.reject(new Error('Network Error'));
const unparseable = () => ok({something: 'else'});

describe('getSubscriptionPlanWithDiagnostics (v6.3.17 attempt rules)', () => {
  beforeEach(() => {
    (global as any).__httpQueue = [];
    (global as any).__httpCalls = [];
  });

  it('a 500 on attempt A stops the loop — no B/C requests', async () => {
    (global as any).__httpQueue = [
      failHttp(500, {error: {code: 'InternalError'}}),
      ok(PSBOX_SHAPE),
      ok(PSBOX_SHAPE),
    ];
    const api = new WebApi(FAKE_TOKEN, mpProvider());
    const outcome = await api.getSubscriptionPlanWithDiagnostics();
    expect(outcome.result.kind).toBe('unknown');
    expect((global as any).__httpCalls).toHaveLength(1);
    expect(outcome.diagnostics).toHaveLength(1);
    expect(outcome.diagnostics[0].outcome).toBe('http-error');
    expect(outcome.diagnostics[0].status).toBe(500);
  });

  it('a 429 stops the loop', async () => {
    (global as any).__httpQueue = [
      failHttp(429, {error: {code: 'TooManyRequests'}}),
      ok(PSBOX_SHAPE),
    ];
    const api = new WebApi(FAKE_TOKEN, mpProvider());
    const outcome = await api.getSubscriptionPlanWithDiagnostics();
    expect(outcome.result.kind).toBe('unknown');
    expect((global as any).__httpCalls).toHaveLength(1);
    expect(outcome.diagnostics[0].outcome).toBe('http-error');
    expect(outcome.diagnostics[0].status).toBe(429);
  });

  it('a network error (no response) stops the loop as network-error', async () => {
    (global as any).__httpQueue = [networkFail(), ok(PSBOX_SHAPE)];
    const api = new WebApi(FAKE_TOKEN, mpProvider());
    const outcome = await api.getSubscriptionPlanWithDiagnostics();
    expect(outcome.result.kind).toBe('unknown');
    expect((global as any).__httpCalls).toHaveLength(1);
    expect(outcome.diagnostics[0].outcome).toBe('network-error');
    expect(outcome.diagnostics[0].status).toBeNull();
  });

  it('a RESOLVED statuscode object is an http-error and stops on 5xx', async () => {
    (global as any).__httpQueue = [
      okStatuscode(503, {error: {code: 'ServiceUnavailable'}}),
      ok(PSBOX_SHAPE),
    ];
    const api = new WebApi(FAKE_TOKEN, mpProvider());
    const outcome = await api.getSubscriptionPlanWithDiagnostics();
    expect(outcome.result.kind).toBe('unknown');
    expect((global as any).__httpCalls).toHaveLength(1);
    expect(outcome.diagnostics[0].outcome).toBe('http-error');
    expect(outcome.diagnostics[0].status).toBe(503);
  });

  it('a RESOLVED statuscode 400 advances to the next variant', async () => {
    (global as any).__httpQueue = [
      okStatuscode(400, {error: {code: 'InvalidRequest'}}),
      ok(PSBOX_SHAPE),
    ];
    const api = new WebApi(FAKE_TOKEN, mpProvider());
    const outcome = await api.getSubscriptionPlanWithDiagnostics();
    expect(outcome.result.kind).toBe('active');
    expect((global as any).__httpCalls).toHaveLength(2);
    expect(outcome.diagnostics[0].outcome).toBe('http-error');
    expect(outcome.diagnostics[0].status).toBe(400);
    expect(outcome.diagnostics[1].outcome).toBe('parsed');
  });

  it('variant C parsing never decides the result — parsed-diagnostic, final unknown', async () => {
    (global as any).__httpQueue = [
      unparseable(),
      unparseable(),
      ok(PSBOX_SHAPE),
    ];
    const api = new WebApi(FAKE_TOKEN, mpProvider());
    const outcome = await api.getSubscriptionPlanWithDiagnostics();
    // The {} control DID parse — but a control request must not
    // manufacture a plan result, so the fetch stays 'unknown'.
    expect(outcome.result.kind).toBe('unknown');
    expect((global as any).__httpCalls).toHaveLength(3);
    expect((global as any).__httpCalls[2][3]).toEqual({});
    expect(outcome.diagnostics.map(d => d.variant)).toEqual(['A', 'B', 'C']);
    expect(outcome.diagnostics.map(d => d.outcome)).toEqual([
      'unparseable',
      'unparseable',
      'parsed-diagnostic',
    ]);
  });
});

describe('planCache (P1-02 + P3-12.3 shared single-owner cache)', () => {
  const OUTCOME: any = {
    result: {kind: 'none', lastPlanName: null},
    diagnostics: [],
  };
  const OUTCOME2: any = {result: {kind: 'unknown'}, diagnostics: []};

  beforeEach(() => {
    clearPlanCache();
  });

  it('runs the fetcher once for two concurrent calls with the same uhs', async () => {
    const fetcher = jest.fn(() => Promise.resolve(OUTCOME));
    const [a, b] = await Promise.all([
      getOrFetchPlan('uhs-a', fetcher),
      getOrFetchPlan('uhs-a', fetcher),
    ]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(a).toBe(OUTCOME);
    expect(b).toBe(OUTCOME);
  });

  it('serves later calls from the cache within the TTL', async () => {
    const fetcher = jest.fn(() => Promise.resolve(OUTCOME));
    await getOrFetchPlan('uhs-a', fetcher);
    const again = await getOrFetchPlan('uhs-a', fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(again).toBe(OUTCOME);
    expect(getCachedPlan('uhs-a')).toBe(OUTCOME);
  });

  it('refetches once the TTL has expired', async () => {
    const t0 = 1700000000000;
    const fetcher = jest.fn(() => Promise.resolve(OUTCOME));
    await getOrFetchPlan('uhs-a', fetcher, {now: t0});
    expect(getCachedPlan('uhs-a', t0 + PLAN_CACHE_TTL_MS - 1)).toBe(OUTCOME);
    expect(getCachedPlan('uhs-a', t0 + PLAN_CACHE_TTL_MS + 1)).toBeNull();
    await getOrFetchPlan('uhs-a', fetcher, {now: t0 + PLAN_CACHE_TTL_MS + 1});
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('refetches for a different uhs', async () => {
    const fetcher = jest.fn(() => Promise.resolve(OUTCOME));
    await getOrFetchPlan('uhs-a', fetcher);
    await getOrFetchPlan('uhs-b', fetcher);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(getCachedPlan('uhs-a')).toBeNull();
    expect(getCachedPlan('uhs-b')).toBe(OUTCOME);
  });

  it('a forced call bypasses the cache and refreshes it', async () => {
    let calls = 0;
    const fetcher = jest.fn(() =>
      Promise.resolve(calls++ === 0 ? OUTCOME : OUTCOME2),
    );
    await getOrFetchPlan('uhs-a', fetcher);
    const forced = await getOrFetchPlan('uhs-a', fetcher, {force: true});
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(forced).toBe(OUTCOME2);
    expect(getCachedPlan('uhs-a')).toBe(OUTCOME2);
  });
});
