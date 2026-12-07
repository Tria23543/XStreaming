// v6.3.14: the two-phase emerald fetch in WebApi, with the Http
// layer mocked. Each queued entry is what one attempt's request
// returns (or throws); the queue is consumed in attempt order.
// Phase 1 (version sweep, body fixed to {ProductIds:[...]}):
//   A hdr:1.0 · B none · C qry:1.0 · D qry:1.1 · E hdr:1.1+qry:1.1
// An UnsupportedApiVersion error continues the sweep; the first
// attempt past the version gate ends it. Phase 2 (body sweep
// under the winning mechanism): F {productSkuIds} · G {} ·
// H [ids] · I {products:[{productId}]}. Max 9 requests total.
// Every call is also recorded in __httpCalls for shape assertions.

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

const FAKE_TOKEN: any = {
  data: {
    Token: 'FAKE-TOKEN-VALUE',
    DisplayClaims: {xui: [{uhs: 'uhs0', xid: '1', gtg: 'Tester'}]},
  },
};

const CAPTURED_ULTIMATE = {
  productId: 'CFQ7TTC0KHS0',
  skuId: '0004',
  status: 'Active',
  endDate: '2026-12-13',
};

// The response shape a working client of this endpoint reads:
// an `entitlements` dict keyed by productId.
const PSBOX_SHAPE = {
  entitlements: {
    CFQ7TTC0KHS0: {status: 'Active', endDate: '2026-12-13'},
  },
};

const ok = (value: any) => () => Promise.resolve(value);
const fail = (message: string) => () => Promise.reject(new Error(message));
// An axios-style rejection: status and the server's error body ride
// on error.response, exactly as the real Http/axios stack delivers.
const failHttp = (status: number, body: any) => () =>
  Promise.reject({
    message: 'Request failed with status code ' + status,
    response: {status, data: body},
  });
// Microsoft's verbatim v6.3.13 device error.
const unsupportedVersion = () =>
  failHttp(400, {
    error: {
      code: 'UnsupportedApiVersion',
      message:
        'The HTTP resource that matches the request URI ' +
        "'http://xbs-prod.southeastasia.cloudapp.azure.com/xboxcomfd/entitlements/bulk' " +
        'does not support the API version.',
    },
  });

