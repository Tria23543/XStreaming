import React from 'react';
import {
  View,
  Alert,
  NativeModules,
  Vibration,
  NativeEventEmitter,
  StyleSheet,
  ScrollView,
  Dimensions,
  Platform,
} from 'react-native';
import {
  Portal,
  Modal,
  Card,
  List,
  Button,
  IconButton,
  TextInput,
  Text,
  Snackbar,
} from 'react-native-paper';
import {WebView} from 'react-native-webview';
import Orientation from 'react-native-orientation-locker';
import RNRestart from 'react-native-restart';
import XcloudApi from '../xCloud';
import {useSelector} from 'react-redux';
import {getSettings, saveSettings} from '../store/settingStore';
import {useTranslation} from 'react-i18next';
import {debugFactory} from '../utils/debug';
import WebApi from '../web';
import VirtualGamepad from '../components/VirtualGamepad';
import CustomVirtualGamepad from '../components/CustomVirtualGamepad';
import PerfPanel from '../components/PerfPanel';
import Display from '../components/Display';
import {
  gpState,
  getPressedButtons,
  setGpState,
  resetButtonState,
  applyVirtualStickMove,
} from '../common/gamepadState';

const log = debugFactory('StreamScreen');

const CONNECTED = 'connected';

// ---------------------------------------------------------------------------
// C-11: dead-session watchdog.
//
// Every RN-side recovery path in this screen used to begin from a
// message emitted by the stream bundle (streamingClosed /
// timeoutExit) or from a user action: if the bundle died silently,
// nothing ever noticed and the user sat on a frozen picture. The
// watchdog closes that hole: while a session should be live, ANY
// WebView message (performance stats, connection state, keepalive
// replies, ...) proves the bundle is alive and re-arms the timer;
// a full silence window with no message at all surfaces the
// existing error view.
//
// Window choice: the bundle emits performance messages continuously
// while live, and this screen mirrors them at a 500 ms cadence
// (see the performance branch of handleWebviewMessage), so a live
// session is never quiet for more than a second or two. 30 s of
// TOTAL silence is ~30-60 missed perf beats — far beyond any
// plausible scheduling hiccup, and short enough that a genuinely
// dead session is surfaced while the user is still looking at the
// frozen frame. The watchdog is armed only once the bundle reports
// 'connected' (provisioning before that legitimately takes up to
// ~3 minutes of waitState polling with no bundle traffic), and is
// stopped the moment an exit begins.
export const STREAM_SILENCE_LIMIT_MS = 30000;

export function createStreamWatchdog({timeoutMs, onDead} = {}) {
  const limit =
    typeof timeoutMs === 'number' && timeoutMs > 0
      ? timeoutMs
      : STREAM_SILENCE_LIMIT_MS;
  let timer = null;
  let running = false;
  let dead = false;
  const arm = () => {
    if (timer) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      timer = null;
      if (running && !dead) {
        dead = true;
        if (onDead) {
          onDead();
        }
      }
    }, limit);
  };
  return {
    start() {
      if (running) {
        return;
      }
      running = true;
      dead = false;
      arm();
    },
    noteMessage() {
      if (running && !dead) {
        arm();
      }
    },
    stop() {
      running = false;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
    isRunning() {
      return running;
    },
    isDead() {
      return dead;
    },
  };
}

// ---------------------------------------------------------------------------
// C-01: Stream exit guard.
//
// Every exit from this screen must go through the deliberate path
// (handleExit: stop the session, power-off when asked, navigate
// Home via the owning route with needRefresh). A hardware-back or
// swipe-back pop bypassed all of that and left only the unmount
// cleanup's fire-and-forget stopStream. The guard intercepts
// beforeRemove: an exit that is NOT already deliberate is prevented
// and re-run through handleExit; the deliberate exit itself (which
// handleExit flags via isDeliberateExit before its navigate) is
// allowed through untouched — that distinction is what keeps this
// from re-creating the v6.3.24/25 navigation hang, where the exit's
// own pop was blocked/looped.
export function createStreamExitGuard({isDeliberateExit, runExit} = {}) {
  return event => {
    if (isDeliberateExit && isDeliberateExit()) {
      return;
    }
    if (event && typeof event.preventDefault === 'function') {
      event.preventDefault();
    }
    if (runExit) {
      runExit();
    }
  };
}

// ---------------------------------------------------------------------------
// C-08: vibration payload validation.
//
// Rumble payloads arrive from the bundle as JSON; the old code only
// existence-checked them, so a missing/non-numeric field became NaN
// downstream (NaN * 65535 is NaN, and the > 65535 clamps do not
// catch NaN) and reached the native rumble call, whose contract is
// (int)duration + motor intensities 0..0xFFFF (GamepadManager.m).
// Sanitise here: magnitudes are unit floats in [0, 1] (scaled to
// 0..65535 by the caller), duration a finite non-negative number;
// anything else becomes 0 (no rumble) instead of NaN.
export function sanitiseRumbleData(rumbleData) {
  const finiteOrZero = value =>
    typeof value === 'number' && Number.isFinite(value) ? value : 0;
  const magnitude = value =>
    Math.min(1, Math.max(0, finiteOrZero(value)));
  const data = rumbleData || {};
  return {
    duration: Math.max(0, finiteOrZero(data.duration)),
    weakMagnitude: magnitude(data.weakMagnitude),
    strongMagnitude: magnitude(data.strongMagnitude),
    leftTrigger: magnitude(data.leftTrigger),
    rightTrigger: magnitude(data.rightTrigger),
  };
}

// ---------------------------------------------------------------------------
// C-10: Stream WebView navigation gate (defence in depth — no token
// material is ever injected into this WebView; verified in the
// audit). The stream page is a first-party LOCAL bundle: on Android
// it loads from file:///android_asset/..., on iOS from the app
// bundle (a file:// URL). about:blank and data: are the other
// schemes a local page legitimately navigates to. Anything else is
// unexpected; it is logged, but still allowed — a false block here
// would break the stream itself, which is the worse failure.
export function isStreamBundleUrl(url) {
  if (typeof url !== 'string') {
    return false;
  }
  return (
    url.startsWith('file://') ||
    url.startsWith('about:') ||
    url.startsWith('data:')
  );
}

// C-06: consecutive keepalive failures before the dead-session
// error view is surfaced. Keepalives are bundle-driven (the bundle
// asks RN to send one and reports the cadence), a single failure is
// routinely transient (a network flap mid-stream), and the session
// normally recovers on the next one — 3 in a row with zero
// successes between them is a dead session, not a flap. The first
// of this escalation and the C-11 watchdog to fire wins; both route
// to surfaceStreamDead, which fires at most once.
export const KEEPALIVE_FAILURE_LIMIT = 3;

// ---------------------------------------------------------------------------
// Pending stream start (v6.3.34; owner report 2026-12-17, Retro
// Classics: "Streaming is not ready yet. Please go back and try
// again.").
//
// The bundle posts 'xcloudReady' exactly once, at player init
// (~1.3 s after this screen mounts: the 500 ms + 800 ms WebView
// timers). The session can only start when the streaming API for
// the route's kind exists, which needs the GSSV streaming token
// (and a region in it). Since v6.3.33 the Home tab paints games
// from the catalogue cache at cold start and its Play button
// diverts to the game detail while the token is still minting —
// but the detail's Start button (and every cached-tile path) has
// no token gate, so this screen is routinely entered tokenless
// while the startup mint (refresh + XSTS + GSSV login, slower
// still with a forced region) is in flight. The old handler
// consumed that one-shot 'xcloudReady', alerted instantly, and
// never re-drove the start when the token landed seconds later:
// the screen was dead even though streaming had become ready,
// and only going back and re-entering worked.
//
// The fix: a 'xcloudReady' that arrives before its API exists is
// remembered as a pending start instead of failing. When the API
// is built (token arrival), the pending start is replayed through
// the exact same startSession flow. Only if no API appears within
// the wait — the mint failed, the session is signed out, or the
// token carries no region — does the original alert fire. 30 s
// matches the watchdog window above and comfortably covers a slow
// cold-start mint; the user can back out at any point (the exit
// cancels the wait), so the longer bound costs nothing when the
// token is truly never coming beyond delaying that alert.
export const STREAM_TOKEN_WAIT_MS = 30000;

export function createPendingStreamStart({timeoutMs, onTimeout} = {}) {
  const limit =
    typeof timeoutMs === 'number' && timeoutMs > 0
      ? timeoutMs
      : STREAM_TOKEN_WAIT_MS;
  let timer = null;
  let pending = false;
  const disarm = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
  return {
    // The bundle asked to start. With an API present the caller
    // starts now (true) and any pending wait is cleared; without
    // one the request is held (false) and the wait armed — a
    // repeat request while pending keeps the ORIGINAL deadline
    // rather than extending it.
    request(api) {
      if (api) {
        pending = false;
        disarm();
        return true;
      }
      if (!pending) {
        pending = true;
        timer = setTimeout(() => {
          timer = null;
          if (pending) {
            pending = false;
            if (onTimeout) {
              onTimeout();
            }
          }
        }, limit);
      }
      return false;
    },
    // The API now exists: true exactly once if a start was being
    // held, so the caller replays it; false otherwise.
    apiReady() {
      if (!pending) {
        return false;
      }
      pending = false;
      disarm();
      return true;
    },
    cancel() {
      pending = false;
      disarm();
    },
    isPending() {
      return pending;
    },
  };
}

