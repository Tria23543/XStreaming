import {MMKV} from 'react-native-mmkv';

export const storage = new MMKV();

// The token store's FALLBACK persistence lives in its own MMKV
// instance, exactly as upstream ships it: a plain instance. Since
// v6.3.17 the primary store is the OS Keychain (see
// src/xal/securestore.js and TokenStore.loadAsync): this instance
// is read only to migrate a pre-6.3.17 login into the Keychain, and
// written only when the Keychain is unavailable, so a login is
// never lost to a Keychain failure. An earlier build of ours made
// this an
// ENCRYPTED instance whose key was generated once and kept in the
// default storage above. That design is removed: the key sat in
// plaintext next to the data it protected (no real protection), and
// the encrypted instance's Android native path is the one part of the
// sign-in chain that misbehaves there — writes/reads against it fail
// while every other store (all plain instances) works, which left
// Android unable to persist a login at all. A fresh instance id is
// used so no bytes written by the encrypted instance are ever read
// back through the plain one.
export const tokenStorage = new MMKV({
  id: 'tokenstore.plain',
});
