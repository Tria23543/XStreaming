// v6.3.17: Authentication cooldown gate (audit P5-09), the xhome
// partial-failure signal (P1-06) and clearSession (P1-04).
//
// Xal and TokenStore are replaced with jest.mock factories handing
// every Authentication instance the same controllable fakes, so a
// whole silent flow can be driven (and failed) without any network
// or native module. The real authError/rateLimit modules are used:
// the cooldown also consults the shared 429 state, which each test
// resets.

const mockXalInstance: any = {
  refreshTokens: jest.fn(),
  getStreamingToken: jest.fn(),
  getWebToken: jest.fn(),
  getMarketplaceToken: jest.fn(),
  authenticateUser: jest.fn(),
  clearCaches: jest.fn(),
};

const mockTokenStoreInstance: any = {
  loadAsync: jest.fn(async () => true),
  load: jest.fn(() => true),
  hasValidAuthTokens: jest.fn(() => false),
  getUserToken: jest.fn(() => ({data: {}})),
  getSisuToken: jest.fn(() => undefined),
  getTokenUpdateTime: jest.fn(() => 0),
  clearInMemory: jest.fn(),
};

jest.mock('../src/xal', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => mockXalInstance),
}));

jest.mock('../src/xal/tokenstore', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => mockTokenStoreInstance),
}));

jest.mock('../src/utils/debug', () => ({
  debugFactory: () => ({
    info: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
  }),
}));

// A-05 remainder: the pinning gate Authentication awaits before a
// check's first flow. Controllable so the gate test below can hold
// it open and watch the flow wait.
const mockWhenPinningReady: any = jest.fn(async () => true);
jest.mock('../src/security/pinning', () => ({
  whenPinningReady: (...args: any[]) => mockWhenPinningReady(...args),
}));

const Authentication = require('../src/Authentication').default;
const {computeCooldownMs} = require('../src/Authentication');
const {clearRateLimit} = require('../src/utils/rateLimit');
const {
  getLastAuthError,
  clearLastAuthError,
} = require('../src/utils/authError');

beforeEach(() => {
  jest.clearAllMocks();
  clearRateLimit();
  clearLastAuthError();
  // clearAllMocks keeps implementations; restore the two fakes a
  // test below overrides with mockReturnValue.
  mockTokenStoreInstance.getSisuToken.mockReturnValue(undefined);
  mockTokenStoreInstance.getTokenUpdateTime.mockReturnValue(0);
});

describe('computeCooldownMs (P5-09 schedule)', () => {
  it('doubles from 30 s and caps at 300 s', () => {
    expect(computeCooldownMs(0)).toBe(0);
    expect(computeCooldownMs(1)).toBe(30 * 1000);
    expect(computeCooldownMs(2)).toBe(60 * 1000);
    expect(computeCooldownMs(3)).toBe(120 * 1000);
    expect(computeCooldownMs(4)).toBe(240 * 1000);
    expect(computeCooldownMs(5)).toBe(300 * 1000);
    expect(computeCooldownMs(20)).toBe(300 * 1000);
  });
});

describe('checkAuthentication cooldown gate (P5-09)', () => {
  it('does not start a second flow immediately after a failed flow', async () => {
    mockXalInstance.refreshTokens.mockRejectedValue(new Error('network down'));
    const completed = jest.fn();
    const failed = jest.fn();
    const auth = new Authentication(completed, failed);

    await expect(auth.checkAuthentication()).resolves.toBe(false);
    expect(mockXalInstance.refreshTokens).toHaveBeenCalledTimes(1);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(completed).not.toHaveBeenCalled();

    // The NetInfo-flap case: an immediate re-check must be gated by
    // the cooldown, not launch another whole token chain.
    await expect(auth.checkAuthentication()).resolves.toBe(false);
    expect(mockXalInstance.refreshTokens).toHaveBeenCalledTimes(1);
    expect(failed).toHaveBeenCalledTimes(1);
  });
});

