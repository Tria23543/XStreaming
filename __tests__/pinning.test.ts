// v6.3.19 (audit P2-06): SPKI pinning configuration and failure
// recording. The native module is mocked; what is under test is the
// app's own policy — every pinned host carries at least two pins
// (an issuing intermediate + a root backup, per the design record),
// pins are well-formed base64 SHA-256 SPKI hashes, initialisation is
// idempotent, and TrustKit error-listener callbacks land in the
// diagnostics buffer the plan banner reads.

const mockInitialize = jest.fn(() => Promise.resolve());
const mockAvailable = jest.fn(() => true);
let mockListener: ((error: {serverHostname: string; message?: string}) => void) | null =
  null;

jest.mock('react-native-ssl-public-key-pinning', () => ({
  initializeSslPinning: (options: unknown) => mockInitialize(options),
  addSslPinningErrorListener: (
    cb: (error: {serverHostname: string; message?: string}) => void,
  ) => {
    mockListener = cb;
    return {remove: jest.fn()};
  },
  isSslPinningAvailable: () => mockAvailable(),
}));

import {
  PINNING_OPTIONS,
  initPinning,
  whenPinningReady,
  getPinningErrors,
} from '../src/security/pinning';

const TIER1_HOSTS = [
  'login.live.com',
  'device.auth.xboxlive.com',
  'sisu.xboxlive.com',
  'xsts.auth.xboxlive.com',
  'user.auth.xboxlive.com',
  'emerald.xboxservices.com',
];

describe('PINNING_OPTIONS', () => {
  it('pins every tier-1 credential/token host', () => {
    for (const host of TIER1_HOSTS) {
      expect(PINNING_OPTIONS[host]).toBeDefined();
    }
  });

  it('gives every host at least two pins (intermediate + root backup)', () => {
    for (const [host, options] of Object.entries(PINNING_OPTIONS)) {
      expect({host, count: options.publicKeyHashes.length}).toEqual({
        host,
        count: expect.any(Number),
      });
      expect(options.publicKeyHashes.length).toBeGreaterThanOrEqual(2);
    }
  });

  it('uses well-formed base64 SHA-256 SPKI pins (44 chars)', () => {
    for (const options of Object.values(PINNING_OPTIONS)) {
      for (const pin of options.publicKeyHashes) {
        expect(pin).toMatch(/^[A-Za-z0-9+/]{43}=$/);
      }
    }
  });

  it('does not pin the sign-in WebView host (login.microsoftonline.com)', () => {
    // The OAuth sign-in runs in a WKWebView, whose networking cannot
    // be pinned by any supported mechanism; pinning config must not
    // pretend otherwise.
    expect(PINNING_OPTIONS['login.microsoftonline.com']).toBeUndefined();
  });

  it('covers server-supplied streaming hosts via the gssv-play-prod parent', () => {
    const gssv = PINNING_OPTIONS['gssv-play-prod.xboxlive.com'];
    expect(gssv).toBeDefined();
    expect(gssv.includeSubdomains).toBe(true);
    expect(gssv.publicKeyHashes.length).toBeGreaterThanOrEqual(2);
  });
});

describe('initPinning', () => {
  it('does not latch after a failed initialisation (a later call retries)', async () => {
    const before = mockInitialize.mock.calls.length;
    mockInitialize.mockRejectedValueOnce(new Error('native boom'));
    await expect(initPinning()).resolves.toBe(false);
    await expect(initPinning()).resolves.toBe(true);
    expect(mockInitialize.mock.calls.length).toBe(before + 2);
  });

  it('initialises once with the full options and is idempotent', async () => {
    // The failure-path test above already latched a successful init;
    // further calls must not re-initialise.
    const before = mockInitialize.mock.calls.length;
    await expect(initPinning()).resolves.toBe(true);
    await expect(initPinning()).resolves.toBe(true);
    expect(mockInitialize.mock.calls.length).toBe(before);
    expect(mockInitialize).toHaveBeenCalledWith(PINNING_OPTIONS);
  });

  it('whenPinningReady resolves with the shared initialisation outcome (A-05)', async () => {
    // The initPinning describes above have already latched a
    // successful init; the gate promise must resolve true without
    // starting a second native initialisation.
    const before = mockInitialize.mock.calls.length;
    await expect(whenPinningReady()).resolves.toBe(true);
    await expect(whenPinningReady()).resolves.toBe(true);
    expect(mockInitialize.mock.calls.length).toBe(before);
  });

  it('records listener-reported pin failures for diagnostics', async () => {
    expect(mockListener).not.toBeNull();
    mockListener!({
      serverHostname: 'xsts.auth.xboxlive.com',
      message: 'pin validation failed',
    });
    const errors = getPinningErrors();
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(errors[0].serverHostname).toBe('xsts.auth.xboxlive.com');
    expect(errors[0].message).toContain('pin validation');
    expect(errors[0].at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
});
