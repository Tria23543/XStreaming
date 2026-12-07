import {
  parseSubscriptionPlan,
  extractEntitlements,
  describeResponseShape,
  describeErrorBody,
  extractErrorCode,
  PLAN_PRODUCTS,
} from '../src/subscription/plan';

// Fixed clock: 7 Dec 2026, 12:00 UTC.
const NOW = new Date(Date.UTC(2026, 11, 7, 12, 0, 0));

// The entitlement captured from the real account in Nov 2026:
// productId CFQ7TTC0KHS0, skuId 0004, owned, Active, endDate
// 2026-12-13. Surrounding shape is not fully known, so the captured
// fields are exercised as a bare array, a wrapper object, and a
// single bare object.
const CAPTURED_ULTIMATE = {
  productId: 'CFQ7TTC0KHS0',
  skuId: '0004',
  status: 'Active',
  endDate: '2026-12-13',
};

describe('parseSubscriptionPlan', () => {
  it('parses the captured Ultimate sample (bare array) as active', () => {
    const res = parseSubscriptionPlan([CAPTURED_ULTIMATE], NOW);
    expect(res.kind).toBe('active');
    if (res.kind === 'active') {
      expect(res.planName).toBe('Game Pass Ultimate');
      expect(res.productId).toBe('CFQ7TTC0KHS0');
      expect(res.endLabel).toBe('13 Dec 2026');
      // End is UTC midnight 13 Dec; from 7 Dec 12:00 UTC that is
      // 5.5 days, ceil -> 6.
      expect(res.daysLeft).toBe(6);
    }
  });

  it('parses the captured sample inside a wrapper object', () => {
    const res = parseSubscriptionPlan({entitlements: [CAPTURED_ULTIMATE]}, NOW);
    expect(res.kind).toBe('active');
    if (res.kind === 'active') {
      expect(res.planName).toBe('Game Pass Ultimate');
      expect(res.daysLeft).toBe(6);
    }
  });

  it('parses the captured sample as a single bare object', () => {
    const res = parseSubscriptionPlan(CAPTURED_ULTIMATE, NOW);
    expect(res.kind).toBe('active');
  });

  it('tolerates casing variants', () => {
    const res = parseSubscriptionPlan(
      [
        {
          ProductId: 'CFQ7TTC0KHS0',
          Status: 'active',
          EndDate: '2026-12-13T00:00:00Z',
        },
      ],
      NOW,
    );
    expect(res.kind).toBe('active');
    if (res.kind === 'active') {
      expect(res.endLabel).toBe('13 Dec 2026');
    }
  });

  it('reports an expired Ultimate as no-plan with last plan', () => {
    const res = parseSubscriptionPlan(
      [
        {
          productId: 'CFQ7TTC0KHS0',
          skuId: '0004',
          status: 'Expired',
          endDate: '2026-11-13',
        },
      ],
      NOW,
    );
    expect(res).toEqual({kind: 'none', lastPlanName: 'Game Pass Ultimate'});
  });

  it('treats a non-active status as no-plan even with a future end', () => {
    const res = parseSubscriptionPlan(
      [{productId: 'CFQ7TTC0KHS0', status: 'Cancelled', endDate: '2027-01-01'}],
      NOW,
    );
    expect(res.kind).toBe('none');
  });

  it('treats a stale Active with a clearly past end as expired', () => {
    const res = parseSubscriptionPlan(
      [{productId: 'CFQ7TTC0KHS0', status: 'Active', endDate: '2026-11-13'}],
      NOW,
    );
    expect(res).toEqual({kind: 'none', lastPlanName: 'Game Pass Ultimate'});
  });

  it('keeps an Active plan active on its end date itself', () => {
    const res = parseSubscriptionPlan(
      [CAPTURED_ULTIMATE],
      new Date(Date.UTC(2026, 11, 13, 12, 0, 0)),
    );
    expect(res.kind).toBe('active');
  });

  it('reports an empty list as no-plan with no last plan', () => {
    expect(parseSubscriptionPlan([], NOW)).toEqual({
      kind: 'none',
      lastPlanName: null,
    });
    expect(parseSubscriptionPlan({entitlements: []}, NOW)).toEqual({
      kind: 'none',
      lastPlanName: null,
    });
  });

  it('ignores non-plan entitlements for the no-plan result', () => {
    const res = parseSubscriptionPlan(
      [{productId: '9NBLGGH4R6GJ', status: 'Active', endDate: '2030-01-01'}],
      NOW,
    );
    expect(res).toEqual({kind: 'none', lastPlanName: null});
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['a string', 'not json'],
    ['a number', 42],
    ['an empty object', {}],
    ['an HTTP error shape', {statuscode: 500, message: 'Error fetching'}],
    ['an unrecognised wrapper', {something: 'else'}],
  ])('reports %s as unknown, never as no-plan', (_label, input) => {
    expect(parseSubscriptionPlan(input as any, NOW).kind).toBe('unknown');
  });

  it('picks the highest tier when several plans are active', () => {
    const res = parseSubscriptionPlan(
      [
        {productId: 'CFQ7TTC0K5DJ', status: 'Active', endDate: '2027-02-01'},
        {productId: 'CFQ7TTC0KHS0', status: 'Active', endDate: '2026-12-13'},
        {productId: 'CFQ7TTC0P85B', status: 'Active', endDate: '2027-01-01'},
      ],
      NOW,
    );
    expect(res.kind).toBe('active');
    if (res.kind === 'active') {
      expect(res.planName).toBe('Game Pass Ultimate');
    }
  });

  it('omits the date (not a crash) when the end date is invalid', () => {
    const res = parseSubscriptionPlan(
      [{productId: 'CFQ7TTC0KHS0', status: 'Active', endDate: 'not-a-date'}],
      NOW,
    );
    expect(res.kind).toBe('active');
    if (res.kind === 'active') {
      expect(res.endDate).toBeNull();
      expect(res.endLabel).toBeNull();
      expect(res.daysLeft).toBeNull();
    }
  });

  it('clamps days left at zero for an end date earlier today', () => {
    const res = parseSubscriptionPlan(
      [
        {
          productId: 'CFQ7TTC0KHS0',
          status: 'Active',
          endDate: '2026-12-07T00:00:00Z',
        },
      ],
      NOW,
    );
    expect(res.kind).toBe('active');
    if (res.kind === 'active') {
      expect(res.daysLeft).toBe(0);
    }
  });
});

