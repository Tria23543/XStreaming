import React from 'react';
import {
  StyleSheet,
  View,
  ScrollView,
  Pressable,
  ActivityIndicator,
  Alert,
} from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import {Text, Button, useTheme} from 'react-native-paper';
import FastImage from 'react-native-fast-image';
import Ionicons from 'react-native-vector-icons/Ionicons';
import {useSelector, useDispatch} from 'react-redux';
import {useIsFocused} from '@react-navigation/native';
import {useTranslation} from 'react-i18next';
import TitleItem from '../components/TitleItem';
import PlanBanner from '../components/PlanBanner';
import {usePlan} from '../subscription/usePlan';
import {loadCatalogCache, catalogOwnerOf} from '../store/catalogCache';
import {loadSessionMarker} from '../store/startupSnapshot';
import {getSettings} from '../store/settingStore';
import {design} from '../theme/design';

// v6.3.33: the Home tab from the owner-approved mock
// (xstreaming-new-ui-mock, approved 2026-12-16), which the v6.3.32
// restyle shipped without. Layout and wording follow the mock's
// Home screen — greeting, status pills, Continue Playing hero,
// plan card, three quick cards, Jump back in, Popular on cloud —
// filled with the app's existing data only:
//
// - Continue Playing / Jump back in / Popular come from the
//   on-device catalogue cache the Cloud tab already maintains
//   (sections.recentIds is its "Jump back in" MRU list,
//   sections.popular its Most popular list). No new network call:
//   this screen never fetches the catalogue; it re-reads the cache
//   on focus, so a Cloud-tab refresh is picked up on return.
// - The cache is served under exactly the Cloud tab's pre-token
//   account-safety rule: only when the cache's recorded owner
//   matches the session marker's owner (or, once it lands, the
//   live web token's owner). Any doubt and no games paint.
// - The plan card is the existing PlanBanner component (same
//   shared planCache check the Cloud and Settings banners use —
//   single-flight, so mounting it here adds no extra request).
// - Pills / quick cards read the saved settings (region, quality,
//   codec, bitrate) — the same values Settings shows.
//
// Sign-in: the Consoles screen (route 'Home', unchanged) owns the
// Authentication instance and its callbacks, and mounts at startup
// (lazy: false in App.tsx) even though this tab lands first. Its
// own sign-in check is focus-gated, so — exactly as the Cloud tab
// does in its doAuthCheck — this screen asks the shared instance
// to run the check when no check has concluded yet. The flow,
// callbacks, prompt and Login route are untouched.

const REGION_LABEL_KEYS = {
  '': 'Default',
  '203.41.44.20': 'Australia',
  '200.221.11.101': 'Brazil',
  '194.25.0.68': 'Europe',
  '210.131.113.123': 'Japan',
  '168.126.63.1': 'Korea',
  '4.2.2.2': 'United States',
};

function resolutionLabel(resolution) {
  if (resolution === 1081) {
    return '1080p HQ';
  }
  if (resolution === 1080) {
    return '1080p';
  }
  return '720p';
}

