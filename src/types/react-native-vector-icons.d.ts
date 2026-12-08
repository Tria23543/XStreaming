// react-native-vector-icons ships no TypeScript declarations for
// its per-set entry points, and @types/react-native-vector-icons
// is not among the project's dev dependencies — every .tsx file
// importing the Ionicons set failed `tsc --noEmit` with TS7016
// (the .jsx importers never surfaced it). This declaration covers
// exactly the props the app's components pass.
declare module 'react-native-vector-icons/Ionicons' {
  import * as React from 'react';
  import {StyleProp, TextStyle} from 'react-native';

  export interface IoniconsIconProps {
    name: string;
    size?: number;
    color?: string;
    style?: StyleProp<TextStyle>;
  }

  const Ionicons: React.ComponentType<IoniconsIconProps>;
  export default Ionicons;
}
