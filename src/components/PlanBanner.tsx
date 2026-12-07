import React from 'react';
import {StyleSheet, View, Pressable, Alert} from 'react-native';
import {Text} from 'react-native-paper';
import {useTranslation} from 'react-i18next';
import WebApi, {PlanAttemptDiagnostic} from '../web';
import {PlanResult} from '../subscription/plan';
import {debugFactory} from '../utils/debug';

const log = debugFactory('PlanBanner');

type Props = {
  // The redux web token (state.webToken). The banner fetches with
  // exactly this token, once per mount / token change, and keeps the
  // result only in this component's state — it is never persisted,
  // so a different account signing in can never inherit a stale plan.
  webToken: any;
};

// The approved Game Pass plan banner: green when a plan is active
// ("Game Pass Ultimate • Active" / "Ends 13 Dec 2026 • 6 days
// left"), red when a successfully parsed entitlements response shows
// no active plan ("No active Game Pass plan" / "Not subscribed",
// plus the last plan only when an expired known plan was actually
// seen). Hidden while the first check is loading.
//
// v6.3.12 behaviour change: when the check itself fails ('unknown'),
// a small neutral grey banner now shows instead of nothing —
// "Game Pass plan" / "Couldn't check • Tap to retry". Tapping it
// opens the attempt diagnostics (variant, status, response shape —
// never tokens, headers or response values) with a Retry button.
const PlanBanner: React.FC<Props> = ({webToken}) => {
  const {t} = useTranslation();
  const [plan, setPlan] = React.useState<PlanResult | null>(null);
  const [diagnostics, setDiagnostics] = React.useState<PlanAttemptDiagnostic[]>(
    [],
  );
  const [checking, setChecking] = React.useState(false);
  const fetchInFlightRef = React.useRef(false);
  // The token object the current fetch belongs to: a completion for
  // a superseded token (e.g. an account switch mid-fetch) is dropped.
  const fetchTokenRef = React.useRef<any>(null);

  const runFetch = React.useCallback((token: any) => {
    if (fetchInFlightRef.current && fetchTokenRef.current === token) {
      return;
    }
    fetchInFlightRef.current = true;
    fetchTokenRef.current = token;
    setChecking(true);
    const webApi = new WebApi(token);
    webApi
      .getSubscriptionPlanWithDiagnostics()
      .then(outcome => {
        if (fetchTokenRef.current === token) {
          setPlan(outcome.result);
          setDiagnostics(outcome.diagnostics || []);
        }
      })
      .catch(e => {
        log.error('Plan fetch failed:', (e && e.message) || e);
        if (fetchTokenRef.current === token) {
          setPlan({kind: 'unknown'});
          setDiagnostics([]);
        }
      })
      .finally(() => {
        if (fetchTokenRef.current === token) {
          fetchInFlightRef.current = false;
          setChecking(false);
        }
      });
  }, []);

  React.useEffect(() => {
    // The redux store initialises webToken to {} before sign-in:
    // only a token carrying its data.Token can build the XBL3.0
    // auth header, so anything else is "not ready", not a failure.
    if (!webToken || !webToken.data || !webToken.data.Token) {
      setPlan(null);
      setDiagnostics([]);
      return undefined;
    }
    // A new token means any plan on screen belongs to the previous
    // account: clear it before fetching the new account's.
    setPlan(null);
    setDiagnostics([]);
    runFetch(webToken);
    return undefined;
  }, [webToken, runFetch]);

  const handleUnknownPress = React.useCallback(() => {
    const lines =
      diagnostics.length > 0
        ? diagnostics.map(d => {
            let line = d.variant + ': ' + d.outcome;
            // v6.3.14: which API-version mechanism the attempt
            // used — the sweep varies exactly this, so a screenshot
            // has to name it per attempt.
            if (d.version) {
              line += ', ver ' + d.version;
            }
            if (d.status !== null && d.status !== undefined) {
              line += ', HTTP ' + d.status;
            }
            line += ', type ' + d.topType;
            if (d.keys && d.keys.length > 0) {
              line += ', keys [' + d.keys.join(', ') + ']';
            }
            if (d.count !== null && d.count !== undefined) {
              line += ', ' + d.count + ' entitlements';
            }
            if (d.message) {
              line += ', ' + d.message;
            }
            // v6.3.13 diagnostics v2: the server's own error words
            // (whitelisted fields only) — this is what turns a
            // "Couldn't check" screenshot into a usable bug report.
            if (d.errorKeys && d.errorKeys.length > 0) {
              line += ', errKeys [' + d.errorKeys.join(', ') + ']';
            }
            if (d.errorSnippet) {
              line += ', err: ' + d.errorSnippet;
            }
            return line;
          })
        : ['No check attempts were recorded.'];
    Alert.alert(t('Game Pass plan'), lines.join('\n'), [
      {
        text: t('Retry'),
        onPress: () => {
          if (webToken && webToken.data && webToken.data.Token) {
            runFetch(webToken);
          }
        },
      },
      {text: t('Cancel'), style: 'cancel'},
    ]);
  }, [diagnostics, t, webToken, runFetch]);

  if (!plan) {
    return null;
  }

  if (plan.kind === 'unknown') {
    return (
      <Pressable onPress={handleUnknownPress}>
        <View style={[styles.banner, styles.bannerUnknown]}>
          <Text style={styles.title} numberOfLines={2}>
            {t('Game Pass plan')}
          </Text>
          <Text style={styles.sub} numberOfLines={2}>
            {checking
              ? t('Loading...')
              : t("Couldn't check") + ' • ' + t('Tap to retry')}
          </Text>
        </View>
      </Pressable>
    );
  }

  if (plan.kind === 'active') {
    const parts: string[] = [];
    if (plan.endLabel) {
      parts.push(t('Ends') + ' ' + plan.endLabel);
    }
    if (plan.daysLeft !== null && plan.daysLeft !== undefined) {
      if (plan.daysLeft === 0) {
        parts.push(t('Ends today'));
      } else if (plan.daysLeft === 1) {
        parts.push('1 ' + t('day left'));
      } else {
        parts.push(plan.daysLeft + ' ' + t('days left'));
      }
    }
    return (
      <View style={[styles.banner, styles.bannerActive]}>
        <Text style={styles.title} numberOfLines={2}>
          {plan.planName + ' • ' + t('Active')}
        </Text>
        {parts.length > 0 && (
          <Text style={styles.sub} numberOfLines={2}>
            {parts.join(' • ')}
          </Text>
        )}
      </View>
    );
  }

  // kind === 'none': a parsed response with no active known plan.
  return (
    <View style={[styles.banner, styles.bannerNone]}>
      <Text style={styles.title} numberOfLines={2}>
        {t('No active Game Pass plan')}
      </Text>
      <Text style={styles.sub} numberOfLines={2}>
        {t('Not subscribed')}
        {plan.lastPlanName
          ? ' • ' + t('Last plan') + ': ' + plan.lastPlanName
          : ''}
      </Text>
    </View>
  );
};

const styles = StyleSheet.create({
  banner: {
    marginHorizontal: 12,
    marginTop: 8,
    marginBottom: 4,
    borderRadius: 14,
    paddingVertical: 12,
    paddingHorizontal: 14,
    borderWidth: 1,
  },
  bannerActive: {
    backgroundColor: '#123d12',
    borderColor: '#2e7d2e',
  },
  bannerNone: {
    backgroundColor: '#3a1d1d',
    borderColor: '#8a3a3a',
  },
  bannerUnknown: {
    backgroundColor: '#2c2c30',
    borderColor: '#55555c',
  },
  title: {
    color: '#ffffff',
    fontSize: 16,
    fontWeight: '700',
  },
  sub: {
    color: '#ffffff',
    fontSize: 13,
    opacity: 0.9,
    marginTop: 3,
    lineHeight: 18,
  },
});

export default PlanBanner;