describe('v6.3.12 parser expansion', () => {
  it('parses an entitlementDetails wrapper (array)', () => {
    const res = parseSubscriptionPlan(
      {entitlementDetails: [CAPTURED_ULTIMATE]},
      NOW,
    );
    expect(res.kind).toBe('active');
    if (res.kind === 'active') {
      expect(res.planName).toBe('Game Pass Ultimate');
    }
  });

  it('parses an EntitlementDetails wrapper and an empty one as none', () => {
    expect(
      parseSubscriptionPlan({EntitlementDetails: [CAPTURED_ULTIMATE]}, NOW)
        .kind,
    ).toBe('active');
    expect(parseSubscriptionPlan({entitlementDetails: []}, NOW)).toEqual({
      kind: 'none',
      lastPlanName: null,
    });
  });

  it('parses a dict keyed by productId', () => {
    const res = parseSubscriptionPlan(
      {
        CFQ7TTC0KHS0: {
          productId: 'CFQ7TTC0KHS0',
          status: 'Active',
          endDate: '2026-12-13',
        },
      },
      NOW,
    );
    expect(res.kind).toBe('active');
    if (res.kind === 'active') {
      expect(res.planName).toBe('Game Pass Ultimate');
      expect(res.daysLeft).toBe(6);
    }
  });

  it('parses a dict where the productId exists only as the key', () => {
    const res = parseSubscriptionPlan(
      {CFQ7TTC0KHS0: {status: 'Expired', endDate: '2026-11-13'}},
      NOW,
    );
    expect(res).toEqual({kind: 'none', lastPlanName: 'Game Pass Ultimate'});
  });

  it('parses a dict inside an entitlementDetails wrapper', () => {
    const res = parseSubscriptionPlan(
      {
        entitlementDetails: {
          CFQ7TTC0KHS0: {status: 'Active', endDate: '2026-12-13'},
        },
      },
      NOW,
    );
    expect(res.kind).toBe('active');
  });

  it('does not misread a nested non-entitlement object as a dict', () => {
    expect(parseSubscriptionPlan({something: {else: 1}}, NOW).kind).toBe(
      'unknown',
    );
    expect(parseSubscriptionPlan({settings: {theme: 'dark'}}, NOW).kind).toBe(
      'unknown',
    );
  });
});

describe('describeResponseShape (diagnostics safety)', () => {
  it('describes an array by count only', () => {
    expect(describeResponseShape([CAPTURED_ULTIMATE])).toEqual({
      topType: 'array',
      keys: [],
      count: 1,
    });
  });

  it('describes an object by key names only, never values', () => {
    const shape = describeResponseShape({entitlements: [CAPTURED_ULTIMATE]});
    expect(shape.topType).toBe('object');
    expect(shape.keys).toEqual(['entitlements']);
    expect(shape.count).toBe(1);
    const asText = JSON.stringify(shape);
    expect(asText).not.toContain('Active');
    expect(asText).not.toContain('2026-12-13');
    expect(asText).not.toContain('CFQ7TTC0KHS0');
  });

  it('describes garbage without throwing', () => {
    expect(describeResponseShape(null).topType).toBe('null');
    expect(describeResponseShape('oops').topType).toBe('string');
    expect(describeResponseShape(42).count).toBeNull();
  });
});

