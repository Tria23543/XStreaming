module.exports = {
  preset: 'react-native',
  // The preset's transform pattern covers js/ts/tsx but NOT .jsx —
  // and every screen in src/pages is .jsx. Metro bundles them fine,
  // but Jest never transformed one until the smoke test imported the
  // App graph. Restate the preset's transform map with jsx added
  // (project-level `transform` replaces the preset's, so the asset
  // transformer is restated too, unchanged).
  transform: {
    '^.+\\.(js|jsx|ts|tsx)$': 'babel-jest',
    '^.+\\.(bmp|gif|jpg|jpeg|mp4|png|psd|svg|webp)$': require.resolve(
      'react-native/jest/assetFileTransformer.js',
    ),
  },
  // v6.3.20: the root-render smoke test (__tests__/appRender.test.tsx)
  // imports the real navigation graph. The react-native preset's
  // transform allowlist predates that need — @react-navigation's
  // packages ship assets (e.g. @react-navigation/elements' back-icon
  // PNG) that only parse once the preset's asset transformer is
  // allowed to see them. Same pattern as the preset, widened to
  // react-native-* suffixed packages and extended with the other
  // ESM-shipping app libraries the App graph pulls in
  // (@react-navigation, react-redux/redux/reselect); nothing else
  // changes.
  transformIgnorePatterns: [
    'node_modules/(?!((jest-)?react-native(-[a-z0-9-]+)?|@react-native(-community)?|@react-navigation|react-redux|redux|reselect)/)',
  ],
};
