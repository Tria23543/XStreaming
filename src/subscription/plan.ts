// Pure parser/formatter for Microsoft's emerald entitlements response
// (emerald.xboxservices.com/xboxcomfd/entitlements/bulk).
//
// No React, no network, no storage: this module only turns an unknown
// JSON value into a plan result. Anything it cannot positively parse
// is {kind: 'unknown'} — callers must hide the plan banner for
// 'unknown' and may only show a banner for 'active' / 'none', which
// are produced exclusively from a successfully parsed response.
//
// The captured real response (2026-11, the signed-in user's own
// account) was a plain-JSON entitlement carrying productId
// "CFQ7TTC0KHS0", skuId "0004", status "Active" and endDate
// "2026-12-13". The exact surrounding shape (bare array vs wrapper
// object) and field casing beyond that are not fully known, so the
// extraction below is deliberately tolerant — while never guessing:
// a shape it does not recognise stays 'unknown', never 'none'.

export type PlanResult =
  | {
      kind: 'active';
      planName: string;
      productId: string;
      endDate: Date | null;
      endLabel: string | null;
      daysLeft: number | null;
    }
  | {kind: 'none'; lastPlanName: string | null}
  | {kind: 'unknown'};

// Game Pass plan products, from Microsoft's own Game Pass detection
// documentation. `rank` decides which plan wins when several are
// active at once (a higher tier satisfies the lower ones, so the
// highest tier is the user's real plan).
export const PLAN_PRODUCTS: {
  productId: string;
  name: string;
  rank: number;
  // The plan's SKU where it is actually known: Ultimate's skuId
  // "0004" comes from Glenda's own captured entitlement (Nov 2026).
  // Other plans' SKUs were never seen, so they stay undefined and
  // their productSkuIds entries carry the productId alone.
  skuId?: string;
}[] = [
  {
    productId: 'CFQ7TTC0KHS0',
    name: 'Game Pass Ultimate',
    rank: 6,
    skuId: '0004',
  },
  {productId: 'CFQ7TTC0P85B', name: 'Game Pass Premium', rank: 5},
  {productId: 'CFQ7TTC0KGQ8', name: 'PC Game Pass', rank: 4},
  {productId: 'CFQ7TTC0K6L8', name: 'Game Pass for Console', rank: 3},
  {productId: 'CFQ7TTC0K5DJ', name: 'Game Pass Essential', rank: 2},
  {productId: 'CFQ7TTC10QFD', name: 'Game Pass Starter', rank: 1},
];

const PLAN_BY_ID: {[productId: string]: {name: string; rank: number}} = {};
PLAN_PRODUCTS.forEach(p => {
  PLAN_BY_ID[p.productId] = {name: p.name, rank: p.rank};
});

const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

const DAY_MS = 86400000;

// First own value among several possible field spellings.
function pick(obj: any, keys: string[]): any {
  if (!obj || typeof obj !== 'object') {
    return undefined;
  }
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null) {
      return obj[key];
    }
  }
  // Case-insensitive fallback: emerald casing beyond the captured
  // fields is not fully known.
  const lowered: {[k: string]: any} = {};
  Object.keys(obj).forEach(k => {
    lowered[k.toLowerCase()] = obj[k];
  });
  for (const key of keys) {
    const v = lowered[key.toLowerCase()];
    if (v !== undefined && v !== null) {
      return v;
    }
  }
  return undefined;
}

// Parse an end/expiry value into a Date, or null when it is missing
// or unparseable. A bare "2026-12-13" is read as UTC midnight so the
// displayed day never shifts with the phone's timezone.
export function parsePlanDate(value: any): Date | null {
  if (value === undefined || value === null || value === '') {
    return null;
  }
  if (value instanceof Date) {
    return isNaN(value.getTime()) ? null : value;
  }
  if (typeof value === 'number') {
    const d = new Date(value);
    return isNaN(d.getTime()) ? null : d;
  }
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dateOnly) {
    const d = new Date(
      Date.UTC(
        Number(dateOnly[1]),
        Number(dateOnly[2]) - 1,
        Number(dateOnly[3]),
      ),
    );
    return isNaN(d.getTime()) ? null : d;
  }
  const d = new Date(trimmed);
  return isNaN(d.getTime()) ? null : d;
}

