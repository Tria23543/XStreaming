import Token from './base';

// The OAuth user token as login.live.com returns it (and as the
// token store persists it): the access/refresh token pair plus the
// expiry fields. TokenStore.setUserToken rewrites expires_in into
// an absolute expires_on ISO string after a refresh.
export interface UserTokenData {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number | string;
  expires_on?: string;
  [key: string]: unknown;
}

export default class UserToken extends Token {
  data: UserTokenData;

  constructor(data: UserTokenData) {
    super(data);
    this.data = data;
  }

  // No calculateSecondsLeft override: the base class version returns
  // -1 for a missing/unparseable expiry, while a local copy returned
  // NaN — and NaN comparisons would read a dead token as valid.

  getSecondsValid(): number {
    return this.calculateSecondsLeft(new Date(this.data?.expires_on as string));
  }

  isValid(): boolean {
    const secondsLeft = this.calculateSecondsLeft(
      new Date(this.data?.expires_on as string),
    );
    return secondsLeft > 0;
  }
}
