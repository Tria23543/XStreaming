import React from 'react';
import {useSelector} from 'react-redux';
import WebApi, {PlanAttemptDiagnostic} from '../web';
import {PlanResult} from './plan';
import {getCachedPlan, getOrFetchPlan} from './planCache';
import {debugFactory} from '../utils/debug';

const log = debugFactory('usePlan');

// The uhs of a web token — the account identity the shared plan
// cache is keyed by, extracted exactly the way WebApi reads it
// (DisplayClaims.xui[0].uhs). Null when the token is not ready.
export function tokenUhs(token: any): string | null {
  const uhs = token?.data?.DisplayClaims?.xui?.[0]?.uhs;
  return typeof uhs === 'string' && uhs.length > 0 ? uhs : null;
}

// Shared Game Pass plan state (v6.3.36): the PlanBanner card and
// the Home status pill read the SAME emerald entitlements result
// through this hook, so they can never disagree. Before this, the
// Home pill was hardcoded green "Game Pass Cloud" while the banner
// correctly showed no active plan. The fetch itself is unchanged:
// shared planCache (uhs-keyed, 1-hour TTL, single-flight across
// instances), marketplace token provider from the shared
// Authentication instance, result kept only in component state.
export function usePlan(webToken: any) {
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
      const marketplaceTokenProvider =
        authentication &&
        typeof authentication.getMarketplaceToken === 'function'
          ? () => authentication.getMarketplaceToken()
          : undefined;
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
    if (!webToken || !webToken.data || !webToken.data.Token) {
      setPlan(null);
      setDiagnostics([]);
      return undefined;
    }
    const uhs = tokenUhs(webToken);
    if (uhs) {
      const cached = getCachedPlan(uhs);
      if (cached) {
        setPlan(cached.result);
        setDiagnostics(cached.diagnostics || []);
        return undefined;
      }
    }
    setPlan(null);
    setDiagnostics([]);
    runFetch(webToken);
    return undefined;
  }, [webToken, runFetch]);

  const retry = React.useCallback(() => {
    if (webToken && webToken.data && webToken.data.Token) {
      runFetch(webToken, true);
    }
  }, [webToken, runFetch]);

  return {plan, diagnostics, checking, retry};
}
