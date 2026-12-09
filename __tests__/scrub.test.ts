// Audit A-13: the diagnostics scrubber must also catch SHORT
// opaque fragments — a uhs (user-hash claim) is shorter than the
// long-token pattern's 40 contiguous characters and used to
// survive into screenshot-able diagnostics text. The uhs-shaped
// pattern is deliberately narrow (16+ token characters with both
// a letter and a digit) so ordinary message text stays readable.

import {scrubSensitiveText, containsSensitiveText} from '../src/utils/scrub';

// A uhs-shaped fragment: 16 mixed alphanumeric characters.
const UHS_FRAGMENT = '9f8Kd2PxQ7wR4tZ6';

describe('scrubSensitiveText (A-13 short fragments)', () => {
  it('redacts a short uhs-shaped fragment inside a server message', () => {
    const text = `The user ${UHS_FRAGMENT} is not entitled to this offer`;
    const out = scrubSensitiveText(text);
    expect(out).not.toContain(UHS_FRAGMENT);
    expect(out).toContain('[redacted]');
    expect(out).toContain('is not entitled to this offer');
  });

  it('containsSensitiveText reports a short uhs-shaped fragment', () => {
    expect(containsSensitiveText(`failed for ${UHS_FRAGMENT}`)).toBe(true);
  });

  it('leaves ordinary message text untouched', () => {
    const samples = [
      'Request failed with status code 404',
      // Digits-only product/order ids are not token-shaped.
      'Unknown product 1234567890123456',
      // Letters-only words, however long, are not token-shaped.
      'entitlements request failed for this account',
      // Short identifiers stay readable (13 chars, below the floor).
      'POST oauth20_token.srf returned an error',
      // Date fragments stay readable.
      'token expired at 2026-12-09',
    ];
    for (const sample of samples) {
      expect(scrubSensitiveText(sample)).toBe(sample);
      expect(containsSensitiveText(sample)).toBe(false);
    }
  });

  it('still redacts the long-standing shapes', () => {
    expect(
      scrubSensitiveText('token eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.x.y'),
    ).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
    expect(
      containsSensitiveText('xbl3.0 x=someuservalue;anotherpart'),
    ).toBe(true);
    expect(
      scrubSensitiveText('A'.repeat(48)),
    ).toBe('[redacted]');
  });
});
