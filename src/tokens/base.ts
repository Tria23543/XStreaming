import {debugFactory} from '../utils/debug';

const log = debugFactory('tokens/base.js');

// The DisplayClaims shape shared by the JWT-style Xbox tokens
// (audit P6-08 conversion): the xui claim array carries the user
// hash (uhs) and gamertag (gtg) the app reads from a token.
export interface XuiClaim {
  uhs?: string;
  gtg?: string;
  [key: string]: unknown;
}

export interface DisplayClaims {
  xui?: XuiClaim[];
}

// One JWT-style token part as the Xbox services return it (device,
// XSTS, and the three parts inside a Sisu token): the Token string
// itself, its NotAfter expiry, and its display claims. Any extra
// fields the services add are carried through untouched.
export interface JwtTokenPart {
  Token?: string;
  NotAfter?: string;
  DisplayClaims?: DisplayClaims;
  [key: string]: unknown;
}

export default class Token {
  data: any;

  constructor(data: any) {
    this.data = data;
  }

  calculateSecondsLeft(date: Date): number {
    const time = date && date.getTime ? date.getTime() : NaN;
    if (isNaN(time)) {
      // Missing/unparseable expiry (e.g. no NotAfter): treat the token as
      // already expired instead of comparing against NaN, which would
      // make isValid() report a dead token as valid forever.
      return -1;
    }
    const currentDate = new Date();
    return Math.floor((time - currentDate.getTime()) / 1000);
  }

  getSecondsValid(): number {
    log.warn('Warning: getSecondsValid not implemented');

    return 0;
  }

  isValid(): boolean {
    log.warn('Warning: isValid not implemented');

    return false;
  }

  getUserHash(): string | false {
    // Guard the `in` check (audit P5-17): it throws on non-object
    // data (a string, a number), which corrupt stored JSON could
    // otherwise feed in through TokenStore.loadJson.
    if (
      this.data &&
      typeof this.data === 'object' &&
      'UserToken' in this.data
    ) {
      return this.data.UserToken?.DisplayClaims?.xui?.[0]?.uhs || false;
    }

    return false;
  }

  getGamertag(): string | false {
    if (
      this.data &&
      typeof this.data === 'object' &&
      'AuthorizationToken' in this.data
    ) {
      return (
        this.data.AuthorizationToken?.DisplayClaims?.xui?.[0]?.gtg || false
      );
    }

    return false;
  }
}
