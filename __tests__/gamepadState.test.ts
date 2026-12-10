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
  applyVirtualStickMove,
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

// v6.3.31: virtual-stick Y convention. The Joystick wrapper carries
// transform rotateX '180deg' (src/components/Joystick/index.tsx), so
// RNGH gesture coordinates are in flipped local space and dist.y is
// UP-positive in the app: pushing the on-screen stick UP reports a
// POSITIVE dist.y. gpState Y is down-positive (the convention the
// player bundle consumes; the physical path negates GCController's
// up-positive yAxis to reach it). applyVirtualStickMove must
// therefore NEGATE dist.y — the original handler did, and v6.3.30
// wrongly removed that negation, inverting both sticks on device.
describe('applyVirtualStickMove', () => {
  it('rotateX flip: left stick up (dist.y positive) gives negative LeftThumbYAxis', () => {
    applyVirtualStickMove('left', {dist: {x: 0, y: 0.8}});
    expect(gpState.LeftThumbYAxis).toBe(-0.8);
  });

  it('left stick down (dist.y negative) gives positive LeftThumbYAxis', () => {
    applyVirtualStickMove('left', {dist: {x: 0, y: -0.8}});
    expect(gpState.LeftThumbYAxis).toBe(0.8);
  });

  it('right stick up (dist.y positive) gives negative RightThumbYAxis', () => {
    applyVirtualStickMove('right', {dist: {x: 0, y: 0.6}});
    expect(gpState.RightThumbYAxis).toBe(-0.6);
  });

  it('right stick down (dist.y negative) gives positive RightThumbYAxis', () => {
    applyVirtualStickMove('right', {dist: {x: 0, y: -0.6}});
    expect(gpState.RightThumbYAxis).toBe(0.6);
  });

  it('X axes pass through right-positive on both sticks', () => {
    applyVirtualStickMove('left', {dist: {x: -0.5, y: 0}});
    applyVirtualStickMove('right', {dist: {x: 0.5, y: 0}});
    expect(gpState.LeftThumbXAxis).toBe(-0.5);
    expect(gpState.RightThumbXAxis).toBe(0.5);
  });

  it('moving one stick does not touch the other', () => {
    applyVirtualStickMove('left', {dist: {x: 0.3, y: -0.3}});
    expect(gpState.RightThumbXAxis).toBe(0);
    expect(gpState.RightThumbYAxis).toBe(0);
  });

  it('string dist values are normalised to numbers', () => {
    applyVirtualStickMove('left', {dist: {x: '0.25', y: '-0.25'}});
    expect(gpState.LeftThumbXAxis).toBe(0.25);
    expect(gpState.LeftThumbYAxis).toBe(0.25);
  });
});
