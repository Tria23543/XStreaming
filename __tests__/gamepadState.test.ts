// P6-12 extraction coverage: the gamepad button-state tracker moved
// out of Stream.jsx into common/gamepadState. These tests pin the
// exact semantics the Stream screen's event handlers and
// send-on-change bridge rely on: the bitmask mapping, the 15 digital
// keys setGpState manages (triggers/axes are written directly and
// must NOT be touched), and resetButtonState zeroing buttons only.

import {
  gpState,
  getPressedButtons,
  setGpState,
  resetButtonState,
} from '../src/common/gamepadState';
import {GAMEPAD_MAPING} from '../src/common';

const zeroAxesAndTriggers = () => {
  gpState.LeftTrigger = 0;
  gpState.RightTrigger = 0;
  gpState.LeftThumbXAxis = 0;
  gpState.LeftThumbYAxis = 0;
  gpState.RightThumbXAxis = 0;
  gpState.RightThumbYAxis = 0;
};

beforeEach(() => {
  resetButtonState();
  zeroAxesAndTriggers();
});

describe('getPressedButtons', () => {
  it('maps a combined bitmask to the pressed button names', () => {
    // eslint-disable-next-line no-bitwise
    const combined = GAMEPAD_MAPING.A | GAMEPAD_MAPING.DPadUp;
    expect(getPressedButtons(combined).sort()).toEqual(['A', 'DPadUp']);
  });

  it('returns an empty list for 0', () => {
    expect(getPressedButtons(0)).toEqual([]);
  });

  it('requires the full flag value (a partial bit does not count)', () => {
    // A is 0x1000; a stray low bit alone must not register as A.
    expect(getPressedButtons(0x0001)).toEqual(['DPadUp']);
  });
});

describe('setGpState', () => {
  it('sets listed buttons to 1 and every other managed button to 0', () => {
    setGpState(['A', 'Menu']);
    expect(gpState.A).toBe(1);
    expect(gpState.Menu).toBe(1);
    expect(gpState.B).toBe(0);
    expect(gpState.Nexus).toBe(0);
  });

  it('clears previously set buttons not in the new list', () => {
    setGpState(['A']);
    setGpState(['B']);
    expect(gpState.A).toBe(0);
    expect(gpState.B).toBe(1);
  });

  it('does not touch triggers or axes', () => {
    gpState.LeftTrigger = 0.5;
    gpState.LeftThumbXAxis = 0.25;
    setGpState(['X']);
    expect(gpState.LeftTrigger).toBe(0.5);
    expect(gpState.LeftThumbXAxis).toBe(0.25);
  });
});

describe('resetButtonState', () => {
  it('zeroes all managed buttons but leaves triggers and axes alone', () => {
    setGpState(['A', 'Y', 'DPadLeft']);
    gpState.RightTrigger = 1;
    gpState.RightThumbYAxis = -0.75;
    resetButtonState();
    expect(gpState.A).toBe(0);
    expect(gpState.Y).toBe(0);
    expect(gpState.DPadLeft).toBe(0);
    expect(gpState.RightTrigger).toBe(1);
    expect(gpState.RightThumbYAxis).toBe(-0.75);
  });
});
