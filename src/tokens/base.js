import {debugFactory} from '../utils/debug';

const log = debugFactory('tokens/base.js');

export default class Token {
  data;

  constructor(data) {
    this.data = data;
  }

  calculateSecondsLeft(date) {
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

  getSecondsValid() {
    log.warn('Warning: getSecondsValid not implemented');

    return 0;
  }

  isValid() {
    log.warn('Warning: isValid not implemented');

    return false;
  }

  getUserHash() {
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

  getGamertag() {
    if (
      this.data &&
      typeof this.data === 'object' &&
      'AuthorizationToken' in this.data
    ) {
      return this.data.AuthorizationToken?.DisplayClaims?.xui?.[0]?.gtg || false;
    }

    return false;
  }
}
