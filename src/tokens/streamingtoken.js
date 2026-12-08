import Token from './base';

export default class StreamingToken extends Token {
  constructor(tokenData) {
    super(tokenData);
    this.data = tokenData;
    this._objectCreateTime = Date.now();
  }

  // No calculateSecondsLeft override: inherit the base class version,
  // which guards against missing/unparseable expiry dates.

  getSecondsValid() {
    if (this.data?.durationInSeconds) {
      return this.calculateSecondsLeft(
        new Date(this._objectCreateTime + this.data.durationInSeconds * 1000),
      );
    }

    return 0;
  }

  isValid() {
    return this.getSecondsValid() > 0;
  }

  getMarket() {
    return this.data?.market;
  }

  getRegions() {
    // P5-04: a truthy non-array (schema drift in the GSSV response)
    // must degrade to an empty list — getDefaultRegion() and the
    // settings screens call .filter/.some on the result and would
    // throw on anything else.
    const regions = this.data?.offeringSettings?.regions;
    return Array.isArray(regions) ? regions : [];
  }

  getDefaultRegion() {
    const regions = this.getRegions();
    return regions.filter(region => region.isDefault)[0] || regions[0];
  }

  setDefaultRegion(name) {
    const regions = this.getRegions();
    if (!regions.some(region => region.name === name)) {
      return false;
    }
    regions.forEach(region => {
      region.isDefault = region.name === name;
    });
    return true;
  }

  getEnvironments() {
    // P5-04: same Array.isArray guard as getRegions().
    const environments =
      this.data?.offeringSettings?.clientCloudSettings?.Environments;
    return Array.isArray(environments) ? environments : [];
  }
}
