/* The web bundle's plan parser is the app's own plan.ts compiled —
 * these tests pin the banner semantics the device proved:
 *  - {entitlements:{}} (Glenda's real 2026-12-08 response) -> 'none'
 *  - an active Ultimate entry -> 'active' with name + days left
 *  - unparseable shapes -> 'unknown' (banner renders nothing)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSubscriptionPlan } from '../web/lib/plan.js';

test('empty entitlements dict is a definitive none (v6.3.16 device case)', () => {
  const r = parseSubscriptionPlan({ entitlements: {}, recurrences: [] }, new Date('2026-12-10T00:00:00Z'));
  assert.equal(r.kind, 'none');
  assert.equal(r.lastPlanName, null);
});

test('active Ultimate parses with plan name and days left', () => {
  const r = parseSubscriptionPlan({
    entitlements: { CFQ7TTC0KHS0: { status: 'Active', endDate: '2027-01-09T00:00:00Z' } },
    recurrences: [],
  }, new Date('2026-12-10T00:00:00Z'));
  assert.equal(r.kind, 'active');
  assert.equal(r.planName, 'Game Pass Ultimate');
  assert.equal(r.daysLeft, 30);
});

test('expired known plan names the last plan', () => {
  const r = parseSubscriptionPlan({
    entitlements: { CFQ7TTC0KHS0: { status: 'Expired', endDate: '2026-12-01T00:00:00Z' } },
    recurrences: [],
  }, new Date('2026-12-10T00:00:00Z'));
  assert.equal(r.kind, 'none');
  assert.equal(r.lastPlanName, 'Game Pass Ultimate');
});

test('garbage input is unknown, never a guessed state', () => {
  assert.equal(parseSubscriptionPlan(null, new Date()).kind, 'unknown');
  assert.equal(parseSubscriptionPlan('nope', new Date()).kind, 'unknown');
  assert.equal(parseSubscriptionPlan({ hello: 'world' }, new Date()).kind, 'unknown');
});