// "13 Dec 2026" — UTC fields, matching parsePlanDate's date-only rule.
export function formatPlanDate(date: Date | null): string | null {
  if (!date || isNaN(date.getTime())) {
    return null;
  }
  return (
    date.getUTCDate() +
    ' ' +
    MONTHS[date.getUTCMonth()] +
    ' ' +
    date.getUTCFullYear()
  );
}

type Entitlement = {
  productId: string;
  status: string | null;
  endDate: Date | null;
};

// Pull the entitlement list out of a response of unknown shape.
// Returns null when the shape is not one we can positively recognise
// (the caller then treats the whole response as 'unknown'), and an
// array (possibly empty) when it is.
export function extractEntitlements(input: any): Entitlement[] | null {
  if (input === null || input === undefined) {
    return null;
  }
  // The Http util resolves HTTP failures as a plain object carrying
  // `statuscode`/`message` instead of rejecting: that is an error
  // shape, never an entitlement list.
  if (
    typeof input === 'object' &&
    !Array.isArray(input) &&
    (input as any).statuscode !== undefined
  ) {
    return null;
  }
  let list: any = null;
  if (Array.isArray(input)) {
    list = input;
  } else if (typeof input === 'object') {
    const wrapped = pick(input, [
      'entitlements',
      'Entitlements',
      'entitlementDetails',
      'EntitlementDetails',
      'items',
      'Items',
      'results',
      'Results',
      'data',
      'Data',
    ]);
    if (Array.isArray(wrapped)) {
      list = wrapped;
    } else if (wrapped && typeof wrapped === 'object') {
      // A wrapper whose value is itself an object: either a dict
      // keyed by productId, or a single entitlement object.
      const fromDict = entitlementsFromDict(wrapped);
      if (fromDict !== null) {
        return fromDict;
      }
      if (
        pick(wrapped, ['productId', 'ProductId']) !== undefined ||
        pick(wrapped, ['status', 'Status', 'state', 'State']) !== undefined
      ) {
        list = [wrapped];
      } else {
        return null;
      }
    } else if (
      pick(input, ['productId', 'ProductId']) !== undefined ||
      pick(input, ['status', 'Status', 'state', 'State']) !== undefined
    ) {
      // A single bare entitlement object.
      list = [input];
    } else {
      // A dict keyed by productId, whose values are the entitlement
      // objects (the productId may exist ONLY as the key).
      const fromDict = entitlementsFromDict(input);
      if (fromDict !== null) {
        return fromDict;
      }
      return null;
    }
  } else {
    return null;
  }
  return entitlementsFromList(list);
}

// Normalise a raw entitlement list. Entries without a usable
// productId are skipped (they cannot be a plan record either way).
function entitlementsFromList(list: any[]): Entitlement[] {
  const out: Entitlement[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') {
      continue;
    }
    const productIdRaw = pick(raw, ['productId', 'ProductId', 'productID']);
    if (typeof productIdRaw !== 'string' || productIdRaw.length === 0) {
      continue;
    }
    const statusRaw = pick(raw, ['status', 'Status', 'state', 'State']);
    const endRaw = pick(raw, [
      'endDate',
      'EndDate',
      'expiryDate',
      'ExpiryDate',
      'expirationDate',
      'ExpirationDate',
      'end',
      'End',
    ]);
    out.push({
      productId: productIdRaw.toUpperCase(),
      status: typeof statusRaw === 'string' ? statusRaw : null,
      endDate: parsePlanDate(endRaw),
    });
  }
  return out;
}

