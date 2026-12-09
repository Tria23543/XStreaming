import React from 'react';
import {TouchableOpacity} from 'react-native';
import {GestureDetector, Gesture} from 'react-native-gesture-handler';
import {SvgXml} from 'react-native-svg';
import icons from '../common/virtualgp';

type Props = {
  name: string;
  width?: number;
  height?: number;
  scale?: number;
  style: any;
  onPressIn: (name: string) => void;
  onPressOut: (name: string) => void;
  // Optional a11y label forwarded to the touchable (audit: in-stream
  // gamepad buttons were unlabelled). Optional so the layout editor's
  // re-export and other call sites keep working unchanged.
  accessibilityLabel?: string;
};

// The single GamepadButton implementation. The layout editor's copy
// (components/CustomGamepad/GamepadButton) used to duplicate this
// file with only the width/height/scale props added; it now re-exports
// this one, so a gesture fix can never land in one copy and not the
// other. With the defaults (40x40 at scale 1) this renders exactly
// what the fixed-size version did.
const GamepadButton: React.FC<Props> = ({
  name,
  width = 40,
  height = 40,
  scale = 1,
  onPressIn,
  onPressOut,
  style,
  accessibilityLabel,
}) => {
  const startedRef = React.useRef(false);
  const longPressGesture = React.useMemo(
    () =>
      Gesture.LongPress()
        .onStart(() => {
          startedRef.current = true;
          onPressIn && onPressIn(name);
        })
        .onFinalize(() => {
          // onFinalize fires after both a normal end and a cancellation, so
          // it alone covers release; binding onEnd as well would call
          // onPressOut twice for every normal release. It also fires when
          // the gesture FAILED (e.g. a tap shorter than minDuration never
          // reached onStart) — only release a button that was actually
          // pressed.
          if (startedRef.current) {
            startedRef.current = false;
            onPressOut && onPressOut(name);
          }
        })
        .minDuration(16),
    [name, onPressIn, onPressOut],
  );

  return (
    <GestureDetector gesture={longPressGesture}>
      <TouchableOpacity
        style={style}
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}>
        <SvgXml
          xml={icons[name]}
          width={width * scale}
          height={height * scale}
        />
      </TouchableOpacity>
    </GestureDetector>
  );
};

export default GamepadButton;
