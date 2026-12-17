#!/usr/bin/env bash
# Pass-keeper negative tests — run AFTER deployment, against the
# live keeper, BEFORE first sign-in. Every check must pass.
# Usage: KEEPER_URL=https://<domain>/api/passkeeper.php ./keeper-negative-tests.sh
set -u
K="${KEEPER_URL:?set KEEPER_URL}"
# Same-origin Origin for the checks that must get PAST the keeper's
# fail-closed origin guard (review H-1) to exercise the validation
# they actually target. Derived from KEEPER_URL; override with
# ORIGIN=... for local test rigs (e.g. a plain-HTTP dev server,
# where the keeper still demands an https Origin).
ORIGIN="${ORIGIN:-$(echo "$K" | sed -E 's|(https?://[^/]+).*|\1|')}"
pass=0; fail=0
check() { # name, condition(0/1)
  if [ "$2" = "0" ]; then echo "PASS $1"; pass=$((pass+1));
  else echo "FAIL $1"; fail=$((fail+1)); fi
}

# 1. Session reports signed-out on a fresh keeper.
out=$(curl -s "$K?action=session")
[ "$out" = '{"signedIn":false}' ]; check "fresh keeper is signed out" $?

# 2. Protected actions refuse without a session.
code=$(curl -s -o /dev/null -w '%{http_code}' "$K?action=plan")
[ "$code" = "401" ]; check "plan refuses signed-out (401)" $?
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$K?action=xbox" -H 'Content-Type: application/json' -d '{"host":"profile.xboxlive.com","path":"/users/me/profile/settings","method":"GET"}')
[ "$code" = "401" ]; check "xbox proxy refuses signed-out (401)" $?

# 3. Unknown action is a clean 404 JSON, no PHP internals.
out=$(curl -s "$K?action=nope")
echo "$out" | grep -q '"error":"unknown_action"'; check "unknown action -> clean JSON" $?
echo "$out" | grep -qi 'passkeeper.php\|/home/'; [ $? -ne 0 ]; check "no path leakage in errors" $?

# 4. Complete with a forged state is rejected (state is single-use
#    and server-issued).
out=$(curl -s -X POST "$K?action=complete" -H 'Content-Type: application/json' \
  -H "Origin: $ORIGIN" \
  -d '{"redirectUrl":"ms-xal-000000004c20a908://auth?code= forged &state=deadbeef"}')
echo "$out" | grep -q 'state_mismatch\|bad_redirect'; check "forged state rejected" $?

# 5. Complete with a non-ms-xal address is rejected.
out=$(curl -s -X POST "$K?action=complete" -H 'Content-Type: application/json' \
  -H "Origin: $ORIGIN" \
  -d '{"redirectUrl":"https://evil.example/?code=x&state=y"}')
echo "$out" | grep -q 'bad_redirect'; check "foreign redirect rejected" $?

# 5b. The desktop finish shape is accepted for PARSING: a forged
#     state inside a well-formed oauth20_desktop.srf address gets
#     past the shape check and dies at the state check instead.
out=$(curl -s -X POST "$K?action=complete" -H 'Content-Type: application/json' \
  -H "Origin: $ORIGIN" \
  -d '{"redirectUrl":"https://login.live.com/oauth20_desktop.srf?code=x&state=deadbeefdeadbeefdeadbeefdeadbeef"}')
echo "$out" | grep -q 'state_mismatch'; check "desktop finish parses (forged state -> state_mismatch)" $?

# 5c. Desktop-finish LOOKALIKES are rejected as bad redirects:
#     host-suffix trick, userinfo trick, http downgrade, wrong
#     path, and a well-formed address missing its state.
lookalikes_ok=1
for bad in \
  'https://login.live.com.evil.example/oauth20_desktop.srf?code=x&state=y' \
  'https://login.live.com@evil.example/oauth20_desktop.srf?code=x&state=y' \
  'http://login.live.com/oauth20_desktop.srf?code=x&state=y' \
  'https://login.live.com/oauth20_desktop.srf/extra?code=x&state=y' \
  'https://login.live.com/oauth20_desktop.srf?code=x' ; do
  out=$(curl -s -X POST "$K?action=complete" -H 'Content-Type: application/json' \
    -H "Origin: $ORIGIN" -d "{\"redirectUrl\":\"$bad\"}")
  echo "$out" | grep -q 'bad_redirect'
  [ $? -ne 0 ] && lookalikes_ok=0
done
[ "$lookalikes_ok" = "1" ]; check "desktop finish lookalikes rejected" $?

# 6. Proxy host allowlist: a non-xboxlive host is refused even
#    before auth (400 bad_request path is behind session; with no
#    session it must still not proxy — expect 401 here).
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$K?action=gssv" -H 'Content-Type: application/json' \
  -d '{"offering":"xcloud","host":"evil.example","path":"/v5/sessions/cloud/play","method":"POST"}')
