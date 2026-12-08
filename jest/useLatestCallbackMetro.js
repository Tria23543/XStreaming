// Jest stand-in for Metro's resolution of 'use-latest-callback'
// (wired up via moduleNameMapper in jest.config.js).
//
// Why this exists: Jest's resolver follows the package `main` field,
// but Metro (RN 0.81, package exports on by default) follows the
// `exports` map's `import` condition for ESM importers and bundles
// the package's esm.mjs instead. In v6.3.20 those two resolutions
// behaved differently — the esm.mjs of the copy installed for
// react-native-paper (0.1.11) evaluates to an undefined default
// export under Babel interop, crashing the first Paper <Card> mount
// on device while every Jest test stayed green. This shim makes
// Jest load exactly the file Metro bundles — the copy installed for
// react-native-paper when a distinct one exists (nested
// node_modules), otherwise the hoisted top-level copy — so the test
// suite exercises the same module shape as the shipped bundle.
const fs = require('fs');
const path = require('path');

const candidates = [
  path.join(
    __dirname,
    '..',
    'node_modules',
    'react-native-paper',
    'node_modules',
    'use-latest-callback',
    'esm.mjs',
  ),
  path.join(__dirname, '..', 'node_modules', 'use-latest-callback', 'esm.mjs'),
];

const target = candidates.find(p => fs.existsSync(p));
if (!target) {
  throw new Error('use-latest-callback esm.mjs not found in install tree');
}

module.exports = require(target);
