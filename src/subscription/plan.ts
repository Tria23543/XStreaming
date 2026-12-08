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
//
// v6.3.16: the REAL bulk response finally arrived on device
// (v6.3.15 diagnostics, 2026-12-08 02:10): attempt A returned
// HTTP 200 with a payload whose top-level keys are [entitlements,
// recurrences] — and still read 'unparseable', because the strict
// dict guard below demanded field names the real entries do not
// all carry (and an empty dict has no entries to carry any). The
// stance now: when a response NAMES a recognised wrapper field,
// that field's value decides — an empty array or empty dict under
// it is Microsoft stating there are no entitlements ('none'),
// never an unrecognised shape. The strict guard survives only for
// wrapper-less payloads, where a random nested object must not be
// misread as an entitlements dict.

import {scrubSensitiveText, containsSensitiveText} from '../utils/scrub';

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
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    const d = new Date(Date.UTC(year, month - 1, day));
    if (isNaN(d.getTime())) {
      return null;
    }
    // Round-trip validation (audit P1-08, v6.3.17): Date.UTC
    // NORMALISES out-of-range components instead of failing —
    // 2026-02-31 silently becomes 3 Mar, 2026-13-01 becomes
    // 1 Jan 2027 — and a rolled-over end date can manufacture an
    // 'active' result or extend validity past the real expiry.
    // The constructed date must name exactly the components that
    // were parsed, or the value is not a date we can trust.
    if (
      d.getUTCFullYear() !== year ||
      d.getUTCMonth() !== month - 1 ||
      d.getUTCDate() !== day
    ) {
      return null;
    }
    return d;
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

// Field spellings an entitlement record can carry, shared by the
// normaliser and the shape guards. v6.3.16 adds the aliases the
// real emerald entries use beyond the Nov capture: a status may
// ride in `entitlementState`, an end date in `expires`, and a
// productId in a plain `id`.
const ID_KEYS = ['productId', 'ProductId', 'productID', 'id', 'Id'];
const STATUS_KEYS = [
  'status',
  'Status',
  'state',
  'State',
  'entitlementState',
  'EntitlementState',
];
const END_KEYS = [
  'endDate',
  'EndDate',
  'expiryDate',
  'ExpiryDate',
  'expirationDate',
  'ExpirationDate',
  'expires',
  'Expires',
  'end',
  'End',
];

// The wrapper keys a bulk response can carry its entitlement list
// under, in the order they are tried.
const WRAPPER_KEYS = [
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
];

// The wrapper entry of a response object: the first recognised
// wrapper key (exact spelling first, then case-insensitively —
// the same order `pick` uses) whose value is present. Returns the
// ACTUAL key as it appears in the payload, because diagnostics
// name it.
function findWrapper(input: any): {key: string; value: any} | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return null;
  }
  for (const key of WRAPPER_KEYS) {
    if (input[key] !== undefined && input[key] !== null) {
      return {key, value: input[key]};
    }
  }
  const actualByLower: {[k: string]: string} = {};
  Object.keys(input).forEach(k => {
    actualByLower[k.toLowerCase()] = k;
  });
  for (const key of WRAPPER_KEYS) {
    const actual = actualByLower[key.toLowerCase()];
    if (
      actual !== undefined &&
      input[actual] !== undefined &&
      input[actual] !== null
    ) {
      return {key: actual, value: input[actual]};
    }
  }
  return null;
}

// Does this object read as ONE entitlement record rather than a
// dict of them? It needs a string productId of its own, or a
// string status/state with no object-valued fields (a dict's
// values are objects; a single record's fields are scalars). A
// NUMERIC status must never qualify: an HTTP problem-details body
// carries `status: 400`, and the v6.3.16 probe caught exactly that
// shape being misread as a bare entitlement (and so as 'none').
function isSingleEntitlementObject(obj: any): boolean {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return false;
  }
  const id = pick(obj, ID_KEYS);
  if (typeof id === 'string' && id.length > 0) {
    return true;
  }
  const status = pick(obj, STATUS_KEYS);
  if (typeof status !== 'string') {
    return false;
  }
  return Object.keys(obj).every(k => {
    const v = obj[k];
    return v === null || typeof v !== 'object';
  });
}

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
  if (Array.isArray(input)) {
    return entitlementsFromList(input);
  }
  if (typeof input !== 'object') {
    return null;
  }
  const wrapper = findWrapper(input);
  if (wrapper !== null) {
    // A recognised wrapper field is present: its value decides.
    const v = wrapper.value;
    if (Array.isArray(v)) {
      return entitlementsFromList(v);
    }
    if (v && typeof v === 'object') {
      if (isSingleEntitlementObject(v)) {
        return entitlementsFromList([v]);
      }
      return entitlementsFromWrapperDict(v);
    }
    // A wrapper key carrying a scalar is a shape we cannot read:
    // it stays 'unknown', never a guessed 'none'.
    return null;
  }
  // No wrapper key: only the standing strict shapes — a single
  // bare entitlement object, or a bare dict keyed by productId
  // whose values positively look like entitlements.
  if (isSingleEntitlementObject(input)) {
    return entitlementsFromList([input]);
  }
  return entitlementsFromDict(input);
}

