// D-4 (audit v6.3.28): src/utils/http.ts 429 recording. The Http
// wrapper is one of the layers that feeds the shared rate-limit
// hint (src/utils/rateLimit.ts, audit P5-09): when a Microsoft
// endpoint answers 429, the wrapper must record its Retry-After —
// numeric seconds or HTTP-date — so Authentication's refresh
// cooldown and other retry loops hold off instead of hammering a
// throttling endpoint. Until now no suite exercised the wrapper
// itself; the hint was only tested at the rateLimit module and at
// the xal interceptor level.
//
// axios is mocked at the module boundary; Http's documented
// contract (2xx resolves the body, any other status RESOLVES with
// {statuscode, headers, body, message}, transport failures reject)
// is the same one these tests pin alongside the 429 recording.

const mockGet = jest.fn();
const mockPost = jest.fn();

jest.mock('axios', () => ({
  __esModule: true,
  default: {get: mockGet, post: mockPost},
}));

const Http = require('../src/utils/http').default;
const {rateLimitWaitMs, clearRateLimit} = require('../src/utils/rateLimit');

const http = new Http();

beforeEach(() => {
  mockGet.mockReset();
  mockPost.mockReset();
  clearRateLimit();
});

describe('Http 429 recording (D-4)', () => {
  it('a resolved 429 with a numeric Retry-After records the hint and still resolves the statuscode object', async () => {
    mockGet.mockResolvedValue({
      status: 429,
      headers: {'retry-after': '45'},
      data: {error: 'too many requests'},
    });
    const res = await http.get('example.xboxlive.com', '/path', {});
    expect(res.statuscode).toBe(429);
    expect(res.body).toEqual({error: 'too many requests'});
    const wait = rateLimitWaitMs();
    expect(wait).toBeGreaterThan(40 * 1000);
    expect(wait).toBeLessThanOrEqual(45 * 1000);
  });

  it('a 429 with an HTTP-date Retry-After records the wait until that date', async () => {
    const retryAt = new Date(Date.now() + 90 * 1000).toUTCString();
    mockPost.mockResolvedValue({
      status: 429,
      headers: {'retry-after': retryAt},
      data: {},
    });
    const res = await http.post('example.xboxlive.com', '/token', {}, {});
    expect(res.statuscode).toBe(429);
    const wait = rateLimitWaitMs();
    // HTTP-date has one-second precision: the recorded wait must
    // land close under the 90 s mark, never above it, and well
    // above the bare-429 fallback (30 s).
    expect(wait).toBeGreaterThan(60 * 1000);
    expect(wait).toBeLessThanOrEqual(90 * 1000);
  });

  it('a 429 with no Retry-After falls back to the conservative 30 s hint', async () => {
    mockGet.mockResolvedValue({status: 429, headers: {}, data: {}});
    const res = await http.get('example.xboxlive.com', '/path', {});
    expect(res.statuscode).toBe(429);
    const wait = rateLimitWaitMs();
    expect(wait).toBeGreaterThan(25 * 1000);
    expect(wait).toBeLessThanOrEqual(30 * 1000);
  });

  it('a rejection carrying a 429 response records the hint before rejecting', async () => {
    const err: any = new Error('Request failed with status code 429');
    err.response = {status: 429, headers: {'retry-after': '10'}};
    mockGet.mockRejectedValue(err);
    await expect(http.get('example.xboxlive.com', '/path', {})).rejects.toBe(
      err,
    );
    const wait = rateLimitWaitMs();
    expect(wait).toBeGreaterThan(5 * 1000);
    expect(wait).toBeLessThanOrEqual(10 * 1000);
  });

  it('a 2xx resolves the body and records nothing', async () => {
    mockGet.mockResolvedValue({status: 200, headers: {}, data: {ok: true}});
    await expect(http.get('example.xboxlive.com', '/path', {})).resolves.toEqual(
      {ok: true},
    );
    expect(rateLimitWaitMs()).toBe(0);
  });

  it('a non-429 error status resolves the statuscode object and records nothing', async () => {
    mockGet.mockResolvedValue({
      status: 500,
      headers: {'retry-after': '45'},
      data: {error: 'boom'},
    });
    const res = await http.get('example.xboxlive.com', '/path', {});
    expect(res.statuscode).toBe(500);
    expect(rateLimitWaitMs()).toBe(0);
  });
});
