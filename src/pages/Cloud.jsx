import React from 'react';
import {
  StyleSheet,
  View,
  FlatList,
  Dimensions,
  ActivityIndicator,
  TextInput,
  Alert,
  RefreshControl,
  Pressable,
  InteractionManager,
} from 'react-native';
import {Text, Appbar, FAB, Button, useTheme} from 'react-native-paper';
import NetInfo from '@react-native-community/netinfo';
import {useSelector, useDispatch} from 'react-redux';
import {useIsFocused} from '@react-navigation/native';
import TitleItem, {getTitleBadge} from '../components/TitleItem';
import FastImage from 'react-native-fast-image';
import XcloudApi from '../xCloud';
import Empty from '../components/Empty';
import PlanBanner from '../components/PlanBanner';
import {
  loadCatalogCache,
  saveCatalogCache,
  emptySections,
  CATALOG_TTL_MS,
  projectTitle,
  catalogOwnerOf,
} from '../store/catalogCache';
import {loadSessionMarker} from '../store/startupSnapshot';
import CloudSectionRow from '../components/CloudSectionRow';
import {buildHomeSections} from './cloudHomeSections';
import {debugFactory} from '../utils/debug';
import {getLastAuthError} from '../utils/authError';
import {useTranslation} from 'react-i18next';

const log = debugFactory('CloudScreen');

const SIGL_POPULAR = 'e7590b22-e299-44db-ae22-25c61405454c';
const SIGL_LEAVING = '393f05bf-e596-4ef6-9487-6d4fa0eab987';
const SIGL_MKB = '8fa264dd-124f-4af3-97e8-596fcdf4b486';
const SIGL_TOUCH = '9c86f07a-f3e8-45ad-82a0-a1f759597059';

// catalogOwnerOf now lives in store/catalogCache (it is the cache's
// identity rule), genreLabel in utils/catalog, and the memoised
// home-section row in components/CloudSectionRow — all extracted
// under audit P6-12; this file imports them below.

