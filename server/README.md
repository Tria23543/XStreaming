# Pass-Keeper — deployment notes (Hostinger shared hosting)

`passkeeper.php` holds the account's Microsoft refresh token
server-side so the web app never has to. Treat it like the Keychain
item it replaces: it is the most sensitive file in the web version.

## Layout on the hosting

```
~/keeper-data/            <- PASSKEEPER_DATA_DIR (OUTSIDE public_html)
    vault.key             (0600, auto-created)
    vault.enc             (encrypted refresh token + sisu token)
    device.enc            (encrypted device signing key)
    sess_*.json           (browser session records, no token material)
    handoff_*.enc         (single-use sign-in handoff records, encrypted, 10-min TTL)
    keeper.log            (codes/statuses only — never token material)
public_html/
    index.html, app.js, app.css, lib/, stream/   (the web/ folder)
    api/
        passkeeper.php
        .htaccess         (from this folder — denies direct access to data files)
```

## Steps

1. In hPanel → File Manager, create a folder **outside** `public_html`,
   e.g. `keeper-data` in the home directory.
2. Upload `passkeeper.php` to `public_html/api/`.
3. Set the environment variable in `public_html/api/.htaccess`
   (adjust the path): `SetEnv PASSKEEPER_DATA_DIR /home/<user>/keeper-data`
   — if `SetEnv` is not honoured on the plan, edit the fallback in
   `data_dir()` or place `keeper-data` inside `api/` (the bundled
   `.htaccess` denies web access to it, but outside-the-root is the
   correct home; do that if at all possible).
4. Upload the contents of `web/` to `public_html/`.
5. Confirm the site loads over HTTPS (Hostinger's free Let's Encrypt
   certificate must be active for the domain — the keeper refuses
   nothing itself, but the session cookie is `Secure`, so sign-in
   only sticks over HTTPS).
6. Requirements: PHP 8.x with `curl` and `openssl` extensions
   (standard on Hostinger shared plans).

## Behaviour notes

- Sign-in is a once-in-a-few-months step: Microsoft sign-in happens
  on Microsoft's own pages; the final address
  (`https://login.live.com/oauth20_desktop.srf?code=…&state=…` —
  Microsoft's desktop finish page, the redirect the Sisu request
  now names) is pasted into the app once; the keeper exchanges it
  immediately and renews silently from the refresh token afterwards.
  The keeper also still accepts the legacy `ms-xal-…://auth?…`
  finish for a sign-in started before the switch. See
  WEB-BUILD-2026-12-10.md for why (this client has no device-code
  flow, and the desktop page is the one redirect a browser can
  actually land on and copy).
- Plan check (`?action=plan`): the emerald entitlements request
  is the app's frozen recipe, field for field — POST
  `emerald.xboxservices.com/xboxcomfd/entitlements/bulk?locale=en-US`,
  an XSTS token minted for `http://mp.microsoft.com/`, body
  `{"ProductIds":[the six plan IDs]}`, and psbox's four-header
  set (Authorization, Content-Type, `x-ms-api-version: 1.0`,
  `ms-cv` — a fresh correlation vector in the app's
  makeCorrelationVector format) and nothing else. An earlier
  keeper build sent no `ms-cv` and an extra `Cache-Control`;
  emerald answered HTTP 400 (`plan emerald_status_400` in the
  live log, 2026-12-10). Do not add headers to this request.
- One-tap sign-in handoff: a browser that is already signed in can
  mint a single-use link (`?action=handoff`, POST, session +
  same-origin required) that is valid for 10 minutes. Opening it
  (`?action=adopt&t=…`, a plain GET link tap) burns the link,
  mints a normal browser session for THAT browser under the vault
  lock, and 302-redirects to the app root — so signing in once in
  any browser (e.g. a desktop browser, where Microsoft's pages
  behave) is enough to sign the phone's Safari in with one tap,
  no paste-back. Only the token's SHA-256 is stored (as the
  record filename, the session-record pattern); the record is
  encrypted and bound to the vault generation, so a logout or a
  fresh sign-in kills outstanding links, and logout shreds them.
  All adopt failures return one generic `handoff_rejected` body —
  missing, expired, used and forged links are indistinguishable.
- Streaming data plane (`gssv` / `streamregions`): the keeper's
  offering vocabulary is `xcloud` / `xhome` — the frontend maps
  its (and the app's) `cloud` / `home` words at the keeper
  boundary (`keeperOffering()` in web/app.js) and the keeper
  rejects anything else as `bad_request`. The `gssv` action
  admits session signalling (`/v5/sessions/…`, both offerings)
  plus the cloud catalog reads the Xcloud tab is built on
  (`/v2/titles` and `/v2/titles/mru`, exact match with an
  optional query string, xcloud only) — the app fetches those
  from the region host with the same streaming token. Both
  actions pass the request's `forceRegionIp` (the frontend sends
  the `force_region_ip` setting, Korea by default) into the
  token mint, which applies it as the `x-forwarded-for` header
  on the GSSV login — the regions call included, since it is
  the call that usually mints first.
- Logout (Settings → Sign out) destroys the vault, the device key,
  cached streaming/lpt material, outstanding handoff links and
  the browser session. After logout the keeper holds nothing.
- The keeper's log (`keeper.log`) contains timestamps, event names
  and HTTP status codes only. If a log line ever appears to contain
  a token, treat it as a bug and report it.
- `http_request()` captures upstream responses through the cURL
  write callback ONLY — never set `CURLOPT_RETURNTRANSFER` on that
  handle. In PHP's curl binding, enabling RETURNTRANSFER and later
  disabling it around a `CURLOPT_WRITEFUNCTION` leaves the callback
  dead: `curl_exec` streams the raw upstream response to the page
  output and every caller sees an empty body, so every upstream
  JSON validation fails (`invalid_upstream_response`). This was
  the root cause of the live sign-in failure on 2026-12-10 (see
  WEB-BUILD-2026-12-10.md); it is invisible to code review and to
  any test that does not execute the PHP, so any future change to
  the capture code must be re-verified by actually running the
  keeper (e.g. the CLI harness + `tests-web/keeper-negative-tests.sh`
  against a locally served copy).
