/**
 * @format
 */

import {AppRegistry} from 'react-native';
import App from './src/App';
import {name as appName} from './app.json';
import {initPinning} from './src/security/pinning';

// v6.3.19 (audit P2-06): enable SPKI pinning for the app's Microsoft
// API traffic, kicked off at startup before screens mount.
// Fire-and-forget: initPinning never throws (a pinning failure must
// not stop the app from starting). The native initialisation is
// async, so a request fired in the first moments after launch can
// still race it and go unpinned — pinning is fully in force from
// shortly after startup, not from the very first frame.
initPinning();

AppRegistry.registerComponent(appName, () => App);
