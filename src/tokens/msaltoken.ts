import Token from './base';

// The MSAL transfer token as login.live.com returns it for the
// xCloud console-transfer scope: lpt is the payload the ReadyToConnect
// handshake forwards, expires_in is its lifetime in seconds.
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