// A dict keyed by productId: {CFQ7TTC0KHS0: {status, endDate}, ...}.
// The productId may exist only as the key, so an object value with
// no productId field of its own inherits its key. Returns null when
// NO value is an object at all — a plain {something: 'else'} object
// is not a dict of entitlements and stays unrecognised.
function entitlementsFromDict(obj: any): Entitlement[] | null {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return null;
  }
  const keys = Object.keys(obj);
  // A value only counts as an entitlement record when it carries at
  // least one entitlement field of its own — otherwise any nested
  // object (a settings blob, an error detail) would be misread as a
  // dict of entitlements and could produce a false 'none'.
  const looksEntitlement = (v: any) =>
    v &&
    typeof v === 'object' &&
    !Array.isArray(v) &&
    (pick(v, ['productId', 'ProductId', 'productID']) !== undefined ||
      pick(v, ['status', 'Status', 'state', 'State']) !== undefined ||
      pick(v, [
        'endDate',
        'EndDate',
        'expiryDate',
        'ExpiryDate',
        'expirationDate',
        'ExpirationDate',
      ]) !== undefined);
  const objectKeys = keys.filter(k => looksEntitlement(obj[k]));
  if (objectKeys.length === 0) {
    return null;
  }
  const raws = objectKeys.map(k => {
    const value = obj[k];
    const ownId = pick(value, ['productId', 'ProductId', 'productID']);
    return ownId !== undefined ? value : {...value, productId: k};
  });
  return entitlementsFromList(raws);
}

// A SAFE description of a response for on-device diagnostics: only
// the top-level type, the top-level key NAMES (never values), and
// the entitlement count when the shape parses. Nothing in here can
// carry a token, a header, or response content.
export type ResponseShape = {
  topType: string;
  keys: string[];
  count: number | null;
};

export function describeResponseShape(input: any): ResponseShape {
  if (input === null) {
    return {topType: 'null', keys: [], count: null};
  }
  if (Array.isArray(input)) {
    const extracted = extractEntitlements(input);
    return {
      topType: 'array',
      keys: [],
      count: extracted === null ? null : extracted.length,
    };
  }
  if (typeof input === 'object') {
    const extracted = extractEntitlements(input);
    return {
      topType: 'object',
      keys: Object.keys(input).slice(0, 20),
      count: extracted === null ? null : extracted.length,
    };
  }
  return {topType: typeof input, keys: [], count: null};
}

// v6.3.13 diagnostics v2: a SAFE snippet of a server's ERROR body.
// v6.3.12 recorded only the HTTP status, so a 400 from emerald told
// us nothing — Microsoft's own reason sat in the error body we threw
// away. This extracts ONLY whitelisted fields (code / description /
// message / error / reason), from the top level of the error body
// or one level down under an `error` object, each value truncated
// to 300 chars (v6.3.14: raised from 120 — the UnsupportedApiVersion
// message embeds the full request URI, which the 120-char cap cut
// off mid-path). No other field is ever read into the snippet, so
// an error body echoing request data or carrying unrelated fields
// cannot leak through it; a whitelisted value that itself contains
// an auth-looking string is dropped whole.
export type ErrorBodyDescription = {
  keys: string[];
  snippet: string | null;
};

const ERROR_SNIPPET_FIELDS = [
  'code',
  'description',
  'message',
  'error',
  'reason',
];

function snippetFieldValue(v: any): string | null {
  if (typeof v !== 'string' && typeof v !== 'number') {
    return null;
  }
  const s = String(v).trim();
  if (s.length === 0) {
    return null;
  }
  // A value carrying an auth-looking string is dropped, never
  // partially shown.
  if (/xbl3\.0|authorization|bearer\s/i.test(s)) {
    return null;
  }
  return s.slice(0, 300);
}

