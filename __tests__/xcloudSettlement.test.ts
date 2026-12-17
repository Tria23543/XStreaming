// xCloud session-layer settlement suite (audit D-4 first suite +
// C-03 / A-06 / A-07 / A-12-remainder regression tests).
//
// The class of bug pinned here is the hang-forever shape: a promise
// that polls (SDP answer, ICE candidates, session state) must
// ALWAYS settle — on success, on its attempt cap, and on
// stopStream() teardown. The pre-fix sendSDPOffer/checkIceResponse
// deliberately left their promises unsettled after teardown; the
// "rejects on stop" tests below fail against that code (the
// tracked promise simply never settles) and pass with the fix.
//
// The axios layer is mocked at axios.create (the established
// pattern from msalTransferToken.test.ts); XcloudApi itself, the
// rate-limit hint and the bundled titles.json are the real code.

const mockGet = jest.fn();
const mockPost = jest.fn();
const mockDelete = jest.fn();
const mockCreateConfigs: any[] = [];

jest.mock('axios', () => ({
  __esModule: true,
  default: {
    create: (config: any) => {
      mockCreateConfigs.push(config);
      return {get: mockGet, post: mockPost, delete: mockDelete};
    },
  },
}));

jest.mock('../src/store/settingStore', () => ({
  getSettings: () => ({ipv6: false, preferred_game_language: 'en-US'}),
}));

jest.mock('../src/utils/debug', () => ({
  debugFactory: () => ({
    info: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
  }),
}));

// Required (not imported) AFTER the mock consts above are
// initialised — the pattern from msalTransferToken.test.ts: ES
// imports hoist above them, and src/xCloud calls axios.create at
// module load.
const XcloudApi = require('../src/xCloud').default;
const {isAllowedStreamingHost, validatedTitleIds} = require('../src/xCloud');
const {clearRateLimit, rateLimitWaitMs} = require('../src/utils/rateLimit');

const HOST = 'https://xgpuweb.gssv-play-prod.xboxlive.com';
const bundledTitles = require('../titles.json');
const BUNDLED_IDS: string[] = bundledTitles.Products;

type Tracked = {
  settled: boolean;
  resolved: boolean;
  value: any;
  error: any;
};

function track(promise: Promise<any>): Tracked {
  const state: Tracked = {
    settled: false,
    resolved: false,
    value: undefined,
    error: undefined,
  };
  promise.then(
    v => {
      state.settled = true;
      state.resolved = true;
      state.value = v;
    },
    e => {
      state.settled = true;
      state.error = e;
    },
  );
  return state;
}

async function flushMicrotasks(rounds: number = 20) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

function makeApi(authentication?: any) {
  const api = new XcloudApi(HOST, 'gs-token', 'cloud', authentication);
  (api as any).sessionId = 'sess1';
  return api;
}

beforeEach(() => {
  mockGet.mockReset();
  mockPost.mockReset();
  mockDelete.mockReset();
  clearRateLimit();
  mockPost.mockResolvedValue({status: 200, data: {}});
  mockDelete.mockResolvedValue({status: 200, data: {}});
});

afterEach(() => {
  jest.useRealTimers();
});

// ---------------------------------------------------------------------
// C-03: sendSDPOffer settlement
// ---------------------------------------------------------------------

