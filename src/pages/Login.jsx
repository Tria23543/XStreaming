import React from 'react';
import {View, StyleSheet, ActivityIndicator} from 'react-native';
import {Text, Button} from 'react-native-paper';
import {WebView} from 'react-native-webview';
import {useTranslation} from 'react-i18next';
import {debugFactory} from '../utils/debug';

const log = debugFactory('LoginScreen');

function LoginScreen({navigation, route}) {
  const {t} = useTranslation();
  const [authUrl, setAuthUrl] = React.useState('');
  const [loadError, setLoadError] = React.useState(false);
  const [pageLoading, setPageLoading] = React.useState(true);
  const [webviewKey, setWebviewKey] = React.useState(0);
  // False until the params effect has run once: before that, the
  // screen cannot yet know whether a login link is coming, and must
  // show a loader rather than the "no login link" error.
  const [paramsChecked, setParamsChecked] = React.useState(false);
  const redirectHandled = React.useRef(false);
  // The URL of the login document that most recently finished
  // loading (null while a load is in flight), and the WebView's
  // current main-frame URL as tracked from navigation state changes.
  // Http errors are judged against these: only a failure of the
  // document itself is fatal — a bare "a load ended" boolean cannot
  // tell a good document from an error page, and an extension test
  // cannot catch extensionless subresource failures.
  const loadedUrlRef = React.useRef(null);
  const currentUrlRef = React.useRef('');

  React.useEffect(() => {
    setParamsChecked(true);
    if (route.params?.authUrl) {
      // Do not write the full auth URL (it carries auth parameters) to logs.
      log.info('Receive authUrl');
      redirectHandled.current = false;
      loadedUrlRef.current = null;
      currentUrlRef.current = route.params?.authUrl;
      setLoadError(false);
      setAuthUrl(route.params?.authUrl);
    }
  }, [route.params?.authUrl]);

  // P2-04: the login WebView may only navigate to Microsoft/Xbox
  // hosts (and their subdomains) over https:, plus the ms-xal
  // redirect interception below. Everything else is blocked: the
  // page previously accepted navigation to any origin, so a
  // compromised or redirected page could take the authenticated
  // WebView anywhere.
  const ALLOWED_HOSTS = [
    'microsoft.com',
    'microsoftonline.com',
    'live.com',
    'xbox.com',
    'xboxlive.com',
  ];
  const isAllowedLoginUrl = url => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:') {
        return false;
      }
      const host = (parsed.hostname || '').toLowerCase();
      return ALLOWED_HOSTS.some(
        domain => host === domain || host.endsWith('.' + domain),
      );
    } catch (e) {
      return false;
    }
  };

  const handleRedirect = url => {
    if (redirectHandled.current) {
      return;
    }
    redirectHandled.current = true;
    // v6.3.25: same navigation-7 fix as Stream's handleExit — the
    // old navigate({name: 'Home', ...}) named a screen that lives in
    // the Tab navigator nested inside 'Main'; core 7 no longer
    // offers such targetless actions to child navigators, so the
    // redirect was silently unhandled and the login screen stayed
    // up after a completed sign-in. Navigate via the owning routes
    // instead; the nested action sets the Home route's params to
    // {xalUrl} (it replaces rather than merges — equivalent here,
    // and to the old merge:true form, because Home's params carry
    // only the single key each exit/redirect flow sets). {pop: true}
    // because v7's StackRouter otherwise PUSHES a second 'Main'
    // route instead of returning to the existing one.
    navigation.navigate(
      'Main',
      {
        screen: 'Home',
        params: {xalUrl: url},
      },
      {pop: true},
    );
  };

  if (authUrl !== '' && loadError) {
    return (
      <View style={styles.container}>
        <Text variant="titleMedium" style={styles.text}>
          {t(
            'The login page failed to load. Please check your connection and try again.',
          )}
        </Text>
        <Button
          mode="contained"
          onPress={() => {
            // Remount the WebView (new key) and try loading again,
            // instead of sending the user back to restart the whole
            // login prompt from Home.
            loadedUrlRef.current = null;
            currentUrlRef.current = authUrl;
            setLoadError(false);
            setWebviewKey(k => k + 1);
          }}>
          {t('Retry')}
        </Button>
        <Button
          mode="outlined"
          style={styles.secondButton}
          onPress={() => navigation.goBack()}>
          {t('Back')}
        </Button>
      </View>
    );
  }

  if (authUrl !== '') {
    return (
      <View style={styles.webviewWrap}>
        <WebView
          key={webviewKey}
          source={{uri: authUrl}}
          originWhitelist={['*']}
          setSupportMultipleWindows={false}
          // Android-only switches (iOS ignores both): Microsoft's
          // sign-in pages use web storage during the flow, and the
          // flow crosses sites, so Android's WebView needs DOM
          // storage and third-party cookies explicitly enabled or
          // the sign-in can complete at Microsoft yet come back
          // without a usable result.
          domStorageEnabled={true}
          thirdPartyCookiesEnabled={true}
          onLoadStart={syntheticEvent => {
            loadedUrlRef.current = null;
            // The load event's own URL is the authoritative record
            // of the document now loading — independent of
            // navigation-state timing, which can lag a redirect hop.
            const startUrl =
              syntheticEvent &&
              syntheticEvent.nativeEvent &&
              syntheticEvent.nativeEvent.url;
            if (startUrl) {
              currentUrlRef.current = startUrl;
            }
            setPageLoading(true);
          }}
          onLoadEnd={syntheticEvent => {
            loadedUrlRef.current =
              (syntheticEvent &&
                syntheticEvent.nativeEvent &&
                syntheticEvent.nativeEvent.url) ||
              currentUrlRef.current ||
              null;
            setPageLoading(false);
          }}
          onError={syntheticEvent => {
            // Android's WebView reports a navigation to the custom
            // ms-xal scheme as an error (ERR_UNKNOWN_URL_SCHEME) in
            // some flows instead of as a navigation the other
            // handlers can intercept. The failing URL travels with
            // the error event — if it is the login redirect, capture
            // it exactly like a navigation. (iOS intercepts the
            // scheme earlier, so this branch never fires there.)
            const errorUrl =
              (syntheticEvent &&
                syntheticEvent.nativeEvent &&
                syntheticEvent.nativeEvent.url) ||
              '';
            if (errorUrl.startsWith('ms-xal-000000004c20a908:')) {
              handleRedirect(errorUrl);
              return;
            }
            setLoadError(true);
          }}
          onHttpError={syntheticEvent => {
            // Only a failure of the login page ITSELF is fatal: this
            // callback also fires for subresource requests, and one
            // failed asset or XHR — with or without a file extension
            // in its URL — must not bounce the user out of a page
            // that is loading or has loaded fine. The fatal case is
            // judged only while a load is IN FLIGHT (no document has
            // completed for this navigation): the failing URL must
            // equal the URL the current load started with, which
            // onLoadStart records from its own event. Once a document
            // HAS loaded, no http error is fatal — a same-URL XHR
            // the page makes to its own endpoint is indistinguishable
            // from a document load by URL alone, and the page handles
            // those responses itself.
            const errorUrl =
              (syntheticEvent &&
                syntheticEvent.nativeEvent &&
                syntheticEvent.nativeEvent.url) ||
              '';
            if (
              !loadedUrlRef.current &&
              errorUrl &&
              errorUrl === currentUrlRef.current
            ) {
              setLoadError(true);
              return;
            }
            log.info('Ignoring subresource http error');
          }}
          onShouldStartLoadWithRequest={request => {
            if (request.url.startsWith('ms-xal-000000004c20a908:')) {
              handleRedirect(request.url);
              return false;
            }
            if (!isAllowedLoginUrl(request.url)) {
              // Message-only log: never log the blocked URL itself.
              log.info('Blocked login WebView navigation to a non-allowlisted host');
              return false;
            }
            return true;
          }}
          onNavigationStateChange={navState => {
            const {url} = navState;
            currentUrlRef.current = url;
            if (url.startsWith('ms-xal-000000004c20a908:')) {
              handleRedirect(url);
            }
          }}
        />
        {pageLoading && (
          <View style={styles.loadingOverlay}>
            <ActivityIndicator size="large" color="#16c60c" />
            <Text style={styles.loadingText}>{t('Loading...')}</Text>
          </View>
        )}
      </View>
    );
  }

  if (!paramsChecked) {
    return (
      <View style={styles.container}>
        <ActivityIndicator size="large" color="#16c60c" />
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <Text variant="titleMedium" style={styles.text}>
        {t('No login link available. Please go back and try again.')}
      </Text>
      <Button mode="contained" onPress={() => navigation.goBack()}>
        {t('Back')}
      </Button>
    </View>
  );
}

const styles = StyleSheet.create({
  webviewWrap: {
    flex: 1,
  },
  loadingOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: 'rgba(7,10,8,0.55)',
  },
  loadingText: {
    marginTop: 12,
    color: '#16c60c',
  },
  container: {
    flex: 1,
    justifyContent: 'center',
    padding: 22,
  },
  text: {
    textAlign: 'center',
    marginBottom: 22,
    fontSize: 17,
    fontWeight: '700',
    lineHeight: 25,
  },
  secondButton: {
    marginTop: 12,
    borderRadius: 15,
  },
});

export default LoginScreen;