// Build one kind's streaming API from its token, or null when the
// token is absent or carries no region. The region-missing case
// is logged distinctly (kind only, no token material): it used to
// be indistinguishable from a missing token, and both surfaced as
// the same "not ready" alert with no diagnosable trace. A saved
// signal-server choice that is not in the token's region list
// does NOT land here — setDefaultRegion leaves Microsoft's
// default region in place, so getDefaultRegion still resolves.
function buildStreamApi(kind, token, authentication) {
  if (!token) {
    return null;
  }
  const region = token.getDefaultRegion();
  if (!region) {
    log.error(
      kind + ' streaming token present but no region; API not built',
    );
    return null;
  }
  return new XcloudApi(
    region.baseUri,
    token.data.gsToken,
    kind,
    authentication,
  );
}

// The gamepad state singleton and its button helpers live in
// common/gamepadState (extracted, audit P6-12): the native event
// listener below, the on-screen handlers, and the send-on-change
// bridge all share that one object.
const {GamepadManager} = NativeModules;

const eventEmitter = new NativeEventEmitter(GamepadManager);

function StreamScreen({navigation, route}) {
  const {t} = useTranslation();
  const authentication = useSelector(state => state.authentication);
  const streamingTokens = useSelector(state => state.streamingTokens);
  const webToken = useSelector(state => state.webToken);

  // The tokens this stream is started with, captured once. Home stays
  // mounted under this screen and dispatches FRESH token objects on
  // every successful re-check (any connectivity flap triggers one);
  // the session objects below must be built from the tokens the
  // session was created with, never swapped mid-stream.
  const streamTokensRef = React.useRef(null);
  if (
    !streamTokensRef.current &&
    (streamingTokens.xCloudToken || streamingTokens.xHomeToken)
  ) {
    streamTokensRef.current = streamingTokens;
  } else if (streamTokensRef.current) {
    // The snapshot can be captured half-empty (only one token kind
    // had arrived) and the session effect reads it as-is, so the
    // missing kind's games could never start. Fill in a kind that
    // was missing then — never replace a captured kind: a token of
    // the missing kind belongs to no live session yet, so adopting
    // it cannot swap anything mid-stream.
    const snap = streamTokensRef.current;
    if (
      (!snap.xCloudToken && streamingTokens.xCloudToken) ||
      (!snap.xHomeToken && streamingTokens.xHomeToken)
    ) {
      streamTokensRef.current = {
        xCloudToken: snap.xCloudToken || streamingTokens.xCloudToken,
        xHomeToken: snap.xHomeToken || streamingTokens.xHomeToken,
      };
    }
  }
  const hasStreamingTokens = !!(
    streamingTokens.xCloudToken || streamingTokens.xHomeToken
  );
  // v6.3.34: the APIs actually built for this mount, by kind. The
  // session effect below builds both kinds from the snapshot; the
  // late-token effect after it builds a kind that was missing
  // then. This ref is the shared record both consult (state alone
  // cannot serve: on the commit where the session effect builds,
  // the late-token effect still sees the pre-build state), and the
  // session cleanup stops whatever it holds — including a
  // late-built API — so no session is orphaned server-side.
  const builtApisRef = React.useRef({home: null, cloud: null});

  const [xHomeApi, setXHomeApi] = React.useState(null);
  const [xCloudApi, setXCloudApi] = React.useState(null);
  const [settings, setSettings] = React.useState({});
  const [isExiting, setIsExiting] = React.useState(false);
  const [showModal, setShowModal] = React.useState(false);
  const [showTipsModal, setShowTipsModal] = React.useState(false);
  const [showWebview, setShowWebview] = React.useState(false);
  const [showDisplayModal, setShowDisplayModal] = React.useState(false);
  const [showMessageModal, setShowMessageModal] = React.useState(false);
  const [showVirtualGamepad, setShowVirtualGamepad] = React.useState(false);
  const [connectState, setConnectState] = React.useState('');
  const [performance, setPerformance] = React.useState({});
  const [showPerformance, setShowPerformance] = React.useState(false);
  // A ref, not state: the menu handler sets this and calls
  // requestExit() in the same press, and the exit fallback timer can
  // fire the handleExit closure captured from THAT render — with
  // state, that closure still saw false and the power-off was
  // silently skipped when the WebView never answered. A ref reads
  // the current value in every closure.
  const needPoweroffRef = React.useRef(false);
  // Armed when the streamingClosed alert is PRESENTED (not when the
  // exit begins): a second streamingClosed message arriving while
  // the alert is up must not stack a duplicate alert.
  const closedAlertShownRef = React.useRef(false);
  // Shared across handleTimeoutExit invocations: a second
  // timeoutExit message must not run a second finish (duplicate
  // stop/restart side effects).
  const timeoutExitFinishedRef = React.useRef(false);
  const timeoutExitInFlightRef = React.useRef(false);
  // True while the session effect is live; its cleanup clears it.
  // Async completions that outlive the screen (a stopStream promise
  // settling after unmount) check it before causing effects.
  const streamAliveRef = React.useRef(false);
  const [modalMaxHeight, setModalMaxHeight] = React.useState(250);
  const [message, setMessage] = React.useState('');
  const [messageSending, setMessageSending] = React.useState(false);
  const [toastText, setToastText] = React.useState('');

  const controllerEventListener = React.useRef(undefined);
  const timer = React.useRef(undefined);
  // P3-01: the last gamepad snapshot actually sent to the WebView.
  // Both bridge kernels (native and web) share the sender below,
  // which posts ONLY when a field changed, checked on a 16 ms
  // interval (~60 Hz cap) instead of the old unconditional 4 ms
  // (250 Hz) postMessage storm. Because the compare runs on the
  // interval, a change is never dropped — it is sent on the first
  // tick that sees it, at most 16 ms later.
  const lastSentGpRef = React.useRef(null);
  const startGamepadBridge = () => {
    lastSentGpRef.current = null;
    return setInterval(() => {
      const snapshot = lastSentGpRef.current;
      let changed = !snapshot;
      if (!changed) {
        for (const key of Object.keys(gpState)) {
          if (gpState[key] !== snapshot[key]) {
            changed = true;
            break;
          }
        }
      }
      if (changed) {
        const next = {...gpState};
        // C-02: mark the snapshot as sent ONLY when the post
        // actually happened. The pre-fix order recorded it first,
        // so a stick/button held during the pre-mount window was
        // "sent" without ever reaching the WebView and was never
        // re-sent until it changed again.
        if (postData2Webview('gamepad', next)) {
          lastSentGpRef.current = next;
        }
      }
    }, 16);
  };
  // P3-13: Nexus press timeouts, tracked so unmount can cancel them
  // (they used to be bare setTimeout calls into module-level gpState).
  const nexusTimersRef = React.useRef([]);
  const scheduleNexusReset = ms => {
    const id = setTimeout(() => {
      gpState.Nexus = 0;
      nexusTimersRef.current = nexusTimersRef.current.filter(t => t !== id);
    }, ms);
    nexusTimersRef.current.push(id);
  };
  // P3-10: latest performance stats live in a ref; state (which
  // PerfPanel renders from) is mirrored at most every 500 ms so a
  // stats message no longer reconciles the whole screen tree.
  const performanceRef = React.useRef({});
  const lastPerfMirrorRef = React.useRef(0);
  // Same idea for connection state: repeated identical messages
  // must not re-render; only a real transition updates state.
  const connectStateRef = React.useRef('');

  React.useEffect(() => {
    const _settings = getSettings();
    setSettings(_settings);

    const normaliseAxis = value => {
      if (_settings.dead_zone) {
        if (Math.abs(value) < _settings.dead_zone) {
          return 0;
        }

        value = value - Math.sign(value) * _settings.dead_zone;
        value /= 1.0 - _settings.dead_zone;

        // Joystick edge compensation
        const THRESHOLD = 0.8;
        const MAX_VALUE = 1;
        const compensation = _settings.edge_compensation / 100 || 0;
        if (Math.abs(value) > THRESHOLD) {
          if (value > 0) {
            value = Math.min(value + compensation, MAX_VALUE);
          } else {
            value = Math.max(value - compensation, -MAX_VALUE);
          }
        }
        return value;
      } else {
        return value;
      }
    };

    // Controller
    if (_settings.gamepad_kernal === 'Native') {
      log.info('Entry native mode');
      controllerEventListener.current = eventEmitter.addListener(
        'onController',
        params => {
          const {
            buttonFlags,
            leftTrigger,
            rightTrigger,
            leftStickX,
            leftStickY,
            rightStickX,
            rightStickY,
          } = params;

          if (buttonFlags !== 0) {
            const keys = getPressedButtons(buttonFlags);
            setGpState(keys);
          } else {
            resetButtonState();
          }

          // Trigger
          gpState.LeftTrigger = leftTrigger;
          gpState.RightTrigger = rightTrigger;

          // Joystick
          gpState.LeftThumbXAxis = normaliseAxis(leftStickX);
          gpState.LeftThumbYAxis = normaliseAxis(-leftStickY);
          gpState.RightThumbXAxis = normaliseAxis(rightStickX);
          gpState.RightThumbYAxis = normaliseAxis(-rightStickY);
        },
      );

      // P3-01: send-on-change bridge at a 16 ms cap (see
      // startGamepadBridge), not an unconditional 4 ms interval.
      timer.current = startGamepadBridge();
    }

    if (route.params?.sessionId) {
      log.info('Stream screen receive sessionId:', route.params?.sessionId);
    }
    if (route.params?.streamType) {
      log.info('Stream screen receive streamType:', route.params?.streamType);
    }
    exitedRef.current = false;
    closedAlertShownRef.current = false;
    timeoutExitFinishedRef.current = false;
    timeoutExitInFlightRef.current = false;
    streamAliveRef.current = true;
    // C-01/C-06/C-11 per-session state: a fresh session starts with
    // no deliberate exit in flight, no keepalive failures and the
    // dead-session surface un-fired.
    deliberateExitRef.current = false;
    keepaliveFailuresRef.current = 0;
    streamDeadSurfacedRef.current = false;
    const tokens = streamTokensRef.current || {};
    const _xHomeApi = buildStreamApi(
      'home',
      tokens.xHomeToken,
      authentication,
    );
    if (_xHomeApi) {
      builtApisRef.current.home = _xHomeApi;
      setXHomeApi(_xHomeApi);
    }
    const _xCloudApi = buildStreamApi(
      'cloud',
      tokens.xCloudToken,
      authentication,
    );
    if (_xCloudApi) {
      builtApisRef.current.cloud = _xCloudApi;
      setXCloudApi(_xCloudApi);
    }

    // Keep every timer id so the cleanup can cancel the whole chain:
    // otherwise the timers fire after unmount and can re-lock the phone
    // to landscape after the user has already exited.
    const timeoutIds = [];
    timeoutIds.push(
      setTimeout(() => {
        Orientation.lockToLandscape();

        timeoutIds.push(
          setTimeout(() => {
            const {height: dHeight} = Dimensions.get('window');
            setModalMaxHeight(dHeight - 50);
            setShowWebview(true);
            timeoutIds.push(
              setTimeout(() => {
                webviewRef.current && webviewRef.current.requestFocus();
              }, 100),
            );
          }, 800),
        );
      }, 500),
    );

    return () => {
      streamAliveRef.current = false;
      timeoutIds.forEach(id => clearTimeout(id));
      Orientation.unlockAllOrientations();
      timer.current && clearInterval(timer.current);
      controllerEventListener.current &&
        controllerEventListener.current.remove();
      if (finishExitTimer.current) {
        clearTimeout(finishExitTimer.current);
        finishExitTimer.current = null;
      }
      if (timeoutExitFallbackTimer.current) {
        clearTimeout(timeoutExitFallbackTimer.current);
        timeoutExitFallbackTimer.current = null;
      }
      if (restartTimer.current) {
        clearTimeout(restartTimer.current);
        restartTimer.current = null;
      }
      // C-05: the handleExit fallback must not fire after unmount
      // (same reasoning as the other exit timers above).
      if (exitStopFallbackTimer.current) {
        clearTimeout(exitStopFallbackTimer.current);
        exitStopFallbackTimer.current = null;
      }
      // C-11: the dead-session watchdog dies with the screen.
      if (watchdogRef.current) {
        watchdogRef.current.stop();
      }
      // P3-13: the delayed button releases and Nexus resets are
      // timers too — without this they fired briefly after unmount
      // into module-level gpState.
      Object.values(pressOutTimers.current || {}).forEach(id =>
        clearTimeout(id),
      );
      pressOutTimers.current = {};
      nexusTimersRef.current.forEach(id => clearTimeout(id));
      nexusTimersRef.current = [];
      // Leaving without Disconnect must not orphan the session
      // server-side (the console slot stays busy until Microsoft's
      // timeout reaps it): stop the stream on every API built for
      // this mount — the session effect's own and any the
      // late-token effect built for a kind that arrived after it
      // (v6.3.34). handleExit stops it too — a second stop on a
      // closed session just errors and is swallowed here.
      const builtApis = builtApisRef.current;
      builtApisRef.current = {home: null, cloud: null};
      [builtApis.cloud, builtApis.home].forEach(api => {
        if (api && api.stopStream) {
          try {
            const stopResult = api.stopStream();
            if (stopResult && stopResult.catch) {
              stopResult.catch(() => {});
            }
          } catch (e) {}
        }
      });
      // The Disconnect fallback timer must not fire after unmount: it
      // would run handleExit() and navigate Home with needRefresh even
      // though the user already left by another route.
      if (exitFallbackTimer.current) {
        clearTimeout(exitFallbackTimer.current);
        exitFallbackTimer.current = null;
      }
    };
    // startGamepadBridge is deliberately not a dependency: it only
    // reads module-level gpState and posts through webviewRef, so
    // the interval it returns must be created once per session
    // setup, not restarted whenever the function identity changes
    // (it is re-created on every render).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    route.params?.sessionId,
    route.params?.streamType,
    // A boolean, not the token object: it flips once when the first
    // tokens arrive and never again on refresh, so a mid-stream token
    // refresh cannot re-run this effect and rebuild the session.
    hasStreamingTokens,
    navigation,
    authentication,
  ]);

  // v6.3.34: build a MISSING kind's API when its token arrives
  // after the session effect ran. The session effect's token dep
  // is deliberately the hasStreamingTokens BOOLEAN (a token-object
  // dep would re-run it on every mid-stream refresh and its
  // cleanup would stop the live session), but the boolean cannot
  // see the second kind arrive: a snapshot captured cloud-only
  // (the xhome mint failed that flow — a tolerated partial
  // success) kept xHomeApi null forever even after a re-check
  // minted the xhome token and the snapshot fill adopted it, so
  // console streams hit the same "not ready" alert. This effect
  // fills only a kind with no built API yet — an existing API is
  // never replaced, so a token refresh mid-stream swaps nothing —
  // and records the build in builtApisRef, whose session-effect
  // cleanup stops it on exit/unmount exactly like its own builds.
  // It also retries a kind whose earlier token carried no region
  // when a refreshed token lands.
  React.useEffect(() => {
    const tokens = streamTokensRef.current || {};
    if (!builtApisRef.current.home) {
      const api = buildStreamApi('home', tokens.xHomeToken, authentication);
      if (api) {
        builtApisRef.current.home = api;
        setXHomeApi(api);
      }
    }
    if (!builtApisRef.current.cloud) {
      const api = buildStreamApi(
        'cloud',
        tokens.xCloudToken,
        authentication,
      );
      if (api) {
        builtApisRef.current.cloud = api;
        setXCloudApi(api);
      }
    }
  }, [streamingTokens, authentication]);

  // C-01: route ALL exits through the deliberate path. Any removal
  // that is not already handleExit's own navigate (hardware back,
  // swipe-back gesture, a pop from elsewhere) is prevented and
  // re-run through handleExit, so the session stop, the optional
  // power-off and the needRefresh return all happen exactly as for
  // the menu Disconnect. handleExit is reached through a ref (the
  // P3-10 pattern) so the listener never captures a stale closure,
  // and the guard lets the deliberate exit's own beforeRemove
  // through via deliberateExitRef — see createStreamExitGuard.
  React.useEffect(() => {
    const guard = createStreamExitGuard({
      isDeliberateExit: () => deliberateExitRef.current,
      runExit: () => {
        if (handleExitRef.current) {
          handleExitRef.current();
        }
      },
    });
    const unsubscribe = navigation.addListener('beforeRemove', guard);
    return unsubscribe;
  }, [navigation]);

  const streamApi = route.params?.streamType === 'cloud' ? xCloudApi : xHomeApi;

  // const uri = 'file:///android_asset/stream/index.html';
  const uri = Platform.select({
    android: 'file:///android_asset/stream/index.html',
    ios: 'index.html', // iOS 会自动从 bundle 中查找
    // ios: 'http://172.25.176.27:5173/',
  });

  const webviewRef = React.useRef(null);
  // P3-10: stable WebView props. The injected object is memoised on
  // [settings, streamType] so unrelated re-renders keep its identity
  // (a fresh object per render makes the WebView treat it as new
  // injected props), and onMessage is one stable callback that
  // forwards to the latest handleWebviewMessage through a ref, so
  // the handler can keep reading current state without the WebView
  // prop changing identity every render.
  const streamTypeParam = route.params?.streamType;
  const injectedJavaScriptObject = React.useMemo(
    () => ({
      settings,
      streamType: streamTypeParam,
    }),
    [settings, streamTypeParam],
  );
  const webviewMessageHandlerRef = React.useRef(null);
  const handleWebviewMessageStable = React.useCallback(event => {
    if (webviewMessageHandlerRef.current) {
      webviewMessageHandlerRef.current(event);
    }
  }, []);
  const exitFallbackTimer = React.useRef(null);
  // C-05: handleExit's own fallback timer (mirrors
  // handleTimeoutExit's 3s pattern): if stopStream never settles,
  // the exit still finishes instead of wedging on this screen.
  const exitStopFallbackTimer = React.useRef(null);
  // C-01: true once handleExit has begun a deliberate exit; the
  // beforeRemove guard reads it to let that exit's own navigate
  // through. Latest handleExit, for the guard (P3-10 ref pattern).
  const deliberateExitRef = React.useRef(false);
  const handleExitRef = React.useRef(null);
  // C-06/C-11: consecutive keepalive failures, and the shared
  // "dead session already surfaced" flag both escalations use so
  // whichever fires first wins and the error view is shown once.
  const keepaliveFailuresRef = React.useRef(0);
  const streamDeadSurfacedRef = React.useRef(false);
  const watchdogRef = React.useRef(null);
  // C-06/C-11: surface the EXISTING error view (the one WebView
  // onError shows, with its Disconnect button) for a session that
  // has gone dead — WebView process death (C-04) sets the same
  // state directly. Fires at most once per session.
  const surfaceStreamDead = () => {
    if (streamDeadSurfacedRef.current) {
      return;
    }
    streamDeadSurfacedRef.current = true;
    if (watchdogRef.current) {
      watchdogRef.current.stop();
    }
    setWebviewError(true);
  };
  if (!watchdogRef.current) {
    watchdogRef.current = createStreamWatchdog({
      onDead: () => {
        log.error(
          'Stream watchdog: no WebView message for ' +
            STREAM_SILENCE_LIMIT_MS / 1000 +
            's while live; surfacing the error view',
        );
        surfaceStreamDead();
      },
    });
  }
  const finishExitTimer = React.useRef(null);
  const timeoutExitFallbackTimer = React.useRef(null);
  const restartTimer = React.useRef(null);
  // True once an exit has begun (set at handleExit entry, not when
  // the navigation timer fires): a streamingClosed message arriving
  // after that belongs to the finished session and must not pop its
  // alert over the Home screen or run a second exit.
  const exitedRef = React.useRef(false);
  const tipsShownRef = React.useRef(false);
  const connectedToastRef = React.useRef(false);
  const [webviewError, setWebviewError] = React.useState(false);
  // v6.3.34: the held 'xcloudReady' start (see
  // createPendingStreamStart). Created once, watchdog-style; its
  // timeout alert goes through a ref refreshed every render so it
  // always reads the current language and exit state — an exit
  // already begun (or an unmounted screen) suppresses the alert,
  // and handleExit cancels the wait outright.
  const pendingStartRef = React.useRef(null);
  const pendingStartAlertRef = React.useRef(null);
  pendingStartAlertRef.current = () => {
    if (exitedRef.current || !streamAliveRef.current) {
      return;
    }
    log.error(
      'Stream API still not ready after ' +
        STREAM_TOKEN_WAIT_MS / 1000 +
        's token wait',
    );
    Alert.alert(
      t('Error'),
      t('Streaming is not ready yet. Please go back and try again.'),
    );
  };
  if (!pendingStartRef.current) {
    pendingStartRef.current = createPendingStreamStart({
      onTimeout: () => {
        if (pendingStartAlertRef.current) {
          pendingStartAlertRef.current();
        }
      },
    });
  }
  // Unmount-only: cancel a held start so its timer cannot fire
  // after the screen is gone. Deliberately NOT the session
  // effect's cleanup — that also runs when the first tokens land
  // (the boolean dep flipping), which is exactly the moment the
  // held start is about to be replayed.
  React.useEffect(
    () => () => {
      if (pendingStartRef.current) {
        pendingStartRef.current.cancel();
      }
    },
    [],
  );

  const handlePowerOff = async () => {
    try {
      const webApi = new WebApi(webToken);
      await webApi.powerOff(route.params?.sessionId);
      log.info('powerOff done');
    } catch (e) {
      // Called fire-and-forget during exit: a failed power-off must not
      // surface as an unhandled rejection (the exit proceeds regardless).
      log.error('Power off error:', (e && e.message) || e);
    }
  };

  const handleSendMessage = async () => {
    setMessageSending(true);
    let text = message.trim();
    if (text.length > 100) {
      text = text.substring(0, 100);
    }
    try {
      // Constructed inside the try (like handlePowerOff): if the
      // constructor throws, the catch below reports it instead of
      // the press handler rejecting unhandled and doing nothing.
      const webApi = new WebApi(webToken);
      await webApi.sendText(route.params?.sessionId, text);
      setMessage('');
      setToastText(t('Sent'));
    } catch (e) {
      setToastText(t('Failed to send'));
    }
    setMessageSending(false);
  };

  const handleExit = () => {
    // exitedRef as well as the state: finishExit resets isExiting
    // when the first exit completes, and a late trigger (the
    // streamingClosed alert's Confirm or dismiss timer, firing after
    // the user was already taken Home) must not run a second exit.
    if (isExiting || exitedRef.current) {
      return;
    }
    // Mark the exit as begun NOW, not when finishExit's navigation
    // timer fires after stopStream() settles: a streamingClosed
    // arriving in that window must already see the flag, or its
    // alert pops over Home and its Confirm runs a second exit.
    exitedRef.current = true;
    // v6.3.34: an exit cancels a held pending start — its token
    // wait must not alert over the Home screen afterwards.
    if (pendingStartRef.current) {
      pendingStartRef.current.cancel();
    }
    // C-01: this IS the deliberate exit — the beforeRemove guard
    // must let finishExit's navigate (which pops this route)
    // through instead of intercepting it as an outside exit.
    deliberateExitRef.current = true;
    // C-11: an exit has begun; the watchdog's job is done.
    if (watchdogRef.current) {
      watchdogRef.current.stop();
    }
    if (exitFallbackTimer.current) {
      clearTimeout(exitFallbackTimer.current);
      exitFallbackTimer.current = null;
    }
    setIsExiting(true);
    // C-05: finishExit can now be reached from three triggers
    // (stopStream settling either way, or the fallback timer
    // below); it must run exactly once.
    let exitFinished = false;
    const finishExit = () => {
      if (exitFinished) {
        return;
      }
      exitFinished = true;
      if (exitStopFallbackTimer.current) {
        clearTimeout(exitStopFallbackTimer.current);
        exitStopFallbackTimer.current = null;
      }
      if (needPoweroffRef.current) {
        handlePowerOff();
      }
      // Tracked so the unmount cleanup can cancel it: untracked, it
      // would navigate Home even if the user already left by another
      // route inside this half second.
      finishExitTimer.current = setTimeout(() => {
        finishExitTimer.current = null;
        exitedRef.current = true;
        setIsExiting(false);
        Orientation.unlockAllOrientations();
        // v6.3.25: navigate to Home via its owning routes — 'Main'
        // (this stack's route) with the nested screen 'Home' (the
        // tab inside Main). The pre-v6.3.24 form,
        // navigate({name: 'Home', ...}), named the tab directly
        // from this stack screen; that only worked because
        // @react-navigation/core 6 offered actions no ancestor could
        // handle to CHILD navigators unconditionally. Core 7 gates
        // that downward bubbling (targetless NAVIGATE actions are no
        // longer offered to children unless the deprecated
        // navigationInChildEnabled container prop is set), so the
        // action was silently unhandled and the exit hung on the
        // WebView's "Disconnecting..." spinner. The nested form is
        // handled by this stack's own router and delivers
        // needRefresh to the Home tab route exactly as before. The
        // {pop: true} option is required for the same reason: v7's
        // StackRouter treats a plain NAVIGATE to an existing
        // non-current route as a PUSH (it would stack a second
        // 'Main' on top of the stream); pop slices back to the
        // existing Main route instead. See FIXES-V6325-2026-12-09.md.
        navigation.navigate(
          'Main',
          {
            screen: 'Home',
            params: {needRefresh: true},
          },
          {pop: true},
        );
      }, 500);
    };
    if (!streamApi) {
      finishExit();
      return;
    }
    // C-05: handleExit gets its own fallback timer, mirroring
    // handleTimeoutExit's 3s pattern below: stopStream is bounded
    // only by a 15s axios timeout in another module, and a
    // never-settling stop must not wedge the exit on this screen.
    exitStopFallbackTimer.current = setTimeout(finishExit, 3000);
    streamApi
      .stopStream()
      .then(finishExit)
      .catch(() => finishExit());
  };

  // P3-10 pattern, as for the WebView message handler: the C-01
  // beforeRemove guard always reaches the latest handleExit.
  handleExitRef.current = handleExit;

  const handleTimeoutExit = () => {
    // A previous invocation finished the exit, or one is already in
    // flight: a duplicate timeoutExit message must not repeat its
    // side effects. Guarding only the finish let a second in-flight
    // invocation call stopStream again and overwrite the fallback
    // timer ref, orphaning the first timer past the unmount cleanup.
    if (timeoutExitFinishedRef.current || timeoutExitInFlightRef.current) {
      return;
    }
    timeoutExitInFlightRef.current = true;
    // C-11: an exit has begun; the watchdog's job is done.
    if (watchdogRef.current) {
      watchdogRef.current.stop();
    }
    const finishTimeoutExit = () => {
      // The user already left: a stopStream promise settling late
      // must not arm the restart timer now — nothing would clear it,
      // and the app would restart over whatever the user moved on to.
      if (!streamAliveRef.current) {
        return;
      }
      if (timeoutExitFinishedRef.current) {
        return;
      }
      timeoutExitFinishedRef.current = true;
      timeoutExitInFlightRef.current = false;
      if (timeoutExitFallbackTimer.current) {
        clearTimeout(timeoutExitFallbackTimer.current);
        timeoutExitFallbackTimer.current = null;
      }
      authentication &&
        authentication._tokenStore &&
        authentication._tokenStore.clearTokenUpdateTime();
      restartTimer.current = setTimeout(() => {
        restartTimer.current = null;
        RNRestart.restart();
      }, 100);
    };
    if (!streamApi) {
      finishTimeoutExit();
      return;
    }
    // The restart must not depend on stopStream settling: a hung
    // session request would otherwise strand the user on this screen
    // forever, with the token-refresh restart never happening.
    timeoutExitFallbackTimer.current = setTimeout(finishTimeoutExit, 3000);
    streamApi
      .stopStream()
      .then(finishTimeoutExit)
      .catch(() => finishTimeoutExit());
  };

  const handleCloseModal = () => {
    setShowModal(false);
    if (settings.gamepad_kernal === 'Web') {
      webviewRef.current && webviewRef.current.requestFocus();
    }
  };

  // C-02: returns whether the post actually happened — while the
  // WebView has not mounted yet (webviewRef null, ~1.3s at stream
  // start) the post is a no-op, and callers that record "sent"
  // state (the gamepad bridge) must only do so on a real post.
  const postData2Webview = (type, value) => {
    if (!webviewRef.current) {
      return false;
    }
    webviewRef.current.postMessage(JSON.stringify({type, value}));
    return true;
  };

  // The startSession flow, shared by the bundle's 'xcloudReady'
  // and by the v6.3.34 pending-start replay when the streaming
  // API only appears after that one-shot message. Identical
  // either way: same session id, same settings read, same
  // failure alert (Confirm routes through the latest handleExit
  // via its ref, the P1-13/P3-10 pattern).
  const startSessionFlow = api => {
    const _settings = getSettings();

    api
      .startSession(route.params?.sessionId, _settings.resolution)
      .then(configuration => {
        postData2Webview('startSessionEnd', configuration);
      })
      .catch(e => {
        // waitState rejects with '' when the session was stopped
        // mid-start. While an exit is already in progress that is
        // expected and stays silent; in every other case the start
        // has failed and the user must be told — silence would
        // leave this screen hanging on a dead picture forever.
        if (e === '' && isExiting) {
          return;
        }
        let msg = '';
        if (typeof e === 'string') {
          if (e.includes('WaitingForServerToRegister')) {
            msg =
              '[StartSession] Fail:' + t('WaitingForServerToRegister') + e;
          } else if (e !== '') {
            // e.g. 'Streaming failed' from an unknown session
            // state: show the reason itself instead of an alert
            // with an empty body.
            msg = '[StartSession] Fail:' + e;
          } else {
            msg = '[StartSession] Fail:' + t('Streaming is closed.');
          }
        } else {
          if (e?.message?.indexOf('400') > -1) {
            const error = t('noAllow');
            msg = '[StartSession] Fail:' + error;
          } else {
            msg = '[StartSession] Fail:' + ((e && e.message) || String(e));
          }
        }
        Alert.alert(t('Warning'), msg, [
          {
            text: t('Confirm'),
            style: 'default',
            onPress: () => {
              // P1-13: route through handleExit() (idempotent,
              // stops the session, navigates with needRefresh)
              // instead of a plain navigation that captured this
              // render's stale isExiting and left the session
              // unstopped.
              if (handleExitRef.current) {
                handleExitRef.current();
              }
            },
          },
        ]);
      });
  };

  // v6.3.34: replay a held start the moment this route kind's
  // API appears (token landed after 'xcloudReady'). apiReady()
  // answers true exactly once per held start, so re-renders and
  // later API changes cannot double-start the session; an exit
  // already begun cancels the hold in handleExit and is also
  // checked here.
  React.useEffect(() => {
    if (
      streamApi &&
      !exitedRef.current &&
      pendingStartRef.current &&
      pendingStartRef.current.apiReady()
    ) {
      log.info(
        'Streaming API arrived after xcloudReady; starting held session',
      );
      startSessionFlow(streamApi);
    }
    // startSessionFlow is re-created every render; the replay must
    // key on the API appearing, not on function identity (the
    // session effect's startGamepadBridge reasoning above).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [streamApi]);

  const handleWebviewMessage = event => {
    let data;
    try {
      data = JSON.parse(event.nativeEvent.data);
    } catch (e) {
      // A malformed WebView message must not throw inside onMessage.
      return;
    }
    const {type, message} = data || {};
    // C-11: ANY well-formed message from the bundle proves it is
    // alive; feed the dead-session watchdog before dispatch.
    if (watchdogRef.current) {
      watchdogRef.current.noteMessage();
    }
    if (type === 'other') {
      // Two-argument form: a lone string becomes the alert TITLE
      // with an empty body, and a non-string message would render
      // as "[object Object]".
      const otherText =
        typeof message === 'string'
          ? message
          : JSON.stringify(message ?? '') || '';
      // Emptiness is judged on the message itself, not on the
      // stringified text: an absent message stringifies to the two
      // characters `""`, but so does a genuine message consisting of
      // exactly two quote characters — comparing the stringified
      // text swallowed that real message as if it were absent.
      const hasContent =
        message !== undefined &&
        message !== null &&
        !(typeof message === 'string' && message.trim() === '');
      if (hasContent) {
        Alert.alert(t('Warning'), otherText);
      } else {
        log.info('WebView other message with no content');
      }
    }
    // The session-flow messages dereference streamApi; if it was
    // never created (missing token/region), fail visibly instead
    // of throwing. 'xcloudReady' is the exception since v6.3.34:
    // it is one-shot, and entering this screen while the startup
    // token mint is still in flight is normal (Home paints from
    // cache; the detail Start button has no token gate), so the
    // start is HELD as pending and replayed when the API appears
    // (see createPendingStreamStart) instead of alerting at once
    // and leaving a dead screen. Only the wait expiring — mint
    // failed, signed out, regionless token — raises the original
    // "not ready" alert.
    if (
      (type === 'xcloudOfferReady' ||
        type === 'sendICEReady' ||
        type === 'sendKeepalive') &&
      !streamApi
    ) {
      log.error('Stream API not ready for message:', type);
      return;
    }
    if (type === 'xcloudReady') {
      const startNow = pendingStartRef.current
        ? pendingStartRef.current.request(streamApi)
        : !!streamApi;
      if (startNow) {
        startSessionFlow(streamApi);
      } else {
        log.info(
          'xcloudReady before streaming API ready; holding start for token',
        );
      }
    }
    if (type === 'xcloudOfferReady') {
      // log.info('receive client offer:', message);
      // sendSdp
      streamApi
        .sendSDPOffer(message)
        .then(sdpResponse => {
          // P2-03: status only — the full SDP answer carries
          // IP-bearing candidates and must not reach release logs.
          log.info(
            'sdpResponse received, exchangeResponse present:',
            !!(sdpResponse && sdpResponse.exchangeResponse),
          );
          const sdpDetails = JSON.parse(sdpResponse.exchangeResponse);
          postData2Webview('sendSDPOfferEnd', sdpDetails);
        })
        .catch(e => {
          // C-03: a teardown rejection (stopStream during a
          // deliberate exit) is expected, not a failure to report —
          // the exit already owns the screen.
          if (exitedRef.current) {
            return;
          }
          Alert.alert(
            t('Warning'),
            '[sendSDPOffer] fail:' + ((e && e.message) || String(e)),
            [
              {
                text: t('Confirm'),
                style: 'default',
                onPress: () => {
                  handleExit();
                },
              },
            ],
          );
        });
    }
    if (type === 'sendICEReady') {
      log.info('sendICEReady');
      // SendICE
      streamApi
        .sendICECandidates(message)
        .then(candidates => {
          // P2-03: count only — ICE candidates carry local/public
          // IPs and must not reach release logs.
          log.info(
            'Client - ICE Candidates count:',
            Array.isArray(candidates) ? candidates.length : 0,
          );
          postData2Webview('sendIceEnd', candidates);
        })
        .catch(e => {
          // C-03: same teardown-rejection treatment as SDP above.
          if (exitedRef.current) {
            return;
          }
          Alert.alert(
            t('Warning'),
            '[sendICECandidates] fail:' + ((e && e.message) || String(e)),
            [
              {
                text: t('Confirm'),
                style: 'default',
                onPress: () => {
                  handleExit();
                },
              },
            ],
          );
        });
    }
    if (type === 'sendKeepalive') {
      log.info('sendKeepalive');
      streamApi
        .sendKeepalive()
        .then(result => {
          // P2-03: status only, no stringified payload.
          log.info('StartStream keepalive done');
          // C-06: a success breaks the consecutive-failure run.
          keepaliveFailuresRef.current = 0;
        })
        .catch(error => {
          // P2-03: message only (the auth layer's rule) — never
          // JSON.stringify a whole error object into the log.
          log.error(
            'Failed to send keepalive. Error:',
            (error && error.message) || String(error),
          );
          // C-06: escalation — log-only forever meant a dead
          // session was never surfaced unless the bundle itself
          // sent a closing message. After KEEPALIVE_FAILURE_LIMIT
          // consecutive failures, surface the existing error view
          // (shared with the C-11 watchdog via surfaceStreamDead:
          // whichever fires first wins, and it fires once).
          keepaliveFailuresRef.current += 1;
          if (keepaliveFailuresRef.current >= KEEPALIVE_FAILURE_LIMIT) {
            log.error(
              'Keepalive failed ' +
                keepaliveFailuresRef.current +
                ' times in a row; treating the session as dead',
            );
            surfaceStreamDead();
          }
        });
    }
    if (type === 'streamingClosed') {
      // C-11: the session is ending on the bundle's own say-so;
      // the watchdog must not later mistake the wind-down silence
      // for a dead session.
      if (watchdogRef.current) {
        watchdogRef.current.stop();
      }
      // A late answer for a session whose exit already navigated
      // Home: its alert would pop over the Home screen and its
      // Confirm would run a second, redundant exit.
      if (exitedRef.current) {
        return;
      }
      // Arm the guard at PRESENTATION, not only when an exit begins:
      // a second streamingClosed arriving while this alert is up
      // would stack a duplicate that survives navigation to Home,
      // where its Confirm runs a second stopStream (and a duplicate
      // power-off, if the first exit was one).
      if (closedAlertShownRef.current) {
        return;
      }
      closedAlertShownRef.current = true;
      // The requestExit fallback timer is deliberately NOT cancelled
      // here: if a competing alert keeps this one from ever
      // presenting, its Confirm/onDismiss never run, and the fallback
      // is the only remaining way off the dead picture. Confirm below
      // cancels it; onDismiss replaces it.
      let closedConfirmPressed = false;
      Alert.alert(
        t('Warning'),
        t('Streaming is closed.'),
        [
          {
            text: t('Confirm'),
            style: 'default',
            onPress: () => {
              closedConfirmPressed = true;
              if (exitFallbackTimer.current) {
                clearTimeout(exitFallbackTimer.current);
                exitFallbackTimer.current = null;
              }
              handleExit();
            },
          },
        ],
        {
          onDismiss: () => {
            // Dismissed without Confirm (e.g. Android back): do not
            // strand the user on the dead picture — leave via the
            // same fallback timer the Disconnect path uses.
            if (!closedConfirmPressed) {
              if (exitFallbackTimer.current) {
                clearTimeout(exitFallbackTimer.current);
              }
              exitFallbackTimer.current = setTimeout(() => {
                handleExit();
              }, 2000);
            }
          },
        },
      );
    }
    if (type === 'deviceVibration') {
      // P4-06: 'deviceVibration' is the phone-vibrate path, which
      // is the 'Device' vibration_mode (see
      // src/common/settings/gamepad.ts). Honour the enable switch
      // and the mode RN-side instead of vibrating unconditionally
      // and hoping the stream page picked the right message type.
      if (settings.vibration === false) {
        return;
      }
      if (settings.vibration_mode && settings.vibration_mode !== 'Device') {
        return;
      }
      const {rumbleData} = message || {};
      if (!rumbleData) {
        return;
      }
      // C-08: sanitised values only — a malformed payload yields
      // silence, never a NaN duration into Vibration.
      const rumble = sanitiseRumbleData(rumbleData);
      if (rumble.strongMagnitude === 0 && rumble.weakMagnitude === 0) {
        Vibration.cancel();
      } else {
        Vibration.vibrate(rumble.duration / 10);
      }
    }
    if (type === 'nativeVibration') {
      // P4-06: 'nativeVibration' is the native-gamepad rumble path,
      // which is the 'Native' vibration_mode. Same gates as the
      // device path above; rumble_intensity handling below is
      // unchanged.
      if (settings.vibration === false) {
        return;
      }
      if (settings.vibration_mode && settings.vibration_mode !== 'Native') {
        return;
      }
      const {rumbleData} = message || {};
      if (!rumbleData) {
        return;
      }
      // C-08: sanitise first (finite, magnitudes clamped to
      // [0, 1]) so the scaling below can never produce NaN; the
      // clamps after the intensity switch then bound the result
      // to the native side's 0..65535 contract on both ends.
      const rumble = sanitiseRumbleData(rumbleData);
      let weakMagnitude = rumble.weakMagnitude * 65535;
      let strongMagnitude = rumble.strongMagnitude * 65535;
      let leftTrigger = rumble.leftTrigger * 65535;
      let rightTrigger = rumble.rightTrigger * 65535;

      switch (settings.rumble_intensity) {
        case 1:
          weakMagnitude = weakMagnitude * 0.5;
          strongMagnitude = strongMagnitude * 0.4;
          break;
        case 2:
          weakMagnitude = weakMagnitude * 0.8;
          strongMagnitude = strongMagnitude * 0.9;
          break;
        case 4:
          weakMagnitude = weakMagnitude * 1.5;
          strongMagnitude = strongMagnitude * 2;
          break;
        case 5:
          weakMagnitude = weakMagnitude * 2;
          strongMagnitude = strongMagnitude * 2.5;
          break;
      }

      if (weakMagnitude > 65535) {
        weakMagnitude = 65535;
      }
      if (strongMagnitude > 65535) {
        strongMagnitude = 65535;
      }
      if (leftTrigger > 65535) {
        leftTrigger = 65535;
      }
      if (rightTrigger > 65535) {
        rightTrigger = 65535;
      }
      // C-08: lower clamps too (the sanitiser already bounds the
      // inputs, but the intensity multipliers must never be able
      // to push a value below the native contract either).
      if (weakMagnitude < 0) {
        weakMagnitude = 0;
      }
      if (strongMagnitude < 0) {
        strongMagnitude = 0;
      }
      if (leftTrigger < 0) {
        leftTrigger = 0;
      }
      if (rightTrigger < 0) {
        rightTrigger = 0;
      }
      GamepadManager.rumble(
        rumble.duration,
        weakMagnitude,
        strongMagnitude,
        leftTrigger,
        rightTrigger,
      );
    }
    if (type === 'performance') {
      // P3-10: the latest stats live in the ref (the '--' carry-over
      // below reads it, not state); state is mirrored at most every
      // 500 ms so PerfPanel updates without reconciling the whole
      // screen on every stats message.
      const oldPerf = performanceRef.current;
      const perf = message;
      if (!perf || typeof perf !== 'object') {
        return;
      }

      if (oldPerf) {
        if (
          (!perf.br || perf.br === '--') &&
          oldPerf.br &&
          oldPerf.br !== '--'
        ) {
          perf.br = oldPerf.br;
        }
        if (
          (!perf.decode || perf.decode === '--') &&
          oldPerf.decode &&
          oldPerf.decode !== '--'
        ) {
          perf.decode = oldPerf.decode;
        }
      }
      performanceRef.current = perf;
      const now = Date.now();
      if (now - lastPerfMirrorRef.current >= 500) {
        lastPerfMirrorRef.current = now;
        setPerformance(perf);
      }
    }
    if (type === 'connectionstate') {
      // P3-10: only a real transition updates state; a repeated
      // identical connection message must not re-render the screen.
      if (connectStateRef.current !== message) {
        connectStateRef.current = message;
        setConnectState(message);
      }
      if (message === CONNECTED) {
        // C-11: the session is live from here — arm the
        // dead-session watchdog. (Arming earlier would false-fire
        // during provisioning, which can legitimately run for
        // minutes with no bundle traffic.)
        if (watchdogRef.current) {
          watchdogRef.current.start();
        }
        if (!connectedToastRef.current) {
          connectedToastRef.current = true;
          setToastText(t('Connected'));
        }
        // Show the tips modal once per stream: a renegotiation can make
        // the page report 'connected' again, and the modal must not pop
        // up over the game a second time.
        if (!tipsShownRef.current) {
          tipsShownRef.current = true;
          setShowTipsModal(true);
        }
      }
      // Alway show virtual gamepad
      if (message === CONNECTED && settings.show_virtual_gamead) {
        setShowVirtualGamepad(true);
      }

      // Alway show performance
      if (message === CONNECTED && settings.show_performance) {
        setShowPerformance(true);

        if (settings.gamepad_kernal === 'Web') {
          handleToggleWebviewPerformance(true);
        }
      }
    }
    if (type === 'exit') {
      handleExit();
    }
    if (type === 'timeoutExit') {
      /* Timeout, almost is connectionstate is failed,
         this situation we should refresh all tokens to make new connection.
       */
      handleTimeoutExit();
    }
  };

  // P3-10: publish the latest handler for the stable onMessage
  // callback above (updated every render, identity never changes).
  webviewMessageHandlerRef.current = handleWebviewMessage;

  const handleToggleWebviewPerformance = next => {
    // Take the target value explicitly: callers set state and toggle in the
    // same tick, so reading showPerformance here would use a stale value.
    if (next) {
      postData2Webview('showPerformance', {});
    } else {
      postData2Webview('hidePerformance', {});
    }
  };

  const applyAspectToVideo = fit => {
    if (webviewRef.current) {
      webviewRef.current.injectJavaScript(
        `(function(){var v=document.querySelector('video');if(v){v.style.objectFit='${fit}';v.style.width='100%';v.style.height='100%';}true;})()`,
      );
    }
  };

  const handleSetAspect = (format, fit) => {
    const next = {...settings, video_format: format};
    setSettings(next);
    saveSettings(next);
    applyAspectToVideo(fit);
    handleCloseModal();
  };

  const handleSetResolution = value => {
    const next = {...settings, resolution: value};
    setSettings(next);
    saveSettings(next);
    handleCloseModal();
  };

  // Virtual gamepad press. The 50 ms delayed release is tracked per
  // button: a re-press inside that window cancels the pending
  // zeroing — the old untracked timer fired anyway and released a
  // button the user was already holding again.
  const pressOutTimers = React.useRef({});
  // P3-02: these three handlers are wrapped in useCallback with
  // empty deps — verified: they only mutate the module-level
  // gpState and the pressOutTimers ref, and read no component
  // state. Stable identities keep the (memoised) gamepad renderers
  // and their gesture objects from being rebuilt on every Stream
  // render.
  const handleButtonPressIn = React.useCallback(name => {
    if (pressOutTimers.current[name]) {
      clearTimeout(pressOutTimers.current[name]);
      delete pressOutTimers.current[name];
    }
    gpState[name] = 1;
  }, []);

  const handleButtonPressOut = React.useCallback(name => {
    if (pressOutTimers.current[name]) {
      clearTimeout(pressOutTimers.current[name]);
    }
    pressOutTimers.current[name] = setTimeout(() => {
      delete pressOutTimers.current[name];
      gpState[name] = 0;
    }, 50);
  }, []);

  // Virtual gamepad move joystick (logic in common/gamepadState so
  // the axis sign convention is regression-tested)
  const handleStickMove = React.useCallback((id, data) => {
    applyVirtualStickMove(id, data);
  }, []);

  const requestVirtualGamepad = () => {
    // Close
    if (showVirtualGamepad) {
      setShowVirtualGamepad(false);
      if (settings.gamepad_kernal !== 'Native') {
        timer.current && clearInterval(timer.current);
      }
    } else {
      setShowVirtualGamepad(true);
      if (settings.gamepad_kernal !== 'Native') {
        // C-07: clear any live bridge interval before overwriting
        // the ref — a state-lag double-press in the open branch
        // used to leak one 16ms interval per extra press.
        timer.current && clearInterval(timer.current);
        // P3-01: same shared send-on-change bridge as the native
        // kernel (16 ms cap), not a second unconditional interval.
        timer.current = startGamepadBridge();
      }
    }
  };

  const requestExit = () => {
    setShowPerformance(false);
    setShowVirtualGamepad(false);
    postData2Webview('disconnect', {});
    setShowModal(false);
    // If the WebView never answers with streamingClosed/exit, leave via
    // handleExit anyway instead of stranding the user on a dead picture.
    // If it DOES answer, the streamingClosed alert takes over the exit
    // and this timer stands down when it fires (below).
    if (exitFallbackTimer.current) {
      clearTimeout(exitFallbackTimer.current);
    }
    exitFallbackTimer.current = setTimeout(() => {
      exitFallbackTimer.current = null;
      // The streamingClosed alert is up: it owns the exit from here
      // (its Confirm and onDismiss both lead to handleExit). Firing
      // handleExit underneath it would leave the alert floating over
      // Home, where its callbacks would attempt a second exit.
      if (closedAlertShownRef.current) {
        return;
      }
      handleExit();
    }, 2000);
  };

  const background = {
    borderless: false,
    color: 'rgba(255, 255, 255, 0.2)',
    foreground: true,
  };

  // P3-11: display changes are split in two. Preview (fired on
  // every slider drag tick) only posts to the WebView so the
  // picture updates live — no MMKV write, no settings state churn.
  // Commit (fired when the drag ends) persists as well.
  const handleDisplayOptionsPreview = React.useCallback(options => {
    postData2Webview('refreshVideo', options);
  }, []);
  const handleDisplayOptionsCommit = React.useCallback(
    options => {
      postData2Webview('refreshVideo', options);
      const next = {...settings, display_options: options};
      setSettings(next);
      saveSettings(next);
    },
    [settings],
  );

  const renderVirtualGamepad = () => {
    if (!showVirtualGamepad) {
      return null;
    }
    const useCustomVirtualGamepad = settings.custom_virtual_gamepad !== '';
    if (useCustomVirtualGamepad) {
      return (
        <CustomVirtualGamepad
          title={settings.custom_virtual_gamepad}
          opacity={settings.virtual_gamepad_opacity}
          onPressIn={handleButtonPressIn}
          onPressOut={handleButtonPressOut}
          onStickMove={handleStickMove}
        />
      );
    } else {
      return (
        <VirtualGamepad
          opacity={settings.virtual_gamepad_opacity}
          onPressIn={handleButtonPressIn}
          onPressOut={handleButtonPressOut}
          onStickMove={handleStickMove}
        />
      );
    }
  };

  return (
    <>
      {showPerformance && settings.gamepad_kernal === 'Native' && (
        <PerfPanel performance={performance} visible={showPerformance} />
      )}

      {renderVirtualGamepad()}

      <Portal>
        <Modal
          visible={showDisplayModal}
          onDismiss={() => {
            setShowDisplayModal(false);
          }}
          contentContainerStyle={styles.modal}>
          <Card style={styles.modalCard}>
            <Card.Content>
              <Display
                options={settings.display_options}
                onPreview={handleDisplayOptionsPreview}
                onCommit={handleDisplayOptionsCommit}
              />
            </Card.Content>
          </Card>
        </Modal>
      </Portal>

      <Portal>
        <Modal
          visible={showTipsModal}
          onDismiss={() => setShowTipsModal(false)}
          contentContainerStyle={styles.modal}>
          <Card style={styles.modalCard}>
            <Card.Content>
              <Text style={{textAlign: 'center'}}>{t('stream_warn_text')}</Text>
              <Button
                mode="contained"
                style={styles.modalButton}
                onPress={() => setShowTipsModal(false)}>
                {t('Confirm')}
              </Button>
            </Card.Content>
          </Card>
        </Modal>
      </Portal>

      <Portal>
        <Modal
          visible={showMessageModal}
          onDismiss={() => {
            setShowMessageModal(false);
          }}
          contentContainerStyle={styles.modal}>
          <Card style={styles.modalCard}>
            <Card.Content>
              <TextInput
                label={t('Text')}
                value={message}
                onChangeText={text => setMessage(text)}
              />
              <Button
                mode="contained"
                loading={messageSending}
                style={styles.modalButton}
                onPress={handleSendMessage}>
                {t('Send')}
              </Button>
            </Card.Content>
          </Card>
        </Modal>
      </Portal>

      <Portal>
        <Modal
          visible={showModal}
          onDismiss={() => handleCloseModal()}
          contentContainerStyle={styles.modal}>
          <Card style={styles.modalCard}>
            <Card.Content>
              <ScrollView style={{maxHeight: modalMaxHeight}}>
                <List.Section>
                  {connectState === CONNECTED && (
                    <List.Item
                      title={t('Toggle Stats')}
                      background={background}
                      onPress={() => {
                        const next = !showPerformance;
                        setShowPerformance(next);
                        if (settings.gamepad_kernal === 'Web') {
                          handleToggleWebviewPerformance(next);
                          webviewRef.current &&
                            webviewRef.current.requestFocus();
                        }
                        handleCloseModal();
                      }}
                    />
                  )}

                  {connectState === CONNECTED && (
                    <List.Item
                      title={t('Aspect ratio') + ': ' + t('Fit')}
                      background={background}
                      onPress={() => {
                        handleSetAspect('', 'contain');
                      }}
                    />
                  )}

                  {connectState === CONNECTED && (
                    <List.Item
                      title={t('Aspect ratio') + ': ' + t('Stretch')}
                      background={background}
                      onPress={() => {
                        handleSetAspect('Stretch', 'fill');
                      }}
                    />
                  )}

                  {connectState === CONNECTED && (
                    <List.Item
                      title={t('Aspect ratio') + ': ' + t('Zoom')}
                      background={background}
                      onPress={() => {
                        handleSetAspect('Zoom', 'cover');
                      }}
                    />
                  )}

                  {/* P4-11: the ratio formats Settings offers (see
                      src/common/settings/display.ts) were missing
                      here, so a format chosen in Settings could not
                      be re-selected in-stream. These write the same
                      video_format values through handleSetAspect;
                      'contain' keeps the picture undistorted while
                      the stream page applies the ratio itself. */}
                  {connectState === CONNECTED && (
                    <List.Item
                      title={t('Aspect ratio') + ': 16:10'}
                      background={background}
                      onPress={() => {
                        handleSetAspect('16:10', 'contain');
                      }}
                    />
                  )}

                  {connectState === CONNECTED && (
                    <List.Item
                      title={t('Aspect ratio') + ': 18:9'}
                      background={background}
                      onPress={() => {
                        handleSetAspect('18:9', 'contain');
                      }}
                    />
                  )}

                  {connectState === CONNECTED && (
                    <List.Item
                      title={t('Aspect ratio') + ': 21:9'}
                      background={background}
                      onPress={() => {
                        handleSetAspect('21:9', 'contain');
                      }}
                    />
                  )}

                  {connectState === CONNECTED && (
                    <List.Item
                      title={t('Aspect ratio') + ': 4:3'}
                      background={background}
                      onPress={() => {
                        handleSetAspect('4:3', 'contain');
                      }}
                    />
                  )}

                  {connectState === CONNECTED && (
                    <List.Item
                      title={t('Resolution: 720P (next stream)')}
                      background={background}
                      onPress={() => {
                        handleSetResolution(720);
                      }}
                    />
                  )}

                  {connectState === CONNECTED && (
                    <List.Item
                      title={t('Resolution: 1080P (next stream)')}
                      background={background}
                      onPress={() => {
                        handleSetResolution(1080);
                      }}
                    />
                  )}

                  {connectState === CONNECTED && (
                    <List.Item
                      title={t('Resolution: 1080P HQ (next stream)')}
                      background={background}
                      onPress={() => {
                        handleSetResolution(1081);
                      }}
                    />
                  )}

                  {connectState === CONNECTED && (
                    <List.Item
                      title={t('Display')}
                      background={background}
                      onPress={() => {
                        setShowDisplayModal(true);
                        handleCloseModal();
                      }}
                    />
                  )}

                  {connectState === CONNECTED && (
                    <List.Item
                      title={t('Toggle Virtual Gamepad')}
                      background={background}
                      onPress={() => {
                        requestVirtualGamepad();
                        handleCloseModal();
                      }}
                    />
                  )}

                  {connectState === CONNECTED && (
                    <List.Item
                      title={t('Press Nexus')}
                      background={background}
                      onPress={() => {
                        gpState.Nexus = 1;
                        // P3-13: tracked in nexusTimersRef so the
                        // unmount cleanup can cancel it.
                        scheduleNexusReset(120);
                        handleCloseModal();
                      }}
                    />
                  )}
                  {connectState === CONNECTED &&
                    route.params?.streamType !== 'cloud' && (
                      <List.Item
                        title={t('Long press Nexus')}
                        background={background}
                        onPress={() => {
                          gpState.Nexus = 1;
                          // P3-13: tracked, as above.
                          scheduleNexusReset(1000);
                          handleCloseModal();
                        }}
                      />
                    )}

                  {connectState === CONNECTED &&
                    route.params?.streamType !== 'cloud' && (
                      <List.Item
                        title={t('Send text')}
                        background={background}
                        onPress={() => {
                          setShowMessageModal(true);
                          handleCloseModal();
                        }}
                      />
                    )}

                  {connectState === CONNECTED &&
                    settings.power_on &&
                    route.params?.streamType !== 'cloud' && (
                      <List.Item
                        title={t('Disconnect and power off')}
                        background={background}
                        onPress={() => {
                          needPoweroffRef.current = true;
                          requestExit();
                        }}
                      />
                    )}

                  <List.Item
                    title={t('Disconnect')}
                    background={background}
                    onPress={requestExit}
                  />
                  <List.Item
                    title={t('Cancel')}
                    background={background}
                    onPress={() => handleCloseModal()}
                  />
                </List.Section>
              </ScrollView>
            </Card.Content>
          </Card>
        </Modal>
      </Portal>

      {/* v6.3.23: positioned by styles.quickMenu alone — the exact
          v6.3.16 geometry. The v6.3.17 P4-17 inset offset that used
          to be applied here moved the button left/up by the safe-area
          insets (59/21 pt on Glenda's 14 Pro Max landscape) and into
          the gamepad's A button; see FIXES-V6323-2026-12-08.md. Do
          not re-add an inset offset without re-running the layout
          geometry test (__tests__/streamGamepadLayout.test.tsx). */}
      <View style={styles.quickMenu}>
        <IconButton
          icon="menu"
          size={28}
          iconColor="#ffffff"
          containerColor="rgba(0,0,0,0.42)"
          onPress={() => {
            setShowModal(true);
          }}
        />
      </View>

      <View style={{flex: 1}}>
        {webviewError && (
          <View style={styles.webviewError}>
            <Text style={styles.webviewErrorText}>
              {t('The stream page failed to load. Please go back and try again.')}
            </Text>
            <Button mode="contained" onPress={handleExit}>
              {t('Disconnect')}
            </Button>
          </View>
        )}
        {showWebview && !webviewError && (
          <WebView
            ref={instance => {
              webviewRef.current = instance;
            }}
            source={{uri}}
            originWhitelist={['*']}
            javaScriptEnabled={true}
            cacheEnabled={false}
            setSupportMultipleWindows={false}
            mediaPlaybackRequiresUserAction={false}
            allowsFullscreenVideo={true}
            allowsInlineMediaPlayback={true}
            androidLayerType={'hardware'}
            injectedJavaScriptObject={injectedJavaScriptObject}
            onMessage={handleWebviewMessageStable}
            onError={syntheticEvent => {
              const {nativeEvent} = syntheticEvent;
              console.warn('WebView error: ', nativeEvent);
              // A failed stream page used to leave a silent black
              // screen; show an error with a way out instead.
              setWebviewError(true);
            }}
            // C-04: WebView PROCESS death is not an onError — iOS
            // kills the WebContent process and Android kills the
            // renderer with only these callbacks as notice, leaving
            // a frozen picture and no prompt. Route both to the
            // same existing error view onError uses (with its
            // Disconnect button); no new UI.
            onRenderProcessGone={syntheticEvent => {
              const {nativeEvent} = syntheticEvent;
              console.warn('WebView render process gone: ', nativeEvent);
              setWebviewError(true);
            }}
            onContentProcessDidTerminate={syntheticEvent => {
              const {nativeEvent} = syntheticEvent;
              console.warn(
                'WebView content process terminated: ',
                nativeEvent,
              );
              setWebviewError(true);
            }}
            // C-10: navigation gate (defence in depth; see
            // isStreamBundleUrl). The bundle's own local origin,
            // about: and data: loads pass silently; anything else
            // is logged but still allowed, so the gate can never
            // break the stream itself.
            onShouldStartLoadWithRequest={request => {
              const url = (request && request.url) || '';
              if (isStreamBundleUrl(url)) {
                return true;
              }
              log.info(
                'Stream WebView load outside the local bundle (allowed, logged for C-10):',
                url,
              );
              return true;
            }}
          />
        )}
      </View>

      <Snackbar
        visible={toastText !== ''}
        onDismiss={() => setToastText('')}
        duration={1500}
        style={styles.toast}>
        {toastText}
      </Snackbar>
    </>
  );
}

const styles = StyleSheet.create({
  modal: {
    // Centred sheet geometry unchanged (32% side margins); the
    // card inside carries the mock's sheet radius/border via the
    // Paper theme roundness and modalCard style below.
    marginLeft: '32%',
    marginRight: '32%',
  },
  modalCard: {
    borderRadius: 26,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.08)',
    overflow: 'hidden',
  },
  quickMenu: {
    position: 'absolute',
    right: 5,
    bottom: 5,
    zIndex: 10,
  },
  modalButton: {
    marginTop: 14,
    borderRadius: 15,
  },
  toast: {
    borderRadius: 999,
    backgroundColor: '#e9f7e4',
  },
  webviewError: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  webviewErrorText: {
    textAlign: 'center',
    marginBottom: 16,
    lineHeight: 22,
  },
});

// Exported for the stream/gamepad layout geometry regression test
// (__tests__/streamGamepadLayout.test.tsx), which asserts the
// v6.3.16 quick-menu anchor values and its clearance from every
// virtual-gamepad element.
export const quickMenuStyle = styles.quickMenu;

export default StreamScreen;
