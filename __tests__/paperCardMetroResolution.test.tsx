// v6.3.21 regression test: Paper <Card> crash under Metro resolution.
//
// Device failure (v6.3.20, 2026-12-08): a few seconds after launch the
// app died with "Unhandled JS Exception: TypeError: undefined is not a
// function". Decoding the shipped bundle's offsets gave the chain:
// Authentication.ts async completion -> Home.jsx setState -> redux
// dispatch -> react-redux notify -> ReactNativeRenderer render ->
// react-native-paper Card.tsx calling useLatestCallback, whose value
// was undefined.
//
// Root cause: react-native-paper@5.13.1 depends on
// use-latest-callback@^0.1.5 (installed nested as 0.1.11). That
// package's `exports` map points the `import` condition at esm.mjs,
// which does `import exports from './lib/src/index.js'` and reads
// `.default` off the result. Its lib is TypeScript-compiled CJS with
// `__esModule` set and the hook on `exports.default`. Metro (RN 0.81,
// package exports on by default) resolves paper's ESM import through
// the `import` condition to esm.mjs; Babel's interop then applies
// `.default.default` to the lib module, which is undefined for this
// shape — so the hook itself is undefined and the first <Card> mount
// throws. RN 0.72's Metro ignored `exports` and used `main` (the lib
// file directly), which is why this only broke with the RN upgrade.
// Jest's own resolver also uses `main`, so the regular suite could
// never see it.
//
// This test therefore runs under the Metro resolution: jest.config.js
// maps 'use-latest-callback' (moduleNameMapper) to the very esm.mjs
// file Metro bundles for react-native-paper's import (see
// jest/useLatestCallbackMetro.js), for every importer in the Jest
// registry — including react-native-paper's internals. (Precision
// note from the v6.3.21 review: in the pre-fix tree Metro would have
// given @react-navigation/core the hoisted 0.2.3 while this shim gave
// every Jest importer paper's nested 0.1.11; post-fix there is a
// single copy in the tree, so the shim's choice is exactly Metro's
// resolution for every importer.) The test then
// renders a real Paper <Card> — the exact component whose mount
// crashed. The fix (yarn resolution deduping paper onto
// use-latest-callback 0.2.3, whose lib is plain
// `module.exports = fn` and whose esm.mjs interops correctly) makes
// this pass; the 0.1.11 tree makes it fail with the device TypeError.

import React from 'react';
import TestRenderer, {act} from 'react-test-renderer';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const {PaperProvider, Card, Text} = require('react-native-paper');
const useLatestCallback = require('use-latest-callback');

describe('use-latest-callback under Metro-style (esm.mjs) resolution', () => {
  it('resolves to a callable hook', () => {
    expect(typeof useLatestCallback.default).toBe('function');
  });

  it('mounts a Paper Card (the v6.3.20 device crash site)', async () => {
    let renderer: TestRenderer.ReactTestRenderer | undefined;
    await act(async () => {
      renderer = TestRenderer.create(
        <PaperProvider>
          <Card>
            <Card.Content>
              <Text>card body</Text>
            </Card.Content>
          </Card>
        </PaperProvider>,
      );
    });
    expect(renderer).toBeDefined();
    await act(async () => {
      renderer!.unmount();
    });
  });
});