// Cap on processed entitlement entries (audit P5-18, v6.3.17): a
// pathologically large emerald response must not make the parser
// walk unbounded entries on the JS thread. Real accounts carry a
// handful; 1,000 is far above legitimate and far below harmful.
const MAX_ENTITLEMENT_ENTRIES = 1000;

// Normalise a raw entitlement list. Entries without a usable
// productId are skipped (they cannot be a plan record either way).
function entitlementsFromList(list: any[]): Entitlement[] {
  const out: Entitlement[] = [];
  for (const raw of list.slice(0, MAX_ENTITLEMENT_ENTRIES)) {
    if (!raw || typeof raw !== 'object') {
      continue;
    }
    const productIdRaw = pick(raw, ID_KEYS);
    if (typeof productIdRaw !== 'string' || productIdRaw.length === 0) {
      continue;
    }
    const statusRaw = pick(raw, STATUS_KEYS);
    const endRaw = pick(raw, END_KEYS);
    out.push({
      productId: productIdRaw.toUpperCase(),
      status: typeof statusRaw === 'string' ? statusRaw : null,
      endDate: parsePlanDate(endRaw),
    });
  }
  return out;
}

// The dict under a RECOGNISED wrapper key: {productId: {…}, …}.
// Membership in a named entitlements field is itself the evidence
// (v6.3.16): ANY object value is an entry, its productId inherited
// from the key when it has none of its own, and an EMPTY dict is a
// definitive empty list — Microsoft naming the field and sending
// it empty is a statement ("no entitlements"), not a shape we
// failed to recognise. Entries for products we do not know are
// normalised like any other and simply never match a plan.
function entitlementsFromWrapperDict(obj: any): Entitlement[] | null {
  const keys = Object.keys(obj);
  const raws: any[] = [];
  keys.slice(0, MAX_ENTITLEMENT_ENTRIES).forEach(k => {
    const value = obj[k];
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const ownId = pick(value, ID_KEYS);
      raws.push(
        typeof ownId === 'string' && ownId.length > 0
          ? value
          : {...value, productId: k},
      );
    }
  });
  // Contract fix (audit P1-10, v6.3.17): a dict with keys but ZERO
  // object-valued entries — {CFQ7TTC0KHS0: 'Active'} — is a shape
  // we never positively understood, so it returns null (→
  // 'unknown'), not a confident empty list (→ 'none'). Only a
  // TRULY empty dict is Microsoft's definitive "no entitlements"
  // statement (the device-proven v6.3.16 case, unchanged).
  if (keys.length > 0 && raws.length === 0) {
    return null;
  }
  return entitlementsFromList(raws);
}

// A dict keyed by productId: {CFQ7TTC0KHS0: {status, endDate}, ...}.
// The productId may exist only as the key, so an object value with
// no productId field of its own inherits its key. Returns null when
// NO value positively looks like an entitlement — a plain
// {something: 'else'} object is not a dict of entitlements and
// stays unrecognised. This STRICT reader is used only for
// wrapper-less payloads, where nothing else vouches for the shape.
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
    (pick(v, ID_KEYS) !== undefined ||
      pick(v, STATUS_KEYS) !== undefined ||
      pick(v, END_KEYS) !== undefined);
  const objectKeys = keys
    .slice(0, MAX_ENTITLEMENT_ENTRIES)
    .filter(k => looksEntitlement(obj[k]));
  if (objectKeys.length === 0) {
    return null;
  }
  const raws = objectKeys.map(k => {
    const value = obj[k];
    const ownId = pick(value, ID_KEYS);
    return typeof ownId === 'string' && ownId.length > 0
      ? value
      : {...value, productId: k};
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

// `preExtracted` (audit P5-18, v6.3.17): a caller that already ran
// extractEntitlements on this input passes the result in, so one
// response is extracted ONCE instead of once per consumer.
export function describeResponseShape(
  input: any,
  preExtracted?: Entitlement[] | null,
): ResponseShape {
  if (input === null) {
    return {topType: 'null', keys: [], count: null};
  }
  if (Array.isArray(input)) {
    const extracted =
      preExtracted !== undefined ? preExtracted : extractEntitlements(input);
    return {
      topType: 'array',
      keys: [],
      count: extracted === null ? null : extracted.length,
    };
  }
  if (typeof input === 'object') {
    const extracted =
      preExtracted !== undefined ? preExtracted : extractEntitlements(input);
    return {
      topType: 'object',
      keys: Object.keys(input).slice(0, 20),
      count: extracted === null ? null : extracted.length,
    };
  }
  return {topType: typeof input, keys: [], count: null};
}

// v6.3.16 diagnostics: WHERE the entitlements sat in a response
// and what shape they had — the detail whose absence left
// v6.3.15's device screenshot saying only "keys [entitlements,
// recurrences], unparseable". Records the wrapper key used, the
// value's type, the raw entry count, and — for a dict — up to 6
// entry KEYS plus the first entry's field NAMES. Entry keys of an
// entitlements dict are productIds: public catalog identifiers,
// not account data. Field VALUES are never read, and a key that
// is not shaped like a catalog id (short alphanumeric token) is
// not recorded at all.
export type EntitlementsDetail = {
  wrapperKey: string | null;
  valueType: 'array' | 'dict' | 'object' | 'scalar' | 'none';
  count: number | null;
  entryKeys: string[];
  firstEntryFields: string[];
};

const DETAIL_KEY_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;

function fieldNamesOf(value: any): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return [];
  }
  return Object.keys(value)
    .slice(0, 12)
    .map(k => k.slice(0, 40));
}

