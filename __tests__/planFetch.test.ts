// v6.3.12: the multi-variant emerald fetch in WebApi, with the Http
// layer mocked. Each queued entry is what one attempt's request
// returns (or throws). The queue is consumed in attempt order
// A (POST emerald, {}), B (POST emerald, productIds),
// C (GET UWA), D (POST UWA, productIds).

jest.mock('../src/utils/http', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => {
    const next = () => {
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

const ok = (value: any) => () => Promise.resolve(value);
const fail = (message: string) => () => Promise.reject(new Error(message));

describe('getSubscriptionPlanWithDiagnostics', () => {
  beforeEach(() => {
    (global as any).__httpQueue = [];
  });

  it('accepts variant A when it parses (single attempt)', async () => {
    (global as any).__httpQueue = [ok([CAPTURED_ULTIMATE])];
    const api = new WebApi(FAKE_TOKEN);
    const outcome = await api.getSubscriptionPlanWithDiagnostics();
    expect(outcome.result.kind).toBe('active');
    expect(outcome.diagnostics).toHaveLength(1);
    expect(outcome.diagnostics[0].variant).toBe('A');
    expect(outcome.diagnostics[0].outcome).toBe('parsed');
    expect(outcome.diagnostics[0].count).toBe(1);
  });

  it('falls through network-error and http-error to a parsed empty list (none)', async () => {
    (global as any).__httpQueue = [
      fail('Network Error'),
      ok({statuscode: 401, headers: {}, body: {}, message: 'Error fetching'}),
      ok([]),
    ];
    const api = new WebApi(FAKE_TOKEN);
    const outcome = await api.getSubscriptionPlanWithDiagnostics();
    expect(outcome.result).toEqual({kind: 'none', lastPlanName: null});
    expect(outcome.diagnostics.map(d => d.variant)).toEqual(['A', 'B', 'C']);
    expect(outcome.diagnostics.map(d => d.outcome)).toEqual([
      'network-error',
      'http-error',
      'parsed',
    ]);
    expect(outcome.diagnostics[1].status).toBe(401);
  });

  it('accepts a dict-shaped response on the last variant', async () => {
    (global as any).__httpQueue = [
      ok({weird: 'shape'}),
      ok('a string'),
      fail('timeout'),
      ok({CFQ7TTC0KHS0: {status: 'Active', endDate: '2026-12-13'}}),
    ];
    const api = new WebApi(FAKE_TOKEN);
    const outcome = await api.getSubscriptionPlanWithDiagnostics();
    expect(outcome.result.kind).toBe('active');
    expect(outcome.diagnostics.map(d => d.outcome)).toEqual([
      'unparseable',
      'unparseable',
      'network-error',
      'parsed',
    ]);
  });

  it('returns unknown with 4 diagnostics when nothing parses', async () => {
    (global as any).__httpQueue = [
      fail('boom'),
      ok({statuscode: 500, message: 'err'}),
      ok({nope: true}),
      ok(null),
    ];
    const api = new WebApi(FAKE_TOKEN);
    const outcome = await api.getSubscriptionPlanWithDiagnostics();
    expect(outcome.result.kind).toBe('unknown');
    expect(outcome.diagnostics).toHaveLength(4);
  });

  it('diagnostics never contain the auth header or token values', async () => {
    (global as any).__httpQueue = [
      fail('Network Error'),
      ok({statuscode: 403, message: 'Error fetching'}),
      ok({entitlements: 'not-an-array'}),
      ok(42),
    ];
    const api = new WebApi(FAKE_TOKEN);
    const outcome = await api.getSubscriptionPlanWithDiagnostics();
    const asText = JSON.stringify(outcome.diagnostics);
    expect(asText).not.toContain('FAKE-TOKEN-VALUE');
    expect(asText).not.toContain('XBL3.0');
    expect(asText).not.toContain('Authorization');
    expect(asText).not.toContain('uhs0');
  });
});
