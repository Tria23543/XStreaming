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
  on Microsoft's own pages; the final address (an `ms-xal-…://auth?…`
  URL) is pasted into the app once; the keeper exchanges it
  immediately and renews silently from the refresh token afterwards.
  See WEB-BUILD-2026-12-10.md for why (Microsoft offers this client
  no browser-completable redirect and no device-code flow).
- Logout (Settings → Sign out) destroys the vault, the device key,
  cached streaming/lpt material and the browser session. After
  logout the keeper holds nothing.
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
