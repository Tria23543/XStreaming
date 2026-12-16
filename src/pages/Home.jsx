import React from 'react';
import {
  StyleSheet,
  View,
  Alert,
  FlatList,
  RefreshControl,
  Dimensions,
  SafeAreaView,
  ActivityIndicator,
} from 'react-native';
import {Text, FAB, Portal, Modal, Card, Button} from 'react-native-paper';
import {useIsFocused} from '@react-navigation/native';
import ConsoleItem from '../components/ConsoleItem';
import Profile from '../components/Profile';
import {getSettings} from '../store/settingStore';

import Authentication from '../Authentication';
import WebApi from '../web';
import {
  saveStartupSnapshot,
  saveSessionMarker,
  clearStartupSnapshot,
} from '../store/startupSnapshot';
import {useStartupSnapshot} from './useStartupSnapshot';
import {catalogOwnerOf} from '../store/catalogCache';

import {useSelector, useDispatch} from 'react-redux';
import SplashScreen from 'react-native-splash-screen';
import {useTranslation} from 'react-i18next';
import NetInfo from '@react-native-community/netinfo';
import {debugFactory} from '../utils/debug';

const log = debugFactory('HomeScreen');

function HomeScreen({navigation, route}) {
  const {t} = useTranslation();
  // v6.3.27: cold-start snapshot hydration (extracted under
  // P6-12 to useStartupSnapshot — the read-once-before-first-paint
  // logic and its account-safety rationale live there).
  const initialSnapshot = useStartupSnapshot();
  const [loading, setLoading] = React.useState(false);
  const [loadingText, setLoadingText] = React.useState('');
  const [profile, setProfile] = React.useState(
    initialSnapshot ? initialSnapshot.profile : null,
  );
  const [consoles, setConsoles] = React.useState(
    initialSnapshot ? initialSnapshot.consoles : [],
  );
  // True while the content on screen is the startup snapshot (not
  // yet replaced by fresh data, not yet dropped by a failure
  // route). Gates the logged-out branch of renderContent and the
  // blocking loading overlay: while it is set, the background
  // sign-in check must not gate content that is already painted.
  const [snapshotActive, setSnapshotActive] = React.useState(
    !!initialSnapshot,
  );
  const snapshotActiveRef = React.useRef(!!initialSnapshot);
  snapshotActiveRef.current = snapshotActive;
  // The account the on-screen/persisted snapshot belongs to, for
  // the owner-mismatch drop in the completion path.
  const snapshotOwnerRef = React.useRef(
    initialSnapshot ? initialSnapshot.owner : null,
  );
  const [isConnected, setIsConnected] = React.useState(true);
  const [numColumns, setNumColumns] = React.useState(2);
  const [showProfile, setShowProfile] = React.useState(false);
  const [refreshing, setRefreshing] = React.useState(false);

  // Render-time mirrors of the loaded content, for the auth
  // callbacks below: the Authentication instance is constructed
  // once and keeps the FIRST effect run's callbacks forever, so
  // anything those callbacks need from current state must be read
  // through a ref (the tRef / webTokenRef pattern already used in
  // this file; Cloud.jsx mirrors its tokens the same way).
  const consolesRef = React.useRef([]);
  consolesRef.current = consoles;
  const profileRef = React.useRef(null);
  profileRef.current = profile;

  const authentication = useSelector(state => state.authentication);
  const _authentication = React.useRef(authentication);

  const redirect = useSelector(state => state.redirect);
  const _redirect = React.useRef(redirect);
  // v6.3.28 (review H1): the ref must TRACK redux, not just
  // start from it. The return-from-Login branch below redeems
  // the auth code with _redirect.current, and Xal rejects the
  // redemption when its state differs from the state in the
  // URL the WebView was opened with. That redirect object is
  // dispatched as SET_REDIRECT by promptLogin — and, since
  // v6.3.28, by the Cloud tab's sign-in fetch, which cannot
  // write this file's ref: without the sync, a Cloud-fetched
  // redirect could never be redeemed (stale-ref state
  // mismatch, or a null deref when no prompt fetch ever
  // landed). Assigning during render is the same latest-value
  // pattern as consolesRef/profileRef above, and it cannot
  // clobber a fresher ref: promptLogin assigns the ref and
  // dispatches the SAME object in adjacent statements, so a
  // render can only re-assign that object or a newer
  // dispatched one.
  _redirect.current = redirect;

  const isLogined = useSelector(state => state.isLogined);
  // (B-5: the _isLogined ref that used to mirror this selector was
  // write-only — written by both auth callbacks, read nowhere —
  // and the check-false path never wrote it, so any future reader
  // would have met a stale value: the exact stale-ref shape behind
  // the v6.3.28 H1 bug. Deleted; readers use the selector above.)
  // Set by the authenticationFailed callback when it has already shown
  // the login prompt, so checkAuthentication resolving false for the
  // same failure does not prompt a second time.
  const _authPromptHandled = React.useRef(false);

  const webToken = useSelector(state => state.webToken);
  const webTokenRef = React.useRef(null);

  // Latest known connectivity, readable inside async callbacks whose
  // closures predate the latest NetInfo event.
  const isConnectedRef = React.useRef(true);
  // The Authentication instance below is constructed once and keeps
  // the first effect run's callbacks forever; those callbacks must
  // translate through the CURRENT language, not the one captured at
  // construction time.
  const tRef = React.useRef(t);
  tRef.current = t;
  // The login redirect URL already consumed by the auth flow. Route
  // params are never cleared, so without this any later effect re-run
  // (e.g. a connectivity flap) would re-enter the interactive flow
  // with the same, already-consumed auth code.
  const consumedXalUrlRef = React.useRef(null);
  // Set when the needRefresh param has just been consumed: clearing
  // the param with setParams re-runs the main effect, and that re-run
  // must not start a second full sign-in check on top of the refresh
  // the first run just did.
  const skipNextAuthCheckRef = React.useRef(false);
  // Set when a login prompt failed while the user was on another tab
  // and no redirect is stored: Home would otherwise come back to a
  // bare screen with no error and no way to retry. The focus effect
  // below replays the prompt when the user returns. promptLoginRef
  // holds the main effect's latest promptLogin for that replay.
  const pendingLoginPromptRef = React.useRef(false);
  const promptLoginRef = React.useRef(null);
  // A login prompt already in flight must not be started twice: the
  // focus replay and a main-effect failure landing in the same commit
  // would otherwise both complete and stack two login alerts.
  const promptInFlightRef = React.useRef(false);

  const dispatch = useDispatch();

  const isFocused = useIsFocused();
  const _isFocused = React.useRef(isFocused);
  // Keep the ref in sync: it used to be frozen at its mount value, so
  // the auth/console flow would never have run if the screen had ever
  // mounted unfocused. The ref only GATES alerts and branches inside
  // runs triggered by the effect's real deps — a focus change by
  // itself does not re-run the flow.
  React.useEffect(() => {
    _isFocused.current = isFocused;
    if (isFocused && pendingLoginPromptRef.current) {
      if (_redirect.current?.sisuAuth?.MsaOauthRedirect) {
        // A usable redirect arrived meanwhile: the standalone Login
        // button renders, so no replay is needed. (The test is the
        // URL test the button itself uses — a redirect object
        // without the OAuth URL renders no button and must not
        // retire the pending prompt.)
        pendingLoginPromptRef.current = false;
      } else if (promptLoginRef.current) {
        pendingLoginPromptRef.current = false;
        promptLoginRef.current();
      }
    }
  }, [isFocused]);

  const [fabOpen, setFabOpen] = React.useState(false);

  // v6.3.27: keep the startup snapshot's console list current after
  // any successful consoles fetch, so the next cold start paints
  // the freshest last-known list. No-ops until a profile has loaded
  // (a snapshot is only ever written as a profile + consoles pair)
  // and when the current token carries no owner identity.
  const persistSnapshotConsoles = React.useCallback(_consoles => {
    if (profileRef.current) {
      saveStartupSnapshot(
        catalogOwnerOf(webTokenRef.current),
        profileRef.current,
        _consoles,
      );
    }
  }, []);

  // P4-04: the console fetch, factored into one callback used by the
  // needRefresh path below and by pull-to-refresh on the console
  // list (the list previously could never be refreshed manually, so
  // power states went stale until a full sign-in check re-ran).
  const fetchConsoles = React.useCallback(async () => {
    const token = webTokenRef.current;
    if (!token) {
      return;
    }
    setRefreshing(true);
    try {
      const webApi = new WebApi(token);
      const _consoles = await webApi.getConsoles();
      setConsoles(_consoles);
      persistSnapshotConsoles(_consoles);
    } catch (e) {
      log.error('GetConsoles refresh error:', (e && e.message) || e);
    } finally {
      setRefreshing(false);
    }
  }, [persistSnapshotConsoles]);

  React.useEffect(() => {
    log.info('Page loaded.');
    // v6.3.20: the splash module is legacy shareware-era code; if its
    // native side is ever unavailable, hiding the (already dismissed)
    // launch screen must not take the first screen down with it.
    try {
      SplashScreen.hide();
    } catch (e) {
      log.warn('SplashScreen.hide failed:', (e && e.message) || e);
    }

    const updateLayout = () => {
      const {width, height} = Dimensions.get('window');
      setNumColumns(width > height ? 4 : 2);
    };

    updateLayout();
    const subscription = Dimensions.addEventListener('change', updateLayout);

    // Seed connectivity from a one-off fetch as well as the listener:
    // until the first event lands the state still claims "online",
    // and a sign-in failure inside that window could be misread as a
    // token problem. And treat NetInfo's null (unknown) as connected:
    // unknown is not offline.
    NetInfo.fetch()
      .then(state => {
        const connected = state.isConnected !== false;
        isConnectedRef.current = connected;
        setIsConnected(connected);
      })
      .catch(() => {});

    const unsubscribe = NetInfo.addEventListener(state => {
      const connected = state.isConnected !== false;
      isConnectedRef.current = connected;
      setIsConnected(connected);
    });

    // One cleanup for every exit path of this effect. Returning partial
    // cleanups (or none, on the offline path) leaks the other listener
    // on every run.
    const cleanupListeners = () => {
      subscription?.remove();
      unsubscribe();
    };

    // Consume a pending auth-check skip BEFORE both the offline
    // return below and the focus gate further down: the flag is set
    // by the needRefresh branch, which runs only when focused and
    // online, but the setParams re-run it triggers can land while
    // unfocused OR offline (isConnected is itself an effect dep, so
    // every connectivity flap re-runs this effect) — if the flag
    // survived such a run it would eat the NEXT genuine check.
    // Reading and clearing it here means a stray run consumes it
    // without acting on it, and the focused branch below uses this
    // local copy.
    const skipAuthCheck = skipNextAuthCheckRef.current;
    skipNextAuthCheckRef.current = false;

    if (!isConnected) {
      // Home stays mounted under the other tabs: a global alert raised
      // from here would pop over whatever screen the user is actually
      // looking at. Warn only when Home is the visible screen.
      if (_isFocused.current) {
        Alert.alert(
          t('Warning'),
          t('Currently no network connection, please connect and try again'),
          [
            {
              text: t('Confirm'),
              style: 'default',
              onPress: () => {},
            },
          ],
        );
      }
      return cleanupListeners;
    }

    const promptLogin = () => {
      if (promptInFlightRef.current) {
        return;
      }
      promptInFlightRef.current = true;
      _authentication.current._xal
        .getRedirectUri()
        .then(redirectObj => {
          setLoading(false);
          // Never log the redirect object: it carries the Sisu
          // SessionId and the OAuth URL (state / code_challenge).
          log.info('Login redirect received');
          _redirect.current = redirectObj;
          // A stored redirect renders the standalone Login button, so
          // no pending prompt replay is needed anymore.
          pendingLoginPromptRef.current = false;
          dispatch({
            type: 'SET_REDIRECT',
            payload: redirectObj,
          });
          // Same focus rule as the offline warning: if the user has
          // moved to another tab, do not throw a modal over it. The
          // stored redirect keeps the standalone Login button on this
          // screen working when they come back.
          if (!_isFocused.current) {
            return;
          }
          Alert.alert(
            tRef.current('Warning'),
            tRef.current('Login has expired or not logged in, please log in again'),
            [
              {
                text: tRef.current('Later'),
                style: 'cancel',
              },
              {
                text: tRef.current('Confirm'),
                style: 'default',
                onPress: () => {
                  const authUrl = redirectObj?.sisuAuth?.MsaOauthRedirect;
                  if (authUrl) {
                    navigation.navigate('Login', {authUrl});
                  } else {
                    Alert.alert(
                      tRef.current('Error'),
                      tRef.current(
                        'Currently no network connection, please connect and try again',
                      ),
                    );
                  }
                },
              },
            ],
          );
        })
        .catch(e => {
          setLoading(false);
          // Offline, getRedirectUri fails because there is no network:
          // the offline warning already says exactly that, so do not
          // stack a second alert carrying the raw network error.
          if (isConnectedRef.current) {
            // Same focus rule as the other Home alerts: Home stays
            // mounted under the other tabs, so an alert raised while
            // another tab is showing would pop over that tab.
            if (_isFocused.current) {
              Alert.alert(tRef.current('Error'), (e && e.message) || String(e));
            } else {
              log.error('getRedirectUri error:', (e && e.message) || e);
              // Nothing was shown and, with no redirect stored, the
              // standalone Login button will not render either:
              // remember the failure so the focus effect can replay
              // this prompt when the user comes back to Home.
              if (!_redirect.current?.sisuAuth?.MsaOauthRedirect) {
                pendingLoginPromptRef.current = true;
              }
            }
          }
        })
        .finally(() => {
          promptInFlightRef.current = false;
        });
    };
    // Keep the latest promptLogin reachable for the focus effect's
    // pending-prompt replay.
    promptLoginRef.current = promptLogin;

    // v6.3.27: retire the snapshot VIEW (the persisted copy is a
    // separate decision, taken by the completion/logout paths):
    // once the session is known to have failed, the screen must
    // show the logged-out UI, never the snapshot's stale content.
    const dropSnapshotView = () => {
      if (snapshotActiveRef.current) {
        snapshotActiveRef.current = false;
        setSnapshotActive(false);
      }
    };

    // Drop the snapshot ENTIRELY — the view, the on-screen state
    // and the persisted copy — plus the redux profile (Settings
    // shows it as "Current user", so it is the previous account's
    // too). The completion path below calls this when the account
    // that just completed is not the account the snapshot belongs
    // to (owner mismatch, or — B-3 — no owner at all): a previous
    // account's last-known consoles must never sit under a new
    // account's session. The fetch that follows re-dispatches the
    // new account's profile.
    const dropSnapshotState = () => {
      snapshotOwnerRef.current = null;
      dropSnapshotView();
      clearStartupSnapshot();
      setProfile(null);
      setConsoles([]);
      dispatch({
        type: 'SET_PROFILE',
        payload: null,
      });
    };

    // The sign-in check and its conclusion handling, factored so
    // the A-02 retry below can re-run exactly the same check.
    const runAuthCheck = () => {
      // v6.3.27: with snapshot content on screen this check is a
      // background verification — the 'Checking login status...'
      // overlay must not gate content that is already painted.
      // The check itself, its failure route and its prompt are
      // unchanged; only the blocking feedback is skipped.
      if (!snapshotActiveRef.current) {
        setLoading(true);
        setLoadingText(t('Checking login status...'));
      }
      _authPromptHandled.current = false;
      _authentication.current
        .checkAuthentication()
        .then(isAuth => {
          dispatch({
            type: 'SET_AUTHENTICATION',
            payload: _authentication.current,
          });
          if (
            !isAuth &&
            _authentication.current?._tokenStore?.hasSecureReadFailure?.()
          ) {
            // A-02: the check found no tokens because the secure
            // store could not be READ at all (Keychain threw on
            // every attempt) — the session state is UNKNOWN, not
            // signed out: the stored login may well be intact and
            // a later read (next launch, or the Retry below once
            // the device is unlocked) recovers it. So: no
            // SET_LOGIN conclusion (the Cloud tab must not show
            // its signed-out view for this), no snapshot drop, no
            // login prompt — a retry-able error instead, in the
            // shape the Achievements screen uses for a failed
            // load. The snapshot view, if any, stays up: it is
            // the stored account's own content and nothing has
            // concluded against it.
            setLoading(false);
            if (_isFocused.current) {
              Alert.alert(
                t('Error'),
                t(
                  'Failed to load. Please check your connection and try again.',
                ),
                [
                  {
                    text: t('Cancel'),
                    style: 'cancel',
                  },
                  {
                    text: t('Retry'),
                    style: 'default',
                    onPress: () => runAuthCheck(),
                  },
                ],
              );
            } else {
              log.error(
                'Secure store read failed during the sign-in check',
              );
            }
            return;
          }
          if (!isAuth) {
            // The check definitively did not produce a session
            // (no stored tokens, or a refused refresh that did
            // not come through the failure callback): the
            // snapshot view drops here too, so the login prompt
            // below never leaves stale content behind it. The
            // SET_LOGIN dispatch records the concluded check in
            // redux (authChecked) — the Cloud tab's pre-token
            // serve drops its catalogue on the same signal.
            dropSnapshotView();
            dispatch({
              type: 'SET_LOGIN',
              payload: false,
            });
          }
          // If the silent flow failed, authenticationFailed has
          // already shown the login prompt for this failure.
          if (!isAuth && !_authPromptHandled.current) {
            promptLogin();
          }
        })
        .catch(e => {
          if (_isFocused.current) {
            Alert.alert(t('Error'), (e && e.message) || String(e));
          } else {
            log.error('Check authentication error:', (e && e.message) || e);
          }
        });
    };

    if (!_authentication.current) {
      log.info('Authentication initial.');
      const authenticationFailed = () => {
        // Silent refresh failed (the saved tokens are kept; the user can
        // retry or log in fresh) or an interactive login was cancelled.
        // Never leave the page stuck on the loading spinner: drop back
        // to the login prompt.
        dropSnapshotView();
        _authPromptHandled.current = true;
        dispatch({
          type: 'SET_LOGIN',
          payload: false,
        });
        setLoading(false);
        promptLogin();
      };
      const authenticationCompleted = async (_streamingTokens, _webToken) => {
        log.info('Authentication completed');
        // Signed in — a prompt failure remembered from another tab
        // must not replay now and tell a logged-in user to log in.
        pendingLoginPromptRef.current = false;
        // Captured BEFORE the overwrite below: a completion whose
        // web token is the identical object the screen already
        // holds is a re-check that changed nothing (v6.3.26 — see
        // the skipRefetch decision further down).
        const previousWebToken = webTokenRef.current;
        webTokenRef.current = _webToken;
        // v6.3.27: this completion establishes whose session is now
        // stored. Stamp the session marker with the completed
        // account (the cold-start snapshot's attestation, rewritten
        // on every completion). If the completed account is NOT the
        // account the on-screen snapshot belongs to, drop that
        // snapshot — the view, the state and the persisted copy —
        // BEFORE any of the new account's data is fetched: a
        // previous account's last-known consoles must never sit
        // under a new account's session. (The marker is stamped
        // first and unconditionally: the stored session IS this
        // account now, even if the data fetch below then fails.)
        const completedOwner = catalogOwnerOf(_webToken);
        if (completedOwner) {
          saveSessionMarker(completedOwner);
          if (
            snapshotOwnerRef.current &&
            snapshotOwnerRef.current !== completedOwner
          ) {
            dropSnapshotState();
          }
        } else if (snapshotOwnerRef.current || snapshotActiveRef.current) {
          // B-3: the check CONCLUDED (this completion is its
          // outcome) but the web token carries no owner identity
          // at all — no uhs/gamertag claims. The owner gate above
          // then has nothing to compare the snapshot against, and
          // leaving it in place would let a previous account's
          // snapshot survive a switch to an account this build
          // cannot identify. Fail closed, exactly like the
          // mismatch drop: drop the snapshot before any new data
          // renders. (Scoped to a snapshot this screen actually
          // holds: with none held there is nothing of a previous
          // account's on screen or persisted under this screen's
          // attestation, and live data must not be disturbed.
          // The signed-OUT conclusion is not this path — it
          // resolves false and is handled by the check branch
          // and the failure callback, not by a completion.)
          dropSnapshotState();
        }
        // Re-apply the user's saved signal-server choices, because fresh
        // streaming tokens always start from Microsoft's default region.
        const _savedSettings = getSettings();
        if (_streamingTokens?.xCloudToken && _savedSettings.signaling_cloud) {
          _streamingTokens.xCloudToken.setDefaultRegion(
            _savedSettings.signaling_cloud,
          );
        }
        if (_streamingTokens?.xHomeToken && _savedSettings.signaling_home) {
          _streamingTokens.xHomeToken.setDefaultRegion(
            _savedSettings.signaling_home,
          );
        }
        // log.info('AuthenticationCompleted streamingTokens:', streamingTokens);
        dispatch({
          type: 'SET_STREAMING_TOKEN',
          payload: _streamingTokens,
        });
        dispatch({
          type: 'SET_WEB_TOKEN',
          payload: _webToken,
        });
        dispatch({
          type: 'SET_LOGIN',
          payload: true,
        });

        // v6.3.26 (profile-driven): this completion also fires for
        // RE-checks of an already signed-in session — the main
        // effect re-runs on every connectivity flap, and each flap
        // used to re-fetch the profile and consoles and blank the
        // loaded list behind the spinner while it did. When the
        // web token is the identical object the screen already
        // holds (Xal returns its cached token while it is valid;
        // a re-mint after expiry produces a new object) and
        // content is already loaded, the SESSION has not changed,
        // so the refetch and the spinner are skipped. Accepted
        // trade-off, recorded in FIXES-V6326: server-side console
        // changes (a console added/removed, power state) are then
        // picked up at the next pull-to-refresh, return-from-
        // stream fetch, or token re-mint — not at the next flap.
        // A genuinely new token (fresh login, expiry re-mint)
        // still refetches exactly as before.
        const skipRefetch =
          previousWebToken === _webToken &&
          profileRef.current != null &&
          consolesRef.current.length > 0;

        if (!skipRefetch) {
          // v6.3.27: with snapshot content on screen this fetch is a
          // background refresh — fresh data swaps in when it lands,
          // so the blocking overlay stays off. (Without a snapshot,
          // today's behaviour: the overlay shows while loading.)
          if (!snapshotActiveRef.current) {
            setLoading(true);
            setLoadingText(tRef.current('Fetching user info...'));
          }
          const webApi = new WebApi(_webToken);

          try {
            // P3-12.1: profile and consoles are independent — fetch
            // them in parallel instead of as a waterfall.
            const [_profile, _consoles] = await Promise.all([
              webApi.getUserProfile(),
              webApi.getConsoles(),
            ]);
            setProfile(_profile);
            dispatch({
              type: 'SET_PROFILE',
              payload: _profile,
            });
            setConsoles(_consoles);
            // v6.3.27: fresh data has landed — persist it as the
            // account's new startup snapshot and retire the
            // snapshot view (what is on screen is live data now).
            if (completedOwner) {
              saveStartupSnapshot(completedOwner, _profile, _consoles);
              snapshotOwnerRef.current = completedOwner;
            }
            if (snapshotActiveRef.current) {
              snapshotActiveRef.current = false;
              setSnapshotActive(false);
            }
          } catch (e) {
            // Home stays mounted under the other tabs: raise the alert
            // only when Home is the visible screen.
            if (_isFocused.current) {
              Alert.alert(tRef.current('Error'), (e && e.message) || String(e));
            } else {
              log.error('Fetch user info error:', (e && e.message) || e);
            }
          }
        }
        setLoading(false);
      };

      _authentication.current = new Authentication(
        authenticationCompleted,
        authenticationFailed,
      );
      dispatch({
        type: 'SET_AUTHENTICATION',
        payload: _authentication.current,
      });
    }

    // (The skip flag was already consumed above the offline return:
    // this local copy is what the branch below reads.)
    if (_isFocused.current) {
      log.info('HomeScreen isFocused:', _isFocused.current);

      // Return from Login screen
      if (
        route.params?.xalUrl &&
        consumedXalUrlRef.current !== route.params.xalUrl
      ) {
        // P1-09: do NOT stamp the consumed ref before deciding to
        // act, and do not drop the URL when the logged-in flag looks
        // true — the flag can be stale-true while a fresh interactive
        // login is exactly what this URL carries. Xal supersedes
        // in-flight flows by generation, so always run the flow for
        // an unconsumed URL; the ref is stamped only here, where
        // startAuthflow is actually invoked.
        // Never log the redirect URL itself: it carries the auth code.
        log.info('HomeScreen received a login redirect');
        consumedXalUrlRef.current = route.params.xalUrl;
        setLoading(true);
        setLoadingText(
          t('Login successful, refreshing login credentials...'),
        );
        _authentication.current.startAuthflow(
          _redirect.current,
          route.params.xalUrl,
        );
      } else if (route.params?.needRefresh && webTokenRef.current) {
        // Consume the flag: left in the route params it would re-fetch
        // the consoles on every later effect re-run.
        skipNextAuthCheckRef.current = true;
        navigation.setParams({needRefresh: undefined});
        // P4-04: the shared fetchConsoles callback does this fetch.
        if (consolesRef.current.length === 0) {
          setLoading(true);
          setLoadingText(t('Fetching consoles...'));
          fetchConsoles().finally(() => setLoading(false));
        } else {
          // v6.3.26: the console list is already on screen (the
          // normal return-from-stream case) — refresh it in place.
          // fetchConsoles drives the list's own pull-refresh
          // spinner; blanking the loaded list behind the
          // full-screen "Fetching consoles..." spinner for one
          // round trip was pure loss.
          fetchConsoles();
        }
      } else if (skipAuthCheck) {
        // This run exists only because the needRefresh branch above
        // cleared its param: the refresh it just did IS this run's
        // work — a second full sign-in check on top of it would
        // double the token and console requests on every stream exit.
        // (The flag itself was already consumed above the offline
        // return.)
      } else {
        // The plain sign-in check (see runAuthCheck above for the
        // conclusion handling, incl. the A-02 secure-read retry).
        runAuthCheck();
      }

      return cleanupListeners;
    }

    return cleanupListeners;
  }, [
    t,
    route.params?.xalUrl,
    route.params?.needRefresh,
    dispatch,
    navigation,
    isConnected,
    fetchConsoles,
  ]);

  const handlePoweronAndStream = async sessionId => {
    setLoading(true);
    setLoadingText(t('Loading...'));
    const webApi = new WebApi(webToken);
    try {
      const powerOnRes = await webApi.powerOn(sessionId);
      log.info('powerOn:', powerOnRes);

      const _consoles = await webApi.getConsoles();
      setConsoles(_consoles);
      persistSnapshotConsoles(_consoles);

      setLoading(false);

      handleStartStream(sessionId);
    } catch (e) {
      // Power-on (or the console refresh) failed; still try the stream,
      // but leave a trace so a later failure is diagnosable.
      log.error('Power on and stream error:', (e && e.message) || e);
      setLoading(false);

      handleStartStream(sessionId);
    }
  };

  const handleStartStream = async sessionId => {
    handleNavigateStream(sessionId);
  };

  const handleNavigateStream = async sessionId => {
    // Stream reads the settings itself via getSettings(); the settings
    // param that used to be passed here was never read.
    navigation.navigate({
      name: 'Stream',
      params: {
        sessionId,
      },
    });
  };

  const renderProfile = () => {
    if (!showProfile || !profile) {
      return null;
    }
    return (
      <Portal>
        <Modal
          visible={showProfile}
          onDismiss={() => {
            setShowProfile(false);
          }}
          contentContainerStyle={{marginLeft: '8%', marginRight: '8%'}}>
          <Card>
            <Card.Content>
              <Profile profile={profile} />
            </Card.Content>
          </Card>
        </Modal>
      </Portal>
    );
  };

  // P3-17: memoised FAB actions — a fresh array on every render
  // re-rendered the whole FAB.Group each time.
  const fabActions = React.useMemo(
    () => [
      // The Profile action only exists when a profile actually loaded:
      // with a null profile the modal renders nothing, so the button
      // looked completely dead after a failed profile fetch.
      ...(profile
        ? [
            {
              icon: 'information',
              label: t('Profile'),
              onPress: () => {
                setFabOpen(false);
                setShowProfile(true);
              },
            },
          ]
        : []),
      {
        icon: 'account-supervisor',
        label: t('Friends'),
        onPress: () => navigation.navigate('Friends'),
      },
      {
        icon: 'trophy',
        label: t('Achievements'),
        onPress: () => navigation.navigate('Achievements'),
      },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [profile, t, navigation],
  );

  const renderFab = () => {
    if (!isLogined) {
      return null;
    }

    return (
      <FAB.Group
        open={fabOpen}
        visible
        icon={fabOpen ? 'account-circle' : 'account-circle-outline'}
        actions={fabActions}
        onStateChange={({open}) => setFabOpen(open)}
        style={styles.fabGroup}
      />
    );
  };

  // P3-12: stable renderItem for the console list (ConsoleItem is
  // memoised; a fresh inline renderItem defeated that).
  const renderConsoleItem = React.useCallback(
    ({item}) => {
      return (
        <View
          style={[
            styles.consoleItem,
            numColumns === 4 ? styles.listItemH : styles.listItemV,
          ]}>
          <ConsoleItem
            consoleItem={item}
            onPress={() => handleStartStream(item.id)}
            onPoweronStream={() => handlePoweronAndStream(item.id)}
          />
        </View>
      );
    },
    // handleStartStream/handlePoweronAndStream are plain closures
    // over navigation/webToken state read at call time via the
    // component body; numColumns is the layout input.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [numColumns],
  );

  const renderContent = () => {
    // v6.3.27: while the startup snapshot is active the screen is
    // NOT in the logged-out state — it is showing the stored
    // account's last-known content while the sign-in check verifies
    // the session in the background. The logged-out branch below
    // (and only it) renders once the snapshot view has been dropped
    // by a failure route or replaced by fresh data + a logout.
    if (!isLogined && !snapshotActive) {
      if (loading) {
        return null;
      }
      return (
        <View style={styles.noConsoles}>
          <Text variant="titleMedium">{t('NoConsoles')}</Text>
          {_redirect.current?.sisuAuth?.MsaOauthRedirect && (
            <Button
              mode="contained"
              style={{marginTop: 16}}
              onPress={() => {
                const authUrl = _redirect.current?.sisuAuth?.MsaOauthRedirect;
                if (authUrl) {
                  navigation.navigate('Login', {authUrl});
                }
              }}>
              {t('Login')}
            </Button>
          )}
        </View>
      );
    }
    if (loading && consoles.length === 0 && !snapshotActive) {
      // v6.3.26: only a screen with nothing to show yet goes blank
      // for a load. A load that lands on an already-loaded list
      // (return from a stream, a re-check) refreshes it in place
      // instead of blanking it behind the spinner.
      // v6.3.27: a snapshot with an empty console list is still
      // content — the account's last-known state is "no consoles",
      // which the branch below renders immediately.
      return null;
    }
    if (consoles.length) {
      return (
        <View>
          <View style={styles.consoleList}>
            <FlatList
              data={consoles}
              numColumns={numColumns}
              key={numColumns}
              keyExtractor={(item, index) => item.id || String(index)}
              initialNumToRender={6}
              maxToRenderPerBatch={6}
              windowSize={5}
              refreshControl={
                <RefreshControl
                  refreshing={refreshing}
                  onRefresh={fetchConsoles}
                />
              }
              renderItem={renderConsoleItem}
            />
          </View>
        </View>
      );
    } else {
      return (
        <View style={styles.noConsoles}>
          <Text variant="titleMedium">{t('NoConsoles')}</Text>
        </View>
      );
    }
  };

  return (
    <SafeAreaView style={styles.container} renderToHardwareTextureAndroid>
      <View>
        {renderProfile()}

        {renderContent()}
      </View>
      {/* The overlay is a transparent, pointer-events-none feedback
          layer: it must appear whenever `loading` is set, whatever
          the content state. Gating it on the console list (tried in
          an early v6.3.26 draft, caught in independent review)
          left the interactive re-login — logged out, loading,
          previous consoles still in state — staring at a blank
          screen with no spinner at all. The blanking decision
          lives in renderContent alone. */}
      {loading && (
        <View style={styles.loadingOverlay} pointerEvents="none">
          <ActivityIndicator size="large" color="#16c60c" />
          <Text style={styles.spinnerTextStyle}>{loadingText}</Text>
        </View>
      )}
      {renderFab()}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  fabGroup: {
    // Clearance above the floating pill nav.
    paddingBottom: 88,
  },
  container: {
    flex: 1,
  },
  spinnerTextStyle: {
    color: '#16c60c',
    textAlign: 'center',
  },
  loadingOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    justifyContent: 'center',
    alignItems: 'center',
    zIndex: 10,
  },
  noConsoles: {
    margin: 18,
    padding: 24,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.08)',
    backgroundColor: '#121812',
  },
  consoleList: {
    paddingTop: 14,
    paddingLeft: 8,
    paddingRight: 8,
    // Clearance for the floating pill nav.
    paddingBottom: 96,
  },
  consoleItem: {
    padding: 10,
  },
  listItemH: {
    width: '25%',
    justifyContent: 'center',
  },
  listItemV: {
    width: '50%',
    justifyContent: 'center',
  },
});

export default HomeScreen;
