// P6-04: ip-address was bumped 9.0.5 -> 10.7.7 (Dependabot: the
// 9.x line carries unpatched SSRF-validation advisories; the fix
// exists only in 10.x). The app's single use is Teredo decoding of
// ICE candidates in xCloud/index.ts: `new Address6(candidate)` +
// `inspectTeredo()` reading `client4` and `udpPort`. These tests pin
// that exact API surface against the installed v10 package so a
// future bump cannot silently change the shape.

import {Address6} from 'ip-address';

describe('ip-address v10 API used by xCloud ICE handling', () => {
  it('parses a Teredo address and exposes client4 / udpPort as strings', () => {
    // Documentation-style Teredo address (2001:0000::/32 prefix).
    const address = new Address6('2001:0000:4136:e378:8000:63bf:3fff:fdd2');
    const teredo = address.inspectTeredo();
    expect(teredo).toBeTruthy();
    expect(typeof teredo.client4).toBe('string');
    expect(teredo.client4.length).toBeGreaterThan(0);
    expect(typeof teredo.udpPort).toBe('string');
  });

  it('constructing Address6 from an invalid string throws (callers rely on try/catch)', () => {
    expect(() => new Address6('not-an-address')).toThrow();
  });
});