function codecLabel(codec, t) {
  if (!codec) {
    return t('Auto');
  }
  return String(codec).replace(/^video\//, '');
}

function greetingKey(date) {
  const hour = date.getHours();
  if (hour < 12) {
    return 'Good morning';
  }
  if (hour < 18) {
    return 'Good afternoon';
  }
  return 'Good evening';
}

// The owner-attested catalogue lists for Home, or empty lists when
// the cache cannot be proven to belong to the stored/live account
// (the Cloud tab's pre-token serve rule, verbatim in effect).
function readHomeCatalog(webToken) {
  const empty = {recent: [], popular: [], count: 0};
  const cache = loadCatalogCache();
  if (!cache || !cache.owner) {
    return empty;
  }
  const owner = catalogOwnerOf(webToken) || loadSessionMarker()?.owner;
  if (!owner || cache.owner !== owner) {
    return empty;
  }
  const byId = {};
  cache.titles.forEach(item => {
    byId[item.productId] = item;
  });
  // Recent ids need the case-variant lookup Cloud's recentByIds
  // uses; popular ids map directly (Cloud's byIds).
  const recent = [];
  (cache.sections.recentIds || []).forEach(id => {
    const hit =
      byId[id] ||
      byId[String(id).toUpperCase()] ||
      byId[String(id).toLowerCase()];
    if (hit) {
      recent.push(hit);
    }
  });
  const popular = (cache.sections.popular || [])
    .map(id => byId[id])
    .filter(item => !!item);
  return {recent, popular, count: cache.titles.length};
}

function HomeTabScreen({navigation}) {
  const {t} = useTranslation();
  const theme = useTheme();
  const dispatch = useDispatch();
  const isFocused = useIsFocused();
  const isLogined = useSelector(state => state.isLogined);
  const authChecked = useSelector(state => state.authChecked);
  const authentication = useSelector(state => state.authentication);
  const webToken = useSelector(state => state.webToken);
  const streamingTokens = useSelector(state => state.streamingTokens);
  const profile = useSelector(state => state.profile);
  const redirect = useSelector(state => state.redirect);

  const [settings, setSettings] = React.useState(() => getSettings());
  const [catalog, setCatalog] = React.useState(() =>
    readHomeCatalog(webToken),
  );
  // Game Pass pill state: the SAME emerald plan check the plan
  // card (PlanBanner) renders, via the shared hook + cache — the
  // pill was hardcoded green "Cloud" before v6.3.36 and claimed an
  // active plan the account did not have.
  const {plan, checking: planChecking, retry: retryPlan} = usePlan(webToken);

  const isSignedOut = authChecked && !isLogined;

  // Re-read the cache + settings whenever the tab is focused (a
  // Cloud refresh or a Settings change lands there first) and when
  // the web token arrives/changes (the owner attestation may only
  // become provable then). A concluded signed-out state retracts
  // any served lists, like the Cloud tab's failure drop.
  React.useEffect(() => {
    if (isSignedOut) {
      setCatalog({recent: [], popular: [], count: 0});
      return;
    }
    if (isFocused) {
      setSettings(getSettings());
      setCatalog(readHomeCatalog(webToken));
    }
  }, [isFocused, webToken, isSignedOut]);

  // The shared sign-in check, driven from this tab. The Consoles
  // screen's own check is focus-gated (it was the landing tab when
  // that gate was written), so with Home landing first this screen
  // asks the shared Authentication instance to run it — the Cloud
  // tab's doAuthCheck pattern, with the same conclusion handling:
  // A-02 secure-store-read failures publish NO conclusion, a
  // concluded signed-out clears the streaming tokens, and the
  // login prompt's redirect fetch still happens (below) so the
  // sign-in button always has a route. Runs: once at startup when
  // no check has concluded, on connectivity regain while focused
  // (the Consoles effect's flap re-check, which is focus-gated
  // off while Home is showing), and from the A-02 Retry.
  const [checking, setChecking] = React.useState(false);
  const [secureReadFailed, setSecureReadFailed] = React.useState(false);
  const checkInFlightRef = React.useRef(false);
  const redirectFetchRef = React.useRef(false);
  const redirectRef = React.useRef(redirect);
  redirectRef.current = redirect;
  const authenticationRef = React.useRef(authentication);
  authenticationRef.current = authentication;
  const isFocusedRef = React.useRef(isFocused);
  isFocusedRef.current = isFocused;

  // The login prompt's redirect fetch (Consoles' promptLogin,
  // minus its alert — the signed-out card below IS the prompt on
  // this tab): store the redirect so the sign-in button, the
  // Consoles standalone Login button and the redemption ref all
  // share the one object. Failure leaves redux redirect null;
  // the button retries the fetch on tap (Cloud's pattern).
  const fetchRedirect = React.useCallback(
    alertOnError => {
      const auth = authenticationRef.current;
      const xal = auth && auth._xal;
      if (!xal || !xal.getRedirectUri || redirectFetchRef.current) {
        return Promise.resolve(null);
      }
      if (redirectRef.current?.sisuAuth?.MsaOauthRedirect) {
        return Promise.resolve(redirectRef.current);
      }
      redirectFetchRef.current = true;
      return xal
        .getRedirectUri()
        .then(redirectObj => {
          dispatch({type: 'SET_REDIRECT', payload: redirectObj});
          return redirectObj;
        })
        .catch(e => {
          if (alertOnError && isFocusedRef.current) {
            Alert.alert(t('Error'), (e && e.message) || String(e));
          }
          return null;
        })
        .finally(() => {
          redirectFetchRef.current = false;
        });
    },
    [dispatch, t],
  );

  const runCheck = React.useCallback(() => {
    const auth = authenticationRef.current;
    if (!auth || !auth.checkAuthentication || checkInFlightRef.current) {
      return;
    }
    checkInFlightRef.current = true;
    setChecking(true);
    auth
      .checkAuthentication()
      .then(isAuth => {
        if (!isAuth && auth._tokenStore?.hasSecureReadFailure?.()) {
          // A-02: the session state is UNKNOWN, not signed out —
          // publish no conclusion. The retry-able error is the
          // Consoles screen's alert, shown here because Home is
          // the visible tab; the inline card below keeps a Retry
          // reachable after the alert is dismissed.
          setSecureReadFailed(true);
          if (isFocusedRef.current) {
            Alert.alert(
              t('Error'),
              t(
                'Failed to load. Please check your connection and try again.',
              ),
              [
                {text: t('Cancel'), style: 'cancel'},
                {text: t('Retry'), style: 'default', onPress: runCheck},
              ],
            );
          }
          return;
        }
        setSecureReadFailed(false);
        dispatch({type: 'SET_LOGIN', payload: !!isAuth});
        if (!isAuth) {
          dispatch({type: 'SET_STREAMING_TOKEN', payload: {}});
          fetchRedirect(false);
        }
      })
      .catch(() => {})
      .finally(() => {
        checkInFlightRef.current = false;
        setChecking(false);
      });
  }, [dispatch, fetchRedirect, t]);

  // Startup: one attempt per Authentication instance while no
  // check has concluded. (A concluded check sets authChecked and
  // stops this; the A-02 state retries only via its Retry button
  // or a connectivity regain, never in a loop.)
  const checkAttemptedForRef = React.useRef(null);
  React.useEffect(() => {
    if (authChecked || isLogined || !authentication) {
      return;
    }
    if (checkAttemptedForRef.current === authentication) {
      return;
    }
    checkAttemptedForRef.current = authentication;
    runCheck();
  }, [authentication, authChecked, isLogined, runCheck]);

  // Connectivity regain while this tab is showing re-runs the
  // check, signed in or not — the flap re-check the Consoles
  // screen performs when IT is focused (expired-session drop,
  // A-02 recovery, offline-at-launch recovery). Only a genuine
  // disconnected -> connected transition counts, so the
  // listener's initial state report cannot double the startup
  // check.
  React.useEffect(() => {
    if (!isFocused) {
      return undefined;
    }
    let sawDisconnected = false;
    const unsubscribe = NetInfo.addEventListener(state => {
      if (state.isConnected === false) {
        sawDisconnected = true;
      } else if (sawDisconnected) {
        sawDisconnected = false;
        runCheck();
      }
    });
    return unsubscribe;
  }, [isFocused, runCheck]);

  const name =
    (profile && (profile.GameDisplayName || profile.Gamertag)) || '';
  const greeting = t(greetingKey(new Date())) + (name ? ', ' + name : '');
  const regionLabel = t(
    REGION_LABEL_KEYS[settings.force_region_ip] || 'Default',
  );
  const qualityLabel = resolutionLabel(settings.resolution);
  const bitrateLabel =
    settings.xcloud_bitrate_mode === 'custom'
      ? settings.xcloud_bitrate + ' Mbps'
      : t('Auto');
  const heroGame = catalog.recent[0] || null;
  const heroImage =
    heroGame &&
    ((heroGame.Image_Poster && heroGame.Image_Poster.URL) ||
      (heroGame.Image_Tile && heroGame.Image_Tile.URL))
      ? 'https:' +
        ((heroGame.Image_Poster && heroGame.Image_Poster.URL) ||
          heroGame.Image_Tile.URL)
      : '';

  const handleViewDetail = React.useCallback(
    titleItem => {
      navigation.navigate('TitleDetail', {titleItem});
    },
    [navigation],
  );

  const handlePlayHero = () => {
    if (!heroGame) {
      navigation.navigate('Cloud');
      return;
    }
    // Straight into the stream, in the same navigate form
    // TitleDetail's Start button uses — but only once the
    // streaming token exists; before that (the pre-token cache
    // paint) the detail page is the honest landing.
    if (streamingTokens && streamingTokens.xCloudToken) {
      navigation.navigate({
        name: 'Stream',
        params: {
          sessionId: heroGame.titleId || heroGame.XCloudTitleId,
          streamType: 'cloud',
        },
      });
    } else {
      handleViewDetail(heroGame);
    }
  };

  const handleSignIn = () => {
    // The same route the Consoles screen's standalone Login button
    // takes, with the stored redirect. Without one (the prompt
    // fetch failed), fetch on tap like the Cloud tab's button;
    // only if that also fails does the Consoles tab — prompt
    // owner — become the fallback.
    const authUrl = redirect?.sisuAuth?.MsaOauthRedirect;
    if (authUrl) {
      navigation.navigate('Login', {authUrl});
      return;
    }
    fetchRedirect(true).then(redirectObj => {
      const url = redirectObj?.sisuAuth?.MsaOauthRedirect;
      if (url) {
        navigation.navigate('Login', {authUrl: url});
      } else {
        navigation.navigate('Home');
      }
    });
  };

  if (isSignedOut) {
    return (
      <View
        style={[styles.signedOut, {backgroundColor: theme.colors.background}]}>
        <View style={styles.signinCard}>
          <View style={styles.logoMark}>
            <Text style={styles.logoMarkText}>X</Text>
          </View>
          <Text style={[styles.h1, styles.centered]}>
            {t('Welcome to XStreaming')}
          </Text>
          <Text style={[styles.sub, styles.centered]}>
            {t(
              'Your Xbox games, streaming on any device. Sign in with your Microsoft account to play.',
            )}
          </Text>
          <Button
            mode="contained"
            style={styles.signinButton}
            contentStyle={styles.signinButtonContent}
            onPress={handleSignIn}>
            {t('Sign in with Microsoft')}
          </Button>
          {checking && (
            <View style={styles.checkingInline}>
              <ActivityIndicator size="small" color={design.green} />
              <Text style={styles.checkingText}>
                {t('Checking login status...')}
              </Text>
            </View>
          )}
          <Text style={styles.fine}>
            {t('Each account stays separate — your library, your Game Pass.')}
          </Text>
        </View>
      </View>
    );
  }

  const showContent = isLogined || catalog.count > 0;

  return (
    <ScrollView
      style={{backgroundColor: theme.colors.background}}
      contentContainerStyle={styles.content}>
      <Text style={styles.h1}>{greeting}</Text>
      <Text style={styles.sub}>
        {t('Pick up right where you left off — cloud or your own console.')}
      </Text>

      <View style={styles.statusRow}>
        <Pressable
          style={styles.pill}
          onPress={plan && plan.kind === 'unknown' ? retryPlan : undefined}
          accessibilityRole={plan && plan.kind === 'unknown' ? 'button' : undefined}
          accessibilityLabel={
            plan && plan.kind === 'unknown'
              ? t('Game Pass') + ' ' + t("Couldn't check") + '. ' + t('Tap to retry')
              : undefined
          }>
          <View
            style={[
              styles.pillDot,
              {
                backgroundColor:
                  plan && plan.kind === 'active'
                    ? design.green
                    : plan && plan.kind === 'none'
                      ? design.red
                      : design.muted,
              },
            ]}
          />
          <Text style={styles.pillText}>
            {t('Game Pass')}{' '}
            <Text style={styles.pillBold}>
              {plan && plan.kind === 'active'
                ? plan.planName.replace(/^Game Pass /, '')
                : plan && plan.kind === 'none'
                  ? t('No active plan')
                  : plan && plan.kind === 'unknown'
                    ? planChecking
                      ? t('Checking...')
                      : t("Couldn't check")
                    : t('Checking...')}
            </Text>
          </Text>
        </Pressable>
        <View style={styles.pill}>
          <Text style={styles.pillText}>
            {t('Region')} <Text style={styles.pillBold}>{regionLabel}</Text>
          </Text>
        </View>
        <View style={styles.pill}>
          <Text style={styles.pillText}>
            {t('Quality')} <Text style={styles.pillBold}>{qualityLabel}</Text>
          </Text>
        </View>
      </View>

      {!showContent ? (
        secureReadFailed && !checking ? (
          <View style={styles.checking}>
            <Text style={[styles.checkingText, styles.centered]}>
              {t(
                'Failed to load. Please check your connection and try again.',
              )}
            </Text>
            <Button
              mode="contained"
              style={styles.playButton}
              labelStyle={styles.playButtonLabel}
              onPress={runCheck}>
              {t('Retry')}
            </Button>
          </View>
        ) : (
          <View style={styles.checking}>
            <ActivityIndicator size="large" color={design.green} />
            <Text style={styles.checkingText}>
              {t('Checking login status...')}
            </Text>
          </View>
        )
      ) : (
        <>
          <View style={styles.hero}>
            {heroImage !== '' && (
              <FastImage
                source={{
                  uri: heroImage,
                  cache: FastImage.cacheControl.immutable,
                }}
                resizeMode={FastImage.resizeMode.cover}
                style={styles.heroImage}
              />
            )}
            <View style={styles.heroContent}>
              <Text style={styles.eyebrow}>
                {t(heroGame ? 'Continue playing' : 'Cloud gaming')}
              </Text>
              <Text style={styles.heroTitle} numberOfLines={2}>
                {heroGame ? heroGame.ProductTitle : t('Pick a game to play')}
              </Text>
              <Text style={styles.heroSub}>
                {t('Your stream is set to')} {qualityLabel} · {bitrateLabel}
              </Text>
              <View style={styles.heroActions}>
                <Button
                  mode="contained"
                  icon="play"
                  style={styles.playButton}
                  contentStyle={styles.heroButtonContent}
                  labelStyle={styles.playButtonLabel}
                  onPress={handlePlayHero}>
                  {t(heroGame ? 'Play now' : 'Browse cloud games')}
                </Button>
                {heroGame && (
                  <Button
                    mode="outlined"
                    style={styles.ghostButton}
                    contentStyle={styles.heroButtonContent}
                    labelStyle={styles.ghostButtonLabel}
                    onPress={() => navigation.navigate('Cloud')}>
                    {t('Browse cloud games')}
                  </Button>
                )}
              </View>
            </View>
          </View>

          {/* The plan card: the existing banner, aligned to the
              content edge (it carries its own 16pt side margin). */}
          <View style={styles.planCardWrap}>
            <PlanBanner webToken={webToken} />
          </View>

          <View style={styles.quickRow}>
            <Pressable
              style={styles.quickCard}
              accessibilityRole="button"
              accessibilityLabel={t('Cloud gaming')}
              onPress={() => navigation.navigate('Cloud')}>
              <Ionicons
                name="cloud-outline"
                size={22}
                color={design.lime}
                style={styles.quickIcon}
              />
              <Text style={styles.quickTitle}>{t('Cloud gaming')}</Text>
              <Text style={styles.quickSub}>
                {catalog.count > 0
                  ? catalog.count + ' ' + t('games, no downloads')
                  : t('No downloads, just play')}
              </Text>
            </Pressable>
            <Pressable
              style={styles.quickCard}
              accessibilityRole="button"
              accessibilityLabel={t('My console')}
              onPress={() => navigation.navigate('Home')}>
              <Ionicons
                name="game-controller-outline"
                size={22}
                color={design.lime}
                style={styles.quickIcon}
              />
              <Text style={styles.quickTitle}>{t('My console')}</Text>
              <Text style={styles.quickSub}>
                {t('Remote play from home')}
              </Text>
            </Pressable>
            <Pressable
              style={styles.quickCard}
              accessibilityRole="button"
              accessibilityLabel={t('Stream quality')}
              onPress={() => navigation.navigate('Settings')}>
              <Ionicons
                name="speedometer-outline"
                size={22}
                color={design.lime}
                style={styles.quickIcon}
              />
              <Text style={styles.quickTitle}>{t('Stream quality')}</Text>
              <Text style={styles.quickSub}>
                {qualityLabel} · {codecLabel(settings.codec, t)}{' '}
                {t('Codec').toLowerCase()}
              </Text>
            </Pressable>
          </View>

          {catalog.recent.length > 0 && (
            <>
              <View style={styles.sectionHead}>
                <Text style={styles.sectionTitle}>{t('Jump back in')}</Text>
                <Text style={styles.sectionSide}>{t('Recently played')}</Text>
              </View>
              <View style={styles.grid}>
                {catalog.recent.slice(0, 4).map(item => (
                  <View key={item.productId} style={styles.gridItem}>
                    <TitleItem titleItem={item} onPress={handleViewDetail} />
                  </View>
                ))}
              </View>
            </>
          )}

          {catalog.popular.length > 0 && (
            <>
              <View style={styles.sectionHead}>
                <Text style={styles.sectionTitle}>
                  {t('Popular on cloud')}
                </Text>
                <Text style={styles.sectionSide}>{t('Game Pass')}</Text>
              </View>
              <View style={styles.grid}>
                {catalog.popular.slice(0, 4).map(item => (
                  <View key={item.productId} style={styles.gridItem}>
                    <TitleItem titleItem={item} onPress={handleViewDetail} />
                  </View>
                ))}
              </View>
            </>
          )}
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: {
    paddingHorizontal: 18,
    paddingTop: 14,
    // Clearance above the floating pill nav.
    paddingBottom: 110,
  },
  h1: {
    fontSize: 30,
    lineHeight: 34,
    fontWeight: '800',
    color: design.text,
    marginTop: 10,
    marginBottom: 6,
  },
  sub: {
    fontSize: 14.5,
    lineHeight: 21,
    color: design.muted,
  },
  centered: {
    textAlign: 'center',
  },
  statusRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 14,
    marginBottom: 16,
  },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 999,
    backgroundColor: design.panel,
    borderWidth: 1,
    borderColor: design.line,
  },
  pillDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: design.green,
  },
  pillText: {
    fontSize: 12.5,
    fontWeight: '700',
    color: design.muted,
  },
  pillBold: {
    color: design.text,
    fontWeight: '800',
  },
  checking: {
    alignItems: 'center',
    paddingVertical: 64,
    gap: 16,
  },
  checkingInline: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginTop: 18,
  },
  checkingText: {
    color: design.muted,
    fontSize: 14.5,
    fontWeight: '700',
  },
  hero: {
    position: 'relative',
    borderRadius: design.radiusSheet,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: design.line,
    minHeight: 340,
    justifyContent: 'flex-end',
    backgroundColor: design.panel2,
  },
  heroImage: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
  },
  heroContent: {
    padding: 22,
    backgroundColor: 'rgba(4,6,5,0.72)',
  },
  eyebrow: {
    fontSize: 11,
    fontWeight: '800',
    letterSpacing: 1.8,
    textTransform: 'uppercase',
    color: design.lime,
  },
  heroTitle: {
    fontSize: 36,
    lineHeight: 38,
    fontWeight: '800',
    color: design.text,
    marginTop: 6,
    marginBottom: 8,
  },
  heroSub: {
    fontSize: 14.5,
    lineHeight: 21,
    color: '#d7e4d7',
    marginBottom: 16,
  },
  heroActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
  },
  playButton: {
    borderRadius: design.radiusButton,
    backgroundColor: design.lime,
  },
  playButtonLabel: {
    color: '#06130a',
    fontWeight: '800',
    fontSize: 15,
  },
  ghostButton: {
    borderRadius: design.radiusButton,
    borderColor: 'rgba(255,255,255,0.35)',
    backgroundColor: 'rgba(255,255,255,0.08)',
  },
  ghostButtonLabel: {
    color: '#ffffff',
    fontWeight: '800',
    fontSize: 15,
  },
  heroButtonContent: {
    minHeight: 48,
    paddingHorizontal: 10,
  },
  planCardWrap: {
    marginHorizontal: -16,
  },
  quickRow: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 14,
  },
  quickCard: {
    flex: 1,
    backgroundColor: design.panel,
    borderWidth: 1,
    borderColor: design.line,
    borderRadius: 18,
    paddingVertical: 15,
    paddingHorizontal: 12,
    minHeight: 96,
  },
  quickIcon: {
    marginBottom: 8,
  },
  quickTitle: {
    fontSize: 14,
    fontWeight: '800',
    color: design.text,
  },
  quickSub: {
    fontSize: 12,
    lineHeight: 16,
    color: design.muted,
    marginTop: 2,
  },
  sectionHead: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 12,
    marginTop: 26,
    marginBottom: 2,
  },
  sectionTitle: {
    fontSize: 19,
    fontWeight: '800',
    color: design.text,
  },
  sectionSide: {
    fontSize: 12.5,
    fontWeight: '700',
    color: design.faint,
  },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    marginHorizontal: -10,
  },
  gridItem: {
    width: '50%',
  },
  signedOut: {
    flex: 1,
    justifyContent: 'center',
    padding: 22,
  },
  signinCard: {
    alignItems: 'center',
  },
  logoMark: {
    width: 68,
    height: 68,
    borderRadius: 20,
    backgroundColor: design.green,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 18,
  },
  logoMarkText: {
    fontSize: 34,
    fontWeight: '800',
    color: '#06130a',
  },
  signinButton: {
    alignSelf: 'stretch',
    marginTop: 22,
    borderRadius: design.radiusButton,
    backgroundColor: design.lime,
  },
  signinButtonContent: {
    minHeight: 52,
  },
  fine: {
    color: design.faint,
    fontSize: 12.5,
    lineHeight: 19,
    textAlign: 'center',
    marginTop: 16,
  },
});

export default HomeTabScreen;
