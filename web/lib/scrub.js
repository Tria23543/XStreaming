// scrubSensitiveText — last-line defence for text that can end up
// on screen in a screenshot-able diagnostics Alert or in the
// Cloud tab's error line (audit P2-05).
//
// Server error messages demonstrably echo request content (the
// emerald version error embeds the full request URI), so any raw
// server/exception text is treated as untrusted: a bare JWT, a
// long opaque token, an XBL3.0 composite, or an Authorization /
// Bearer fragment must never survive into UI text, even though the
// diagnostics fields are whitelisted by name. This is the ONE
// scrubber for that text — the plan parser, the web layer's mint
// path and authError all use it, so the rules cannot drift apart
// the way the two hand-rolled regexes did before.
const JWT_PATTERN = /eyJ[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+)*/g;
const COMPOSITE_PATTERN = /xbl3\.0[^"',\s]*/gi;
const AUTH_WORD_PATTERN = /\b(?:authorization|bearer)\b[^"',]*/gi;
// Long opaque runs (tokens, hashes, uhs-style identifiers). Dots
// and hyphens break runs, so ordinary URLs and product ids
// (12 chars) in server messages survive untouched.
const OPAQUE_PATTERN = /[A-Za-z0-9_+/=-]{40,}/g;
// Short opaque fragments (audit A-13): a uhs (the user-hash claim
// echoed in server messages) is shorter than OPAQUE_PATTERN's 40
// contiguous characters and used to survive into the diagnostics
// text. The shape required here is deliberately narrow — at least
// 16 token-charset characters containing BOTH a letter and a
// digit — so ordinary words (letters only), numeric ids (digits
// only), short identifiers like "oauth20_token" (13 chars) and
// date fragments stay readable, while a mixed alphanumeric token
// fragment does not.
const UHS_PATTERN = /(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{16,}/g;
export function scrubSensitiveText(text) {
    if (text === null || text === undefined) {
        return '';
    }
    let out = String(text);
    out = out.replace(JWT_PATTERN, '[redacted]');
    out = out.replace(COMPOSITE_PATTERN, '[redacted]');
    out = out.replace(AUTH_WORD_PATTERN, '[redacted]');
    out = out.replace(UHS_PATTERN, '[redacted]');
    out = out.replace(OPAQUE_PATTERN, '[redacted]');
    return out;
}
// True when the text carries anything the scrubber would remove —
// for callers that prefer to withhold a value wholesale (the
// pre-v6.3.17 behaviour for mint-path messages) rather than show a
// redacted version.
export function containsSensitiveText(text) {
    if (text === null || text === undefined) {
        return false;
    }
    const s = String(text);
    // The shared patterns are global regexes: .test() would advance
    // their lastIndex and give alternating answers for the same
    // input, so test against fresh copies — keeping every flag
    // except the stateful global one (dropping 'i' here once let an
    // uppercase "XBL3.0" slip past the check while the scrubber
    // redacted only part of the value).
    const fresh = (p) => new RegExp(p.source, p.flags.replace('g', ''));
    return (fresh(JWT_PATTERN).test(s) ||
        fresh(COMPOSITE_PATTERN).test(s) ||
        fresh(AUTH_WORD_PATTERN).test(s) ||
        fresh(UHS_PATTERN).test(s) ||
        fresh(OPAQUE_PATTERN).test(s));
}