describe('xhome partial failure (P1-06)', () => {
  it('completes the flow but records the console-streaming error', async () => {
    // Fresh tokens with a usable Sisu token: the flow takes the
    // skip-refresh branch straight to the streaming/web mints.
    mockTokenStoreInstance.getTokenUpdateTime.mockReturnValue(Date.now());
    mockTokenStoreInstance.getSisuToken.mockReturnValue({
      isValid: () => true,
    });
    mockXalInstance.getStreamingToken.mockResolvedValue({
      xHomeToken: undefined,
      xCloudToken: {fake: 'cloud'},
      xHomeError: 'xhome login 404',
    });
    mockXalInstance.getWebToken.mockResolvedValue({fake: 'web'});

    const completed = jest.fn();
    const failed = jest.fn();
    const auth = new Authentication(completed, failed);

    await expect(auth.checkAuthentication()).resolves.toBe(true);
    expect(completed).toHaveBeenCalledTimes(1);
    expect(failed).not.toHaveBeenCalled();
    expect(getLastAuthError()).toContain(
      'Console streaming unavailable (xhome token): xhome login 404',
    );
  });
});

describe('clearSession (P1-04)', () => {
  // (Kept above the B1 describe: that one replaces the loadAsync
  // mock implementation, and clearAllMocks does not restore it.)
  it('drops the Xal caches and the in-memory tokens', () => {
    const auth = new Authentication(jest.fn(), jest.fn());
    auth.clearSession();
    expect(mockXalInstance.clearCaches).toHaveBeenCalledTimes(1);
    expect(mockTokenStoreInstance.clearInMemory).toHaveBeenCalledTimes(1);
  });
});

describe('checkAuthentication single-flight across the async load (review B1)', () => {
  it('a second check during loadAsync joins the first instead of starting its own load and flow', async () => {
    // Hold the token load open so both checks are issued inside
    // the async gap the keychain load opened up.
    let releaseLoad: (value: boolean) => void = () => {};
    mockTokenStoreInstance.loadAsync.mockImplementation(
      () =>
        new Promise<boolean>(resolve => {
          releaseLoad = resolve;
        }),
    );
    mockTokenStoreInstance.hasValidAuthTokens.mockReturnValue(true);
    mockTokenStoreInstance.getTokenUpdateTime.mockReturnValue(Date.now());
    mockTokenStoreInstance.getSisuToken.mockReturnValue({
      isValid: () => true,
    });
    mockXalInstance.getStreamingToken.mockResolvedValue({
      xCloudToken: {fake: 'cloud'},
    });
    mockXalInstance.getWebToken.mockResolvedValue({fake: 'web'});

    const completed = jest.fn();
    const auth = new Authentication(completed, jest.fn());
    const first = auth.checkAuthentication();
    const second = auth.checkAuthentication();

    // The join is by identity: one promise, one load, one flow —
    // and both callers settle with the flow's outcome.
    expect(second).toBe(first);
    expect(mockTokenStoreInstance.loadAsync).toHaveBeenCalledTimes(1);

    releaseLoad(true);
    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(true);
    expect(completed).toHaveBeenCalledTimes(1);
  });
});

// Kept last: it replaces the whenPinningReady mock implementation,
// and clearAllMocks does not restore implementations.
describe('pinning gate (A-05 remainder)', () => {
  it('checkAuthentication awaits whenPinningReady before starting the flow, and proceeds even when pinning failed', async () => {
    let releasePinning: (value: boolean) => void = () => {};
    mockWhenPinningReady.mockImplementation(
      () =>
        new Promise<boolean>(resolve => {
          releasePinning = resolve;
        }),
    );
    // The B1 describe above replaced loadAsync with a held-open
    // promise; restore the plain resolving load for this test.
    mockTokenStoreInstance.loadAsync.mockImplementation(async () => true);
    mockXalInstance.refreshTokens.mockResolvedValue(undefined);
    mockXalInstance.getStreamingToken.mockResolvedValue({
      xCloudToken: {fake: 'cloud'},
    });
    mockXalInstance.getWebToken.mockResolvedValue({fake: 'web'});

    const completed = jest.fn();
    const auth = new Authentication(completed, jest.fn());
    const check = auth.checkAuthentication();

    // Let the token load and the branch decisions run: the check
    // must now be parked on the pinning gate — no flow, no token
    // endpoint touched yet.
    await new Promise(r => setTimeout(r, 20));
    expect(mockWhenPinningReady).toHaveBeenCalledTimes(1);
    expect(mockXalInstance.refreshTokens).not.toHaveBeenCalled();

    // Pinning could not be enabled (false): sign-in proceeds
    // regardless — the gate orders the first call, it does not
    // veto it.
    releasePinning(false);
    await expect(check).resolves.toBe(true);
    expect(mockXalInstance.refreshTokens).toHaveBeenCalledTimes(1);
    expect(completed).toHaveBeenCalledTimes(1);
  });
});
