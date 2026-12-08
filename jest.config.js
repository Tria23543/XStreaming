module.exports = {
  preset: 'react-native',
  // v6.3.21: resolve 'use-latest-callback' the way Metro does
  // (package `exports` -> `import` condition -> esm.mjs), not via
  // Jest's `main`-field default. The divergence between the two
  // resolutions is exactly what shipped the v6.3.20 Paper <Card>
  // crash; see jest/useLatestCallbackMetro.js.
  moduleNameMapper: {
    '^use-latest-callback$': '<rootDir>/jest/useLatestCallbackMetro.js',
  },
  // The preset's transform pattern covers js/ts/tsx but NOT .jsx —
  // and every screen in src/pages is .jsx. Metro bundles them fine,
  // but Jest never transformed one until the smoke test imported the
  // App graph. Restate the preset's transform map with jsx added
  // (project-level `transform` replaces the preset's, so the asset
  // transformer is restated too, unchanged).
  transform: {
    // v6.3.21: mjs added — Metro transforms .mjs (package `exports`
    // `import` targets such as use-latest-callback's esm.mjs); Jest
    // must too, or the Metro-resolution regression test cannot load
    // the file Metro actually bundles.
    '^.+\\.(js|jsx|mjs|ts|tsx)$': 'babel-jest',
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
  // v6.3.21: use-latest-callback added — the paper-Card regression
  // test (__tests__/paperCardMetroResolution.test.tsx) loads that
  // package's esm.mjs (the file Metro resolves via package exports),
  // which Jest must transform like Metro/Babel does.
  transformIgnorePatterns: [
    'node_modules/(?!((jest-)?react-native(-[a-z0-9-]+)?|@react-native(-community)?|@react-navigation|react-redux|redux|reselect|use-latest-callback)/)',
  ],
};
