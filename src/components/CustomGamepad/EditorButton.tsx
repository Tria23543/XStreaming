import React from 'react';
import {View} from 'react-native';
import {SvgXml} from 'react-native-svg';
import icons from '../../common/virtualgp';

type Props = {
  name: string;
  // Optional, matching the destructuring defaults below (and the
  // shared GamepadButton's Props): they were declared required while
  // the implementation defaulted them.
  width?: number;
  height?: number;
  scale?: number;
  style?: any;
};

// P6-15 residual: this is the layout EDITOR's static button — it
// only draws the button's icon at a size, with no gesture handling
// at all. It used to share the name GamepadButton with the shared
// pressable implementation (components/GamepadButton), which made
// imports ambiguous about which one a file meant; it is EditorButton
// now, after what it is.
const EditorButton: React.FC<Props> = ({
  name,
  width = 40,
  height = 40,
  scale = 1,
  style,
}) => {
  return (
    <View
      style={style}
      accessibilityRole="button"
      accessibilityLabel={name}>
      <SvgXml xml={icons[name]} width={width * scale} height={height * scale} />
    </View>
  );
};

export default EditorButton;