[ "$code" != "200" ]; check "gssv proxy does not serve foreign hosts" $?

# 7b. State-changing actions reject GET (review H-1): a GET logout
#     must NOT destroy anything.
code=$(curl -s -o /dev/null -w '%{http_code}' "$K?action=logout")
[ "$code" = "405" ]; check "GET logout rejected (405)" $?
code=$(curl -s -o /dev/null -w '%{http_code}' "$K?action=complete")
[ "$code" = "405" ]; check "GET complete rejected (405)" $?

# 7c. State-changing actions reject a missing Origin (fail closed).
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$K?action=logout")
[ "$code" = "403" ] || [ "$code" = "401" ]; check "POST logout without Origin/session refused" $?

# 8. Proxy host bypass attempt (review C-1): the userinfo trick
#    must never be proxied. Signed-out it refuses at the session
#    gate; the assertion is simply "never 200 with content".
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$K?action=xbox" -H 'Content-Type: application/json' \
  -d '{"host":"xboxlive.com:443@evil.example","path":"/users/me/profile/settings","method":"GET"}')
[ "$code" != "200" ]; check "userinfo host bypass not proxied" $?

# 7. Data files are not web-accessible (if keeper-data sits under
#    the web root despite the README, the .htaccess must deny).
base=$(echo "$K" | sed 's|/api/passkeeper.php||')
code=$(curl -s -o /dev/null -w '%{http_code}' "$base/api/keeper-data/vault.enc")
[ "$code" = "403" ] || [ "$code" = "404" ]; check "vault.enc not web-accessible" $?

# 9. Handoff links: minting is session-gated and POST-only, and
#    adopt rejects forged/malformed tokens with ONE generic body
#    (no oracle distinguishing missing/expired/used/forged) and
#    never sets a session cookie on failure.
code=$(curl -s -o /dev/null -w '%{http_code}' "$K?action=handoff")
[ "$code" = "405" ]; check "GET handoff rejected (405)" $?
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$K?action=handoff" -H "Origin: $ORIGIN")
[ "$code" = "401" ]; check "handoff mint refuses signed-out (401)" $?
forged=$(printf 'a%.0s' $(seq 1 64))
hdr=$(curl -s -i "$K?action=adopt&t=$forged")
body=$(echo "$hdr" | tail -1)
[ "$body" = '{"error":"handoff_rejected"}' ]; check "forged adopt token rejected generically" $?
echo "$hdr" | grep -qi '^Set-Cookie:'; [ $? -ne 0 ]; check "forged adopt sets no session cookie" $?
body_malformed=$(curl -s "$K?action=adopt&t=zzz")
body_missing=$(curl -s "$K?action=adopt")
[ "$body_malformed" = "$body" ] && [ "$body_missing" = "$body" ]
check "malformed/missing adopt token: identical generic body" $?
out=$(curl -s "$K?action=session")
[ "$out" = '{"signedIn":false}' ]; check "still signed out after forged adopt attempts" $?

# 10. Multi-user era: a forged session cookie is signed out (no
#     account is ever implied by a cookie alone), logout without a
#     session destroys nothing (401), and the scrubbed finish
#     address Microsoft leaves behind (?removed=true, code hidden
#     ~3s after the page opens) is a clean bad_redirect.
forged_cookie=$(printf 'b%.0s' $(seq 1 64))
out=$(curl -s "$K?action=session" -H "Cookie: xs_session=$forged_cookie")
[ "$out" = '{"signedIn":false}' ]; check "forged session cookie signed out" $?
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$K?action=logout" -H "Origin: $ORIGIN")
[ "$code" = "401" ]; check "logout refuses signed-out (401)" $?
out=$(curl -s -X POST "$K?action=complete" -H 'Content-Type: application/json' \
  -H "Origin: $ORIGIN" \
  -d '{"redirectUrl":"https://login.live.com/oauth20_desktop.srf?removed=true"}')
echo "$out" | grep -q 'bad_redirect'; check "scrubbed finish address (removed=true) rejected" $?

# 11. Stream diag store is account-private: write and read both
#     refuse signed-out; write is POST-only.
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$K?action=streamdiag" -H 'Content-Type: application/json' -H "Origin: $ORIGIN" -d '{"event":{"stage":"stats"}}')
[ "$code" = "401" ]; check "streamdiag write refuses signed-out (401)" $?
code=$(curl -s -o /dev/null -w '%{http_code}' "$K?action=streamdiagread")
[ "$code" = "401" ]; check "streamdiag read refuses signed-out (401)" $?
code=$(curl -s -o /dev/null -w '%{http_code}' "$K?action=streamdiag")
[ "$code" = "405" ]; check "streamdiag write is POST-only (405)" $?

echo "---"
echo "passed=$pass failed=$fail"
[ "$fail" = "0" ]