describe('C-03 sendSDPOffer settlement', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  it('resolves when a poll returns the exchangeResponse', async () => {
    let sdpGets = 0;
    mockGet.mockImplementation((url: string) => {
      if (url.includes('/sdp')) {
        sdpGets += 1;
        return Promise.resolve({
          status: 200,
          data: sdpGets >= 2 ? {exchangeResponse: '{"sdp":"answer"}'} : {},
        });
      }
      return Promise.resolve({status: 200, data: {}});
    });
    const api = makeApi();
    const state = track(api.sendSDPOffer({sdp: 'offer'}));
    await flushMicrotasks();
    expect(state.settled).toBe(false);
    await jest.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();
    expect(state.settled).toBe(true);
    expect(state.resolved).toBe(true);
    expect(state.value.exchangeResponse).toBe('{"sdp":"answer"}');
  });

  it('REJECTS when stopStream() lands mid-poll (pre-fix: never settled)', async () => {
    mockGet.mockResolvedValue({status: 200, data: {}});
    const api = makeApi();
    const state = track(api.sendSDPOffer({sdp: 'offer'}));
    await flushMicrotasks();
    expect(state.settled).toBe(false);
    expect((api as any)._sdpInterval).not.toBeNull();

    await api.stopStream();
    await flushMicrotasks();

    expect(state.settled).toBe(true);
    expect(state.resolved).toBe(false);
    expect(String(state.error && state.error.message)).toMatch(/stopped/);
    // The stored interval is cleared by stopStream: no further
    // SDP GETs fire afterwards.
    expect((api as any)._sdpInterval).toBeNull();
    const getsAtStop = mockGet.mock.calls.length;
    await jest.advanceTimersByTimeAsync(10000);
    await flushMicrotasks();
    expect(mockGet.mock.calls.length).toBe(getsAtStop);
  });

  it('rejects on the 120-poll timeout cap', async () => {
    mockGet.mockResolvedValue({status: 200, data: {}});
    const api = makeApi();
    const state = track(api.sendSDPOffer({sdp: 'offer'}));
    await flushMicrotasks();
    await jest.advanceTimersByTimeAsync(121000);
    await flushMicrotasks();
    expect(state.settled).toBe(true);
    expect(state.resolved).toBe(false);
    expect(String(state.error && state.error.message)).toMatch(/timed out/);
  });
});

// ---------------------------------------------------------------------
// C-03: checkIceResponse settlement
// ---------------------------------------------------------------------

describe('C-03 checkIceResponse settlement', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  it('REJECTS when stopStream() lands while it is polling (pre-fix: never settled)', async () => {
    mockGet.mockResolvedValue({status: 200, data: ''});
    const api = makeApi();
    const state = track(api.checkIceResponse());
    await flushMicrotasks();
    expect(state.settled).toBe(false);

    await api.stopStream();
    await flushMicrotasks();

    expect(state.settled).toBe(true);
    expect(state.resolved).toBe(false);
    expect(String(state.error && state.error.message)).toMatch(/stopped/);
  });

  it('rejects on entry when the stream is already stopped', async () => {
    mockGet.mockResolvedValue({status: 200, data: ''});
    const api = makeApi();
    await api.stopStream();
    const state = track(api.checkIceResponse());
    await flushMicrotasks();
    expect(state.settled).toBe(true);
    expect(state.resolved).toBe(false);
    expect(String(state.error && state.error.message)).toMatch(/stopped/);
  });

  it('still resolves with candidates on the happy path', async () => {
    const candidates = [
      {
        candidate:
          'candidate:1 1 UDP 2130706431 192.168.0.10 9000 typ host',
        messageType: 'iceCandidate',
        sdpMLineIndex: '0',
        sdpMid: '0',
      },
    ];
    mockGet.mockResolvedValue({
      status: 200,
      data: {exchangeResponse: JSON.stringify(candidates)},
    });
    const api = makeApi();
    const state = track(api.checkIceResponse());
    await flushMicrotasks();
    expect(state.settled).toBe(true);
    expect(state.resolved).toBe(true);
    expect(Array.isArray(state.value)).toBe(true);
    expect(state.value[state.value.length - 1].candidate).toBe(
      'a=end-of-candidates',
    );
  });

  it('rejects on the 120-attempt cap', async () => {
    mockGet.mockResolvedValue({status: 200, data: ''});
    const api = makeApi();
    const state = track(api.checkIceResponse());
    await flushMicrotasks();
    for (let i = 0; i < 130 && !state.settled; i++) {
      await jest.advanceTimersByTimeAsync(1000);
      await flushMicrotasks();
    }
    expect(state.settled).toBe(true);
    expect(state.resolved).toBe(false);
    expect(String(state.error && state.error.message)).toMatch(/timed out/);
  });
});