// `preExtracted`: see describeResponseShape — when a caller passes
// its single extraction in, the detail's entry count comes from
// that list instead of a second walk of the payload (P5-18).
export function describeEntitlementsDetail(
  input: any,
  preExtracted?: Entitlement[] | null,
): EntitlementsDetail {
  const detail = describeEntitlementsDetailInner(input);
  if (
    preExtracted !== undefined &&
    preExtracted !== null &&
    (detail.valueType === 'array' ||
      detail.valueType === 'dict' ||
      detail.valueType === 'object')
  ) {
    return {...detail, count: preExtracted.length};
  }
  return detail;
}

function describeEntitlementsDetailInner(input: any): EntitlementsDetail {
  const none: EntitlementsDetail = {
    wrapperKey: null,
    valueType: 'none',
    count: null,
    entryKeys: [],
    firstEntryFields: [],
  };
  if (input === null || input === undefined) {
    return none;
  }
  if (Array.isArray(input)) {
    return {
      wrapperKey: null,
      valueType: 'array',
      count: input.length,
      entryKeys: [],
      firstEntryFields: fieldNamesOf(input[0]),
    };
  }
  if (typeof input !== 'object') {
    return {...none, valueType: 'scalar'};
  }
  const wrapper = findWrapper(input);
  if (wrapper === null) {
    return {...none, valueType: 'object'};
  }
  const v = wrapper.value;
  if (Array.isArray(v)) {
    return {
      wrapperKey: wrapper.key,
      valueType: 'array',
      count: v.length,
      entryKeys: [],
      firstEntryFields: fieldNamesOf(v[0]),
    };
  }
  if (v && typeof v === 'object') {
    if (isSingleEntitlementObject(v)) {
      return {
        wrapperKey: wrapper.key,
        valueType: 'object',
        count: 1,
        entryKeys: [],
        firstEntryFields: fieldNamesOf(v),
      };
    }
    const entryKeys: string[] = [];
    let count = 0;
    let firstEntryFields: string[] = [];
    Object.keys(v).forEach(k => {
      const val = v[k];
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        count += 1;
        if (count === 1) {
          firstEntryFields = fieldNamesOf(val);
        }
        if (entryKeys.length < 6 && DETAIL_KEY_PATTERN.test(k)) {
          entryKeys.push(k);
        }
      }
    });
    return {
      wrapperKey: wrapper.key,
      valueType: 'dict',
      count,
      entryKeys,
      firstEntryFields,
    };
  }
  return {
    wrapperKey: wrapper.key,
    valueType: 'scalar',
    count: null,
    entryKeys: [],
    firstEntryFields: [],
  };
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
  // Scrub unification (audit P2-05, v6.3.17): the shared scrubber
  // decides what is sensitive — a bare JWT, a long opaque token, an
  // XBL3.0 composite, an Authorization/Bearer fragment — replacing
  // the narrower local regex this function used before (which let
  // a bare JWT or token straight through). A value carrying
  // anything sensitive is dropped whole, never partially shown;
  // a clean value passes through the scrubber unchanged and keeps
  // the 300-char cap.
  if (containsSensitiveText(s)) {
    return null;
  }
  return scrubSensitiveText(s).slice(0, 300);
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
// so tests can pin the clock. `preExtracted` (P5-18): a caller that
// already extracted this response passes its list in so the payload
// is extracted once per attempt, not once per consumer.
export function parseSubscriptionPlan(
  input: any,
  now?: Date,
  preExtracted?: Entitlement[] | null,
): PlanResult {
  const entitlements =
    preExtracted !== undefined ? preExtracted : extractEntitlements(input);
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
  // the latest end date (an expired one we actually saw).
  let lastPlanName: string | null = null;
  let lastEnd = -Infinity;
  known.forEach(e => {
    if (e.endDate && e.endDate.getTime() > lastEnd) {
      lastEnd = e.endDate.getTime();
      lastPlanName = PLAN_BY_ID[e.productId].name;
    }
  });
  if (lastPlanName === null && known.length > 0) {
    // v6.3.16: a known-plan entry with NO usable date — an
    // unmapped status and nothing else, say — is still evidence
    // the account held that plan. Name the highest-tier such
    // entry as the last plan instead of dropping the only trace
    // of it.
    let bestRank = -Infinity;
    known.forEach(e => {
      const rank = PLAN_BY_ID[e.productId].rank;
      if (rank > bestRank) {
        bestRank = rank;
        lastPlanName = PLAN_BY_ID[e.productId].name;
      }
    });
  }
  return {kind: 'none', lastPlanName};
}
