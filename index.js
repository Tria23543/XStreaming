/**
 * @format
 */

import {AppRegistry} from 'react-native';
import App from './src/App';
import {name as appName} from './app.json';
import {initPinning} from './src/security/pinning';

// v6.3.19 (audit P2-06): enable SPKI pinning for the app's Microsoft
// API traffic before any screen can fire a request. Fire-and-forget:
// initPinning never throws (a pinning failure must not stop the app
// from starting), and TrustKit's swizzle applies to every
// NSURLSession created after this call.
initPinning();

AppRegistry.registerComponent(appName, () => App);
