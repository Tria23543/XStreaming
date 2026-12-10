import {GAMEPAD_MAPING} from './index';

// The physical-gamepad button/axis state the Stream screen streams
// to the WebView (extracted from Stream.jsx, audit P6-12). This is
// a deliberate module-level singleton: the native controller event
// listener, the on-screen gamepad handlers, and the send-on-change
// bridge all read and write the SAME object, and the bridge diffs
// it against its last-sent snapshot — splitting it per-consumer
// would break the diffing. The helpers below are the only writers
// that touch the button keys as a group; triggers and axes are
// written directly by the event handlers, exactly as before.
export interface GamepadState {
  A: number;
  B: number;
  X: number;
  Y: number;
  LeftShoulder: number;
  RightShoulder: number;
  LeftTrigger: number;
  RightTrigger: number;
  View: number;
  Menu: number;
  LeftThumb: number;
  RightThumb: number;
  DPadUp: number;
  DPadDown: number;
  DPadLeft: number;
  DPadRight: number;
  Nexus: number;

  LeftThumbXAxis: number;
  LeftThumbYAxis: number;
  RightThumbXAxis: number;
  RightThumbYAxis: number;
}

export const gpState: GamepadState = {
  A: 0,
  B: 0,
  X: 0,
  Y: 0,
  LeftShoulder: 0,
  RightShoulder: 0,
  LeftTrigger: 0,
  RightTrigger: 0,
  View: 0,
  Menu: 0,
  LeftThumb: 0,
  RightThumb: 0,
  DPadUp: 0,
  DPadDown: 0,
  DPadLeft: 0,
  DPadRight: 0,
  Nexus: 0,

  LeftThumbXAxis: 0.0,
  LeftThumbYAxis: 0.0,
  RightThumbXAxis: 0.0,
  RightThumbYAxis: 0.0,
};

// The digital button keys setGpState/resetButtonState operate on.
// Triggers are NOT in this list: they carry analogue values and are
// written directly by the controller event handler.
const BUTTON_KEYS = [
  'A',
  'B',
  'X',
  'Y',
  'LeftShoulder',
  'RightShoulder',
  'View',
  'Menu',
  'LeftThumb',
  'RightThumb',
  'DPadUp',
  'DPadDown',
  'DPadLeft',
  'DPadRight',
  'Nexus',
] as const;

export const getPressedButtons = (combinedValue: number): string[] => {
  const pressedButtons: string[] = [];
  for (const [button, value] of Object.entries(GAMEPAD_MAPING)) {
    // eslint-disable-next-line no-bitwise
    if ((combinedValue & value) === value) {
      pressedButtons.push(button);
    }
  }
  return pressedButtons;
};

export const setGpState = (combinedKeys: string[]): void => {
  BUTTON_KEYS.forEach(k => {
    if (combinedKeys.includes(k)) {
      gpState[k] = 1;
    } else {
      gpState[k] = 0;
    }
  });
};

export const resetButtonState = (): void => {
  BUTTON_KEYS.forEach(k => {
    gpState[k] = 0;
  });
};

// Virtual (on-screen) stick move -> gpState axes. The Joystick
// component reports dist.x/dist.y in screen coordinates: right and
// DOWN are positive (distY = fingerY - wrapperRadius). gpState uses
// the same down-positive Y convention the player bundle consumes
// (it maps Gamepad-API axes[1]/[3] straight into
// Left/RightThumbYAxis and negates only on the wire frame), which
// is why the physical-pad path negates GCController's up-positive
// yAxis. So the virtual values pass through unnegated.
export const applyVirtualStickMove = (
  id: string,
  data: {dist: {x: number | string; y: number | string}},
): void => {
  let leveledX = data.dist.x;
  let leveledY = data.dist.y;

  // Normalize strings to numbers: toFixed is a Number method, so the
  // old "fix-up" (calling it on a string) would itself have thrown.
  if (typeof leveledX === 'string') {
    leveledX = parseFloat(leveledX) || 0;
  }
  if (typeof leveledY === 'string') {
    leveledY = parseFloat(leveledY) || 0;
  }

  if (id === 'right') {
    gpState.RightThumbXAxis = Number(leveledX);
    gpState.RightThumbYAxis = Number(leveledY);
  } else {
    gpState.LeftThumbXAxis = Number(leveledX);
    gpState.LeftThumbYAxis = Number(leveledY);
  }
};
