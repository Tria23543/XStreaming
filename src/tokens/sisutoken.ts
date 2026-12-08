import Token, {JwtTokenPart} from './base';

// The Sisu authorization response: three JWT parts whose expiries
// bound the whole token's validity — it is only as valid as its
// shortest-lived part.
export interface SisuTokenData {
  TitleToken?: JwtTokenPart;
  UserToken?: JwtTokenPart;
  AuthorizationToken?: JwtTokenPart;
  [key: string]: unknown;
}

export default class SisuToken extends Token {
  data: SisuTokenData;

  constructor(data: SisuTokenData) {
    super(data);
    this.data = data;
  }

  getSecondsValid(): number {
    if (
      !this.data?.TitleToken?.NotAfter ||
      !this.data?.UserToken?.NotAfter ||
      !this.data?.AuthorizationToken?.NotAfter
    ) {
      return 0;
    }
    const secondsLeftTitle = this.calculateSecondsLeft(
      new Date(this.data.TitleToken.NotAfter),
    );
    const secondsLeftUser = this.calculateSecondsLeft(
      new Date(this.data.UserToken.NotAfter),
    );
    const secondsLeftAuthorization = this.calculateSecondsLeft(
      new Date(this.data.AuthorizationToken.NotAfter),
    );
    return Math.min(
      secondsLeftTitle,
      secondsLeftUser,
      secondsLeftAuthorization,
    );
  }

  isValid(): boolean {
    return this.getSecondsValid() > 0;
  }

  getUserHash(): string | false {
    return this.data?.UserToken?.DisplayClaims?.xui?.[0]?.uhs || false;
  }

  getGamertag(): string | false {
    return this.data?.AuthorizationToken?.DisplayClaims?.xui?.[0]?.gtg || false;
  }
}