describe('extractEntitlements', () => {
  it('returns null for garbage and an array for a real list', () => {
    expect(extractEntitlements(null)).toBeNull();
    expect(extractEntitlements({statuscode: 404})).toBeNull();
    const list = extractEntitlements([CAPTURED_ULTIMATE]);
    expect(list).toHaveLength(1);
    expect(list && list[0].productId).toBe('CFQ7TTC0KHS0');
  });

  it('exposes every documented plan product id', () => {
    const ids = PLAN_PRODUCTS.map(p => p.productId);
    expect(ids).toContain('CFQ7TTC0KHS0');
    expect(ids).toContain('CFQ7TTC0P85B');
    expect(ids).toContain('CFQ7TTC0K5DJ');
    expect(ids).toContain('CFQ7TTC0KGQ8');
    expect(ids).toContain('CFQ7TTC0K6L8');
    expect(ids).toContain('CFQ7TTC10QFD');
  });

  it('carries the captured Ultimate skuId and no invented SKUs', () => {
    const ultimate = PLAN_PRODUCTS.find(p => p.productId === 'CFQ7TTC0KHS0');
    expect(ultimate && ultimate.skuId).toBe('0004');
    PLAN_PRODUCTS.filter(p => p.productId !== 'CFQ7TTC0KHS0').forEach(p => {
      expect(p.skuId).toBeUndefined();
    });
  });
});

describe('describeErrorBody (diagnostics v2)', () => {
  it('extracts whitelisted fields from the top level', () => {
    const d = describeErrorBody({
      code: 'InvalidParameter',
      message: 'productSkuIds is required',
      other: 'should-not-appear',
    });
    expect(d.keys).toEqual(['code', 'message', 'other']);
    expect(d.snippet).toContain('InvalidParameter');
    expect(d.snippet).toContain('productSkuIds is required');
    expect(d.snippet).not.toContain('should-not-appear');
  });

  it('extracts whitelisted fields from a nested error object', () => {
    const d = describeErrorBody({
      error: {code: 'BadRequest', description: 'locale missing'},
    });
    expect(d.snippet).toContain('BadRequest');
    expect(d.snippet).toContain('locale missing');
  });

  it('parses a JSON string body and tolerates non-JSON', () => {
    const d = describeErrorBody('{"code":"E1","message":"nope"}');
    expect(d.snippet).toContain('E1');
    expect(describeErrorBody('<html>oops</html>').snippet).toBeNull();
    expect(describeErrorBody(null).snippet).toBeNull();
    expect(describeErrorBody(42).snippet).toBeNull();
  });

  it('drops auth-looking values whole and truncates long ones', () => {
    const dropped = describeErrorBody({message: 'hdr XBL3.0 x=zzz'});
    expect(dropped.snippet).toBeNull();
    // v6.3.14: the per-field cap is 300 (was 120), so a 200-char
    // value now survives whole...
    const long = describeErrorBody({description: 'x'.repeat(200)});
    expect(long.snippet).not.toBeNull();
    expect(long.snippet).toContain('x'.repeat(200));
    // ...and a 400-char value truncates at exactly 300.
    const longer = describeErrorBody({description: 'x'.repeat(400)});
    expect(longer.snippet).toContain('x'.repeat(300));
    expect(longer.snippet).not.toContain('x'.repeat(301));
  });

  it('keeps a full long server message visible past the old 120 cap', () => {
    // The UnsupportedApiVersion message embeds the full request
    // URI; at the old cap it was cut off mid-path.
    const uri =
      'http://xbs-prod.southeastasia.cloudapp.azure.com/xboxcomfd/entitlements/bulk';
    const message =
      "The HTTP resource that matches the request URI '" +
      uri +
      "' does not support the API version.";
    expect(message.length).toBeGreaterThan(120);
    const d = describeErrorBody({
      error: {code: 'UnsupportedApiVersion', message},
    });
    expect(d.snippet).toContain('UnsupportedApiVersion');
    expect(d.snippet).toContain(uri);
    expect(d.snippet).toContain('does not support the API version.');
  });
});

describe('extractErrorCode (v6.3.14 version sweep)', () => {
  it('reads the code from the top level and from a nested error', () => {
    expect(extractErrorCode({code: 'UnsupportedApiVersion'})).toBe(
      'UnsupportedApiVersion',
    );
    expect(extractErrorCode({error: {code: 'UnsupportedApiVersion'}})).toBe(
      'UnsupportedApiVersion',
    );
    expect(extractErrorCode({error: {code: 42}})).toBe('42');
  });

  it('parses a JSON string body and tolerates garbage', () => {
    expect(extractErrorCode('{"error":{"code":"BadVersion"}}')).toBe(
      'BadVersion',
    );
    expect(extractErrorCode('<html>oops</html>')).toBeNull();
    expect(extractErrorCode(null)).toBeNull();
    expect(extractErrorCode(42)).toBeNull();
    expect(extractErrorCode({message: 'no code here'})).toBeNull();
    expect(extractErrorCode([{code: 'X'}])).toBeNull();
  });
});
