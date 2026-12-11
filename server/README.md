# Pass-Keeper — deployment notes (Hostinger shared hosting)

`passkeeper.php` holds each account's Microsoft refresh token
server-side so the web app never has to. Treat it like the Keychain
item it replaces: it is the most sensitive file in the web version.
It is multi-user: any Microsoft account can sign in on any device,
and every account's material is isolated from every other.

## Layout on the hosting

```
~/keeper-data/            <- PASSKEEPER_DATA_DIR (OUTSIDE public_html)
    vault.key             (0600, global wrap key: pending + handoff records)
    device.enc            (encrypted device signing key, shared — see below)
    users/<sha256(xuid)>/ (one directory per Microsoft account)
        vault.key         (0600, that account's own wrap key)
        vault.enc         (encrypted refresh token + sisu token)
        gs_xcloud.enc     (cached streaming token, account-encrypted)
        gs_xhome.enc      (ditto, home offering)
        lpt.enc           (cached console-transfer token)
        vault.lock        (per-account custody lock)
    pending_*.enc         (in-flight sign-ins, encrypted, 10-min TTL)
    sess_*.json           (browser session records {uid, generation}, no token material)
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

- Sign-in is a once-in-a-few-months step per account per device:
  Microsoft sign-in happens on Microsoft's own pages; the final
  address (`https://login.live.com/oauth20_desktop.srf?code=…&state=…`
  — Microsoft's desktop finish page, the redirect the Sisu request
  now names) is pasted into the app once; the keeper exchanges it
  immediately and renews silently from the refresh token afterwards.
  The account a sign-in belongs to is read from the Sisu token
  Microsoft issues (its xid claim) — a new account creates its own
  vault, a returning account replaces only its own vault and keeps
  its other devices signed in. There is no owner lock: completing
  a sign-in can never touch another account's material. The keeper
  also still accepts the legacy `ms-xal-…://auth?…` finish for a
  sign-in started before the switch. See WEB-BUILD-2026-12-10.md
  for why (this client has no device-code flow, and the desktop
  page is the one redirect a browser can actually land on and copy).
- Copy the finish address QUICKLY: the desktop page's own script
  replaces the address with `?removed=true` 3 seconds after it
  opens (verified against the live page 2026-12-11), scrubbing the
  code from the address bar and history. After that the address is
  useless — start sign-in again and copy straight away. This is
  Microsoft's anti-sharing scrub; there is no keeper-side way
  around it, and the sign-in dialog says so in one line.
- Migration: a pre-multi-user data directory (single `vault.enc`
  at the top level) is migrated in place on the first request —
  vault, streaming caches, browser sessions and outstanding
  handoff links move under the owner's account with the generation
  preserved, so signed-in browsers keep working with no forced
  re-sign-in. It is idempotent and serialised; a legacy vault
  whose account cannot be identified is left untouched (fail
  closed) for manual recovery. `device.enc` and the global
  `vault.key` stay where they are.
- The device signing key is shared by all accounts on purpose: it
  is this server's Xbox device identity, needed before the account
  is known (device token + Sisu authorize) and the proof key the
  Sisu tokens were authorised under. It is not account material
  and one account's logout never deletes it.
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
  mints a normal browser session for THAT browser under the
  account's lock, and 302-redirects to the app root — so signing in once in
  any browser (e.g. a desktop browser, where Microsoft's pages
  behave) is enough to sign the phone's Safari in with one tap,
  no paste-back. Only the token's SHA-256 is stored (as the
  record filename, the session-record pattern); the record is
  encrypted and bound to the minting account and its vault
  generation, so that account's logout kills outstanding links
  (and logout shreds them); a link can only ever sign in as the
  account that minted it.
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
- Logout (Settings → Sign out) destroys ONLY the caller's account:
  its vault, its wrap key, its cached streaming/lpt material, its
  outstanding handoff links and all of its browser sessions.
  Other accounts, the shared device key and other accounts'
  in-flight sign-ins are untouched. After logout the keeper holds
  nothing of that account; signing in again starts a fresh vault
  generation, so pre-logout sessions can never revive.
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