// ---------------------------------------------------------------------
// waitState caps + A-12 remainder (429 backoff in the MSAL poll)
// ---------------------------------------------------------------------

describe('waitState caps and 429 backoff', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  it('rejects after the 180-attempt cap while Provisioning', async () => {
    mockGet.mockResolvedValue({status: 200, data: {state: 'Provisioning'}});
    const api = makeApi();
    const state = track(api.waitState());
    await flushMicrotasks();
    for (let i = 0; i < 200 && !state.settled; i++) {
      await jest.advanceTimersByTimeAsync(1000);
      await flushMicrotasks();
    }
    expect(state.settled).toBe(true);
    expect(state.resolved).toBe(false);
    expect(String(state.error)).toMatch(/timed out/);
  });

  it('ReadyToConnect completes through MSAL auth on the happy path', async () => {
    let stateGets = 0;
    mockGet.mockImplementation((url: string) => {
      if (url.includes('/state')) {
        stateGets += 1;
        return Promise.resolve({
          status: 200,
          data: {state: stateGets === 1 ? 'ReadyToConnect' : 'Provisioned'},
        });
      }
      return Promise.resolve({status: 200, data: {}});
    });
    mockPost.mockResolvedValue({status: 200, data: {}});
    const getMsalToken = jest.fn().mockResolvedValue({data: {lpt: 'lpt-1'}});
    const api = makeApi({_xal: {getMsalToken}, _tokenStore: {}});
    const state = track(api.waitState());
    await flushMicrotasks();
    await jest.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();
    expect(getMsalToken).toHaveBeenCalledTimes(1);
    expect(state.settled).toBe(true);
    expect(state.resolved).toBe(true);
    expect(state.value.state).toBe('Provisioned');
  });

  it('A-12: a 429 from the MSAL exchange paces the next attempt by the Retry-After hint instead of failing', async () => {
    let stateGets = 0;
    mockGet.mockImplementation((url: string) => {
      if (url.includes('/state')) {
        stateGets += 1;
        return Promise.resolve({
          status: 200,
          data: {state: stateGets === 1 ? 'ReadyToConnect' : 'Provisioned'},
        });
      }
      return Promise.resolve({status: 200, data: {}});
    });
    mockPost.mockResolvedValue({status: 200, data: {}});
    const err429: any = new Error('Request failed with status code 429');
    err429.response = {status: 429, headers: {'retry-after': '5'}};
    const getMsalToken = jest
      .fn()
      .mockRejectedValueOnce(err429)
      .mockResolvedValue({data: {lpt: 'lpt-1'}});
    const api = makeApi({_xal: {getMsalToken}, _tokenStore: {}});
    const state = track(api.waitState());
    await flushMicrotasks();

    // First attempt at the usual 1s pace; it is throttled.
    await jest.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();
    expect(getMsalToken).toHaveBeenCalledTimes(1);
    // The session start must NOT have failed on the 429...
    expect(state.settled).toBe(false);
    // ...and the hint (5s) must have been recorded for pacing.
    expect(rateLimitWaitMs()).toBeGreaterThan(4000);

    // The fixed 1s pace would retry here; the hint must not.
    await jest.advanceTimersByTimeAsync(3999);
    await flushMicrotasks();
    expect(getMsalToken).toHaveBeenCalledTimes(1);

    // Once the hint expires, the retry runs and the start completes.
    await jest.advanceTimersByTimeAsync(1001);
    await flushMicrotasks();
    expect(getMsalToken).toHaveBeenCalledTimes(2);
    expect(state.settled).toBe(true);
    expect(state.resolved).toBe(true);
    expect(state.value.state).toBe('Provisioned');
  });

  it('A-12: a non-429 MSAL failure still rejects immediately (unchanged behaviour)', async () => {
    mockGet.mockResolvedValue({
      status: 200,
      data: {state: 'ReadyToConnect'},
    });
    const getMsalToken = jest.fn().mockRejectedValue(new Error('boom'));
    const api = makeApi({_xal: {getMsalToken}, _tokenStore: {}});
    const state = track(api.waitState());
    await flushMicrotasks();
    await jest.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();
    expect(getMsalToken).toHaveBeenCalledTimes(1);
    expect(state.settled).toBe(true);
    expect(state.resolved).toBe(false);
    expect(String(state.error && state.error.message)).toMatch(/boom/);
  });
});

