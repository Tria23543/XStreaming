import Token from './base';

// The GSSV login response (xhome / xgpuweb): gsToken opens the
// streaming session; offeringSettings carries the region list and
// client environments the settings screens read.
export interface StreamingRegion {
  name?: string;
  isDefault?: boolean;
  [key: string]: unknown;
}

export interface StreamingTokenData {
  gsToken?: string;
  durationInSeconds?: number;
  market?: string;
  offeringSettings?: {
    regions?: StreamingRegion[];
    clientCloudSettings?: {
      Environments?: unknown[];
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export default class StreamingToken extends Token {
  data: StreamingTokenData;
  _objectCreateTime: number;

  constructor(tokenData: StreamingTokenData) {
    super(tokenData);
    this.data = tokenData;
    this._objectCreateTime = Date.now();
  }

  // No calculateSecondsLeft override: inherit the base class version,
  // which guards against missing/unparseable expiry dates.

  getSecondsValid(): number {
    if (this.data?.durationInSeconds) {
      return this.calculateSecondsLeft(
        new Date(this._objectCreateTime + this.data.durationInSeconds * 1000),
      );
    }

    return 0;
  }

  isValid(): boolean {
    return this.getSecondsValid() > 0;
  }

  getMarket(): string | undefined {
    return this.data?.market;
  }

  getRegions(): StreamingRegion[] {
    // P5-04: a truthy non-array (schema drift in the GSSV response)
    // must degrade to an empty list — getDefaultRegion() and the
    // settings screens call .filter/.some on the result and would
    // throw on anything else.
    const regions = this.data?.offeringSettings?.regions;
    return Array.isArray(regions) ? regions : [];
  }

  getDefaultRegion(): StreamingRegion | undefined {
    const regions = this.getRegions();
    return regions.filter(region => region.isDefault)[0] || regions[0];
  }

  setDefaultRegion(name: string): boolean {
    const regions = this.getRegions();
    if (!regions.some(region => region.name === name)) {
      return false;
    }
    regions.forEach(region => {
      region.isDefault = region.name === name;
    });
    return true;
  }

  getEnvironments(): unknown[] {
    // P5-04: same Array.isArray guard as getRegions().
    const environments =
      this.data?.offeringSettings?.clientCloudSettings?.Environments;
    return Array.isArray(environments) ? environments : [];
  }
}
