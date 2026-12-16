import React from 'react';
import {StyleSheet, View, Pressable, Alert} from 'react-native';
import {Text, useTheme} from 'react-native-paper';
import {useTranslation} from 'react-i18next';
import {useSelector} from 'react-redux';
import WebApi, {PlanAttemptDiagnostic} from '../web';
import {PlanResult} from '../subscription/plan';
import {
  getCachedPlan,
  getOrFetchPlan,
} from '../subscription/planCache';
import {debugFactory} from '../utils/debug';
import {getPinningErrors} from '../security/pinning';

const log = debugFactory('PlanBanner');

type Props = {
  // The redux web token (state.webToken). The banner fetches with
  // exactly this token, once per mount / token change, and keeps the
  // result only in this component's state — it is never persisted,
  // so a different account signing in can never inherit a stale plan.
  webToken: any;
};

// The uhs of a web token — the account identity the shared plan
// cache is keyed by, extracted exactly the way WebApi reads it
// (DisplayClaims.xui[0].uhs). Null when the token is not ready.
function tokenUhs(token: any): string | null {
  const uhs = token?.data?.DisplayClaims?.xui?.[0]?.uhs;
  return typeof uhs === 'string' && uhs.length > 0 ? uhs : null;
}

// The approved Game Pass plan banner: green when a plan is active
// ("Game Pass Ultimate • Active" / "Ends 13 Dec 2026 • 6 days
// left"), red when a successfully parsed entitlements response shows
// no active plan ("No active Game Pass plan" / "Not subscribed",
// plus the last plan only when an expired known plan was actually
// seen). Hidden while the first check is loading.
//
// v6.3.12 behaviour change: when the check itself fails ('unknown'),
// a small neutral grey banner now shows instead of nothing —
// "Game Pass plan" / "Couldn't check • Tap to retry".
//
// v6.3.15: the check authorizes with a marketplace-RP XSTS token
// minted through the shared Authentication instance (emerald's
// door rejected the xboxlive.com web token with 401 on device);
// the diagnostics name the token per attempt (tok:mp / tok:web)
// and carry a MINT line when the mint itself failed.
//
// v6.3.16: the transport was proven on device (attempt A answered
// HTTP 200) and the fix is in the parser; the diagnostics also
// render the response's entitlements detail (ent <wrapper>:<type>,
// entry keys = public productIds, first entry's field NAMES —
// never values) so any remaining surprise is visible in one
// screenshot.
//
// v6.3.17 (audit P1-02 + P3-12.3, P4-07, P4-02): the fetch is owned
// by the shared planCache, keyed by the token's uhs with a 1-hour
// TTL and single-flight across instances — the Cloud and Settings
// banners share one check instead of duplicating the mint + emerald
// attempts, and a cached result renders immediately with no
// flicker. Tapping the 'unknown' banner now RETRIES directly (as
// its label promises); the attempt diagnostics moved to long-press.
// Colours come from the Paper theme (dark/light variants of the
// same green/red/grey hues), and the tappable banner carries a
// button role and label for screen readers. The diagnostics text is
// scrubbed at storage time in the web layer (P2-05), so the Alert
// below only ever renders safe text.
const PlanBanner: React.FC<Props> = ({webToken}) => {
  const {t} = useTranslation();
  const theme = useTheme();
  // The shared Authentication instance (redux, set at sign-in):
  // it owns the Xal machinery that mints the marketplace token
  // the entitlements check needs (v6.3.15). Read fresh on every
  // render; runFetch below depends on it, so a fetch can never
  // outlive the session it started in.
  const authentication = useSelector((state: any) => state.authentication);
  const [plan, setPlan] = React.useState<PlanResult | null>(null);
  const [diagnostics, setDiagnostics] = React.useState<PlanAttemptDiagnostic[]>(
    [],
  );
  const [checking, setChecking] = React.useState(false);
  const fetchInFlightRef = React.useRef(false);
  // The token object the current fetch belongs to: a completion for
  // a superseded token (e.g. an account switch mid-fetch) is dropped.
  const fetchTokenRef = React.useRef<any>(null);

  const runFetch = React.useCallback(
    (token: any, force: boolean = false) => {
      if (!force && fetchInFlightRef.current && fetchTokenRef.current === token) {
        return;
      }
      const uhs = tokenUhs(token);
      if (!uhs) {
        return;
      }
      fetchInFlightRef.current = true;
      fetchTokenRef.current = token;
      setChecking(true);
      // The marketplace mint is offered only when the shared
      // sign-in instance is available; WebApi falls back to the
      // web token when it is not (or when the mint fails).
      const marketplaceTokenProvider =
        authentication &&
        typeof authentication.getMarketplaceToken === 'function'
          ? () => authentication.getMarketplaceToken()
          : undefined;
      // Single-flight across banner instances lives in planCache:
      // if the other mounted banner is already fetching for this
      // uhs, this call joins its promise instead of fetching again.
      // A forced retry bypasses the cache and any in-flight fetch
      // and refreshes the cache with its result.
      getOrFetchPlan(
        uhs,
        () => {
          const webApi = new WebApi(token, marketplaceTokenProvider);
          return webApi.getSubscriptionPlanWithDiagnostics();
        },
        {force},
      )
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
    },
    [authentication],
  );

  React.useEffect(() => {
    // The redux store initialises webToken to {} before sign-in:
    // only a token carrying its data.Token can build the XBL3.0
    // auth header, so anything else is "not ready", not a failure.
    if (!webToken || !webToken.data || !webToken.data.Token) {
      setPlan(null);
      setDiagnostics([]);
      return undefined;
    }
    // Shared-cache hit (P1-02 + P3-12.3): a result for THIS
    // account's uhs renders immediately — no fetch, and crucially
    // no setPlan(null) flicker while a same-account token object
    // is swapped in by a re-check.
    const uhs = tokenUhs(webToken);
    if (uhs) {
      const cached = getCachedPlan(uhs);
      if (cached) {
        setPlan(cached.result);
        setDiagnostics(cached.diagnostics || []);
        return undefined;
      }
    }
    // A new token means any plan on screen belongs to the previous
    // account: clear it before fetching the new account's.
    setPlan(null);
    setDiagnostics([]);
    runFetch(webToken);
    return undefined;
  }, [webToken, runFetch]);

  // Tap on the 'unknown' banner = retry, directly (P4-07): a
  // forced refetch that bypasses and refreshes the shared cache,
  // with the banner's existing loading state while it runs.
  const handleRetry = React.useCallback(() => {
    if (webToken && webToken.data && webToken.data.Token) {
      runFetch(webToken, true);
    }
  }, [webToken, runFetch]);

  // The attempt diagnostics (variant, status, response shape —
  // never tokens, headers or response values) live behind a
  // long-press now that tap means retry (P4-07).
  const handleShowDiagnostics = React.useCallback(() => {
    const lines =
      diagnostics.length > 0
        ? diagnostics.map(d => {
            // v6.3.15: the marketplace mint gets its own line —
            // it is not an emerald attempt, so it renders as the
            // failure it was (stage + message, never token data).
            if (d.variant === 'MINT') {
              let mintLine = 'MINT: failed';
              if (d.status !== null && d.status !== undefined) {
                mintLine += ', HTTP ' + d.status;
              }
              if (d.message) {
                mintLine += ', ' + d.message;
              }
              return mintLine;
            }
            let line = d.variant + ': ' + d.outcome;
            // v6.3.14: which API-version mechanism the attempt
            // used — the sweep varies exactly this, so a screenshot
            // has to name it per attempt.
            if (d.version) {
              line += ', ver ' + d.version;
            }
            // v6.3.15: which token authorized the attempt — this
            // build varies exactly that, so it is named per attempt.
            if (d.token) {
              line += ', tok:' + d.token;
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
            // v6.3.16: the entitlements detail — which wrapper
            // field carried the list, whether it was an array or
            // a productId dict, the dict's entry keys (public
            // catalog ids) and the first entry's field NAMES.
            if (d.entDetail) {
              line +=
                ', ent ' +
                (d.entDetail.wrapperKey || 'bare') +
                ':' +
                d.entDetail.valueType;
              if (
                d.entDetail.count !== null &&
                d.entDetail.count !== undefined
              ) {
                line += ' n=' + d.entDetail.count;
              }
              if (d.entDetail.entryKeys && d.entDetail.entryKeys.length > 0) {
                line += ', entKeys [' + d.entDetail.entryKeys.join(', ') + ']';
              }
              if (
                d.entDetail.firstEntryFields &&
                d.entDetail.firstEntryFields.length > 0
              ) {
                line +=
                  ', entFields [' +
                  d.entDetail.firstEntryFields.join(', ') +
                  ']';
              }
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
    // v6.3.19 (P2-06): certificate-pinning failures since app start,
    // if any — a pin mismatch must be visible in this same diagnostics
    // screenshot instead of looking like a generic network error.
    for (const pinError of getPinningErrors()) {
      lines.push(
        'PIN: ' +
          pinError.serverHostname +
          ', ' +
          pinError.message +
          ', ' +
          pinError.at,
      );
    }
    Alert.alert(t('Game Pass plan'), lines.join('\n'), [
      {text: t('Cancel'), style: 'cancel'},
    ]);
  }, [diagnostics, t]);

  if (!plan) {
    return null;
  }

  // Theme-aware variants of the established palette (P4-07): the
  // dark theme keeps the original deep green/red/grey with white
  // text; the light theme keeps the same hues as pale tints with
  // dark text, instead of the old hardcoded dark colours in both.
  const palette = theme.dark
    ? {
        active: {
          backgroundColor: 'rgba(22, 198, 12, 0.14)',
          borderColor: 'rgba(22, 198, 12, 0.45)',
        },
        none: {
          backgroundColor: 'rgba(255, 92, 92, 0.12)',
          borderColor: 'rgba(255, 92, 92, 0.45)',
        },
        unknown: {
          backgroundColor: '#121812',
          borderColor: 'rgba(255,255,255,0.08)',
        },
        text: '#f2f7f2',
      }
    : {
        active: {backgroundColor: '#dff0dd', borderColor: '#2e7d2e'},
        none: {backgroundColor: '#f6e3e3', borderColor: '#8a3a3a'},
        unknown: {backgroundColor: '#e9e9ed', borderColor: '#55555c'},
        text: '#1c1c1f',
      };

  if (plan.kind === 'unknown') {
    return (
      <Pressable
        onPress={handleRetry}
        onLongPress={handleShowDiagnostics}
        accessibilityRole="button"
        accessibilityLabel={
          t('Game Pass plan') +
          '. ' +
          t("Couldn't check") +
          '. ' +
          t('Tap to retry')
        }>
        <View style={[styles.banner, palette.unknown]}>
          <Text style={[styles.title, {color: palette.text}]} numberOfLines={2}>
            {t('Game Pass plan')}
          </Text>
          <Text style={[styles.sub, {color: palette.text}]} numberOfLines={2}>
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
      <View style={[styles.banner, palette.active]}>
        <Text style={[styles.title, {color: palette.text}]} numberOfLines={2}>
          {plan.planName + ' • ' + t('Active')}
        </Text>
        {parts.length > 0 && (
          <Text style={[styles.sub, {color: palette.text}]} numberOfLines={2}>
            {parts.join(' • ')}
          </Text>
        )}
      </View>
    );
  }

  // kind === 'none': a parsed response with no active known plan.
  return (
    <View style={[styles.banner, palette.none]}>
      <Text style={[styles.title, {color: palette.text}]} numberOfLines={2}>
        {t('No active Game Pass plan')}
      </Text>
      <Text style={[styles.sub, {color: palette.text}]} numberOfLines={2}>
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
    marginHorizontal: 16,
    marginTop: 10,
    marginBottom: 6,
    borderRadius: 20,
    paddingVertical: 14,
    paddingHorizontal: 16,
    borderWidth: 1,
  },
  title: {
    fontSize: 16,
    fontWeight: '800',
  },
  sub: {
    fontSize: 13,
    opacity: 0.9,
    marginTop: 3,
    lineHeight: 18,
  },
});

export default PlanBanner;