// ---------------------------------------------------------------------
// A-07: streaming host allowlist
// ---------------------------------------------------------------------

describe('A-07 streaming host allowlist', () => {
  it('isAllowedStreamingHost accepts xboxlive.com and its subdomains only', () => {
    expect(isAllowedStreamingHost('https://xboxlive.com')).toBe(true);
    expect(
      isAllowedStreamingHost(
        'https://xgpuweb.gssv-play-prod.xboxlive.com',
      ),
    ).toBe(true);
    expect(isAllowedStreamingHost('https://xboxlive.com:443')).toBe(true);
    expect(isAllowedStreamingHost('https://evil.example.com')).toBe(false);
    expect(isAllowedStreamingHost('https://xboxlive.com.evil.com')).toBe(
      false,
    );
    expect(isAllowedStreamingHost('https://evilxboxlive.com')).toBe(false);
    expect(isAllowedStreamingHost('https://xboxlive.com@evil.com')).toBe(
      false,
    );
    expect(isAllowedStreamingHost('http://xboxlive.com')).toBe(false);
    expect(isAllowedStreamingHost('')).toBe(false);
  });

  it('a refused host rejects startSession before any request is made', async () => {
    const api = new XcloudApi('https://evil.example.com', 'gs-token', 'cloud');
    await expect(api.startSession('console1')).rejects.toThrow(/xboxlive/);
    expect(mockPost).not.toHaveBeenCalled();
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('a refused host degrades the resolve-shaped catalogue calls and stopStream resolves', async () => {
    const api = new XcloudApi('https://evil.example.com', 'gs-token', 'cloud');
    (api as any).sessionId = 'sess1';
    await expect(api.getTitles()).resolves.toEqual([]);
    await expect(api.getActiveSessions()).resolves.toEqual([]);
    await expect(api.stopStream()).resolves.toBeUndefined();
    // No request — and in particular no DELETE carrying the token —
    // may be sent to the refused host.
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it('an allowed host runs the normal startSession flow', async () => {
    mockPost.mockResolvedValue({
      status: 202,
      data: {sessionPath: '/v5/sessions/cloud/sess1'},
    });
    mockGet.mockImplementation((url: string) => {
      if (url.includes('/state')) {
        return Promise.resolve({status: 200, data: {state: 'Provisioned'}});
      }
      if (url.includes('/configuration')) {
        return Promise.resolve({status: 200, data: {config: true}});
      }
      return Promise.resolve({status: 200, data: {}});
    });
    const api = new XcloudApi(HOST, 'gs-token', 'cloud');
    await expect(api.startSession('title1')).resolves.toEqual({
      config: true,
    });
    expect(mockPost).toHaveBeenCalledWith(
      expect.stringContaining('/v5/sessions/cloud/play'),
      expect.anything(),
      expect.anything(),
    );
  });
});

// ---------------------------------------------------------------------
// A-06: official titles — bundled base, validated remote refresh
// ---------------------------------------------------------------------

describe('A-06 getOfficialTitles', () => {
  it('the module axios instance carries the 10MB size caps', () => {
    expect(mockCreateConfigs.length).toBeGreaterThan(0);
    expect(mockCreateConfigs[0]).toEqual(
      expect.objectContaining({
        maxContentLength: 10 * 1024 * 1024,
        maxBodyLength: 10 * 1024 * 1024,
      }),
    );
  });

  it('validatedTitleIds enforces the Products shape', () => {
    expect(validatedTitleIds({Products: ['A', 'B']})).toEqual(['A', 'B']);
    expect(validatedTitleIds({Products: ['A', 42, null, '']})).toEqual(['A']);
    expect(validatedTitleIds({Products: 'nope'})).toBeNull();
    expect(validatedTitleIds({})).toBeNull();
    expect(validatedTitleIds(null)).toBeNull();
    expect(validatedTitleIds('nope')).toBeNull();
  });

  it('a validated remote response supersedes the bundled set (refresh-only)', async () => {
    mockGet.mockResolvedValue({
      status: 200,
      data: {Products: ['EXTRA0001', BUNDLED_IDS[0], 42, '']},
    });
    const api = makeApi();
    // Junk entries are dropped by shape validation; the validated
    // remote list is used as-is (it is the same file, newer).
    await expect(api.getOfficialTitles()).resolves.toEqual([
      'EXTRA0001',
      BUNDLED_IDS[0],
    ]);
  });

  it('a malformed remote response falls back to the bundled set', async () => {
    mockGet.mockResolvedValue({status: 200, data: {Products: 'hijacked'}});
    const api = makeApi();
    await expect(api.getOfficialTitles()).resolves.toEqual(BUNDLED_IDS);
  });

  it('a failed remote fetch falls back to the bundled set', async () => {
    mockGet.mockRejectedValue(new Error('network down'));
    const api = makeApi();
    await expect(api.getOfficialTitles()).resolves.toEqual(BUNDLED_IDS);
  });
});

// Tracking-session overwrite recovery: first session Fails with
// the overwrite error; startSession must list active, DELETE the
// stale + failed sessions, retry create once and resolve.
describe('tracking-session overwrite retry', () => {
  it('deletes stale sessions and retries create once', async () => {
    jest.useFakeTimers();
    let plays = 0;
    mockPost.mockImplementation((url: string) => {
      if (url.endsWith('/play')) {
        plays++;
        return Promise.resolve({status: 202, data: {
          sessionPath: `v5/sessions/cloud/SESS${plays}`}});
      }
      return Promise.resolve({status: 200, data: {}});
    });
    mockGet.mockImplementation((url: string) => {
      if (url.endsWith('/active')) {
        return Promise.resolve({status: 200, data: {sessions: [
          {sessionPath: 'v5/sessions/cloud/STALE1'}]}});
      }
      if (url.includes('/SESS1/state')) {
        return Promise.resolve({status: 200, data: {state: 'Failed',
          errorDetails: {message: 'Type: ServerError : InternalCode '
            + ':-2089418751 Attempted to overwrite current tracking session.'}}});
      }
      if (url.includes('/state')) {
        return Promise.resolve({status: 200, data: {state: 'Provisioned'}});
      }
      if (url.endsWith('/configuration')) {
        return Promise.resolve({status: 200, data: {clientAppInstallId: 'x'}});
      }
      return Promise.resolve({status: 200, data: {}});
    });
    const api = makeApi();
    const tracked = track(api.startSession('TITLE1', 1081));
    for (let i = 0; i < 30 && !tracked.settled; i++) {
      await flushMicrotasks();
      jest.advanceTimersByTime(1100);
    }
    expect(tracked.settled).toBe(true);
    expect(tracked.resolved).toBe(true);
    expect(plays).toBe(2);
    const deleted = mockDelete.mock.calls.map((c: any[]) => c[0]);
    expect(deleted.some((u: string) => u.endsWith('/STALE1'))).toBe(true);
    expect(deleted.some((u: string) => u.endsWith('/SESS1'))).toBe(true);
  });
});
