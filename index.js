/**
 * @format
 */

// react-native-gesture-handler must be imported before anything else
// that can mount a screen (its documented entry-point requirement).
import 'react-native-gesture-handler';

import {AppRegistry} from 'react-native';
import App from './src/App';
import {name as appName} from './app.json';
import {initPinning} from './src/security/pinning';

// Register the root component before kicking off any optional
// startup subsystem: initPinning() runs after this, so a failure in
// it can never precede or gate registration. (Module imports above
// still evaluate first — this ordering covers the init CALL, which
// is the part startup code here controls.)
AppRegistry.registerComponent(appName, () => App);

// v6.3.19 (audit P2-06): enable SPKI pinning for the app's Microsoft
// API traffic. Fire-and-forget AFTER registration: initPinning never
// throws (a pinning failure must not stop the app from starting).
// The native initialisation is async, so a request fired in the
// first moments after launch can still race it and go unpinned —
// pinning is fully in force from shortly after startup, not from
// the very first frame. Audit A-05: initPinning now records its
// attempt as a shared promise — a bootstrap that must not race it
// awaits whenPinningReady() from src/security/pinning before its
// first API call; this kick-off stays fire-and-forget so App
// registration is never gated on it.
initPinning();
