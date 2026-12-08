import Token, {JwtTokenPart} from './base';

export default class DeviceToken extends Token {
  data: JwtTokenPart;

  constructor(data: JwtTokenPart) {
    super(data);
    this.data = data;
  }

  getSecondsValid(): number {
    return this.calculateSecondsLeft(new Date(this.data?.NotAfter as string));
  }

  isValid(): boolean {
    if (
      this.calculateSecondsLeft(new Date(this.data?.NotAfter as string)) <= 0
    ) {
      return false;
    }

    return true;
  }
}
