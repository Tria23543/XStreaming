// v6.3.15: Xal.getMarketplaceToken — the marketplace-RP XSTS
// mint behind the plan banner's entitlements check. The native
// XalManager and the xal module's own axios instance are mocked;
// the token store is a plain fake exposing getSisuToken().

const mockPost = jest.fn();

jest.mock('axios', () => ({
  __esModule: true,
  default: {create: () => ({post: mockPost})},
}));

jest.mock('react-native-url-polyfill/auto', () => ({}));

jest.mock('../src/store/settingStore', () => ({
  getSettings: () => ({force_region_ip: ''}),
}));

jest.mock('../src/utils/debug', () => ({
  debugFactory: () => ({
    info: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
  }),
}));

// The native XalManager is injected into the preset's
// NativeModules BEFORE the xal module is required: the module
// destructures XalManager at load time. (A jest.mock factory for
// the whole 'react-native' module breaks the preset's internals
// in this setup, so injection is used instead.)
import {NativeModules} from 'react-native';

(NativeModules as any).XalManager = {
  init: jest.fn(),
  sign: jest.fn(() => 'SIGNATURE'),
  getKeyX: () => 'keyx',
  getKeyY: () => 'keyy',
  nextUUID: () => '00000000-0000-0000-0000-000000000001',
  getCodeChallange: () => ({}),
  // Counter-based, never constant (audit D-2): a constant state
  // mock is the shape that hid the v6.3.28 H1 stale-redirect bug —
  // any future state comparison in this mint flow must be able to
  // tell two calls apart, exactly as perfProfile's harness does.
  getRandomState: () => 'state-' + ++mockRandomStateCounter,
};

let mockRandomStateCounter = 0;

// The xal module is required (not imported) so the XalManager
// injection above lands before the module loads.
const Xal = require('../src/xal').default;

const SISU_TOKEN: any = {
  data: {UserToken: {Token: 'SISU-USER-TOKEN-SECRET'}},
};

const storeWithSisu: any = {getSisuToken: () => SISU_TOKEN};
const emptyStore: any = {getSisuToken: () => undefined};

const xstsResponse = (notAfter: string) => ({
  data: {
    Token: 'MP-XSTS-TOKEN',
    NotAfter: notAfter,
    DisplayClaims: {xui: [{uhs: 'uhs0', xid: '1'}]},
  },
});

const future = () => new Date(Date.now() + 3600 * 1000).toISOString();
const past = () => new Date(Date.now() - 3600 * 1000).toISOString();

describe('Xal.getMarketplaceToken (v6.3.15)', () => {
  beforeEach(() => {
    mockPost.mockReset();
  });

  it('mints an XSTS token for the marketplace relying party', async () => {
    mockPost.mockResolvedValue(xstsResponse(future()));
    const xal: any = new (Xal as any)();
    const token = await xal.getMarketplaceToken(storeWithSisu);
    expect(token.data.Token).toBe('MP-XSTS-TOKEN');
    expect(mockPost).toHaveBeenCalledTimes(1);
    const [url, body, config] = mockPost.mock.calls[0];
    expect(url).toBe('https://xsts.auth.xboxlive.com/xsts/authorize');
    expect(JSON.parse(body)).toEqual({
      Properties: {
        SandboxId: 'RETAIL',
        UserTokens: ['SISU-USER-TOKEN-SECRET'],
      },
      RelyingParty: 'http://mp.microsoft.com/',
      TokenType: 'JWT',
    });
    expect(config.headers['x-xbl-contract-version']).toBe('1');
    expect(config.headers.Signature).toBe('SIGNATURE');
  });

  it('reuses the in-memory cache while the token is fresh', async () => {
    mockPost.mockResolvedValue(xstsResponse(future()));
    const xal: any = new (Xal as any)();
    const first = await xal.getMarketplaceToken(storeWithSisu);
    const second = await xal.getMarketplaceToken(storeWithSisu);
    expect(second).toBe(first);
    expect(mockPost).toHaveBeenCalledTimes(1);
  });

  it('re-mints when the cached token has expired', async () => {
    mockPost.mockResolvedValue(xstsResponse(past()));
    const xal: any = new (Xal as any)();
    await xal.getMarketplaceToken(storeWithSisu);
    await xal.getMarketplaceToken(storeWithSisu);
    expect(mockPost).toHaveBeenCalledTimes(2);
  });

  it('rejects when the store has no Sisu token, without any request', async () => {
    const xal: any = new (Xal as any)();
    await expect(xal.getMarketplaceToken(emptyStore)).rejects.toThrow(
      'Sisu token missing',
    );
    expect(mockPost).not.toHaveBeenCalled();
  });
});
