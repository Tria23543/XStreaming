import {
  parseSubscriptionPlan,
  parsePlanDate,
  extractEntitlements,
  describeResponseShape,
  describeEntitlementsDetail,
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

describe('v6.3.16 real emerald response family', () => {
  // The shape that actually arrived on device (v6.3.15
  // diagnostics, 2026-12-08 02:10): HTTP 200, top-level keys
  // [entitlements, recurrences], attempt A "unparseable". The
  // parser — not the transport — was the failure.
  it('reads an EMPTY entitlements dict (with recurrences) as no plan', () => {
    const res = parseSubscriptionPlan(
      {entitlements: {}, recurrences: [{productId: 'CFQ7TTC0KHS0'}]},
      NOW,
    );
    expect(res).toEqual({kind: 'none', lastPlanName: null});
    // Extraction itself succeeds with an empty list — it must not
    // come back null (null is what produced 'unknown' on device).
    expect(extractEntitlements({entitlements: {}, recurrences: []})).toEqual(
      [],
    );
  });

  it('reads an expired Ultimate dict entry (with recurrences) as no plan, last plan named', () => {
    const res = parseSubscriptionPlan(
      {
        entitlements: {
          CFQ7TTC0KHS0: {status: 'Expired', endDate: '2026-12-13'},
        },
        recurrences: [],
      },
      NOW,
    );
    expect(res).toEqual({kind: 'none', lastPlanName: 'Game Pass Ultimate'});
  });

  it('maps the state alias for status', () => {
    expect(
      parseSubscriptionPlan(
        {
          entitlements: {
            CFQ7TTC0KHS0: {state: 'Expired', endDate: '2026-11-13'},
          },
        },
        NOW,
      ),
    ).toEqual({kind: 'none', lastPlanName: 'Game Pass Ultimate'});
    const active = parseSubscriptionPlan(
      {
        entitlements: {
          CFQ7TTC0KHS0: {state: 'Active', endDate: '2026-12-13'},
        },
      },
      NOW,
    );
    expect(active.kind).toBe('active');
    if (active.kind === 'active') {
      expect(active.planName).toBe('Game Pass Ultimate');
    }
  });

  it('maps the entitlementState and expires aliases', () => {
    expect(
      parseSubscriptionPlan(
        {
          entitlements: {
            CFQ7TTC0KHS0: {
              entitlementState: 'Expired',
              expires: '2026-11-13',
            },
          },
        },
        NOW,
      ),
    ).toEqual({kind: 'none', lastPlanName: 'Game Pass Ultimate'});
  });

  it('treats an unmapped status with a past end date as expired', () => {
    expect(
      parseSubscriptionPlan(
        {
          entitlements: {
            CFQ7TTC0KHS0: {status: 'Suspended', endDate: '2026-11-13'},
          },
        },
        NOW,
      ),
    ).toEqual({kind: 'none', lastPlanName: 'Game Pass Ultimate'});
  });

  it('names a known plan seen only with an unmapped status and no date', () => {
    expect(
      parseSubscriptionPlan(
        {entitlements: {CFQ7TTC0KHS0: {status: 'Suspended'}}},
        NOW,
      ),
    ).toEqual({kind: 'none', lastPlanName: 'Game Pass Ultimate'});
  });

  it('counts a dict entry carrying no recognised fields as evidence of its plan', () => {
    // The relaxed wrapper-dict rule: any object value under the
    // entitlements key is an entry; a known productId with no
    // status/date at all still names the last plan.
    expect(
      parseSubscriptionPlan(
        {entitlements: {CFQ7TTC0KHS0: {autoRenew: false}}},
        NOW,
      ),
    ).toEqual({kind: 'none', lastPlanName: 'Game Pass Ultimate'});
  });

  it('ignores unknown productIds in the dict without going unknown', () => {
    expect(
      parseSubscriptionPlan(
        {
          entitlements: {
            SOMEOTHERID: {status: 'Active', endDate: '2030-01-01'},
          },
        },
        NOW,
      ),
    ).toEqual({kind: 'none', lastPlanName: null});
  });

  it('keeps a scalar wrapper value unknown', () => {
    expect(parseSubscriptionPlan({entitlements: 42}, NOW).kind).toBe('unknown');
    expect(parseSubscriptionPlan({entitlements: 'nope'}, NOW).kind).toBe(
      'unknown',
    );
    expect(extractEntitlements({entitlements: 42})).toBeNull();
  });

  it('keeps an HTTP problem-details body unknown (numeric status is not an entitlement)', () => {
    // Regression: before v6.3.16 this parsed as 'none' — the bare
    // single-object branch fired on the numeric `status` field and
    // the entry was then dropped for having no productId.
    const problem = {
      errors: {},
      type: 'https://example.invalid/problem',
      title: 'Bad Request',
      status: 400,
      traceId: '00-abc-01',
    };
    expect(parseSubscriptionPlan(problem, NOW).kind).toBe('unknown');
    expect(extractEntitlements(problem)).toBeNull();
  });
});

describe('describeEntitlementsDetail (v6.3.16 diagnostics)', () => {
  it('describes the real empty-dict response', () => {
    const d = describeEntitlementsDetail({entitlements: {}, recurrences: []});
    expect(d).toEqual({
      wrapperKey: 'entitlements',
      valueType: 'dict',
      count: 0,
      entryKeys: [],
      firstEntryFields: [],
    });
  });

  it('describes a dict by entry keys and first-entry field NAMES only', () => {
    const d = describeEntitlementsDetail({
      entitlements: {
        CFQ7TTC0KHS0: {status: 'Expired', endDate: '2026-12-13'},
      },
      recurrences: [],
    });
    expect(d.wrapperKey).toBe('entitlements');
    expect(d.valueType).toBe('dict');
    expect(d.count).toBe(1);
    expect(d.entryKeys).toEqual(['CFQ7TTC0KHS0']);
    expect(d.firstEntryFields).toEqual(['status', 'endDate']);
    // No field VALUES anywhere in the detail.
    const asText = JSON.stringify(d);
    expect(asText).not.toContain('Expired');
    expect(asText).not.toContain('2026-12-13');
  });

  it('describes an array wrapper and a single-object wrapper', () => {
    const arr = describeEntitlementsDetail({entitlements: [CAPTURED_ULTIMATE]});
    expect(arr.valueType).toBe('array');
    expect(arr.count).toBe(1);
    expect(arr.firstEntryFields).toContain('productId');
    const single = describeEntitlementsDetail({
      entitlements: CAPTURED_ULTIMATE,
    });
    expect(single.valueType).toBe('object');
    expect(single.count).toBe(1);
  });

  it('caps dict entry keys at 6 and skips non-catalog-shaped keys', () => {
    const dict: {[k: string]: any} = {};
    for (let i = 0; i < 8; i++) {
      dict['PROD' + i] = {status: 'Expired'};
    }
    dict['a key with spaces and value XBL3.0'] = {status: 'Expired'};
    const d = describeEntitlementsDetail({entitlements: dict});
    expect(d.count).toBe(9);
    expect(d.entryKeys).toHaveLength(6);
    expect(JSON.stringify(d)).not.toContain('XBL3.0');
    expect(JSON.stringify(d)).not.toContain('spaces');
  });

  it('describes scalar wrappers and garbage without throwing', () => {
    expect(describeEntitlementsDetail({entitlements: 42}).valueType).toBe(
      'scalar',
    );
    expect(describeEntitlementsDetail({}).wrapperKey).toBeNull();
    expect(describeEntitlementsDetail(null).valueType).toBe('none');
    expect(describeEntitlementsDetail('oops').valueType).toBe('scalar');
    expect(describeEntitlementsDetail(42).count).toBeNull();
    expect(describeEntitlementsDetail([CAPTURED_ULTIMATE]).valueType).toBe(
      'array',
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
    // v6.3.14: the per-field cap is 300 (was 120), so a ~200-char
    // value now survives whole...
    // (v6.3.17: the long fixtures are spaced phrases, not a single
    // repeated character — a 40+ char unbroken run is exactly what
    // the shared scrubber treats as an opaque token and drops.)
    const phrase = 'alpha beta gamma delta ';
    const mid = phrase.repeat(9).trim();
    const long = describeErrorBody({description: mid});
    expect(long.snippet).not.toBeNull();
    expect(long.snippet).toContain(mid);
    // ...and a longer value truncates at exactly 300.
    const longValue = phrase.repeat(20).trim();
    const longer = describeErrorBody({description: longValue});
    expect(longer.snippet).toContain(longValue.slice(0, 300));
    expect(longer.snippet).not.toContain(longValue.slice(0, 301));
  });

  it('drops values carrying a bare JWT or a long opaque token (P2-05 scrub)', () => {
    const jwt = describeErrorBody({
      message: 'token eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payloadpart failed',
    });
    expect(jwt.snippet).toBeNull();
    const opaque = describeErrorBody({
      message: 'key ' + 'Ab3dEf6hIjKlMnOpQrStUvWx'.repeat(2) + ' rejected',
    });
    expect(opaque.snippet).toBeNull();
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

describe('v6.3.17 audit fixes (P1-08, P1-10, P5-18)', () => {
  describe('P1-08: parsePlanDate rejects rolled-over calendar dates', () => {
    it('returns null for Feb 31 (rolls to Mar 3 under Date.UTC)', () => {
      expect(parsePlanDate('2026-02-31')).toBeNull();
    });

    it('returns null for month 13 (rolls to Jan 2027)', () => {
      expect(parsePlanDate('2026-13-01')).toBeNull();
    });

    it('returns null for Feb 29 in a non-leap year and day 00/32', () => {
      expect(parsePlanDate('2026-02-29')).toBeNull();
      expect(parsePlanDate('2026-01-00')).toBeNull();
      expect(parsePlanDate('2026-01-32')).toBeNull();
    });

    it('still parses real dates, including a leap-year Feb 29', () => {
      const leap = parsePlanDate('2024-02-29');
      expect(leap).not.toBeNull();
      expect(leap && leap.getTime()).toBe(Date.UTC(2024, 1, 29));
      const plain = parsePlanDate('2026-12-13');
      expect(plain && plain.getTime()).toBe(Date.UTC(2026, 11, 13));
    });

    it('a rolled-over endDate no longer manufactures validity', () => {
      // Feb 31 would previously roll to 3 Mar 2027 and keep the
      // plan 'active' with a fabricated end label; now the date is
      // simply unusable, like any other invalid date string.
      const res = parseSubscriptionPlan(
        [{productId: 'CFQ7TTC0KHS0', status: 'Active', endDate: '2027-02-31'}],
        NOW,
      );
      expect(res.kind).toBe('active');
      if (res.kind === 'active') {
        expect(res.endDate).toBeNull();
        expect(res.endLabel).toBeNull();
      }
    });
  });

  describe('P1-10: wrapper dict with keys but no object entries is unknown', () => {
    it('extracts null for {entitlements: {CFQ7TTC0KHS0: "Active"}}', () => {
      expect(
        extractEntitlements({entitlements: {CFQ7TTC0KHS0: 'Active'}}),
      ).toBeNull();
    });

    it('parses that shape as unknown, never as no-plan', () => {
      expect(
        parseSubscriptionPlan({entitlements: {CFQ7TTC0KHS0: 'Active'}}, NOW)
          .kind,
      ).toBe('unknown');
    });

    it('a truly empty dict still reads as no plan (device-proven regression)', () => {
      expect(extractEntitlements({entitlements: {}, recurrences: []})).toEqual(
        [],
      );
      expect(
        parseSubscriptionPlan({entitlements: {}, recurrences: []}, NOW),
      ).toEqual({kind: 'none', lastPlanName: null});
    });

    it('a mixed dict with at least one object entry still parses', () => {
      const res = parseSubscriptionPlan(
        {
          entitlements: {
            CFQ7TTC0KHS0: {status: 'Active', endDate: '2026-12-13'},
            CFQ7TTC0P85B: 'Active',
          },
        },
        NOW,
      );
      expect(res.kind).toBe('active');
      if (res.kind === 'active') {
        expect(res.planName).toBe('Game Pass Ultimate');
      }
    });
  });

  describe('P5-18: processed entitlement entries are capped at 1000', () => {
    it('caps a bare array at 1000 entries', () => {
      const big = Array.from({length: 1005}, (_v, i) => ({
        productId: 'PROD' + i,
        status: 'Active',
        endDate: '2030-01-01',
      }));
      const list = extractEntitlements(big);
      expect(list).not.toBeNull();
      expect(list && list.length).toBe(1000);
    });

    it('caps a wrapper dict at 1000 entries', () => {
      const dict: {[k: string]: any} = {};
      for (let i = 0; i < 1005; i++) {
        dict['PROD' + i] = {status: 'Expired', endDate: '2020-01-01'};
      }
      const list = extractEntitlements({entitlements: dict});
      expect(list).not.toBeNull();
      expect(list && list.length).toBe(1000);
    });
  });
});