describe('getSubscriptionPlanWithDiagnostics (v6.3.14 two-phase)', () => {
  beforeEach(() => {
    (global as any).__httpQueue = [];
    (global as any).__httpCalls = [];
  });

  it('attempt A sends header version 1.0, the ProductIds body and locale', async () => {
    (global as any).__httpQueue = [ok([CAPTURED_ULTIMATE])];
    const api = new WebApi(FAKE_TOKEN);
    await api.getSubscriptionPlanWithDiagnostics();
    const calls = (global as any).__httpCalls;
    expect(calls).toHaveLength(1);
    const [host, path, headers, body] = calls[0];
    expect(host).toBe('emerald.xboxservices.com');
    expect(path).toContain('/xboxcomfd/entitlements/bulk');
    expect(path).toContain('locale=en-US');
    expect(path).not.toContain('api-version');
    expect(headers['x-ms-api-version']).toBe('1.0');
    expect(headers['ms-cv']).toMatch(/^[A-Za-z0-9+/]{22}\.\d+$/);
    expect(body).toEqual({
      ProductIds: [
        'CFQ7TTC0KHS0',
        'CFQ7TTC0P85B',
        'CFQ7TTC0KGQ8',
        'CFQ7TTC0K6L8',
        'CFQ7TTC0K5DJ',
        'CFQ7TTC10QFD',
      ],
    });
  });

  it('accepts the observed working response shape on attempt A', async () => {
    (global as any).__httpQueue = [ok(PSBOX_SHAPE)];
    const api = new WebApi(FAKE_TOKEN);
    const outcome = await api.getSubscriptionPlanWithDiagnostics();
    expect(outcome.result.kind).toBe('active');
    expect(outcome.diagnostics).toHaveLength(1);
    expect(outcome.diagnostics[0].variant).toBe('A');
    expect(outcome.diagnostics[0].version).toBe('hdr:1.0');
    expect(outcome.diagnostics[0].outcome).toBe('parsed');
    expect(outcome.diagnostics[0].count).toBe(1);
  });

  it('sweeps past UnsupportedApiVersion replies until one parses', async () => {
    (global as any).__httpQueue = [
      unsupportedVersion(),
      unsupportedVersion(),
      ok([CAPTURED_ULTIMATE]),
    ];
    const api = new WebApi(FAKE_TOKEN);
    const outcome = await api.getSubscriptionPlanWithDiagnostics();
    expect(outcome.result.kind).toBe('active');
    expect(outcome.diagnostics.map(d => d.variant)).toEqual(['A', 'B', 'C']);
    expect(outcome.diagnostics.map(d => d.version)).toEqual([
      'hdr:1.0',
      'none',
      'qry:1.0',
    ]);
    expect(outcome.diagnostics[0].errorSnippet).toContain(
      'UnsupportedApiVersion',
    );
    // The full request URI survives the raised snippet cap.
    expect(outcome.diagnostics[0].errorSnippet).toContain(
      'xbs-prod.southeastasia.cloudapp.azure.com/xboxcomfd/entitlements/bulk',
    );
    const calls = (global as any).__httpCalls;
    expect(calls).toHaveLength(3);
    // B sent no version anywhere; C sent it only as a query param.
    expect(calls[1][2]['x-ms-api-version']).toBeUndefined();
    expect(calls[1][1]).not.toContain('api-version');
    expect(calls[2][2]['x-ms-api-version']).toBeUndefined();
    expect(calls[2][1]).toContain('api-version=1.0');
    // Every sweep attempt kept the fixed phase-1 body.
    calls.forEach((c: any[]) => {
      expect(c[3]).toHaveProperty('ProductIds');
    });
  });

  it('treats a resolved statuscode object with UnsupportedApiVersion the same', async () => {
    (global as any).__httpQueue = [
      ok({
        statuscode: 400,
        headers: {},
        body: {error: {code: 'UnsupportedApiVersion', message: 'no'}},
        message: 'Error fetching',
      }),
      ok([CAPTURED_ULTIMATE]),
    ];
    const api = new WebApi(FAKE_TOKEN);
    const outcome = await api.getSubscriptionPlanWithDiagnostics();
    expect(outcome.result.kind).toBe('active');
    expect(outcome.diagnostics.map(d => d.variant)).toEqual(['A', 'B']);
    expect(outcome.diagnostics[0].outcome).toBe('http-error');
    expect(outcome.diagnostics[1].version).toBe('none');
  });

  it('stops after phase 1 when every mechanism is UnsupportedApiVersion', async () => {
    (global as any).__httpQueue = [
      unsupportedVersion(),
      unsupportedVersion(),
      unsupportedVersion(),
      unsupportedVersion(),
      unsupportedVersion(),
    ];
    const api = new WebApi(FAKE_TOKEN);
    const outcome = await api.getSubscriptionPlanWithDiagnostics();
    expect(outcome.result.kind).toBe('unknown');
    expect(outcome.diagnostics).toHaveLength(5);
    expect(outcome.diagnostics.map(d => d.version)).toEqual([
      'hdr:1.0',
      'none',
      'qry:1.0',
      'qry:1.1',
      'hdr:1.1+qry:1.1',
    ]);
    // No phase 2: exactly the 5 sweep requests were made.
    expect((global as any).__httpCalls).toHaveLength(5);
  });

  it('a different error ends the sweep and phase 2 tries productSkuIds first', async () => {
    (global as any).__httpQueue = [
      failHttp(400, {
        error: {code: 'InvalidRequest', description: 'body rejected'},
      }),
      ok([]),
    ];
    const api = new WebApi(FAKE_TOKEN);
    const outcome = await api.getSubscriptionPlanWithDiagnostics();
    expect(outcome.result).toEqual({kind: 'none', lastPlanName: null});
    expect(outcome.diagnostics.map(d => d.variant)).toEqual(['A', 'F']);
    expect(outcome.diagnostics.map(d => d.version)).toEqual([
      'hdr:1.0',
      'hdr:1.0',
    ]);
    const calls = (global as any).__httpCalls;
    expect(calls[1][3].productSkuIds[0]).toEqual({
      productId: 'CFQ7TTC0KHS0',
      skuId: '0004',
    });
    expect(calls[1][3].productSkuIds).toHaveLength(6);
  });

  it('phase 2 walks the remaining bodies in order under the winner', async () => {
    (global as any).__httpQueue = [
      failHttp(400, {error: {code: 'InvalidRequest'}}),
      ok({weird: 'shape'}),
      ok('a string'),
      ok(PSBOX_SHAPE),
    ];
    const api = new WebApi(FAKE_TOKEN);
    const outcome = await api.getSubscriptionPlanWithDiagnostics();
    expect(outcome.result.kind).toBe('active');
    expect(outcome.diagnostics.map(d => d.variant)).toEqual([
      'A',
      'F',
      'G',
      'H',
    ]);
    const calls = (global as any).__httpCalls;
    expect(calls[1][3]).toHaveProperty('productSkuIds');
    expect(calls[2][3]).toEqual({});
    expect(Array.isArray(calls[3][3])).toBe(true);
    expect(calls[3][3]).toContain('CFQ7TTC0KHS0');
  });

  it('an unparseable phase-1 success also hands its mechanism to phase 2', async () => {
    (global as any).__httpQueue = [
      ok({weird: 'shape'}),
      ok([CAPTURED_ULTIMATE]),
    ];
    const api = new WebApi(FAKE_TOKEN);
    const outcome = await api.getSubscriptionPlanWithDiagnostics();
    expect(outcome.result.kind).toBe('active');
    expect(outcome.diagnostics.map(d => d.variant)).toEqual(['A', 'F']);
    expect(outcome.diagnostics[0].outcome).toBe('unparseable');
  });

  it('never exceeds nine requests in the worst case', async () => {
    (global as any).__httpQueue = [
      unsupportedVersion(),
      unsupportedVersion(),
      unsupportedVersion(),
      unsupportedVersion(),
      failHttp(400, {error: {code: 'InvalidRequest'}}),
      fail('boom'),
      ok({statuscode: 500, message: 'err'}),
      ok({nope: true}),
      fail('boom2'),
    ];
    const api = new WebApi(FAKE_TOKEN);
    const outcome = await api.getSubscriptionPlanWithDiagnostics();
    expect(outcome.result.kind).toBe('unknown');
    expect((global as any).__httpCalls).toHaveLength(9);
    expect(outcome.diagnostics.map(d => d.variant)).toEqual([
      'A',
      'B',
      'C',
      'D',
      'E',
      'F',
      'G',
      'H',
      'I',
    ]);
    // Phase 2 ran under E, the mechanism that got past the gate.
    expect(outcome.diagnostics[8].version).toBe('hdr:1.1+qry:1.1');
    const calls = (global as any).__httpCalls;
    expect(calls[8][3]).toEqual({
      products: expect.arrayContaining([{productId: 'CFQ7TTC0KHS0'}]),
    });
  });

  it('captures the server error-body snippet (whitelisted fields only)', async () => {
    (global as any).__httpQueue = [
      failHttp(400, {
        error: {
          code: 'InvalidRequest',
          description: 'locale is required',
          token: 'SECRET-VALUE',
        },
      }),
      ok([]),
    ];
    const api = new WebApi(FAKE_TOKEN);
    const outcome = await api.getSubscriptionPlanWithDiagnostics();
    expect(outcome.result).toEqual({kind: 'none', lastPlanName: null});
    const d0 = outcome.diagnostics[0];
    expect(d0.status).toBe(400);
    expect(d0.errorSnippet).toContain('InvalidRequest');
    expect(d0.errorSnippet).toContain('locale is required');
    const asText = JSON.stringify(outcome.diagnostics);
    expect(asText).not.toContain('SECRET-VALUE');
  });

  it('drops a whitelisted error value that carries an auth-looking string', async () => {
    (global as any).__httpQueue = [
      failHttp(400, {message: 'bad header XBL3.0 x=abc123'}),
      ok([]),
    ];
    const api = new WebApi(FAKE_TOKEN);
    const outcome = await api.getSubscriptionPlanWithDiagnostics();
    expect(outcome.diagnostics[0].errorSnippet).toBeNull();
    expect(JSON.stringify(outcome.diagnostics)).not.toContain('abc123');
  });

  it('diagnostics never contain the auth header or token values', async () => {
    (global as any).__httpQueue = [
      unsupportedVersion(),
      fail('Network Error'),
      ok({statuscode: 403, message: 'Error fetching'}),
      ok({entitlements: 'not-an-array'}),
      ok(42),
    ];
    const api = new WebApi(FAKE_TOKEN);
    const outcome = await api.getSubscriptionPlanWithDiagnostics();
    expect(outcome.result.kind).toBe('unknown');
    const asText = JSON.stringify(outcome.diagnostics);
    expect(asText).not.toContain('FAKE-TOKEN-VALUE');
    expect(asText).not.toContain('XBL3.0');
    expect(asText).not.toContain('Authorization');
    expect(asText).not.toContain('uhs0');
  });
});
