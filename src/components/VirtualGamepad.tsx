import React from 'react';
import {
  StyleSheet,
  View,
  TouchableOpacity,
  useWindowDimensions,
} from 'react-native';
import GamepadButton from './GamepadButton';
import {ReactNativeJoystick} from '../components/Joystick';
import {SvgXml} from 'react-native-svg';

// The D-pad's plus outline in its 76x80 box (cross centre at 38,40),
// drawn by an SVG layer: the four touch segments used to draw it with
// their own borders, and extending the arms to meet at the centre
// (the dead-zone fix) joined those borders into an internal square
// outline. The polygon is inset by half the stroke, like the inside
// borders it replaces, and draws the outer outline only.
const DPAD_OUTLINE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 76 80"><polygon points="29,1 47,1 47,31 75,31 75,49 47,49 47,79 29,79 29,49 1,49 1,31 29,31" fill="none" stroke="#ffffff" stroke-width="2"/></svg>`;

type Props = {
  opacity: number;
  onPressIn: (name: string) => {};
  onPressOut: (name: string) => {};
  onStickMove: (id: string, position: any) => {};
};

const VirtualGamepad: React.FC<Props> = ({
  opacity = 0.6,
  onPressIn,
  onPressOut,
  onStickMove,
}) => {
  // Stable identities: GamepadButton memoises its gesture object on
  // these callbacks, so fresh inline closures here would rebuild
  // every button's gesture on every render and defeat the memo.
  const handlePressIn = React.useCallback(
    (name: string) => {
      onPressIn && onPressIn(name);
    },
    [onPressIn],
  );

  const handlePressOut = React.useCallback(
    (name: string) => {
      onPressOut && onPressOut(name);
    },
    [onPressOut],
  );

  const handleStickMove = React.useCallback(
    (id: string, data: any) => {
      onStickMove && onStickMove(id, data);
    },
    [onStickMove],
  );

  // Per-stick stable handlers for the Joystick props: the inline
  // closures used before rebuilt the stick's gesture handling on
  // every render.
  const handleLeftStick = React.useCallback(
    (data: any) => handleStickMove('left', data),
    [handleStickMove],
  );

  const handleRightStick = React.useCallback(
    (data: any) => handleStickMove('right', data),
    [handleStickMove],
  );

  // useWindowDimensions, not a one-off Dimensions.get: the centre
  // buttons' positions must follow a rotation, not the size captured
  // at first render.
  const {width} = useWindowDimensions();

  const nexusLeft = width * 0.5 - 20;
  const viewLeft = width * 0.5 - 100;
  const menuLeft = width * 0.5 + 60;

  return (
    <View style={styles.wrap} pointerEvents="box-none">
      <GamepadButton
        name="LeftTrigger"
        accessibilityLabel="LeftTrigger"
        style={[styles.button, styles.lt, {opacity}]}
        onPressIn={handlePressIn}
        onPressOut={handlePressOut}
      />

      <GamepadButton
        name="RightTrigger"
        accessibilityLabel="RightTrigger"
        style={[styles.button, styles.rt, {opacity}]}
        onPressIn={handlePressIn}
        onPressOut={handlePressOut}
      />

      <GamepadButton
        name="LeftShoulder"
        accessibilityLabel="LeftShoulder"
        style={[styles.button, styles.lb, {opacity}]}
        onPressIn={handlePressIn}
        onPressOut={handlePressOut}
      />

      <GamepadButton
        name="RightShoulder"
        accessibilityLabel="RightShoulder"
        style={[styles.button, styles.rb, {opacity}]}
        onPressIn={handlePressIn}
        onPressOut={handlePressOut}
      />

      <GamepadButton
        name="A"
        accessibilityLabel="A"
        style={[styles.button, styles.a, {opacity}]}
        onPressIn={handlePressIn}
        onPressOut={handlePressOut}
      />

      <GamepadButton
        name="B"
        accessibilityLabel="B"
        style={[styles.button, styles.b, {opacity}]}
        onPressIn={handlePressIn}
        onPressOut={handlePressOut}
      />

      <GamepadButton
        name="X"
        accessibilityLabel="X"
        style={[styles.button, styles.x, {opacity}]}
        onPressIn={handlePressIn}
        onPressOut={handlePressOut}
      />

      <GamepadButton
        name="Y"
        accessibilityLabel="Y"
        style={[styles.button, styles.y, {opacity}]}
        onPressIn={handlePressIn}
        onPressOut={handlePressOut}
      />

      <GamepadButton
        name="LeftThumb"
        accessibilityLabel="LeftThumb"
        style={[styles.button, styles.l3, {opacity}]}
        onPressIn={handlePressIn}
        onPressOut={handlePressOut}
      />

      <GamepadButton
        name="RightThumb"
        accessibilityLabel="RightThumb"
        style={[styles.button, styles.r3, {opacity}]}
        onPressIn={handlePressIn}
        onPressOut={handlePressOut}
      />

      <GamepadButton
        name="View"
        accessibilityLabel="View"
        style={[styles.button, styles.view, {left: viewLeft, opacity}]}
        onPressIn={handlePressIn}
        onPressOut={handlePressOut}
      />

      <GamepadButton
        name="Nexus"
        accessibilityLabel="Nexus"
        style={[styles.button, styles.nexus, {left: nexusLeft, opacity}]}
        onPressIn={handlePressIn}
        onPressOut={handlePressOut}
      />

      <GamepadButton
        name="Menu"
        accessibilityLabel="Menu"
        style={[styles.button, styles.menu, {left: menuLeft, opacity}]}
        onPressIn={handlePressIn}
        onPressOut={handlePressOut}
      />

      {/* A11y (audit, in-stream gamepad labels): the D-pad segments
          below are plain TouchableOpacity and carry role + label
          directly, matching the editor's Dpad.tsx. The GamepadButton
          buttons above carry theirs through the shared component's
          accessibilityLabel prop (audit D follow-up). */}
      <View style={[styles.dpadOutline, {opacity}]} pointerEvents="none">
        <SvgXml xml={DPAD_OUTLINE_SVG} width="100%" height="100%" />
      </View>
      <TouchableOpacity
        style={[styles.button, styles.dpadLeft, {opacity}]}
        accessibilityRole="button"
        accessibilityLabel="DPadLeft"
        onPressIn={() => {
          handlePressIn('DPadLeft');
        }}
        onPressOut={() => {
          handlePressOut('DPadLeft');
        }}
      />
      <TouchableOpacity
        style={[styles.button, styles.dpadTop, {opacity}]}
        accessibilityRole="button"
        accessibilityLabel="DPadUp"
        onPressIn={() => {
          handlePressIn('DPadUp');
        }}
        onPressOut={() => {
          handlePressOut('DPadUp');
        }}
      />
      <TouchableOpacity
        style={[styles.button, styles.dpadRight, {opacity}]}
        accessibilityRole="button"
        accessibilityLabel="DPadRight"
        onPressIn={() => {
          handlePressIn('DPadRight');
        }}
        onPressOut={() => {
          handlePressOut('DPadRight');
        }}
      />
      <TouchableOpacity
        style={[styles.button, styles.dpadBottom, {opacity}]}
        accessibilityRole="button"
        accessibilityLabel="DPadDown"
        onPressIn={() => {
          handlePressIn('DPadDown');
        }}
        onPressOut={() => {
          handlePressOut('DPadDown');
        }}
      />

      <View style={[styles.button, styles.leftJs, {opacity}]}>
        <ReactNativeJoystick
          color="#ffffff"
          radius={50}
          onMove={handleLeftStick}
          onStart={handleLeftStick}
          onStop={handleLeftStick}
        />
      </View>

      <View style={[styles.button, styles.rightJs, {opacity}]}>
        <ReactNativeJoystick
          color="#ffffff"
          radius={50}
          onMove={handleRightStick}
          onStart={handleRightStick}
          onStop={handleRightStick}
        />
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  wrap: {
    // backgroundColor: 'rgba(255, 255, 255, 0.3)',
    position: 'absolute',
    top: 0,
    left: 0,
    bottom: 0,
    right: 0,
    zIndex: 9,
  },
  button: {
    // No opacity here: every call site passes its own {opacity}, so a
    // value in the base style was always overridden and never seen.
    position: 'absolute',
  },
  lt: {
    left: 20,
    top: 40,
  },
  rt: {
    right: 20,
    top: 40,
  },
  lb: {
    left: 20,
    top: 100,
  },
  rb: {
    right: 20,
    top: 100,
  },
  a: {
    bottom: 50,
    right: 70,
  },
  b: {
    bottom: 90,
    right: 30,
  },
  x: {
    bottom: 90,
    right: 110,
  },
  y: {
    bottom: 130,
    right: 70,
  },
  l3: {
    bottom: 50,
    left: 130,
  },
  r3: {
    bottom: 20,
    right: 210,
  },
  view: {
    bottom: 10,
  },
  nexus: {
    bottom: 10,
  },
  menu: {
    bottom: 10,
  },
  leftJs: {
    left: 100,
    bottom: 110,
  },
  rightJs: {
    right: 180,
    bottom: 80,
  },
  dpadOutline: {
    position: 'absolute',
    left: 30,
    bottom: 50,
    width: 76,
    height: 80,
  },
  // Touch geometry only — the visible outline is the SVG layer's.
  dpadLeft: {
    width: 38,
    height: 20,
    left: 30,
    bottom: 80,
  },
  dpadTop: {
    width: 20,
    height: 40,
    left: 58,
    bottom: 90,
  },
  dpadRight: {
    width: 38,
    height: 20,
    left: 68,
    bottom: 80,
  },
  dpadBottom: {
    width: 20,
    height: 40,
    left: 58,
    bottom: 50,
  },
});

// P3-02: memoised — with Stream's handlers now stable
// (useCallback), React.memo keeps a Stream re-render from
// reconciling every button/stick and rebuilding their gestures.
export default React.memo(VirtualGamepad);