function CloudScreen({navigation}) {
  const {t} = useTranslation();
  const theme = useTheme();
  const streamingTokens = useSelector(state => state.streamingTokens);
  const authentication = useSelector(state => state.authentication);
  const webToken = useSelector(state => state.webToken);
  // v6.3.27 (review B1): the concluded sign-in state, for the
  // pre-token serve's failure drop below. authChecked separates
  // "no check has concluded yet" (the serve may paint) from "a
  // check concluded NOT logged in" (the serve must go).
  const isLogined = useSelector(state => state.isLogined);
  const authChecked = useSelector(state => state.authChecked);
  // The stored sign-in redirect (Home's promptLogin keeps it in
  // redux): the signed-out view's Login button navigates with it,
  // exactly as Home's standalone Login button does.
  const redirect = useSelector(state => state.redirect);
  const dispatch = useDispatch();

  const [current, setCurrent] = React.useState(3);
  const [numColumns, setNumColumns] = React.useState(2);
  // (The currentPage state that used to sit here was dead residue
  // of the pre-P3-06 pagination: the grid is windowed by FlatList
  // itself now, the value had no reader left, and its setter was
  // still being called from the search/section handlers for
  // nothing. Removed with those calls.)

  const [loading, setLoading] = React.useState(false);
  const [refreshing, setRefreshing] = React.useState(false);
  // The streaming token is minted by the sign-in flow shortly after
  // the app starts. Until it arrives, "no token yet" must not be
  // shown as "no XGPU permission": the tab waits (spinner) and only
  // reports limited once a grace period has passed with no token.
  const [tokenWaitExpired, setTokenWaitExpired] = React.useState(false);

  // True once a COMPLETE catalog is on screen (from the cache or a
  // finished fetch). Section counts are only shown then: during a cold
  // progressive fill the counts would climb chunk by chunk and read as
  // final numbers long before they are true.
  const [hydrated, setHydrated] = React.useState(false);
  const [titles, setTitles] = React.useState([]);
  const [newTitles, setNewTitles] = React.useState([]);
  const [RecentTitles, setRecentNewTitles] = React.useState([]);
  const [orgTitles, setOrgTitles] = React.useState([]);
  const [keyword, setKeyword] = React.useState('');
  // P3-05: the input controls the raw keyword above; the catalogue
  // filter keys off this applied keyword, which only updates 200 ms
  // after the last keystroke (see the debounce effect below).
  const [appliedKeyword, setAppliedKeyword] = React.useState('');
  const isFocused = useIsFocused();
  const flatListRef = React.useRef(null);
  const fetchInFlight = React.useRef(false);
  const cacheApplied = React.useRef(false);
  const cacheSavedAt = React.useRef(0);
  const lastFetchToken = React.useRef(null);
  const fetchGamesRef = React.useRef(null);
  const catalogRetryTimerRef = React.useRef(null);
  const catalogRetryCountRef = React.useRef(0);
  // The token whose fetch APPLIED the titles currently on screen (as
  // opposed to lastFetchToken, the last successfully stamped one):
  // if every refresh for the current token then fails, fail() uses
  // this to tell a foreign catalog it must drop from one of the
  // current account's it may leave up. Null when the screen's
  // provenance is unknown (a cache serve).
  const appliedTokenRef = React.useRef(null);
  // The account owner (from the web token) whose fetch applied the
  // titles, stamped alongside appliedTokenRef: the foreign-catalog
  // test compares owners when both are known, because a same-account
  // token re-mint replaces the token OBJECT and must not condemn
  // its own account's catalog.
  const appliedOwnerRef = React.useRef(null);
  // P1-01: provenance of a CACHE-SERVED catalog — the owner stamped
  // on the cache when it was served ('unknown' when the cache or the
  // web token carried no owner). The retry-exhausted drop branch
  // compares it against the current fetch's owner.
  const cacheServedOwnerRef = React.useRef(null);
  // False only once the screen has unmounted: a superseded fetch
  // hands its refetch to the newest effect run, but must not start
  // work for a screen that no longer exists.
  const mountedRef = React.useRef(true);
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // Mirror of the current streaming token, readable inside async
  // fetch completions: a fetch that finishes after the token changed
  // (e.g. a different account signed in) must not apply or cache its
  // results — they belong to the previous token.
  const xCloudTokenRef = React.useRef(null);
  const webTokenRef = React.useRef(null);
  // The section ID lists behind the catalog currently on screen, kept
  // so a refresh whose curated requests partly fail can fall back to
  // the previous lists instead of wiping every section.
  const lastSectionsRef = React.useRef(emptySections());
  const [fabOpen, setFabOpen] = React.useState(false);
  const [view, setView] = React.useState('home');
  const [popularTitles, setPopularTitles] = React.useState([]);
  const [leavingTitles, setLeavingTitles] = React.useState([]);
  const [mkbTitles, setMkbTitles] = React.useState([]);
  const [touchTitles, setTouchTitles] = React.useState([]);
  const [customSection, setCustomSection] = React.useState(null);

  // v6.3.27: true while the catalogue on screen came from the
  // pre-token cache serve (see the mount effect below) and no
  // streaming token has arrived yet. While it is set, the tab
  // renders its main UI from the cache instead of the bare token
  // spinner, and the limited (NoXGP) state must not declare itself
  // over a verified cached catalogue.
  const preTokenServedRef = React.useRef(false);
  const [preTokenContent, setPreTokenContent] = React.useState(false);

  const xCloudToken = streamingTokens.xCloudToken;
  xCloudTokenRef.current = xCloudToken;
  webTokenRef.current = webToken;
  // v6.3.28: a CONCLUDED signed-out state (a sign-in check ran
  // and the session is definitively not logged in) is its own
  // end state, distinct from limited below. Until now it fell
  // through to the limited view once the grace expired, telling
  // a signed-out user their account lacked XGPU permission —
  // Glenda's report: she had simply logged out. The distinction
  // is exactly the v6.3.27 authChecked flag: isLogined alone is
  // false both before any check and after a failed one.
  const isSignedOut = authChecked && !isLogined;
  // Derived, not state: limited means the grace period passed and
  // there is STILL no streaming token — for a user who is not
  // known to be signed out (signed in, or no check concluded
  // yet): the token may simply be slow or its mint may have
  // failed, which is what the NoXGP text + Retry are for.
  const isLimited =
    !xCloudToken && tokenWaitExpired && !preTokenContent && !isSignedOut;

  // Grace period for the token: while there is no streaming token,
  // count 10 seconds before the tab may call itself limited. If the
  // token arrives first, the wait resets. Each retry starts a fresh
  // wait cycle.
  const [waitCycle, setWaitCycle] = React.useState(0);
  React.useEffect(() => {
    if (xCloudToken) {
      setTokenWaitExpired(false);
      return undefined;
    }
    setTokenWaitExpired(false);
    const waitTimer = setTimeout(() => setTokenWaitExpired(true), 10000);
    return () => clearTimeout(waitTimer);
  }, [xCloudToken, waitCycle]);

  // P3-05: debounce the search keyword — 200 ms after the last
  // keystroke the applied keyword catches up.
  React.useEffect(() => {
    const timer = setTimeout(() => {
      setAppliedKeyword(keyword);
    }, 200);
    return () => clearTimeout(timer);
  }, [keyword]);

  // P1-11: a token change invalidates the cache-applied flags — the
  // new token's first effect run must re-evaluate the cache instead
  // of trusting the previous token's applied/saved stamps.
  React.useEffect(() => {
    cacheApplied.current = false;
    cacheSavedAt.current = 0;
  }, [xCloudToken]);

  // Ask the shared sign-in flow to mint the streaming token again and
  // restart the grace wait. The flow is single-flight and resets
  // cleanly after a failure, so calling this repeatedly is safe. This
  // is what recovers the tab when the app was opened offline: nothing
  // else re-runs the sign-in when connectivity returns, so without it
  // the only cure was restarting the app.
  const doAuthCheck = React.useCallback(() => {
    if (authentication && authentication.checkAuthentication) {
      authentication
        .checkAuthentication()
        .then(isAuth => {
          // A-02 coherence: a false resolution whose store
          // reports a secure-store READ failure is not a
          // conclusion — the session state is unknown (the
          // Keychain could not be read), and Home owns that
          // state with its retry alert. Publishing SET_LOGIN
          // false here would present the user as signed out for
          // an unread store, exactly what A-02 forbids.
          if (
            !isAuth &&
            authentication._tokenStore?.hasSecureReadFailure?.()
          ) {
            return;
          }
          // B-2: publish the conclusion, exactly as Home does for
          // the checks it awaits. This call used to be
          // fire-and-forget, so a check THIS tab initiated (the
          // connectivity-recovery listener below, the limited
          // view's Retry) never recorded its outcome: when Home
          // had no check in flight of its own, authChecked stayed
          // unconcluded and the tab sat in the limited/Retry
          // state instead of reaching the signed-out view (or
          // clearing it). The dispatch is the same SET_LOGIN Home
          // makes for the same resolved value; when the shared
          // flow also completes through Home's callbacks, those
          // dispatches land first (the check promise resolves
          // before its .then handlers run) and this one simply
          // agrees with them.
          dispatch({type: 'SET_LOGIN', payload: !!isAuth});
          if (!isAuth) {
            // B-7: a concluded-false check clears the streaming
            // tokens too, so no stale token can keep the tab on
            // the main UI and suppress the signed-out view — the
            // state after a concluded check is one of the named
            // ones. (Every current caller runs this tokenless —
            // the connectivity listener and the signed-out view
            // by their guards, Retry because the limited view
            // requires no token — so in practice this is the
            // guarantee, not a behaviour change; the token-
            // PRESENT concluded-false case is Home's check, and
            // its catalogue handling is the deliberate one
            // documented at the signed-out view below.)
            dispatch({type: 'SET_STREAMING_TOKEN', payload: {}});
          }
        })
        .catch(() => {});
    }
  }, [authentication, dispatch]);

  const retryAuth = React.useCallback(() => {
    setWaitCycle(c => c + 1);
    doAuthCheck();
  }, [doAuthCheck]);

  // v6.3.28: the signed-out view's sign-in action — the same
  // route Home's standalone Login button takes (navigate to the
  // root stack's Login screen with the stored redirect's OAuth
  // URL; the action bubbles UP to the root stack, which is the
  // direction navigation 7 still honours — v6.3.25's fix was
  // about the reverse, downward direction). When no redirect
  // has been stored yet (Home's prompt has not run, or its
  // fetch failed), fetch one on demand through the shared
  // Authentication instance — the same getRedirectUri call
  // Home's promptLogin makes — and dispatch it as SET_REDIRECT
  // before navigating. Dispatching is what makes the fetched
  // object redeemable: Home redeems the returning auth code
  // against its _redirect ref, which since this version tracks
  // the redux redirect (see Home.jsx), so the object redeemed
  // is exactly the one whose URL was opened here.
  const [signingIn, setSigningIn] = React.useState(false);
  // The double-tap guard is a ref, not the state above (review
  // L3): two taps inside one render batch would both read the
  // not-yet-committed state, while the ref is set synchronously
  // — the same pattern as Home's promptInFlightRef. The state
  // only drives the button's loading/disabled visuals.
  const signingInRef = React.useRef(false);
  const handleSignIn = React.useCallback(() => {
    const storedUrl = redirect?.sisuAuth?.MsaOauthRedirect;
    if (storedUrl) {
      navigation.navigate('Login', {authUrl: storedUrl});
      return;
    }
    if (signingInRef.current) {
      return;
    }
    const xal = authentication && authentication._xal;
    if (!xal || !xal.getRedirectUri) {
      // Belt-and-braces (review L1): the check that concluded
      // signed-out normally leaves an Authentication instance
      // in redux, so this is nearly unreachable — but the
      // button must never be dead. With an instance, re-run
      // the shared check (Home's prompt owns the outcome);
      // without one, take the user to the Consoles tab, whose
      // sign-in prompt and Login button are the app's primary
      // route into the flow. (A plain sibling tab switch —
      // none of the navigation-7 downward-bubbling concerns
      // of the v6.3.25 fixes applies to it.)
      if (authentication) {
        doAuthCheck();
      } else {
        navigation.navigate('Home');
      }
      return;
    }
    signingInRef.current = true;
    setSigningIn(true);
    xal
      .getRedirectUri()
      .then(redirectObj => {
        dispatch({type: 'SET_REDIRECT', payload: redirectObj});
        const authUrl = redirectObj?.sisuAuth?.MsaOauthRedirect;
        if (authUrl) {
          navigation.navigate('Login', {authUrl: authUrl});
        } else {
          Alert.alert(
            t('Error'),
            t(
              'Currently no network connection, please connect and try again',
            ),
          );
        }
      })
      .catch(e => {
        // Mirror Home's promptLogin catch (review L2): the
        // offline wording only when the device is actually
        // offline; a connected failure (a Sisu 5xx, say)
        // surfaces its real error instead of blaming the
        // connection.
        NetInfo.fetch()
          .then(state => {
            if (state.isConnected === false) {
              Alert.alert(
                t('Error'),
                t(
                  'Currently no network connection, please connect and try again',
                ),
              );
            } else {
              Alert.alert(t('Error'), (e && e.message) || String(e));
            }
          })
          .catch(() => {
            Alert.alert(t('Error'), (e && e.message) || String(e));
          });
      })
      .finally(() => {
        signingInRef.current = false;
        setSigningIn(false);
      });
  }, [redirect, authentication, navigation, dispatch, doAuthCheck, t]);

  // Recover automatically the moment connectivity returns while the
  // tab is still tokenless. This deliberately does NOT restart the
  // grace wait (no waitCycle bump): repeated connectivity events
  // (Wi-Fi/VPN/interface changes) would otherwise keep pushing the
  // wait back and the Retry button might never appear.
  React.useEffect(() => {
    // P3-17: focus-gated like Friends.jsx — Cloud stays mounted
    // under the other tabs, and a connectivity event there must not
    // run this tab's auth check for a screen nobody is looking at.
    if (!isFocused) {
      return undefined;
    }
    const unsubscribe = NetInfo.addEventListener(state => {
      if (state.isConnected !== false && !xCloudToken) {
        doAuthCheck();
      }
    });
    return () => unsubscribe();
  }, [xCloudToken, doAuthCheck, isFocused]);

  // Put a complete catalog (cached or freshly fetched) on screen: build
  // the product map, the owned-games list and every curated section from
  // the stored section ID lists.
  const applyCatalog = React.useCallback((allTitles, sections) => {
    lastSectionsRef.current = sections;
    // Only title-shaped entries may reach state: the genre memo, the
    // keyword filter and the grid key extractor all dereference the
    // raw list, so the malformed-entry skip must cover it too, not
    // just the map built below.
    const safeTitles = (allTitles || [])
      .filter(item => item && typeof item.productId === 'string')
      // Normalise through the cache projection: live fetch results
      // must get the same field-type guarantees as cached ones, or a
      // malformed API entry crashes the memos the projection exists
      // to protect.
      .map(projectTitle);
    const _titleMap = {};
    const _orgTitles = [];
    safeTitles.forEach(item => {
      // Skip anything that is not a title-shaped object: one malformed
      // entry must not crash the whole screen.
      if (!item || typeof item.productId !== 'string') {
        return;
      }
      _titleMap[item.productId] = item;
      if (
        !item.XCloudTitleId &&
        item.details &&
        Array.isArray(item.details.programs) &&
        item.details.programs.indexOf('BYOG') > -1
      ) {
        _orgTitles.push(item);
      }
    });
    const byIds = ids =>
      (ids || [])
        .map(id => _titleMap[id])
        .filter(item => !!item);
    const recentByIds = ids => {
      const mapped = [];
      (ids || []).forEach(id => {
        const hit =
          _titleMap[id] ||
          _titleMap[String(id).toUpperCase()] ||
          _titleMap[String(id).toLowerCase()];
        if (hit) {
          mapped.push(hit);
        }
      });
      return mapped;
    };
    setTitles(safeTitles);
    setOrgTitles(_orgTitles);
    setPopularTitles(byIds(sections.popular));
    setLeavingTitles(byIds(sections.leaving));
    setMkbTitles(byIds(sections.mkb));
    setTouchTitles(byIds(sections.touch));
    setNewTitles(byIds(sections.newIds));
    setRecentNewTitles(recentByIds(sections.recentIds));
    setHydrated(true);

    // Warm the on-phone image cache for the rows the home screen
    // shows, so their tile pictures are already on disk — and shown
    // instantly — on later opens, instead of downloading fresh while
    // the (already cached) names and badges are on screen.
    try {
      const seen = {};
      const preloadList = [];
      const pushUrls = list => {
        (list || []).slice(0, 10).forEach(item => {
          const url =
            item.Image_Tile && item.Image_Tile.URL
              ? 'https:' + item.Image_Tile.URL
              : '';
          if (url && !seen[url]) {
            seen[url] = true;
            preloadList.push({
              uri: url,
              cache: FastImage.cacheControl.immutable,
            });
          }
        });
      };
      pushUrls(recentByIds(sections.recentIds));
      // The "Included in your subscription" row is GP-only, so warm
      // exactly its first tiles — not a mix of every badged title.
      pushUrls(safeTitles.filter(item => getTitleBadge(item) === 'GP'));
      pushUrls(byIds(sections.popular));
      pushUrls(byIds(sections.newIds));
      pushUrls(byIds(sections.leaving));
      pushUrls(byIds(sections.mkb));
      pushUrls(byIds(sections.touch));
      pushUrls(_orgTitles);
      if (preloadList.length > 0) {
        FastImage.preload(preloadList);
      }
    } catch (e) {
      // Preloading is best-effort only; tiles still load on display.
    }
  }, []);

  // Whether the fetch-applied catalog on screen belongs to a
  // different account than the current one: by owner when both
  // owners are known, else by token identity. A cache serve is never
  // foreign (appliedTokenRef is null then).
  const fetchAppliedCatalogIsForeign = currentToken => {
    const applied = appliedTokenRef.current;
    if (!applied || applied === currentToken) {
      return false;
    }
    const appliedOwner = appliedOwnerRef.current;
    const currentOwner = catalogOwnerOf(webTokenRef.current);
    if (appliedOwner && currentOwner) {
      return appliedOwner !== currentOwner;
    }
    return true;
  };

  React.useEffect(() => {
    let cancelled = false;
    // P5-19: cancel the in-flight catalogue requests when this
    // effect run is superseded (token change / unmount) instead of
    // letting a stale fetch race the new one. The signal is passed
    // as the trailing argument of the xCloud catalogue entry points.
    const abortController = new AbortController();
    const handleFetchError = e => {
      log.error('Fetch games failed:', (e && e.message) || e);
      setLoading(false);
      Alert.alert(t('Error'), (e && e.message) || String(e));
    };

    // background=true: keep whatever is on screen, show no overlay and
    // report no alert — used for cache refreshes and pull-to-refresh,
    // where a failure must not blank a working screen.
    const fetchGames = background => {
      if (fetchInFlight.current) {
        setRefreshing(false);
        return;
      }
      if (!xCloudToken) {
        setLoading(false);
        setRefreshing(false);
        return;
      }
      const region = xCloudToken.getDefaultRegion();
      if (!region) {
        fetchInFlight.current = false;
        setLoading(false);
        setRefreshing(false);
        if (!background) {
          handleFetchError(
            new Error(
              t('No streaming server is available yet. Please try again.'),
            ),
          );
        }
        return;
      }
      fetchInFlight.current = true;
      // lastFetchToken is deliberately NOT stamped here: it records
      // the last token whose catalog was successfully applied, so a
      // failed refresh leaves the token-change condition true and a
      // later effect run retries instead of waiting out the TTL.
      if (!background) {
        setLoading(true);
      }
      const _xCloudApi = new XcloudApi(
        region.baseUri,
        xCloudToken.data.gsToken,
        'cloud',
      );
      const finish = () => {
        fetchInFlight.current = false;
        setLoading(false);
        setRefreshing(false);
      };
      const fail = e => {
        finish();
        // The token changed while this fetch ran and the fetch then
        // failed: the failure belongs to the previous token. Do not
        // alert for it in the new session — fetch afresh for the
        // current token instead. This check comes BEFORE the
        // cancelled check on purpose: a token change always cancels
        // this effect run, so checking cancelled first would make
        // this recovery unreachable exactly when it is needed.
        if (xCloudTokenRef.current !== xCloudToken) {
          if (mountedRef.current && fetchGamesRef.current) {
            fetchGamesRef.current(background);
          }
          return;
        }
        if (cancelled) {
          // Superseded by an effect re-run that was NOT a token
          // change (the token case is handled above): the new run
          // found the fetch latch held and skipped, so hand the fetch
          // to it — otherwise this failure is dropped and nothing
          // refetches until pull-to-refresh.
          if (mountedRef.current && fetchGamesRef.current) {
            fetchGamesRef.current(background);
          }
          return;
        }
        if (!background) {
          // A foreground failure leaves the error alert as the only
          // feedback, but a catalog a DIFFERENT token's fetch applied
          // must not stay up behind it: no effect run will retry, so
          // drop it here exactly as the background path does once its
          // retries are exhausted.
          if (fetchAppliedCatalogIsForeign(xCloudToken)) {
            appliedTokenRef.current = null;
            appliedOwnerRef.current = null;
            applyCatalog([], emptySections());
          }
          handleFetchError(e);
        } else {
          log.error('Background catalog refresh failed:', (e && e.message) || e);
          // The on-screen catalog is not the current token's (e.g.
          // the token changed and this refresh for it failed): no
          // effect run will retry on its own, so schedule a bounded
          // number of retries here instead of leaving the previous
          // account's catalog up indefinitely. Once the retries are
          // exhausted, drop a catalog a DIFFERENT token's fetch
          // applied just before the change — leaving another
          // account's games up forever is worse than an empty screen
          // the user can pull-to-refresh.
          if (
            lastFetchToken.current !== xCloudToken &&
            !catalogRetryTimerRef.current
          ) {
            if (catalogRetryCountRef.current < 3) {
              catalogRetryCountRef.current += 1;
              catalogRetryTimerRef.current = setTimeout(() => {
                catalogRetryTimerRef.current = null;
                if (fetchGamesRef.current) {
                  fetchGamesRef.current(true);
                }
              }, 5000);
            } else if (
              fetchAppliedCatalogIsForeign(xCloudToken) ||
              // P1-01 addition: the catalog on screen came from the
              // CACHE and its served owner differs from the current
              // fetch's owner — or the served owner was unknown and
              // this token's fetch has now exhausted its retries.
              (cacheServedOwnerRef.current &&
                (cacheServedOwnerRef.current === 'unknown' ||
                  (catalogOwnerOf(webTokenRef.current) &&
                    cacheServedOwnerRef.current !==
                      catalogOwnerOf(webTokenRef.current))))
            ) {
              appliedTokenRef.current = null;
              appliedOwnerRef.current = null;
              cacheServedOwnerRef.current = null;
              applyCatalog([], emptySections());
            }
          }
        }
      };

      _xCloudApi
        .getTitles(abortController.signal)
        .then(res => {
          if (!res.results) {
            // getTitles() resolves [] on failure, which has no .results:
            // treat it as an error instead of spinning forever.
            fail(
              new Error(
                t(
                  'Failed to load games. Please check your connection and try again.',
                ),
              ),
            );
            return;
          }
          // Fire the curated-list requests NOW, in parallel with the
          // catalog hydration below, instead of chaining them after it:
          // "Jump back in" used to arrive last of all.
          const idList = list =>
            (list || []).map(item => item && item.id).filter(id => !!id);
          // Each curated request fails INDEPENDENTLY (null slot): one
          // dead gallery must not wipe the other five sections.
          const auxOrNull = p =>
            p.catch(e => {
              log.error('Curated list failed:', (e && e.message) || e);
              return null;
            });
          const auxPromise = Promise.all([
            auxOrNull(
              _xCloudApi.getSiglTitles(SIGL_POPULAR, abortController.signal).then(idList),
            ),
            auxOrNull(
              _xCloudApi.getSiglTitles(SIGL_LEAVING, abortController.signal).then(idList),
            ),
            auxOrNull(
              _xCloudApi.getSiglTitles(SIGL_MKB, abortController.signal).then(idList),
            ),
            auxOrNull(
              _xCloudApi.getSiglTitles(SIGL_TOUCH, abortController.signal).then(idList),
            ),
            auxOrNull(_xCloudApi.getNewTitles(abortController.signal).then(idList)),
            auxOrNull(
              _xCloudApi.getRecentTitles(abortController.signal).then(recentRes => {
                const results = (recentRes && recentRes.results) || [];
                return results
                  .map(item => item.details && item.details.productId)
                  .filter(id => !!id);
              }),
            ),
          ]);

          _xCloudApi
            .getGamePassProducts(res.results, partialTitles => {
              // Progressive fill only matters on a true cold load; when a
              // cached catalog is already on screen it stays untouched
              // until the fresh one is complete. And if the token
              // changed mid-fetch, the partial data is not ours to show.
              if (
                !cancelled &&
                !cacheApplied.current &&
                xCloudTokenRef.current === xCloudToken
              ) {
                // Same malformed-entry filter applyCatalog applies:
                // the genre memo and keyword filter dereference the
                // raw list, so partial data needs it too.
                appliedTokenRef.current = xCloudToken;
                appliedOwnerRef.current =
                  catalogOwnerOf(webTokenRef.current);
                setTitles(
                  (partialTitles || [])
                    .filter(
                      item => item && typeof item.productId === 'string',
                    )
                    .map(projectTitle),
                );
              }
            }, abortController.signal)
            .then(async _titles => {
              // The token changed while this fetch ran (e.g. a
              // different account signed in): these results belong to
              // the previous token. Never show or cache them — fetch
              // afresh for the current token instead. This check comes
              // BEFORE the cancelled check on purpose: a token change
              // always cancels this effect run, so checking cancelled
              // first would make this recovery unreachable exactly
              // when it is needed. And every exit from this handler
              // calls finish() first — returning without it leaves
              // fetchInFlight latched forever and wedges the tab.
              if (xCloudTokenRef.current !== xCloudToken) {
                finish();
                if (mountedRef.current && fetchGamesRef.current) {
                  fetchGamesRef.current(background);
                }
                return;
              }
              if (cancelled) {
                finish();
                // Superseded by an effect re-run that was not a
                // token change (the token case is handled above):
                // the new run found the fetch latch held and
                // skipped, so hand the fetch to it instead of
                // discarding these results with no refetch.
                if (mountedRef.current && fetchGamesRef.current) {
                  fetchGamesRef.current(background);
                }
                return;
              }
              // An empty catalog is a failure, not a result: applying
              // it would blank a working screen and overwrite the
              // saved catalog with nothing.
              if (!_titles || _titles.length === 0) {
                fail(
                  new Error(
                    t(
                      'Failed to load games. Please check your connection and try again.',
                    ),
                  ),
                );
                return;
              }
              // The titles land as soon as they are hydrated, with
              // the previous sections still in place: one slow
              // curated list must not hold the whole tab hostage
              // while everything waits for it.
              appliedTokenRef.current = xCloudToken;
              appliedOwnerRef.current =
                catalogOwnerOf(webTokenRef.current);
              applyCatalog(_titles, lastSectionsRef.current);
              const aux = await auxPromise;
              // Check the token AGAIN after the wait: the curated
              // lists took seconds to arrive and the token may have
              // changed meanwhile. Never stamp or cache a previous
              // token's catalog as the current one's fresh copy.
              // (Token check before the cancelled check, and finish()
              // on every exit — see the note at the top of this
              // handler.)
              if (xCloudTokenRef.current !== xCloudToken) {
                finish();
                if (mountedRef.current && fetchGamesRef.current) {
                  fetchGamesRef.current(background);
                }
                return;
              }
              if (cancelled) {
                finish();
                // Superseded by an effect re-run that was not a
                // token change (the token case is handled above):
                // the new run found the fetch latch held and
                // skipped, so hand the fetch to it instead of
                // discarding these results with no refetch.
                if (mountedRef.current && fetchGamesRef.current) {
                  fetchGamesRef.current(background);
                }
                return;
              }
              const prev = lastSectionsRef.current;
              const sections = {
                popular: aux[0] !== null ? aux[0] : prev.popular,
                leaving: aux[1] !== null ? aux[1] : prev.leaving,
                mkb: aux[2] !== null ? aux[2] : prev.mkb,
                touch: aux[3] !== null ? aux[3] : prev.touch,
                newIds: aux[4] !== null ? aux[4] : prev.newIds,
                recentIds: aux[5] !== null ? aux[5] : prev.recentIds,
              };
              lastFetchToken.current = xCloudToken;
              appliedTokenRef.current = xCloudToken;
              // Capture the owner NOW, at fetch completion: the
              // deferred cache save below must stamp the account
              // that fetched this catalog, not whichever account
              // happens to be current when the callback runs.
              const fetchOwner = catalogOwnerOf(webTokenRef.current);
              appliedOwnerRef.current = fetchOwner;
              catalogRetryCountRef.current = 0;
              // A retry timer armed by an earlier failure must not
              // fire now that a fetch has succeeded: it would
              // re-download and re-save the whole catalog for
              // nothing.
              if (catalogRetryTimerRef.current) {
                clearTimeout(catalogRetryTimerRef.current);
                catalogRetryTimerRef.current = null;
              }
              applyCatalog(_titles, sections);
              // P3-07: defer the (MB-scale) cache write until
              // interactions settle, so it does not jank the screen
              // that just rendered the fresh catalog.
              InteractionManager.runAfterInteractions(() => {
                saveCatalogCache(_titles, sections, fetchOwner);
              });
              // A fresh fetch supersedes any cache-serve provenance.
              cacheServedOwnerRef.current = null;
              // v6.3.27 (delta review, Finding 1): the token-gated
              // path owns the display now — the pre-token window is
              // over, so the B1 failure drop must no longer be
              // armed against this catalogue (a later transient
              // flap failure leaves a token-gated catalogue
              // untouched, as before this version).
              preTokenServedRef.current = false;
              cacheSavedAt.current = Date.now();
              cacheApplied.current = true;
              finish();
            })
            .catch(fail);
        })
        .catch(fail);
    };
    fetchGamesRef.current = fetchGames;

    if (xCloudToken && !fetchInFlight.current) {
      // OneCast-style open: render the saved catalog instantly when one
      // exists, and only hit the network when there is none, when it is
      // stale, or when the token changed (e.g. a fresh login — possibly
      // a different account, whose entitlements differ).
      if (!cacheApplied.current) {
        const cache = loadCatalogCache();
        if (cache) {
          // The cached entitlements belong to the account that
          // fetched them: serve the cache only when it is known to
          // be this account's. When the owner is unknown on either
          // side (a pre-owner-tracking cache, or the web token not
          // ready yet) the cache is served and the fresh fetch that
          // follows re-stamps it with its true owner.
          const owner = catalogOwnerOf(webTokenRef.current);
          if (!cache.owner || !owner || cache.owner === owner) {
            // P1-01: record who this served catalog belongs to
            // (or 'unknown') for the retry-exhausted drop branch.
            cacheServedOwnerRef.current = cache.owner || 'unknown';
            // v6.3.27 (delta review, Finding 1): this token-gated
            // serve takes over the display from any pre-token
            // serve — disarm the B1 failure drop for it.
            preTokenServedRef.current = false;
            applyCatalog(cache.titles, cache.sections);
            // Provenance unknown for fail()'s foreign-catalog drop:
            // a cache display must never be dropped by it.
            appliedTokenRef.current = null;
            appliedOwnerRef.current = null;
            cacheApplied.current = true;
            cacheSavedAt.current = cache.savedAt;
            // Stamp lastFetchToken ONLY when the owner is known to
            // match: with the owner unknown on either side the cache
            // is served for instant display, but the background fetch
            // below must still run and re-stamp the cache with its
            // true owner — otherwise a different account's catalog
            // would be presented as this account's until the TTL
            // expires.
            if (cache.owner && owner && cache.owner === owner) {
              lastFetchToken.current = xCloudToken;
            }
          } else if (preTokenServedRef.current) {
            // v6.3.27: both owners are known and they DIFFER, and
            // the pre-token serve (below) had put this cache on
            // screen under the session marker's attestation. The
            // real web token now proves the cache belongs to a
            // different account: drop it before the fetch below —
            // another account's catalogue must not stay up under
            // this session. (Without a pre-token serve nothing was
            // displayed from this cache, so there is nothing to
            // drop and this branch stays out of the way.)
            preTokenServedRef.current = false;
            cacheServedOwnerRef.current = null;
            applyCatalog([], emptySections());
          }
        }
      }
      if (!cacheApplied.current) {
        fetchGames(false);
      } else if (
        lastFetchToken.current !== xCloudToken ||
        Date.now() - cacheSavedAt.current > CATALOG_TTL_MS
      ) {
        fetchGames(true);
      }
    }

    const updateLayout = () => {
      const {width, height} = Dimensions.get('window');
      setNumColumns(width > height ? 4 : 2);
    };

    updateLayout();
    const subscription = Dimensions.addEventListener('change', updateLayout);

    return () => {
      cancelled = true;
      // P5-19: abort this run's in-flight catalogue requests.
      abortController.abort();
      subscription?.remove();
      // The next run starts with a fresh retry budget: without this,
      // an account that burned its retries would leave the NEXT
      // account with none until some fetch happened to succeed.
      catalogRetryCountRef.current = 0;
      if (catalogRetryTimerRef.current) {
        clearTimeout(catalogRetryTimerRef.current);
        catalogRetryTimerRef.current = null;
      }
    };
  }, [xCloudToken, navigation, applyCatalog, t]);

  // v6.3.27: pre-token cache serve. Until now the catalogue —
  // despite its on-device cache — could only paint after the
  // streaming token landed, because the serve lived inside the
  // token-gated effect above: on a slow connection the tab sat on
  // the bare spinner for the whole auth chain (Glenda's
  // screenshot). The cache carries its fetching account's owner,
  // and the session marker (store/startupSnapshot) attests which
  // account's session is currently stored; when the two AGREE, the
  // cached catalogue is provably the stored account's own and can
  // paint immediately, at any cache age, while the auth chain runs
  // in the background. The 6 h TTL still governs the foreground
  // refresh decision — it is evaluated by the token-gated effect
  // when the token arrives (cacheSavedAt is stamped from the
  // cache, so a stale cache triggers the background fetch exactly
  // as before). Any doubt — no marker, no cache, an ownerless
  // cache, owners differing — and nothing is served here: today's
  // token-first behaviour is the fallback, and when the real token
  // arrives the main effect re-evaluates ownership (dropping this
  // serve if the token proves it foreign; see the drop branch
  // there). Declared after the main effect so a token that is
  // already present at mount is handled by that effect alone.
  React.useEffect(() => {
    if (xCloudTokenRef.current || cacheApplied.current) {
      return;
    }
    // Never serve INTO a known logged-out state: if a sign-in
    // check has already concluded this run and the session is
    // out, the marker's attestation has been overtaken by events
    // (the failure route keeps the persisted records, but the
    // live state is what governs painting).
    if (authChecked && !isLogined) {
      return;
    }
    const marker = loadSessionMarker();
    if (!marker) {
      return;
    }
    const cache = loadCatalogCache();
    if (!cache || !cache.owner || cache.owner !== marker.owner) {
      return;
    }
    // Same provenance bookkeeping as the token-gated serve: the
    // display is a cache serve (never dropped by the fetch-failure
    // foreign test), with its owner recorded for the
    // retry-exhausted drop branch.
    cacheServedOwnerRef.current = cache.owner;
    appliedTokenRef.current = null;
    appliedOwnerRef.current = null;
    applyCatalog(cache.titles, cache.sections);
    cacheApplied.current = true;
    cacheSavedAt.current = cache.savedAt;
    preTokenServedRef.current = true;
    setPreTokenContent(true);
    // Mount-only by design: the inputs are the persisted marker
    // and cache, read once. Token arrival is the main effect's
    // affair.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // v6.3.27 (review B1): the pre-token serve's failure drop —
  // Home's dropSnapshotView, for this tab. The foreign-owner drop
  // in the main effect only runs when a token ARRIVES; when the
  // sign-in check instead concludes NOT logged in (revoked
  // refresh, no tokens, a refused check), no token ever comes and
  // the served catalogue would otherwise stay up indefinitely,
  // suppressing even the limited state. When a check has
  // concluded logged-out, the serve is retracted: content,
  // provenance and the applied flag all reset, so the tab falls
  // back to its ordinary no-token states (grace spinner, then
  // limited) — and a later successful sign-in re-serves through
  // the token-gated path as before. The drop is armed only for
  // the pre-token window: preTokenServedRef is set by the serve
  // below and cleared the moment the token-gated path takes over
  // the display (its cache serve, or a fetch success), so a
  // transient failure later in a healthy session never retracts
  // a token-gated catalogue (delta review, Finding 1).
  React.useEffect(() => {
    if (preTokenServedRef.current && authChecked && !isLogined) {
      preTokenServedRef.current = false;
      setPreTokenContent(false);
      cacheServedOwnerRef.current = null;
      cacheApplied.current = false;
      applyCatalog([], emptySections());
    }
  }, [authChecked, isLogined, applyCatalog]);

  const onRefresh = React.useCallback(() => {
    if (fetchInFlight.current) {
      return;
    }
    setRefreshing(true);
    if (fetchGamesRef.current) {
      fetchGamesRef.current(true);
    } else {
      setRefreshing(false);
    }
  }, []);

  // Stable identity: TitleItem is memoised, and a fresh handler on
  // every render would defeat the memo for every tile in every list.
  const handleViewDetail = React.useCallback(
    titleItem => {
      navigation.navigate('TitleDetail', {titleItem});
    },
    [navigation],
  );

  const scrollToTop = () => {
    flatListRef.current?.scrollToOffset({animated: true, offset: 0});
  };

  // Group the loaded library by its real catalog genres, and pick out
  // the games included with the user's subscription. Memoised: these
  // walk the whole catalog, so they must not re-run on unrelated renders.
  const {genreMap, genreSections, includedTitles} = React.useMemo(() => {
    const _genreMap = {};
    titles.forEach(item => {
      (item.Categories || []).forEach(cat => {
        if (!_genreMap[cat]) {
          _genreMap[cat] = [];
        }
        _genreMap[cat].push(item);
      });
    });
    const _genreSections = Object.keys(_genreMap)
      .filter(cat => cat !== 'Other' && _genreMap[cat].length >= 8)
      .sort((a, b) => _genreMap[b].length - _genreMap[a].length);
    const _includedTitles = titles.filter(
      item => getTitleBadge(item) === 'GP',
    );
    return {
      genreMap: _genreMap,
      genreSections: _genreSections,
      includedTitles: _includedTitles,
    };
  }, [titles]);

  /**
   * 0 - recent
   * 1 - new
   * 2 - own
   * 3 - all
   *
   * The visible list is computed in a memo, not written into a ref
   * during render: a discarded render could otherwise leave the ref
   * describing a list the committed screen never showed, while the
   * header count below reads the same value.
   */
  const {visibleTitles, currentTitleText} = React.useMemo(() => {
    let list;
    let text = t('Xcloud');
    switch (current) {
      case 0:
        list = RecentTitles;
        text = t('Recently');
        break;
      case 1:
        list = newTitles;
        text = t('Newest');
        break;
      case 2:
        list = orgTitles;
        text = t('Own');
        break;
      case 3:
        list = titles;
        text = t('All');
        break;
      case 99: {
        // A section opened from the home rows resolves its data LIVE
        // from the current state lists, never from a snapshot taken when
        // it was tapped: during a cold load the lists are still filling,
        // and a snapshot would freeze the section at its partial contents.
        let _sectionData = [];
        if (customSection) {
          switch (customSection.source) {
            case 'included':
              _sectionData = includedTitles;
              break;
            case 'popular':
              _sectionData = popularTitles;
              break;
            case 'leaving':
              _sectionData = leavingTitles;
              break;
            case 'mkb':
              _sectionData = mkbTitles;
              break;
            case 'touch':
              _sectionData = touchTitles;
              break;
            default:
              _sectionData =
                customSection.source &&
                customSection.source.indexOf('genre:') === 0
                  ? genreMap[customSection.source.slice(6)] || []
                  : [];
          }
        }
        list = _sectionData;
        text = customSection ? customSection.title : t('Xcloud');
        break;
      }
      default:
        list = [];
        text = t('Xcloud');
        break;
    }

    // P3-05: filter on the DEBOUNCED keyword, not the raw input.
    if (appliedKeyword.length > 0) {
      list = list.filter(title => {
        return (
          (title.ProductTitle || '')
            .toUpperCase()
            .indexOf(appliedKeyword.toUpperCase()) > -1
        );
      });
    }
    return {visibleTitles: list, currentTitleText: text};
  }, [
    current,
    RecentTitles,
    newTitles,
    orgTitles,
    titles,
    customSection,
    includedTitles,
    popularTitles,
    leavingTitles,
    mkbTitles,
    touchTitles,
    genreMap,
    appliedKeyword,
    t,
  ]);

  // P3-06: the grid list is windowed by FlatList itself now (full
  // data + getItemLayout below), so the old growing-slice pagination
  // machinery (totalPages / loadMoreData / showTitles) is gone.

  const handleSelectCategories = React.useCallback(
    val => {
      setCurrent(val);
      setCustomSection(null);
      setView('grid');
      scrollToTop();
    },
    // scrollToTop reads only the stable flatListRef.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const handleShowSection = React.useCallback(
    (sectionTitle, source) => {
      setCustomSection({title: sectionTitle, source});
      setCurrent(99);
      setView('grid');
      scrollToTop();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  // P3-04: the home sections as list data for the virtualised home
  // FlatList, built in a memo so section rows keep stable identities.
  // (P6-12: the composition itself — sections, order, keys, titles,
  // handlers — is extracted to buildHomeSections in
  // ./cloudHomeSections; this memo only wires the current lists and
  // callbacks into it, with the same dependency set as before.)
  const homeSections = React.useMemo(
    () =>
      buildHomeSections(
        t,
        {
          recentTitles: RecentTitles,
          includedTitles,
          popularTitles,
          newTitles,
          leavingTitles,
          ownTitles: orgTitles,
          mkbTitles,
          touchTitles,
          allTitles: titles,
          genreSections,
          genreMap,
        },
        handleSelectCategories,
        handleShowSection,
      ),
    [
      t,
      RecentTitles,
      includedTitles,
      popularTitles,
      newTitles,
      leavingTitles,
      orgTitles,
      mkbTitles,
      touchTitles,
      genreSections,
      genreMap,
      titles,
      handleSelectCategories,
      handleShowSection,
    ],
  );

  const renderHomeSection = React.useCallback(
    ({item}) => (
      <CloudSectionRow
        title={item.title}
        data={item.data}
        hydrated={hydrated}
        showAllLabel={t('Show all')}
        onShowAll={item.onShowAll}
        onPressItem={handleViewDetail}
      />
    ),
    [hydrated, t, handleViewDetail],
  );

  const refreshControl = (
    <RefreshControl
      refreshing={refreshing}
      onRefresh={onRefresh}
      tintColor="#16c60c"
      colors={['#16c60c']}
    />
  );

  // P3-17: memoised FAB actions (a fresh array each render
  // re-rendered the whole FAB.Group).
  const fabActions = React.useMemo(
    () => [
      {
        icon: 'gamepad-variant',
        label: t('Recently'),
        onPress: () => handleSelectCategories(0),
      },
      {
        icon: 'new-box',
        label: t('Newest'),
        onPress: () => handleSelectCategories(1),
      },
      {
        icon: 'account-arrow-down',
        label: t('Own'),
        onPress: () => handleSelectCategories(2),
      },
      {
        icon: 'apps-box',
        label: t('All'),
        onPress: () => handleSelectCategories(3),
      },
    ],
    [t, handleSelectCategories],
  );

  // P3-04: everything that sat above the first home section, in the
  // same order — Search first, then the PlanBanner (its approved
  // placement: under Search, above "Jump back in").
  const homeHeader = (
    <>
      <View style={styles.searchBar}>
        <TextInput
          style={[styles.searchInput, {color: theme.colors.onSurface}]}
          placeholder={t('Search')}
          placeholderTextColor={theme.colors.onSurfaceVariant}
          value={keyword}
          onChangeText={text => {
            setKeyword(text);
            if (text.length > 0) {
              setCurrent(3);
              setCustomSection(null);
              setView('grid');
            }
          }}
        />
        {keyword.length > 0 && (
          <Text
            style={[styles.clearSearch, {color: theme.colors.onSurface}]}
            accessibilityRole="button"
            hitSlop={{top: 10, bottom: 10, left: 10, right: 10}}
            onPress={() => {
              setKeyword('');
            }}>
            ✕
          </Text>
        )}
      </View>
      <PlanBanner webToken={webToken} />
    </>
  );

  return (
    <>
      {loading && (
        <View style={styles.loadingOverlay} pointerEvents="none">
          <ActivityIndicator size="large" color="#16c60c" />
          <Text style={styles.spinnerTextStyle}>{t('Loading...')}</Text>
        </View>
      )}

      {/* The main UI renders once a token exists — or, v6.3.27,
          once the pre-token serve has put the stored account's
          verified cached catalogue on screen: during the remaining
          grace wait the spinner below owns the whole screen only
          when there is nothing verified to show, instead of the
          two stacking as half-screens. */}
      {(!!xCloudToken || preTokenContent) && (
        <>
          <View style={styles.gameContainer}>
            <Appbar.Header style={styles.appbar}>
              {view === 'grid' && (
                <Appbar.Action
                  icon="arrow-left"
                  onPress={() => {
                    // Leaving the section also leaves the search behind:
                    // a stale keyword silently filtered the home
                    // sections otherwise.
                    setKeyword('');
                    setView('home');
                  }}
                />
              )}
              <Appbar.Content
                title={view === 'home' ? t('Xcloud') : currentTitleText}
              />
              {view !== 'home' && hydrated && (
                <Text variant="titleLarge" style={styles.appbarCount}>
                  {'(' + visibleTitles.length + ')'}
                </Text>
              )}
            </Appbar.Header>

            {view === 'home' ? (
              <FlatList
                data={homeSections}
                keyExtractor={item => item.key}
                renderItem={renderHomeSection}
                ListHeaderComponent={homeHeader}
                ListFooterComponent={
                  !loading && titles.length === 0 ? (
                    <Pressable
                      onPress={onRefresh}
                      accessibilityRole="button"
                      accessibilityLabel={t('Retry')}>
                      <Empty />
                    </Pressable>
                  ) : null
                }
                contentContainerStyle={styles.listContainer}
                initialNumToRender={3}
                maxToRenderPerBatch={3}
                windowSize={5}
                refreshControl={refreshControl}
              />
            ) : (
              <>
            <View style={styles.searchBar}>
              <TextInput
                style={[styles.searchInput, {color: theme.colors.onSurface}]}
                placeholder={t('Search')}
                placeholderTextColor={theme.colors.onSurfaceVariant}
                value={keyword}
                autoFocus={keyword.length > 0}
                onChangeText={text => {
                  setKeyword(text);
                  if (text.length > 0 && current !== 3) {
                    // Searching always covers the whole library, like
                    // the website — not just the open section.
                    setCurrent(3);
                    setCustomSection(null);
                  }
                }}
              />
              {keyword.length > 0 && (
                <Text
                  style={[
                    styles.clearSearch,
                    {color: theme.colors.onSurface},
                  ]}
                  accessibilityRole="button"
                  hitSlop={{top: 10, bottom: 10, left: 10, right: 10}}
                  onPress={() => {
                    setKeyword('');
                  }}>
                  ✕
                </Text>
              )}
            </View>

            {!loading && !visibleTitles.length && (
              <Pressable
                onPress={onRefresh}
                accessibilityRole="button"
                accessibilityLabel={t('Retry')}>
                <Empty />
              </Pressable>
            )}

            {visibleTitles.length > 0 && (
              <>
                <FlatList
                  ref={flatListRef}
                  data={visibleTitles}
                  numColumns={numColumns}
                  key={numColumns}
                  keyExtractor={item => item.productId}
                  initialNumToRender={12}
                  maxToRenderPerBatch={12}
                  windowSize={7}
                  getItemLayout={(data, index) => ({
                    // Fixed tile height: card margins (20) + image
                    // (150) + description block (~54).
                    length: 224,
                    offset: 224 * Math.floor(index / numColumns),
                    index,
                  })}
                  removeClippedSubviews={true}
                  refreshControl={refreshControl}
                  contentContainerStyle={styles.listContainer}
                  renderItem={({item}) => {
                    return (
                      <View
                        style={
                          numColumns === 2 ? styles.listItemH : styles.listItemV
                        }>
                        <TitleItem
                          titleItem={item}
                          onPress={handleViewDetail}
                        />
                      </View>
                    );
                  }}
                />
              </>
            )}
              </>
            )}
          </View>

          {view === 'grid' && (
            <FAB.Group
              open={fabOpen}
            visible
            icon={fabOpen ? 'filter' : 'filter-outline'}
            actions={fabActions}
            onStateChange={({open}) => setFabOpen(open)}
              style={styles.fabGroup}
            />
          )}
        </>
      )}

      {/* v6.3.28: the signed-out end state. Renders the moment
          a sign-in check has concluded logged-out — no grace
          wait: no token can arrive from a concluded check, so
          there is nothing to wait for. While a pre-token serve
          is still on screen it stays suppressed; the v6.3.27
          failure drop retracts the serve first and this view
          takes its place, so no stale catalogue ever sits
          behind or beneath it.
          B-7 (named, deliberately): a concluded-false re-check
          that lands while a streaming token is PRESENT does not
          reach this view — the main UI above keeps rendering
          with that token. That is a fifth, intentional state
          ("token-gated catalogue under a failed re-check"), not
          an oversight: the v6.3.27 delta review (Finding 1)
          decided a transient failure later in a healthy session
          never retracts a token-gated catalogue, and perfProfile
          scenario L pins exactly that. The tokenless concluded-
          false case — the one that used to strand the tab here
          with a dead token — is closed by doAuthCheck clearing
          the streaming tokens on its own concluded-false
          resolutions (B-7's fix proper, above). */}
      {isSignedOut && !xCloudToken && !preTokenContent && (
        <View style={styles.container}>
          <View>
            <Text style={styles.tips}>{t('NotSignedIn')}</Text>
          </View>
          <Button
            mode="contained"
            onPress={handleSignIn}
            loading={signingIn}
            disabled={signingIn}
            style={styles.signInButton}>
            {t('Login')}
          </Button>
        </View>
      )}

      {isLimited && (
        <View style={styles.container}>
          <View>
            <Text style={styles.tips}>
              {t('NoXGP')}
            </Text>
          </View>
          {getLastAuthError() ? (
            <Text
              style={{
                marginTop: 12,
                textAlign: 'center',
                opacity: 0.7,
                paddingHorizontal: 24,
              }}>
              {getLastAuthError()}
            </Text>
          ) : null}
          <Button
            mode="contained"
            onPress={retryAuth}
            style={{marginTop: 16}}>
            {t('Retry')}
          </Button>
        </View>
      )}

      {!xCloudToken &&
        !tokenWaitExpired &&
        !preTokenContent &&
        !isSignedOut && (
          <View style={styles.container}>
            <ActivityIndicator size="large" color="#16c60c" />
          </View>
        )}
    </>
  );
}

const styles = StyleSheet.create({
  fabGroup: {
    // Clearance above the floating pill nav.
    paddingBottom: 88,
  },
  container: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 20,
  },
  tips: {
    textAlign: 'center',
    lineHeight: 26,
    fontSize: 16,
    fontWeight: '700',
    paddingHorizontal: 24,
  },
  signInButton: {
    marginTop: 20,
    borderRadius: 15,
    minWidth: 220,
  },
  spinnerTextStyle: {
    color: '#16c60c',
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
  gameContainer: {
    flex: 1,
  },
  appbar: {
    backgroundColor: 'transparent',
  },
  listContainer: {paddingBottom: 96},
  listItemH: {
    width: '50%',
    justifyContent: 'center',
  },
  listItemV: {
    width: '25%',
    justifyContent: 'center',
  },
  searchBar: {
    marginHorizontal: 16,
    marginTop: 14,
    marginBottom: 4,
    minHeight: 52,
    paddingVertical: 10,
    paddingHorizontal: 16,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.08)',
    backgroundColor: '#121812',
    flexDirection: 'row',
    alignItems: 'center',
  },
  searchInput: {
    flex: 1,
    fontSize: 16,
    paddingVertical: 2,
  },
  clearSearch: {
    fontSize: 16,
    paddingLeft: 10,
    paddingRight: 2,
  },
  appbarCount: {
    fontWeight: '800',
    color: '#6f8574',
    flexShrink: 0,
    marginRight: 12,
  },
});

export default CloudScreen;