export function describeErrorBody(body: any): ErrorBodyDescription {
  let obj = body;
  if (typeof obj === 'string') {
    try {
      obj = JSON.parse(obj);
    } catch (e) {
      return {keys: [], snippet: null};
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return {keys: [], snippet: null};
  }
  const keys = Object.keys(obj).slice(0, 20);
  const parts: string[] = [];
  const collect = (source: any) => {
    if (!source || typeof source !== 'object') {
      return;
    }
    ERROR_SNIPPET_FIELDS.forEach(field => {
      const value = pick(source, [field]);
      const text = snippetFieldValue(value);
      if (text !== null) {
        parts.push(field + ': ' + text);
      }
    });
  };
  collect(obj);
  const nestedError = pick(obj, ['error', 'Error']);
  if (nestedError && typeof nestedError === 'object') {
    collect(nestedError);
  } else if (typeof nestedError === 'string') {
    const text = snippetFieldValue(nestedError);
    if (text !== null && parts.length === 0) {
      parts.push('error: ' + text);
    }
  }
  return {
    keys,
    // The joined cap leaves room for a full 300-char message next
    // to its "code: ..." prefix, so the request URI embedded in
    // Microsoft's version errors survives whole.
    snippet: parts.length > 0 ? parts.join(' | ').slice(0, 640) : null,
  };
}

// The machine-readable error code of a server error body ('code'
// at the top level or under a nested `error` object), or null when
// there is none. v6.3.14's version sweep branches on this: an
// 'UnsupportedApiVersion' code means the version mechanism was
// rejected and the sweep moves on; any other code (or none) means
// the request got PAST the version gate. The value is only ever
// compared, never displayed raw — display goes through
// describeErrorBody's whitelist above.
export function extractErrorCode(body: any): string | null {
  let obj = body;
  if (typeof obj === 'string') {
    try {
      obj = JSON.parse(obj);
    } catch (e) {
      return null;
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return null;
  }
  const direct = pick(obj, ['code', 'Code']);
  if (typeof direct === 'string' && direct.length > 0) {
    return direct;
  }
  if (typeof direct === 'number') {
    return String(direct);
  }
  const nested = pick(obj, ['error', 'Error']);
  if (nested && typeof nested === 'object') {
    const inner = pick(nested, ['code', 'Code']);
    if (typeof inner === 'string' && inner.length > 0) {
      return inner;
    }
    if (typeof inner === 'number') {
      return String(inner);
    }
  }
  return null;
}

function isActive(e: Entitlement, nowMs: number): boolean {
  // An entitlement is valid through its end date inclusive: a
  // date-only end of "2026-12-13" covers all of 13 Dec, so the end
  // instant is end + 1 day. A clearly past end overrides a stale
  // "Active" status (Microsoft's status can lag the actual expiry).
  const endStillValid =
    e.endDate === null || e.endDate.getTime() + DAY_MS > nowMs;
  if (e.status) {
    return e.status.trim().toLowerCase() === 'active' && endStillValid;
  }
  // No status field at all: fall back to the end date alone.
  return e.endDate !== null && endStillValid;
}

// Turn an emerald response into a plan result. `now` is injectable
// so tests can pin the clock.
export function parseSubscriptionPlan(input: any, now?: Date): PlanResult {
  const entitlements = extractEntitlements(input);
  if (entitlements === null) {
    return {kind: 'unknown'};
  }
  const nowDate = now && !isNaN(now.getTime()) ? now : new Date();
  const nowMs = nowDate.getTime();

  const known = entitlements.filter(e => PLAN_BY_ID[e.productId]);
  const active = known.filter(e => isActive(e, nowMs));
  if (active.length > 0) {
    active.sort((a, b) => {
      const rankDiff =
        PLAN_BY_ID[b.productId].rank - PLAN_BY_ID[a.productId].rank;
      if (rankDiff !== 0) {
        return rankDiff;
      }
      const aEnd = a.endDate ? a.endDate.getTime() : 0;
      const bEnd = b.endDate ? b.endDate.getTime() : 0;
      return bEnd - aEnd;
    });
    const chosen = active[0];
    let daysLeft: number | null = null;
    if (chosen.endDate) {
      daysLeft = Math.max(
        0,
        Math.ceil((chosen.endDate.getTime() - nowMs) / DAY_MS),
      );
    }
    return {
      kind: 'active',
      planName: PLAN_BY_ID[chosen.productId].name,
      productId: chosen.productId,
      endDate: chosen.endDate,
      endLabel: formatPlanDate(chosen.endDate),
      daysLeft,
    };
  }

  // No active plan: the last plan is the known-plan entitlement with
  // the latest end date (an expired one we actually saw). With no
  // dated known entitlement there is no last plan to name.
  let lastPlanName: string | null = null;
  let lastEnd = -Infinity;
  known.forEach(e => {
    if (e.endDate && e.endDate.getTime() > lastEnd) {
      lastEnd = e.endDate.getTime();
      lastPlanName = PLAN_BY_ID[e.productId].name;
    }
  });
  return {kind: 'none', lastPlanName};
}
