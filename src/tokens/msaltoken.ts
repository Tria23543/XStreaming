import Token from './base';

// The MSAL transfer token as login.live.com returns it for the
// xCloud console-transfer scope: lpt is the payload the ReadyToConnect
// handshake forwards, expires_in is its lifetime in seconds.
// NOTE for future audits: this scope's success reply is
// {lpt, refresh_token, user_id} — Live ID issues NO access_token
// for it. access_token below stays optional on purpose; requiring
// it (as the P5-05 validator briefly did) rejects every successful
// exchange. Validation keys on lpt (see validateMsalTokenData in
// src/xal/index.ts).
export interface MsalTokenData {
  lpt?: string;
  refresh_token?: string;
  user_id?: string;
  access_token?: string;
  expires_in?: number | string;
  [key: string]: unknown;
}

export default class MsalToken extends Token {
  data: MsalTokenData;
  _objectCreateTime: number;

  constructor(data: MsalTokenData) {
    super(data);
    this.data = data;
    this._objectCreateTime = Date.now();
  }

  getSecondsValid(): number {
    const expiresIn = Number(this.data?.expires_in);
    if (!expiresIn) {
      return 0;
    }
    return Math.floor(
      (this._objectCreateTime + expiresIn * 1000 - Date.now()) / 1000,
    );
  }

  isValid(): boolean {
    return this.getSecondsValid() > 0;
  }
}
