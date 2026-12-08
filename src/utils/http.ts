import axios from 'axios';
import {noteRateLimited} from './rateLimit';

// The ONE contract of this wrapper (audit P1-05/P5-02, v6.3.17):
//
//   - 2xx resolves with the response body (`res.data`) — a POST
//     that creates something legitimately answers 201, and 204 No
//     Content is a success too.
//   - ANY other HTTP status RESOLVES (never rejects) with a plain
//     object: {statuscode, headers, body, message}. `validateStatus:
//     () => true` below is what makes this real: without it axios
//     rejects non-2xx and this branch never fires, which is how the
//     pre-v6.3.17 code ended up with three different error shapes
//     and plan diagnostics that misnamed HTTP failures as network
//     errors. Callers that need the old reject-on-error behaviour
//     check for `statuscode` on the resolved value and throw
//     themselves (see WebApi's guard in src/web/index.ts).
//   - Only transport failures with no HTTP response at all (DNS,
//     timeout, connection reset) REJECT, with the axios error.
//
// A 429 in either shape (resolved statuscode object, or a stray
// rejection carrying a response) records the server's Retry-After
// hint in the shared rate-limit state (audit P5-09), so auth/retry
// loops elsewhere can hold off instead of hammering a throttling
// endpoint.
//
// Response size is capped (maxContentLength/maxBodyLength): an
// oversized body fails the request instead of being buffered and
// parsed whole on the JS thread. 10 MB is far above anything these
// APIs legitimately return.
const MAX_BODY_BYTES = 10 * 1024 * 1024;

const isSuccessStatus = (status: number) => status >= 200 && status < 300;

function noteIfRateLimited(status: number, headers: any) {
  if (status === 429) {
    noteRateLimited(headers?.['retry-after']);
  }
}

export default class Http {
  get(host: string, path: string, headers: any, signal?: AbortSignal) {
    return new Promise((resolve, reject) => {
      const hostHeaders = {
        // 'Content-Type': 'application/json',
        ...headers,
      };

      axios
        .get(`https://${host}${path}`, {
          headers: hostHeaders,
          timeout: 15000,
          validateStatus: () => true,
          maxContentLength: MAX_BODY_BYTES,
          maxBodyLength: MAX_BODY_BYTES,
          signal,
        })
        .then((res: any) => {
          if (isSuccessStatus(res.status)) {
            resolve(res.data);
          } else {
            noteIfRateLimited(res.status, res.headers);
            resolve({
              statuscode: res.status,
              headers: res.headers,
              body: res.data,
              message: 'Error fetching ' + host + path,
            });
          }
        })
        .catch(e => {
          // With validateStatus always-true an HTTP error status
          // should never land here, but a rejection that DOES carry
          // a 429 response still records the hint before rejecting.
          const status = e?.response?.status;
          if (typeof status === 'number') {
            noteIfRateLimited(status, e?.response?.headers);
          }
          reject(e);
        });
    });
  }

  post(
    host: string,
    path: string,
    headers: any,
    data: any,
    signal?: AbortSignal,
  ) {
    return new Promise((resolve, reject) => {
      const hostHeaders = {
        // 'Content-Type': 'application/json',
        ...headers,
      };

      if (typeof data === 'object') {
        data = JSON.stringify(data);
      }

      axios
        .post(`https://${host}${path}`, data, {
          headers: hostHeaders,
          timeout: 15000,
          validateStatus: () => true,
          maxContentLength: MAX_BODY_BYTES,
          maxBodyLength: MAX_BODY_BYTES,
          signal,
        })
        .then((res: any) => {
          if (isSuccessStatus(res.status)) {
            resolve(res.data);
          } else {
            noteIfRateLimited(res.status, res.headers);
            resolve({
              statuscode: res.status,
              headers: res.headers,
              body: res.data,
              message: 'Error fetching ' + host + path,
            });
          }
        })
        .catch(e => {
          const status = e?.response?.status;
          if (typeof status === 'number') {
            noteIfRateLimited(status, e?.response?.headers);
          }
          reject(e);
        });
    });
  }
}
