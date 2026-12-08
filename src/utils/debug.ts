import {logger, consoleTransport} from 'react-native-logs';

// Release logging gate (audit P2-03, v6.3.17): log call sites
// across the app have historically included full API responses,
// and on iOS those reach the unified log / any paired computer's
// device console. Production builds therefore run at minimum
// severity 'error' — react-native-logs' `severity` config is the
// least important level that is still emitted, so debug/info/warn
// are dropped before any transport sees them — while __DEV__
// builds keep the full firehose for development. Errors still
// surface in production: they are message-only at the call sites
// that matter (auth, plan diagnostics) by the codebase's own rule.
// No settings-store import here: the store layers import this
// factory, and importing back would close a cycle.
export const debugFactory = (namespace: string) => {
  const minSeverity: 'debug' | 'error' = __DEV__ ? 'debug' : 'error';
  const config = {
    severity: minSeverity,
    transport: consoleTransport,
    transportOptions: {
      colors: {
        debug: 'blueBright',
        info: 'greenBright',
        warn: 'yellowBright',
        error: 'redBright',
        // `as const`: react-native-logs types the colour values as
        // a string-literal union; a plain object literal widens
        // them to string and fails the config's type check.
      } as const,
    },
    enabledExtensions: [namespace],
  };
  const rootLog = logger.createLogger(config);
  const log = rootLog.extend(namespace);
  return log;
};
