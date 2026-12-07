import React from 'react';
import {StyleSheet, View} from 'react-native';
import {Text} from 'react-native-paper';
import {useTranslation} from 'react-i18next';
import WebApi from '../web';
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
// seen). Hidden while loading and whenever the plan is unknown —
// any fetch/parse failure hides it rather than guessing.
const PlanBanner: React.FC<Props> = ({webToken}) => {
  const {t} = useTranslation();
  const [plan, setPlan] = React.useState<PlanResult | null>(null);
  const fetchInFlightRef = React.useRef(false);
  // The token object the current fetch belongs to: a completion for
  // a superseded token (e.g. an account switch mid-fetch) is dropped.
  const fetchTokenRef = React.useRef<any>(null);

  React.useEffect(() => {
    // The redux store initialises webToken to {} before sign-in:
    // only a token carrying its data.Token can build the XBL3.0
    // auth header, so anything else is "not ready", not a failure.
    if (!webToken || !webToken.data || !webToken.data.Token) {
      setPlan(null);
      return undefined;
    }
    if (fetchInFlightRef.current && fetchTokenRef.current === webToken) {
      return undefined;
    }
    let cancelled = false;
    fetchInFlightRef.current = true;
    fetchTokenRef.current = webToken;
    // A new token means any plan on screen belongs to the previous
    // account: clear it before fetching the new account's.
    setPlan(null);
    const webApi = new WebApi(webToken);
    webApi
      .getSubscriptionPlan()
      .then(res => {
        if (!cancelled && fetchTokenRef.current === webToken) {
          setPlan(res);
        }
      })
      .catch(e => {
        log.error('Plan fetch failed:', (e && e.message) || e);
        if (!cancelled && fetchTokenRef.current === webToken) {
          setPlan({kind: 'unknown'});
        }
      })
      .finally(() => {
        if (fetchTokenRef.current === webToken) {
          fetchInFlightRef.current = false;
        }
      });
    return () => {
      cancelled = true;
    };
  }, [webToken]);

  if (!plan || plan.kind === 'unknown') {
    return null;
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
