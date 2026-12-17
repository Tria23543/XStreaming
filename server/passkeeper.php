<?php
/**
 * XStreaming Web — Pass-Keeper
 * ============================
 * Server-side custody for the one long-life credential in the Xbox
 * sign-in chain: the Microsoft refresh token. The browser NEVER
 * receives it (nor any other token — every Microsoft call is made
 * server-side and only results are returned). This mirrors, on web,
 * what iOS Keychain custody does in the app (audit P2-01): the
 * refresh token is the keys to the account; whoever holds it can
 * renew a full session with no password/MFA, so it is encrypted at
 * rest, never logged, and destroyed on logout.
 *
 * The auth chain is ported request-for-request from the app's
 * src/xal/index.ts (v6.3.29), including its validators' spirit
 * (audit P5-05): a Microsoft response missing the fields its consumer
 * needs is an error, never a cached "token".
 *
 * Deployment (Hostinger shared hosting): place this file OUTSIDE the
 * public web root if the plan allows, or in a folder protected by
 * the bundled .htaccess; set PASSKEEPER_DATA_DIR to a directory
 * outside the web root. See server/README.md.
 *
 * Multi-user: every Microsoft account gets its own vault under
 * users/<sha256(xuid)>/ (own wrap key, refresh token, streaming
 * caches, generation, sessions, handoff links). A browser session
 * is bound to exactly one account; every action operates strictly
 * on that account. Any account may sign in on any device: a new
 * account creates its vault, a returning account replaces its own
 * vault and keeps its other devices' sessions. The device signing
 * key stays shared — it is this server's Xbox device identity
 * (needed before the account is known, and the proof key the
 * Sisu tokens were authorised under), not account material.
 * A pre-multi-user (single-owner) data directory is migrated in
 * place on the first request: the legacy vault, caches, sessions
 * and handoff links move under the owner's account with the
 * generation preserved, so existing browser sessions keep working
 * with no forced re-sign-in.
 *
 * Actions (POST JSON unless noted; same-origin only):
 *   ?action=start     -> {authUrl}            begin sign-in
 *   ?action=complete  {redirectUrl}           finish sign-in (paste-back)
 *   ?action=handoff   -> {url}                mint a one-tap sign-in link (session required)
 *   ?action=adopt     (GET link tap)          redeem a handoff link -> 302 to the app
 *   ?action=session   -> {signedIn}           (GET ok)
 *   ?action=plan      -> emerald raw JSON     plan banner data
 *   ?action=xbox      {host,path,method,body?}  allowlisted API proxy
 *   ?action=gssv      {offering,host,path,method,body?} stream signalling proxy
 *   ?action=logout    -> destroys vault + session
 */

declare(strict_types=1);

// Review M-4/H-3 hardening, before anything else runs: PHP warnings
// must never reach the response (they can carry absolute paths), and
// files this process creates start life owner-only.
umask(0077);
ini_set('display_errors', '0');
ini_set('log_errors', '1');
error_reporting(E_ALL);

// ---------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------

const APP_ID       = '000000004c20a908';           // src/xal/index.ts _app
const TITLE_ID     = '328178078';
// The sign-in finish lands on Microsoft's desktop page, whose
// address a browser can actually show and copy — the app scheme
// it replaces ('ms-xal-000000004c20a908://auth') dead-ends every
// browser that is not the app itself. This is the redirect the
// maintained xal implementation (Rust crate `xal`, APP_GAMEPASS:
// Constants::OAUTH20_DESKTOP_REDIRECT_URL, annotated "Originally
// ms-xal-000000004c20a908://auth") uses for this same client, and
// Sisu accepts it for this client/title. The Sisu authenticate
// payload and the MSAL code exchange both read this ONE constant:
// they must name the same redirect or the exchange fails.
const REDIRECT_URI = 'https://login.live.com/oauth20_desktop.srf';
const OAUTH_SCOPE  = 'service::user.auth.xboxlive.com::MBI_SSL';

const PLAN_PRODUCT_IDS = [
    'CFQ7TTC0KHS0', // Game Pass Ultimate
    'CFQ7TTC0P85B', // Game Pass Premium
    'CFQ7TTC0KGQ8', // PC Game Pass
    'CFQ7TTC0K6L8', // Game Pass for Console
    'CFQ7TTC0K5DJ', // Game Pass Essential
    'CFQ7TTC10QFD', // Game Pass Starter
];

const SESSION_COOKIE = 'xs_session';
const SESSION_TTL    = 30 * 24 * 3600; // browser session cookie lifetime
const PENDING_TTL    = 600;            // a sign-in attempt lives 10 minutes
const HANDOFF_TTL    = 600;            // a handoff link lives 10 minutes
const HTTP_TIMEOUT   = 15;             // matches the app's axios timeout

function data_dir(): string
{
    $dir = getenv('PASSKEEPER_DATA_DIR');
    if ($dir === false || $dir === '') {
        $dir = __DIR__ . '/keeper-data';
    }
    if (!is_dir($dir)) {
        mkdir($dir, 0700, true);
    }
    // Review H-3: the vault key sits beside the ciphertext, so the
    // data directory must NEVER be web-accessible. If it resolves
    // inside the document root, fail closed — a misconfigured
    // deployment must be loud, not silently downloadable.
    static $checked = false;
    if (!$checked) {
        $checked = true;
        $real = realpath($dir);
        $docroot = realpath($_SERVER['DOCUMENT_ROOT'] ?? '');
        if ($real !== false && $docroot !== false
            && strpos($real, $docroot) === 0) {
            http_response_code(500);
            header('Content-Type: application/json');
            echo json_encode(['error' => 'keeper_misconfigured']);
            exit;
        }
        ini_set('error_log', $dir . '/php-errors.log');
    }
    return $dir;
}

function key_path(): string    { return data_dir() . '/vault.key'; }
function device_path(): string { return data_dir() . '/device.enc'; }
function log_path(): string    { return data_dir() . '/keeper.log'; }
/** Pre-multi-user single-owner vault location (migration source). */
function legacy_vault_path(): string { return data_dir() . '/vault.enc'; }

/**
 * Account identity: the Xbox user id (xid) from the Sisu
 * authorization token's claims. On disk an account is named by
 * the SHA-256 of its xuid — fixed-shape, traversal-proof, and it
 * keeps account ids out of directory listings.
 */
function uid_for_xuid(string $xuid): string
{
    return hash('sha256', 'xuid:' . $xuid);
}
function valid_uid($uid): bool
{
    return is_string($uid) && preg_match('/^[a-f0-9]{64}$/', $uid) === 1;
}
function user_dir(string $uid): string
{
    // Callers pass uids minted by uid_for_xuid() or validated by
    // valid_uid() (session/handoff records); re-check here so no
    // path in this file can ever be built from an unvalidated id.
    if (!valid_uid($uid)) {
        fail('not_signed_in', 401, 'session');
    }
    $dir = data_dir() . '/users/' . $uid;
    if (!is_dir($dir)) {
        mkdir($dir, 0700, true);
    }
    return $dir;
}
function user_vault_path(string $uid): string { return user_dir($uid) . '/vault.enc'; }
function user_key_path(string $uid): string   { return user_dir($uid) . '/vault.key'; }
function user_cache_path(string $uid, string $name): string
{
    return user_dir($uid) . '/' . $name;
}

// ---------------------------------------------------------------------
// Logging — codes and statuses ONLY. Token material, request bodies
// of token endpoints, OAuth codes and user data are never logged.
// (The app layer's rule, audit P2-01 / scrub.ts, applied server-side.)
// ---------------------------------------------------------------------

function klog(string $event, string $detail = ''): void
{
    $line = gmdate('c') . ' ' . $event . ($detail !== '' ? ' ' . $detail : '') . "\n";
    @file_put_contents(log_path(), $line, FILE_APPEND | LOCK_EX);
}

// ---------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------

function b64url_encode(string $bin): string
{
    return rtrim(strtr(base64_encode($bin), '+/', '-_'), '=');
}

function b64url_decode(string $txt): string
{
    $pad = strlen($txt) % 4;
    if ($pad > 0) {
        $txt .= str_repeat('=', 4 - $pad);
    }
    $out = base64_decode(strtr($txt, '-_', '+/'), true);
    return $out === false ? '' : $out;
}

function json_out($data, int $status = 200): void
{
    http_response_code($status);
    header('Content-Type: application/json');
    header('Cache-Control: no-store');
    echo json_encode($data);
    exit;
}

function fail(string $code, int $status = 400, string $event = ''): void
{
    if ($event !== '') {
        klog('error', $event . ' ' . $code);
    }
    // Any codes-only diagnostics collected before this failure
    // ride along: the live 2026-12-17 plan failure died inside
    // chain refresh (device_token/sisu_authorize) and several
    // exit paths dropped the diag entirely, leaving the browser
    // a bare error code with no stage/status to diagnose from.
    json_out(keeper_error_body($code), $status);
}

// Codes-only diagnostics for authenticated error responses: HTTP
// statuses, cache hit/miss, recovery flags. NEVER token material,
// headers, bodies or account ids — the same rule as klog(), but
// readable by the signed-in browser so a live failure (plan
// banner stuck on "Couldn't check", 2026-12-17) can be diagnosed
// from the response instead of the server log nobody can read.
function keeper_diag_note(string $key, $value): void
{
    $GLOBALS['keeper_diag'][$key] = $value;
}
function keeper_diag(): array
{
    return $GLOBALS['keeper_diag'] ?? [];
}
function fail_with_diag(string $code, int $status, string $event, array $extra = []): void
{
    klog('error', $event . ' ' . $code);
    json_out(keeper_error_body($code, $extra), $status);
}
/** Error response body: code + caller extras (e.g. plan attempts)
 * + diag whenever any was collected. Pure, so tests can prove
 * attempts/diag actually surface in every failure shape. */
function keeper_error_body(string $code, array $extra = []): array
{
    $body = array_merge(['error' => $code], $extra);
    if (keeper_diag() !== []) {
        $body['diag'] = keeper_diag();
    }
    return $body;
}

/**
 * A sanitised upstream error CODE (never a message/body): the
 * short machine-readable field Microsoft token/emerald errors
 * carry (error, XErr, code...). Anything that does not look like
 * a bare code is withheld whole — error text is untrusted and
 * can embed request URIs (app scrub.ts rule).
 */
function upstream_error_code($data): ?string
{
    if (!is_array($data)) {
        return null;
    }
    foreach (['error', 'XErr', 'errorCode', 'ErrorCode', 'code', 'Code'] as $field) {
        $v = $data[$field] ?? null;
        if (is_int($v)) {
            return (string) $v;
        }
        if (is_string($v) && preg_match('/^[A-Za-z0-9_.\-]{1,80}$/', $v) === 1) {
            return $v;
        }
    }
    return null;
}
/** Top-level field NAMES of an upstream object (app plan
 * diagnostics record keys the same way); values never read. */
function upstream_shape_keys($data): array
{
    if (!is_array($data)) {
        return [];
    }
    $keys = [];
    foreach (array_keys($data) as $k) {
        if (is_string($k) && preg_match('/^[A-Za-z0-9_.\-]{1,64}$/', $k) === 1) {
            $keys[] = $k;
        }
        if (count($keys) >= 8) {
            break;
        }
    }
    return $keys;
}

/**
 * Signing-clock correction. Xbox proof-of-possession signatures
 * carry a timestamp the auth endpoints validate; the app signs
 * with the phone's NTP clock, the keeper with shared-hosting
 * time. If that clock is skewed, every signed call (device,
 * Sisu, XSTS mint) fails while cached-token catalogue reads
 * keep painting — exactly the live split. The Date header of a
 * TLS response from Microsoft is a trustworthy clock sample:
 * learn a bounded offset from it and sign with corrected time
 * on the retry. Small skews (<30s, inside any validation
 * window) are ignored so a healthy host never churns.
 */
function clock_offset_from_date(?string $dateHeader, int $now): int
{
    if ($dateHeader === null || $dateHeader === '') {
        return 0;
    }
    $server = strtotime($dateHeader);
    if ($server === false) {
        return 0;
    }
    $offset = $server - $now;
    if (abs($offset) < 30 || abs($offset) > 86400) {
        return 0;
    }
    return $offset;
}
function note_upstream_clock(array $respHeaders): void
{
    $offset = clock_offset_from_date($respHeaders['date'] ?? null, time());
    if ($offset !== 0) {
        $GLOBALS['keeper_clock_offset'] = $offset;
        keeper_diag_note('clockSkewSec', $offset);
        klog('http', 'clock_skew_sec_' . $offset);
    }
}
function signing_time(): int
{
    return time() + (int) ($GLOBALS['keeper_clock_offset'] ?? 0);
}

// ---------------------------------------------------------------------
// Encryption at rest (AES-256-GCM; key file 0600, outside web root
// when PASSKEEPER_DATA_DIR points there). The vault and the device
// key share the same wrapping key but live in separate files.
// ---------------------------------------------------------------------

function wrap_key(): string
{
    return wrap_key_file(key_path());
}

/** Per-account wrap key: logout shreds it with the account. */
function user_wrap_key(string $uid): string
{
    return wrap_key_file(user_key_path($uid));
}

function wrap_key_file(string $path): string
{
    // Review L-2: creation is serialised with an exclusive lock and
    // the file is re-read inside it, so two concurrent first-ever
    // requests cannot generate different keys and orphan each
    // other's ciphertext.
    $fh = fopen($path, 'c+');
    if ($fh === false) {
        fail('crypto_failed', 500, 'wrapkey');
    }
    flock($fh, LOCK_EX);
    $raw = stream_get_contents($fh);
    $key = $raw === false || $raw === '' ? '' : b64url_decode(trim($raw));
    if (strlen($key) !== 32) {
        $key = random_bytes(32);
        ftruncate($fh, 0);
        rewind($fh);
        fwrite($fh, b64url_encode($key));
        fflush($fh);
        chmod($path, 0600);
    }
    flock($fh, LOCK_UN);
    fclose($fh);
    return $key;
}

function encrypt_to_file(string $path, string $plaintext, ?string $key = null): void
{
    $key = $key ?? wrap_key();
    $iv  = random_bytes(12);
    $tag = '';
    $cipher = openssl_encrypt($plaintext, 'aes-256-gcm', $key, OPENSSL_RAW_DATA, $iv, $tag);
    if ($cipher === false) {
        fail('crypto_failed', 500, 'encrypt');
    }
    $blob = json_encode([
        'iv'   => b64url_encode($iv),
        'tag'  => b64url_encode($tag),
        'data' => b64url_encode($cipher),
    ]);
    // Delta re-review: atomic replace — write the blob to a temp
    // file in the SAME directory, chmod it, then rename() it over
    // the target, so a concurrent reader (or a crash mid-write)
    // never sees a torn ciphertext.
    $tmp = $path . '.tmp.' . bin2hex(random_bytes(6));
    file_put_contents($tmp, $blob, LOCK_EX);
    chmod($tmp, 0600);
    if (!rename($tmp, $path)) {
        @unlink($tmp);
        fail('crypto_failed', 500, 'encrypt');
    }
}

function decrypt_from_file(string $path, ?string $key = null): ?string
{
    if (!is_file($path)) {
        return null;
    }
    $raw = file_get_contents($path);
    if ($raw === false) {
        return null;
    }
    $blob = json_decode($raw, true);
    if (!is_array($blob) || !isset($blob['iv'], $blob['tag'], $blob['data'])) {
        return null;
    }
    $plain = openssl_decrypt(
        b64url_decode($blob['data']),
        'aes-256-gcm',
        $key ?? wrap_key(),
        OPENSSL_RAW_DATA,
        b64url_decode($blob['iv']),
        b64url_decode($blob['tag'])
    );
    return $plain === false ? null : $plain;
}

function load_json_file(string $path, ?string $key = null): ?array
{
    $plain = decrypt_from_file($path, $key);
    if ($plain === null) {
        return null;
    }
    $data = json_decode($plain, true);
    return is_array($data) ? $data : null;
}

function save_json_file(string $path, array $data, ?string $key = null): void
{
    encrypt_to_file($path, json_encode($data), $key);
}

// ---------------------------------------------------------------------
// Device key (EC P-256) + Xbox proof-of-possession signing.
// In the app this lives in the native XalManager module; on web the
// keeper is the only place it can live. The key is generated once,
// stored encrypted. It is shared by every account on this keeper
// (see the header: device identity, not account material), so one
// account's logout never deletes it.
// ---------------------------------------------------------------------

function device_jwk(string $x, string $y): array
{
    return [
        'use' => 'sig',
        'alg' => 'ES256',
        'kty' => 'EC',
        'crv' => 'P-256',
        'x'   => b64url_encode(str_pad($x, 32, "\x00", STR_PAD_LEFT)),
        'y'   => b64url_encode(str_pad($y, 32, "\x00", STR_PAD_LEFT)),
    ];
}

/**
 * Is a stored device record internally consistent — does the
 * ProofKey (jwk x/y) actually belong to the private scalar the
 * signer uses (d)? A record whose halves disagree (torn write,
 * hand-moved data dir, wrap-key change orphaning one file)
 * makes EVERY signed call fail proof-of-possession forever
 * while cached tokens keep the catalogue painting, and nothing
 * in the old code ever noticed: it trusted any record with the
 * four fields present. Returns the repaired record, or null
 * when the private material itself is unusable.
 */
function device_record_repair(array $stored): ?array
{
    // Preferred source of truth: the PEM. Derive x/y/d from it.
    $pem = $stored['pem'] ?? null;
    if (is_string($pem) && $pem !== '') {
        $res = openssl_pkey_get_private($pem);
        if ($res !== false) {
            $details = openssl_pkey_get_details($res);
            if (isset($details['ec']['x'], $details['ec']['y'], $details['ec']['d'])) {
                return [
                    'pem' => $pem,
                    'd'   => b64url_encode(str_pad($details['ec']['d'], 32, "\x00", STR_PAD_LEFT)),
                    'jwk' => device_jwk($details['ec']['x'], $details['ec']['y']),
                ];
            }
        }
    }
    // Fallback: the scalar d alone determines the public point.
    $d = isset($stored['d']) && is_string($stored['d'])
        ? b64url_decode($stored['d']) : '';
    if (strlen($d) === 32) {
        $point = ec_mul(bi_bin($d), [bi_hex(P256_GX), bi_hex(P256_GY)]);
        if ($point !== null) {
            return [
                'pem' => is_string($pem) ? $pem : '',
                'd'   => b64url_encode($d),
                'jwk' => device_jwk(bi_to_32bytes($point[0]), bi_to_32bytes($point[1])),
            ];
        }
    }
    return null;
}

function device_key(): array
{
    $stored = load_json_file(device_path());
    if ($stored !== null && isset($stored['jwk']['x'], $stored['jwk']['y'], $stored['pem'], $stored['d'])) {
        $repaired = device_record_repair($stored);
        if ($repaired !== null) {
            if ($repaired['jwk'] !== $stored['jwk'] || $repaired['d'] !== $stored['d']) {
                keeper_diag_note('deviceKeyRepaired', true);
                klog('auth', 'device_key_repaired');
                save_json_file(device_path(), $repaired);
            }
            return $repaired;
        }
        // Private material unusable: fall through and mint a new
        // device identity. Chain refresh re-authorises Sisu
        // under the new proof key, so this self-heals without a
        // re-sign-in (the refresh token is untouched).
        keeper_diag_note('deviceKeyRegenerated', true);
        klog('auth', 'device_key_regenerated');
    }
    $res = openssl_pkey_new([
        'private_key_type' => OPENSSL_KEYTYPE_EC,
        'curve_name'       => 'prime256v1',
    ]);
    if ($res === false) {
        fail('crypto_failed', 500, 'devicekey');
    }
    $pem = '';
    openssl_pkey_export($res, $pem);
    $details = openssl_pkey_get_details($res);
    $record = [
        'pem' => $pem,
        // Private scalar, for the digest-signing path (C-4 fix).
        'd'   => b64url_encode(str_pad($details['ec']['d'], 32, "\x00", STR_PAD_LEFT)),
        'jwk' => device_jwk($details['ec']['x'], $details['ec']['y']),
    ];
    save_json_file(device_path(), $record);
    return $record;
}

// ---------------------------------------------------------------------
// P-256 arithmetic for ECDSA over a digest.
//
// Review C-4: the native signer (XalManager.m) uses
// kSecKeyAlgorithmECDSASignatureDigestX962SHA256 — it signs the
// SHA-256 DIGEST directly, without hashing again. PHP's
// openssl_sign() always hashes its input, so it cannot reproduce
// that. The keeper therefore does the ECDSA step itself: plain
// affine P-256 point arithmetic via GMP when available, bcmath
// otherwise (slower, still seconds at worst for a sign-in flow).
// ---------------------------------------------------------------------

const P256_P  = 'FFFFFFFF00000001000000000000000000000000FFFFFFFFFFFFFFFFFFFFFFFF';
const P256_B  = '5AC635D8AA3A93E7B3EBBD55769886BC651D06B0CC53B0F63BCE3C3E27D2604B';
const P256_GX = '6B17D1F2E12C4247F8BCE6E563A440F277037D812DEB33A0F4A13945D898C296';
const P256_GY = '4FE342E2FE1A7F9B8EE7EB4A7C0F9E162BCE33576B315ECECBB6406837BF51F5';
const P256_N  = 'FFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551';

function bi_gmp(): bool
{
    static $has = null;
    if ($has === null) {
        $has = extension_loaded('gmp');
    }
    return $has;
}
/** Bignum from hex string. Representation: GMP object or decimal string. */
function bi_hex(string $hex)
{
    if (bi_gmp()) {
        return gmp_init($hex, 16);
    }
    // bcmath path: convert hex to decimal digit by digit.
    $dec = '0';
    foreach (str_split($hex) as $c) {
        $dec = bcadd(bcmul($dec, '16'), (string) hexdec($c));
    }
    return $dec;
}
function bi_bin(string $bin)
{
    return bi_hex(bin2hex($bin));
}
function bi_str($a): string
{
    return bi_gmp() ? gmp_strval($a) : (string) $a;
}
function bi_add($a, $b) { return bi_gmp() ? gmp_add($a, $b) : bcadd((string) $a, (string) $b); }
function bi_sub($a, $b) { return bi_gmp() ? gmp_sub($a, $b) : bcsub((string) $a, (string) $b); }
function bi_mul($a, $b) { return bi_gmp() ? gmp_mul($a, $b) : bcmul((string) $a, (string) $b); }
function bi_cmp($a, $b): int { return bi_gmp() ? gmp_cmp($a, $b) : bccomp((string) $a, (string) $b); }
function bi_mod($a, $m)
{
    if (bi_gmp()) {
        $r = gmp_mod($a, $m);
        return $r;
    }
    $r = bcmod((string) $a, (string) $m);
    if ($r[0] === '-') {
        $r = bcadd($r, (string) $m);
    }
    return $r;
}
function bi_modinv($a, $m)
{
    if (bi_gmp()) {
        return gmp_invert($a, $m);
    }
    // Extended Eucldiean algorithm over bcmath decimal strings.
    $a = bcmod((string) $a, (string) $m);
    if ($a[0] === '-') {
        $a = bcadd($a, (string) $m);
    }
    [$old_r, $r] = [$a, (string) $m];
    [$old_s, $s] = ['1', '0'];
    while (bccomp($r, '0') !== 0) {
        $q = bcdiv($old_r, $r, 0);
        [$old_r, $r] = [$r, bcsub($old_r, bcmul($q, $r))];
        [$old_s, $s] = [$s, bcsub($old_s, bcmul($q, $s))];
    }
    if (bccomp($old_r, '1') !== 0) {
        fail('crypto_failed', 500, 'invmod');
    }
    $inv = bcmod($old_s, (string) $m);
    if ($inv[0] === '-') {
        $inv = bcadd($inv, (string) $m);
    }
    return $inv;
}
/** Field helpers modulo the curve prime. */
function fp_add($a, $b) { return bi_mod(bi_add($a, $b), bi_hex(P256_P)); }
function fp_sub($a, $b) { return bi_mod(bi_sub($a, $b), bi_hex(P256_P)); }
function fp_mul($a, $b) { return bi_mod(bi_mul($a, $b), bi_hex(P256_P)); }
function fp_inv($a) { return bi_modinv($a, bi_hex(P256_P)); }

/** Affine point add; null is the point at infinity. */
function ec_add(?array $p1, ?array $p2): ?array
{
    if ($p1 === null) {
        return $p2;
    }
    if ($p2 === null) {
        return $p1;
    }
    [$x1, $y1] = $p1;
    [$x2, $y2] = $p2;
    if (bi_cmp($x1, $x2) === 0) {
        if (bi_cmp(fp_add($y1, $y2), bi_hex('0')) === 0) {
            return null; // P + (-P)
        }
        // Double: slope = (3x^2 + a) / 2y, a = p - 3.
        $num = fp_add(fp_mul(bi_hex('3'), fp_mul($x1, $x1)), bi_sub(bi_hex(P256_P), bi_hex('3')));
        $slope = fp_mul($num, fp_inv(fp_mul(bi_hex('2'), $y1)));
    } else {
        $slope = fp_mul(fp_sub($y2, $y1), fp_inv(fp_sub($x2, $x1)));
    }
    $x3 = fp_sub(fp_sub(fp_mul($slope, $slope), $x1), $x2);
    $y3 = fp_sub(fp_mul($slope, fp_sub($x1, $x3)), $y1);
    return [$x3, $y3];
}
function ec_mul($k, array $point): ?array
{
    $result = null;
    $addend = $point;
    $bits = bi_gmp() ? gmp_strval($k, 2) : dec_to_bin((string) $k);
    for ($i = strlen($bits) - 1; $i >= 0; $i--) {
        if ($bits[$i] === '1') {
            $result = ec_add($result, $addend);
        }
        if ($i > 0) {
            $addend = ec_add($addend, $addend);
        }
    }
    return $result;
}
function dec_to_bin(string $dec): string
{
    $bin = '';
    while (bccomp($dec, '0') > 0) {
        $bin = (bcmod($dec, '2') === '1' ? '1' : '0') . $bin;
        $dec = bcdiv($dec, '2', 0);
    }
    return $bin === '' ? '0' : $bin;
}
function bi_to_32bytes($a): string
{
    $hex = bi_gmp() ? gmp_strval($a, 16) : dec_to_hex((string) $a);
    if (strlen($hex) > 64) {
        fail('crypto_failed', 500, 'siglen');
    }
    return hex2bin(str_pad($hex, 64, '0', STR_PAD_LEFT));
}
function dec_to_hex(string $dec): string
{
    $hex = '';
    while (bccomp($dec, '0') > 0) {
        $hex = dechex((int) bcmod($dec, '16')) . $hex;
        $dec = bcdiv($dec, '16', 0);
    }
    return $hex === '' ? '0' : $hex;
}

/** ECDSA-sign a 32-byte digest with private scalar $dBin; returns raw r||s. */
function ec_sign_digest(string $digest, string $dBin): string
{
    $n = bi_hex(P256_N);
    $d = bi_bin($dBin);
    $z = bi_bin($digest);
    $g = [bi_hex(P256_GX), bi_hex(P256_GY)];
    for ($attempt = 0; $attempt < 5; $attempt++) {
        $kBytes = random_bytes(32);
        $k = bi_mod(bi_bin($kBytes), bi_sub($n, bi_hex('1')));
        $k = bi_add($k, bi_hex('1'));
        $point = ec_mul($k, $g);
        if ($point === null) {
            continue;
        }
        $r = bi_mod($point[0], $n);
        if (bi_cmp($r, bi_hex('0')) === 0) {
            continue;
        }
        // s = k^-1 (z + r*d) mod n
        $s = bi_mod(
            bi_mul(bi_modinv($k, $n), bi_add($z, bi_mod(bi_mul($r, $d), $n))),
            $n
        );
        if (bi_cmp($s, bi_hex('0')) === 0) {
            continue;
        }
        return bi_to_32bytes($r) . bi_to_32bytes($s);
    }
    fail('crypto_failed', 500, 'sign');
}

/**
 * The Xbox proof-of-possession Signature header, byte-exact against
 * the device-proven native signer (ios/XStreaming/xstreaming/
 * XalManager.m sign:):
 *   signed bytes = {0,0,0,1,0} || filetime(BE) || 0x00 ||
 *                  "POST" 0x00 || path (NO query) 0x00 ||
 *                  authorization 0x00 || body 0x00
 *   digest = SHA-256(signed bytes); signature = ECDSA over the
 *   digest itself (X962 digest algorithm — no second hash).
 *   header = base64( {0,0,0,1} || filetime(BE) || raw r||s )
 */
function xbox_sign(string $url, string $authorization, string $body): string
{
    $key = device_key();
    $parts = parse_url($url);
    $path = $parts['path'] ?? '/';

    $filetime = (signing_time() + 11644473600) * 10000000;
    $ts = pack('NN', intdiv($filetime, 4294967296), $filetime % 4294967296);

    $toSign = "\x00\x00\x00\x01\x00" . $ts . "\x00"
        . 'POST' . "\x00"
        . $path . "\x00"
        . $authorization . "\x00"
        . $body . "\x00";

    $digest = hash('sha256', $toSign, true);
    $rawSig = ec_sign_digest($digest, b64url_decode($key['d']));
    return base64_encode("\x00\x00\x00\x01" . $ts . $rawSig);
}

function uuid4(): string
{
    $b = random_bytes(16);
    $b[6] = chr((ord($b[6]) & 0x0f) | 0x40);
    $b[8] = chr((ord($b[8]) & 0x3f) | 0x80);
    return vsprintf('%s%s-%s-%s-%s-%s%s%s', str_split(bin2hex($b), 4));
}

// ---------------------------------------------------------------------
// HTTP client (cURL). Returns [status, headers(lowercased), body].
// Bodies of token-endpoint responses are returned to callers but
// NEVER logged here.
// ---------------------------------------------------------------------

function http_request(string $method, string $url, array $headers, ?string $body, bool $soft = false): array
{
    // $soft: transport/oversized failures return status 0 instead
    // of exiting, for callers with a recovery/diagnostic path
    // (XSTS mint, emerald attempts). Other callers keep the
    // fail-closed exit.
    $ch = curl_init($url);
    $hdrs = [];
    foreach ($headers as $k => $v) {
        // Review L-4: header values are never allowed to smuggle a
        // second header (names are allowlisted at the call sites).
        if (preg_match('/[\r\n]/', (string) $v)) {
            fail('bad_header', 400, 'http');
        }
        $hdrs[] = $k . ': ' . $v;
    }
    // Capture is via the write callback ONLY. Do NOT set
    // CURLOPT_RETURNTRANSFER anywhere on this handle: in PHP's curl
    // binding, enabling RETURNTRANSFER and later disabling it around
    // a CURLOPT_WRITEFUNCTION leaves the callback dead — curl_exec
    // then streams the raw upstream response (headers + body) to
    // the page output and the callback never runs, so every caller
    // saw an empty body and every upstream JSON validation failed
    // (the live 2026-12-10 sign-in failure: validate_DeviceToken
    // invalid_upstream_response on a healthy HTTP 200). Verified
    // against PHP 8.3: write-callback-only captures correctly,
    // including through a CONNECT proxy, and CURLINFO_HEADER_SIZE
    // accounts for every header block received.
    curl_setopt_array($ch, [
        CURLOPT_CUSTOMREQUEST  => $method,
        CURLOPT_HTTPHEADER     => $hdrs,
        CURLOPT_TIMEOUT        => HTTP_TIMEOUT,
        CURLOPT_HEADER         => true,
    ]);
    // Review L-5: cap the buffered response at 10 MB, like the
    // app's HTTP layer (audit §3.1) — an oversized body aborts the
    // transfer instead of exhausting the shared PHP worker. The
    // write callback accumulates.
    $received = 0;
    $raw = '';
    curl_setopt($ch, CURLOPT_WRITEFUNCTION,
        function ($ch, string $chunk) use (&$received, &$raw): int {
            $received += strlen($chunk);
            if ($received > 10 * 1024 * 1024) {
                return 0; // aborts the transfer
            }
            $raw .= $chunk;
            return strlen($chunk);
        });
    if ($body !== null) {
        curl_setopt($ch, CURLOPT_POSTFIELDS, $body);
    }
    $ok = curl_exec($ch);
    if ($received > 10 * 1024 * 1024) {
        // Oversized upstream body: never echo a truncated body with
        // the upstream 200 (the app's HTTP layer rejects it) — a
        // truncated catalogue chunk read as empty and silently
        // shrank sections (owner live 2026-12-17).
        curl_close($ch);
        klog('http', 'oversized_body');
        if ($soft) {
            return [0, [], ''];
        }
        fail('upstream_unreachable', 502, 'http');
    }
    if ($ok === false) {
        $errno = curl_errno($ch);
        curl_close($ch);
        klog('http', 'transport_error errno=' . $errno);
        if ($soft) {
            return [0, [], ''];
        }
        fail('upstream_unreachable', 502, 'http');
    }
    $status = curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
    $hsize  = curl_getinfo($ch, CURLINFO_HEADER_SIZE);
    curl_close($ch);
    $head = substr($raw, 0, $hsize);
    $respBody = substr($raw, $hsize);
    $respHeaders = [];
    foreach (explode("\r\n", $head) as $line) {
        $pos = strpos($line, ':');
        if ($pos !== false) {
            $respHeaders[strtolower(trim(substr($line, 0, $pos)))] = trim(substr($line, $pos + 1));
        }
    }
    if ($status === 429) {
        klog('http', 'rate_limited');
    }
    note_upstream_clock($respHeaders);
    return [$status, $respHeaders, $respBody];
}

function http_json(string $method, string $url, array $headers, ?string $body, bool $soft = false): array
{
    [$status, $headers, $raw] = http_request($method, $url, $headers, $body, $soft);
    $data = json_decode($raw, true);
    return [$status, $headers, is_array($data) ? $data : null, $raw];
}

// ---------------------------------------------------------------------
// Validators (audit P5-05 discipline): a response missing the field
// its consumer needs is an error, never a token.
// ---------------------------------------------------------------------

function need($cond, string $what): void
{
    if (!$cond) {
        // Attach any codes-only diagnostics collected so far
        // (mint/chain stage, statuses) — a bare 502 gave the
        // signed-in browser nothing to diagnose live with.
        if (keeper_diag() !== []) {
            fail_with_diag('invalid_upstream_response', 502, 'validate_' . $what);
        }
        fail('invalid_upstream_response', 502, 'validate_' . $what);
    }
}

function is_jwt_part($v): bool
{
    return is_array($v)
        && isset($v['Token']) && is_string($v['Token']) && $v['Token'] !== ''
        && isset($v['NotAfter']) && is_string($v['NotAfter'])
        && strtotime($v['NotAfter']) !== false;
}

// ---------------------------------------------------------------------
// The XAL chain, ported from src/xal/index.ts
// ---------------------------------------------------------------------

/**
 * JSON encoding byte-identical to the app's JSON.stringify:
 * PHP's default json_encode escapes '/' as '\/', so the keeper
 * was sending "http:\/\/auth.xboxlive.com" where the app sends
 * "http://auth.xboxlive.com". JSON-equivalent and the signature
 * is self-consistent, but byte-compare against src/xal/index.ts
 * (2026-12-17 chain failure) removes the divergence class
 * entirely: signed XAL bodies now match the app byte for byte.
 */
function xal_json(array $payload): string
{
    return json_encode($payload, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
}

/** Device-token payload, field order exactly as the app's
 * getDeviceToken (src/xal/index.ts). */
function device_token_payload(array $jwk, string $id, string $serial): array
{
    return [
        'Properties' => [
            'AuthMethod'   => 'ProofOfPossession',
            'Id'           => '{' . $id . '}',
            'DeviceType'   => 'Android',
            'SerialNumber' => '{' . $serial . '}',
            'Version'      => '15.0',
            'ProofKey'     => $jwk,
        ],
        'RelyingParty' => 'http://auth.xboxlive.com',
        'TokenType'    => 'JWT',
    ];
}

/** One device-token attempt. [token|null, status, errorCode|null],
 * never exits. */
function ms_device_token_try(): array
{
    $key = device_key();
    $body = xal_json(device_token_payload($key['jwk'], uuid4(), uuid4()));
    $url = 'https://device.auth.xboxlive.com/device/authenticate';
    [$status, , $data] = http_json('POST', $url, [
        'x-xbl-contract-version' => '1',
        'Cache-Control'          => 'no-store, must-revalidate, no-cache',
        'Signature'              => xbox_sign($url, '', $body),
        'Content-Type'           => 'application/json',
    ], $body, true);
    keeper_diag_note('deviceStatus', $status);
    if ($status !== 200 || !is_jwt_part($data)) {
        $err = upstream_error_code($data);
        if ($err !== null) {
            keeper_diag_note('deviceError', $err);
        }
        klog('auth', 'device_token_failed_status_' . $status);
        return [null, $status, $err];
    }
    return [$data, $status, null];
}

/**
 * Device-token retry discipline, app parity
 * (getDeviceTokenHack): a 400 is retried up to twice — the
 * endpoint answers transient 400s the app has absorbed for
 * years, while the keeper died on the first one, taking the
 * whole chain refresh (and the plan banner) with it. Each
 * retry re-signs (fresh Id/Serial/signature, and a corrected
 * signing clock if the failed response's Date header just
 * taught us the host clock is skewed). Other statuses stop.
 * Pure orchestration; $try returns [token|null, status, err].
 */
function device_token_with_retry(callable $try, ?callable $sleep = null): array
{
    $sleep = $sleep ?? function (): void { usleep(300000); };
    $attempts = 0;
    while (true) {
        $attempts++;
        [$token, $status, $err] = $try();
        keeper_diag_note('deviceAttempts', $attempts);
        // 400: app retry discipline. 401/403 once, only when the
        // failed response just taught us the host clock is skewed
        // (note_upstream_clock) — the retry re-signs corrected.
        $clockRetry = ($status === 401 || $status === 403)
            && $attempts === 1
            && !empty($GLOBALS['keeper_clock_offset']);
        if ($token !== null || ($status !== 400 && !$clockRetry) || $attempts >= 3) {
            return [$token, $status, $err, $attempts];
        }
        $sleep();
    }
}

function ms_device_token(): array
{
    [$token, $status] = device_token_with_retry(
        function (): array { return ms_device_token_try(); });
    if ($token === null) {
        fail_with_diag('session_refresh_failed', 502, 'validate_DeviceToken');
    }
    return $token;
}

function ms_sisu_authenticate(array $deviceToken, string $codeChallenge, string $state): array
{
    $payload = [
        'AppId'       => APP_ID,
        'TitleId'     => TITLE_ID,
        'RedirectUri' => REDIRECT_URI,
        'DeviceToken' => $deviceToken['Token'],
        'Sandbox'     => 'RETAIL',
        'TokenType'   => 'code',
        'Offers'      => ['service::user.auth.xboxlive.com::MBI_SSL'],
        'Query'       => [
            'display'             => 'android_phone',
            'code_challenge'      => $codeChallenge,
            'code_challenge_method' => 'S256',
            'state'               => $state,
        ],
    ];
    $body = xal_json($payload);
    $url = 'https://sisu.xboxlive.com/authenticate';
    [$status, $headers, $data] = http_json('POST', $url, [
        'x-xbl-contract-version' => '1',
        'Cache-Control'          => 'no-store, must-revalidate, no-cache',
        'Signature'              => xbox_sign($url, '', $body),
        'Content-Type'           => 'application/json',
    ], $body, true);
    keeper_diag_note('sisuAuthStatus', $status);
    $err = upstream_error_code($data);
    if ($err !== null) {
        keeper_diag_note('sisuAuthError', $err);
    }
    // A-11 (fixed in the app in v6.3.29): MsaOauthRedirect is the one
    // field this step's consumer needs.
    need($status === 200 && is_array($data)
        && isset($data['MsaOauthRedirect']) && is_string($data['MsaOauthRedirect'])
        && $data['MsaOauthRedirect'] !== '', 'SisuAuthentication');
    $data['_sessionId'] = $headers['x-sessionid'] ?? null;
    return $data;
}

function ms_exchange_code(string $code, string $verifier): array
{
    $body = http_build_query([
        'client_id'    => APP_ID,
        'code'         => $code,
        'code_verifier' => $verifier,
        'grant_type'   => 'authorization_code',
        'redirect_uri' => REDIRECT_URI,
        'scope'        => OAUTH_SCOPE,
    ]);
    [$status, , $data] = http_json('POST', 'https://login.live.com/oauth20_token.srf', [
        'Content-Type'  => 'application/x-www-form-urlencoded',
        'Cache-Control' => 'no-store, must-revalidate, no-cache',
    ], $body, true);
    keeper_diag_note('exchangeStatus', $status);
    $err = upstream_error_code($data);
    if ($err !== null) {
        keeper_diag_note('exchangeError', $err);
    }
    need($status === 200 && is_array($data)
        && !empty($data['access_token']) && !empty($data['refresh_token']), 'UserToken');
    return $data;
}

/**
 * Is this refresh-token failure the credential itself being
 * dead (only a fresh interactive sign-in can fix it), as
 * opposed to a transient/shape failure? Microsoft answers a
 * revoked/expired refresh token with invalid_grant; a bare
 * 401 is the same statement. Everything else — 429, 5xx,
 * transport, a 200 missing fields — must NOT tell the owner
 * to re-sign-in, because the live 2026-12-17 failure was the
 * opposite: refresh succeeded, device/Sisu steps failed.
 */
function refresh_reauth_required(int $status, ?string $errorCode): bool
{
    return $errorCode === 'invalid_grant' || $status === 401;
}

/** One refresh-token exchange. [data|null, status, errorCode|null],
 * never exits. */
function ms_refresh_user_token_try(string $refreshToken): array
{
    $body = http_build_query([
        'client_id'    => APP_ID,
        'grant_type'   => 'refresh_token',
        'refresh_token' => $refreshToken,
        'scope'        => OAUTH_SCOPE,
    ]);
    [$status, , $data] = http_json('POST', 'https://login.live.com/oauth20_token.srf', [
        'Content-Type'  => 'application/x-www-form-urlencoded',
        'Cache-Control' => 'no-store, must-revalidate, no-cache',
    ], $body, true);
    keeper_diag_note('refreshStatus', $status);
    // Review M-2: match the app exactly — refresh runs through
    // validateOAuthTokenData(…, requireRefreshToken=true); a reply
    // without a refresh token fails closed instead of silently
    // keeping a possibly-dead one.
    if ($status !== 200 || !is_array($data)
        || empty($data['access_token']) || empty($data['refresh_token'])) {
        $err = upstream_error_code($data);
        if ($err !== null) {
            keeper_diag_note('refreshError', $err);
        }
        klog('auth', 'refresh_failed_status_' . $status);
        return [null, $status, $err];
    }
    return [$data, $status, null];
}

function ms_refresh_user_token(string $refreshToken): array
{
    [$data, $status, $err] = ms_refresh_user_token_try($refreshToken);
    if ($data === null) {
        if (refresh_reauth_required($status, $err)) {
            fail_with_diag('reauth_required', 401, 'validate_UserTokenRefresh');
        }
        fail_with_diag('session_refresh_failed', 502, 'validate_UserTokenRefresh');
    }
    return $data;
}

/** Sisu-authorize payload, field order exactly as the app's
 * doSisuAuthorization; SessionId last and only when present —
 * the app's refresh path never sends one. */
function sisu_authorize_payload(string $accessToken, string $deviceToken, array $jwk, ?string $sessionId): array
{
    $payload = [
        'AccessToken'       => 't=' . $accessToken,
        'AppId'             => APP_ID,
        'DeviceToken'       => $deviceToken,
        'Sandbox'           => 'RETAIL',
        'SiteName'          => 'user.auth.xboxlive.com',
        'UseModernGamertag' => true,
        'ProofKey'          => $jwk,
    ];
    if ($sessionId !== null && $sessionId !== '') {
        $payload['SessionId'] = $sessionId;
    }
    return $payload;
}

/** One Sisu-authorize attempt. [sisu|null, status, errorCode|null],
 * never exits. */
function ms_sisu_authorize_try(string $accessToken, array $deviceToken, ?string $sessionId): array
{
    $key = device_key();
    $body = xal_json(sisu_authorize_payload(
        $accessToken, $deviceToken['Token'], $key['jwk'], $sessionId));
    $url = 'https://sisu.xboxlive.com/authorize';
    [$status, , $data] = http_json('POST', $url, [
        'x-xbl-contract-version' => '1',
        'Cache-Control'          => 'no-store, must-revalidate, no-cache',
        'Signature'              => xbox_sign($url, '', $body),
        'Content-Type'           => 'application/json',
    ], $body, true);
    keeper_diag_note('sisuStatus', $status);
    // Exactly the app's validateSisuTokenData: all three parts,
    // Token + parseable NotAfter each (A-09).
    if ($status !== 200 || !is_array($data)
        || !is_jwt_part($data['UserToken'] ?? null)
        || !is_jwt_part($data['TitleToken'] ?? null)
        || !is_jwt_part($data['AuthorizationToken'] ?? null)) {
        $err = upstream_error_code($data);
        if ($err !== null) {
            keeper_diag_note('sisuError', $err);
        }
        klog('auth', 'sisu_authorize_failed_status_' . $status);
        return [null, $status, $err];
    }
    return [$data, $status, null];
}

/**
 * Sisu authorize with exactly one recovery attempt. The live
 * failure died here (chainStage sisu_authorize) with the
 * refresh token proven good: the keeper was replaying the
 * ORIGINAL sign-in SessionId on every refresh — a session id
 * Microsoft issued for that one sign-in, long dead — while
 * the app's refreshTokens calls doSisuAuthorization with NO
 * SessionId at all. Chain refresh now sends none (see
 * vault_chain_refresh); this recovery covers the remaining
 * shapes: an auth-shaped refusal (400/401/403, or a 200 that
 * fails validation) is retried once with a FRESH device token
 * and no SessionId, re-signed (corrected clock if just
 * learned). 429/5xx/transport stop — retrying into a throttle
 * or outage only deepens it. $try/$freshDevice injected for
 * offline tests; $freshDevice returns [token|null, status, err].
 */
function sisu_authorize_with_recovery(
    string $accessToken,
    array $deviceToken,
    ?string $sessionId,
    callable $freshDevice,
    ?callable $try = null
): array {
    $try = $try ?? function (string $at, array $dt, ?string $sid): array {
        return ms_sisu_authorize_try($at, $dt, $sid);
    };
    [$sisu, $status, $err] = $try($accessToken, $deviceToken, $sessionId);
    keeper_diag_note('sisuAttempts', 1);
    if ($sisu !== null) {
        return [$sisu, $status, $err, 1];
    }
    $authShaped = $status === 200
        || ($status >= 400 && $status < 500 && $status !== 429);
    if (!$authShaped) {
        return [null, $status, $err, 1];
    }
    [$fresh, $deviceStatus, $deviceErr] = $freshDevice();
    if ($fresh === null) {
        return [null, $status, $err, 1];
    }
    keeper_diag_note('sisuRecoveryRetry', true);
    [$sisu, $status, $err] = $try($accessToken, $fresh, null);
    keeper_diag_note('sisuAttempts', 2);
    return [$sisu, $status, $err, 2];
}

function ms_sisu_authorize(string $accessToken, array $deviceToken, ?string $sessionId): array
{
    [$sisu] = sisu_authorize_with_recovery(
        $accessToken, $deviceToken, $sessionId,
        function (): array {
            return device_token_with_retry(
                function (): array { return ms_device_token_try(); });
        });
    if ($sisu === null) {
        fail_with_diag('session_refresh_failed', 502, 'validate_SisuToken');
    }
    return $sisu;
}

/**
 * Classify one mint response. A 200 carrying an error shape
 * (XErr/Message, no Token) is a FAILED mint, never a token —
 * and xsts_mint_should_force_refresh() treats it as dead-Sisu
 * evidence, so the chain refresh actually triggers for it.
 * Pure, so the 200-with-error shape is testable offline.
 */
function xsts_mint_classify(int $status, $data): array
{
    if ($status !== 200 || !is_jwt_part($data)) {
        return [null, $status, upstream_error_code($data)];
    }
    return [$data, $status, null];
}

/**
 * One XSTS mint attempt. Returns [token|null, httpStatus] and
 * NEVER exits: the same validator as before (HTTP 200 + Token +
 * parseable NotAfter, audit P5-05) decides null vs token, but the
 * caller gets the chance to recover instead of the request dying
 * on need(). A Sisu token can be dead server-side (revoked /
 * session invalidated) while its NotAfter is still in the future;
 * vault_fresh_sisu() cannot see that, only the mint can — and a
 * cached GSSV token keeps the catalogue painting meanwhile, so
 * the failure presents as "plan broken, everything else fine".
 */
function ms_xsts_try(array $sisuToken, string $relyingParty): array
{
    $payload = [
        'Properties' => [
            'SandboxId'  => 'RETAIL',
            'UserTokens' => [$sisuToken['UserToken']['Token']],
        ],
        'RelyingParty' => $relyingParty,
        'TokenType'    => 'JWT',
    ];
    $body = xal_json($payload);
    $url = 'https://xsts.auth.xboxlive.com/xsts/authorize';
    [$status, , $data] = http_json('POST', $url, [
        'x-xbl-contract-version' => '1',
        'Cache-Control'          => 'no-store, must-revalidate, no-cache',
        'Signature'              => xbox_sign($url, '', $body),
        'Content-Type'           => 'application/json',
    ], $body, true);
    [$token, $status, $err] = xsts_mint_classify($status, $data);
    if ($token === null) {
        if ($err !== null) {
            keeper_diag_note('mintError', $err);
        }
        klog('xsts', 'mint_failed_status_' . $status);
        return [null, $status];
    }
    return [$token, $status];
}

function ms_xsts(array $sisuToken, string $relyingParty): array
{
    [$xsts, $status] = ms_xsts_try($sisuToken, $relyingParty);
    if ($xsts === null) {
        if ($status === 0) {
            fail('upstream_unreachable', 502, 'http');
        }
        need(false, 'XstsToken');
    }
    return $xsts;
}

/** The uhs (user hash) claim of a token part, or null. */
function token_uhs($tokenPart): ?string
{
    $uhs = is_array($tokenPart)
        ? ($tokenPart['DisplayClaims']['xui'][0]['uhs'] ?? null) : null;
    return is_string($uhs) && $uhs !== '' ? $uhs : null;
}

/**
 * The account identity a Sisu token carries (app:
 * SisuToken.getUserHash reads UserToken claims). This is the
 * keeper's equivalent of the app's web-token uhs when it binds
 * the marketplace token to the session (src/web/index.ts): both
 * XSTS tokens are minted from this same Sisu user token.
 */
function sisu_uhs($sisu): ?string
{
    if (!is_array($sisu)) {
        return null;
    }
    return token_uhs($sisu['UserToken'] ?? null)
        ?? token_uhs($sisu['AuthorizationToken'] ?? null);
}

/**
 * Is this XSTS token usable for this Sisu session? Same binding
 * the app applies to the mp token: a token whose uhs is missing
 * (when the consumer builds an XBL3.0 header from it) or belongs
 * to a different session is never sent. $requireUhs is false only
 * for the GSSV mint, whose consumer sends the raw token; a
 * present-but-mismatched uhs is rejected there too.
 */
function xsts_usable_for_sisu($xsts, $sisu, bool $requireUhs): bool
{
    if (!is_jwt_part($xsts)) {
        return false;
    }
    $uhs = token_uhs($xsts);
    if ($requireUhs && $uhs === null) {
        return false;
    }
    $expected = sisu_uhs($sisu);
    if ($expected !== null && $uhs !== null && $uhs !== $expected) {
        return false;
    }
    return true;
}

/**
 * Should a failed mint force one full chain refresh (refresh
 * token -> device -> Sisu) and one mint retry? Yes when the
 * failure says the Sisu session itself is the problem: an auth
 * rejection (4xx other than throttling), a 200 that fails
 * validation, or a minted token bound to another session. No
 * for transport failure, 429 or 5xx: refreshing the chain cannot
 * fix an unreachable/throttling/erroring upstream, and each
 * refresh rotates the refresh token — churning it on every tap
 * during an outage only adds rate-limit risk.
 */
function xsts_mint_should_force_refresh(int $status, bool $mintedValid, bool $identityOk): bool
{
    if ($mintedValid && !$identityOk) {
        return true;
    }
    if ($status === 200) {
        return !$mintedValid;
    }
    return $status >= 400 && $status < 500 && $status !== 429;
}

/**
 * Mint with exactly one recovery: on a Sisu-blaming failure,
 * force-refresh the chain once and mint once more. $mint returns
 * [token|null, status]; $usable judges identity binding;
 * $forceRefresh replaces the caller's vault. Returns
 * [token|null, lastStatus]. Pure orchestration (callables
 * injected) so the retry discipline is unit-testable offline.
 */
function xsts_recovery_attempt(callable $mint, callable $usable, callable $forceRefresh): array
{
    [$xsts, $status] = $mint();
    if ($xsts !== null && $usable($xsts)) {
        return [$xsts, $status];
    }
    if (!xsts_mint_should_force_refresh($status, $xsts !== null, $xsts !== null && $usable($xsts))) {
        return [null, $status];
    }
    klog('xsts', 'force_chain_refresh');
    $forceRefresh();
    [$xsts, $status] = $mint();
    if ($xsts !== null && $usable($xsts)) {
        return [$xsts, $status];
    }
    klog('xsts', 'mint_failed_after_refresh_status_' . $status);
    return [null, $status];
}

function xsts_cache_slot(string $relyingParty): string
{
    return 'xsts_' . substr(hash('sha256', $relyingParty), 0, 12) . '.enc';
}

/** Drop one RP's cached XSTS token (poisoned/stale slot). */
function xsts_cache_invalidate(string $uid, string $relyingParty): void
{
    shred_file(user_cache_path($uid, xsts_cache_slot($relyingParty)));
}

/**
 * Drop every cached XSTS token of the account. They are all
 * derived from the Sisu session, so a chain refresh or a
 * re-sign-in replacing the vault orphans them: keeping them let
 * a dead session's mp token poison the plan check until its
 * NotAfter while the cached GSSV token kept the catalogue
 * painting (owner live, plan banner stuck on "Couldn't check").
 * The GSSV/plan/lpt caches are independent bearers/results and
 * deliberately survive.
 */
function xsts_caches_invalidate_all(string $uid): void
{
    foreach (glob(user_dir($uid) . '/xsts_*.enc') ?: [] as $f) {
        shred_file($f);
    }
}

/**
 * The cached XSTS token for an RP, or null. A slot is honoured
 * only while BOTH its recorded expiry and the token's own
 * NotAfter are comfortably future AND it is bound to the current
 * Sisu session — a poisoned slot (wrong/missing uhs, lying
 * expiresAt) reads as a miss and is reminted over.
 */
function xsts_cache_load(string $uid, string $relyingParty, $sisu, bool $requireUhs): ?array
{
    $cached = load_json_file(
        user_cache_path($uid, xsts_cache_slot($relyingParty)),
        user_wrap_key($uid));
    if ($cached === null || ($cached['expiresAt'] ?? 0) <= time() + 60
        || !xsts_usable_for_sisu($cached['xsts'] ?? null, $sisu, $requireUhs)) {
        return null;
    }
    $notAfter = strtotime((string) $cached['xsts']['NotAfter']);
    if ($notAfter === false || $notAfter <= time() + 60) {
        return null;
    }
    return $cached['xsts'];
}

function xsts_cache_save(string $uid, string $relyingParty, array $xsts): void
{
    $exp = strtotime((string) ($xsts['NotAfter'] ?? ''));
    save_json_file(user_cache_path($uid, xsts_cache_slot($relyingParty)), [
        'xsts' => $xsts,
        'expiresAt' => $exp !== false ? $exp : time() + 300,
    ], user_wrap_key($uid));
}

/**
 * Mint an XSTS token for an RP with dead-Sisu recovery, updating
 * $vault in place when the chain had to be force-refreshed.
 * Shared by plan (mp RP), the xbox proxy (web RP) and the GSSV
 * mint (gssv RP): the failure class is identical at all three.
 * Cached RPs check the slot first; a slot that fails the
 * identity/expiry checks is invalidated before reminting so it
 * cannot be re-read by a concurrent request.
 */
function mint_xsts_recovering(string $uid, array &$vault, string $relyingParty, bool $useCache, bool $requireUhs): array
{
    keeper_diag_note('rp', $relyingParty);
    if ($useCache) {
        $cached = xsts_cache_load($uid, $relyingParty, $vault['sisuToken'] ?? null, $requireUhs);
        if ($cached !== null) {
            keeper_diag_note('xstsCache', 'hit');
            return $cached;
        }
        keeper_diag_note('xstsCache', 'miss');
        xsts_cache_invalidate($uid, $relyingParty);
    } else {
        keeper_diag_note('xstsCache', 'bypass');
    }
    $mintCount = 0;
    [$xsts, $status] = xsts_recovery_attempt(
        function () use (&$vault, $relyingParty, &$mintCount): array {
            $mintCount++;
            [$token, $st] = ms_xsts_try($vault['sisuToken'], $relyingParty);
            keeper_diag_note('mintStatus', $st);
            keeper_diag_note('mintAttempts', $mintCount);
            if ($token !== null) {
                keeper_diag_note('mintUhs', token_uhs($token) !== null ? 'present' : 'missing');
            }
            return [$token, $st];
        },
        function (array $token) use (&$vault, $requireUhs): bool {
            $ok = xsts_usable_for_sisu($token, $vault['sisuToken'] ?? null, $requireUhs);
            keeper_diag_note('uhsMatch', $ok ? 'yes' : 'no');
            return $ok;
        },
        function () use ($uid, &$vault): void {
            keeper_diag_note('chainRefreshed', true);
            $vault = vault_force_refresh($uid, $vault);
        }
    );
    if ($xsts === null) {
        if ($status === 0) {
            fail_with_diag('upstream_unreachable', 502, 'http');
        }
        fail_with_diag('invalid_upstream_response', 502, 'validate_XstsToken');
    }
    if ($useCache) {
        xsts_cache_save($uid, $relyingParty, $xsts);
    }
    return $xsts;
}

/** XSTS mint with per-account cache (app caches web/mp tokens in
 * memory; keeper previously minted fresh on EVERY xbox proxy call
 * — ~24 mints per catalogue load through shared PHP workers,
 * starving plan/catalogue calls, owner live 2026-12-17). */
function ms_xsts_cached(string $uid, array &$vault, string $relyingParty): array
{
    return mint_xsts_recovering($uid, $vault, $relyingParty, true, true);
}

function xbl_auth_header(array $xsts): string
{
    $uhs = $xsts['DisplayClaims']['xui'][0]['uhs'] ?? '';
    return 'XBL3.0 x=' . $uhs . ';' . $xsts['Token'];
}

// ---------------------------------------------------------------------
// Vaults: the ONLY long-life material, one per Microsoft account.
// {refreshToken, sisuToken, sisuSessionId, generation, xuid,
// updatedAt} in users/<uid>/vault.enc, encrypted under that
// account's own wrap key. Everything else is minted on demand.
// ---------------------------------------------------------------------

/** The account id (xid) a Sisu token belongs to, or null. */
function sisu_xuid($sisu): ?string
{
    if (!is_array($sisu)) {
        return null;
    }
    foreach (['AuthorizationToken', 'UserToken'] as $part) {
        $xid = $sisu[$part]['DisplayClaims']['xui'][0]['xid'] ?? null;
        if (is_string($xid) && preg_match('/^[0-9]{1,20}$/', $xid) === 1) {
            return $xid;
        }
        if (is_int($xid) && $xid > 0) {
            return (string) $xid;
        }
    }
    return null;
}

function vault_load(string $uid): ?array
{
    // Read path must not create anything: a session/handoff record
    // naming an account that does not exist is simply invalid.
    if (!valid_uid($uid)) {
        return null;
    }
    $path = data_dir() . '/users/' . $uid . '/vault.enc';
    if (!is_file($path)) {
        return null;
    }
    return load_json_file($path, user_wrap_key($uid));
}

function vault_save(string $uid, array $vault): void
{
    $vault['updatedAt'] = time();
    save_json_file(user_vault_path($uid), $vault, user_wrap_key($uid));
}

/** Overwrite-then-unlink (shared hosting, best effort). */
function shred_file(string $p): void
{
    if (is_file($p)) {
        $len = filesize($p);
        if ($len > 0) {
            file_put_contents($p, random_bytes($len));
        }
        unlink($p);
    }
}

/**
 * Destroy ONE account's custody material: its vault, its wrap key
 * (without it, any ciphertext of this account left behind anywhere
 * is dead bytes), and its streaming caches. The shared device key
 * and the global wrap key (pending sign-ins, handoff records)
 * belong to the keeper, not the account, and stay.
 */
function user_destroy(string $uid): void
{
    foreach (['vault.enc', 'vault.key', 'gs_xcloud.enc',
              'gs_xhome.enc', 'lpt.enc', 'plan.enc', 'chain-state.enc',
              'streamdiag.json'] as $name) {
        shred_file(user_cache_path($uid, $name));
    }
    foreach (glob(user_dir($uid) . '/xsts_*.enc') ?: [] as $f) {
        shred_file($f);
    }
    // Lock file and directory go last; a concurrent request for
    // this account re-creates an empty directory and then finds
    // no vault, which is the signed-out state.
    shred_file(user_cache_path($uid, 'vault.lock'));
    @rmdir(user_dir($uid));
}

/**
 * Review H-2: serialise vault read-modify-write. PHP requests are
 * independent processes; page startup fires plan + xbox +
 * streamregions concurrently, and two refreshes racing on one
 * refresh token can persist an already-rotated (dead) token — the
 * exact failure the app fixed with single-flight + revision
 * guards (audit A-12 / P1-07). One flock around the whole
 * check-refresh-save sequence is the server-side equivalent.
 * Multi-user: the lock is per account, so one friend's refresh
 * never blocks another's.
 */
function with_user_lock(string $uid, callable $fn)
{
    $fh = fopen(user_cache_path($uid, 'vault.lock'), 'c');
    if ($fh === false) {
        fail('storage_failed', 500, 'lock');
    }
    flock($fh, LOCK_EX);
    try {
        return $fn();
    } finally {
        flock($fh, LOCK_UN);
        fclose($fh);
    }
}

function sisu_is_fresh($sisu): bool
{
    if (!is_array($sisu)) {
        return false;
    }
    foreach (['TitleToken', 'UserToken', 'AuthorizationToken'] as $part) {
        $na = $sisu[$part]['NotAfter'] ?? null;
        if (!is_string($na) || strtotime($na) === false || strtotime($na) < time() + 60) {
            return false;
        }
    }
    return true;
}

const CHAIN_FAILURE_COOLDOWN = 45;        // seconds between chain attempts after a failure
const PLAN_CHAIN_ESCALATION_COOLDOWN = 600; // seconds between plan-driven chain escalations

/**
 * Per-account chain-refresh state (chain-state.enc): the last
 * chain failure (for the anti-herd cooldown below) and the
 * last plan-driven chain escalation. Codes/statuses/times
 * only, encrypted like every other per-account cache.
 */
function chain_state_load(string $uid): array
{
    $state = load_json_file(user_cache_path($uid, 'chain-state.enc'), user_wrap_key($uid));
    return is_array($state) ? $state : [];
}
function chain_state_save(string $uid, array $patch): void
{
    $state = array_merge(chain_state_load($uid), $patch);
    save_json_file(user_cache_path($uid, 'chain-state.enc'), $state, user_wrap_key($uid));
}
function chain_failure_cooldown_remaining(array $state, int $now): int
{
    $failedAt = $state['failedAt'] ?? null;
    if (!is_int($failedAt)) {
        return 0;
    }
    return max(0, CHAIN_FAILURE_COOLDOWN - ($now - $failedAt));
}
function chain_escalation_due(array $state, int $now): bool
{
    $last = $state['lastEscalationAt'] ?? null;
    return !is_int($last) || ($now - $last) >= PLAN_CHAIN_ESCALATION_COOLDOWN;
}

/**
 * Anti-herd gate. Page startup fires plan + catalogue + profile
 * concurrently; they serialise on the account lock in
 * require_vault(), and when the first chain refresh FAILED
 * (Sisu still expired) every waiter used to run the full chain
 * again in turn — rotating the refresh token and hammering
 * the device/Sisu endpoints once per queued request, which
 * keeps any throttling alive and makes the failure permanent
 * (live 2026-12-17: chainStage alternating device_token /
 * sisu_authorize across reloads). After a failure, chain
 * attempts pause for CHAIN_FAILURE_COOLDOWN seconds: waiters
 * and the frontend's backoff retries fail fast with the
 * recorded stage/status/code, and the next tap after the
 * pause retries the real chain.
 */
function chain_cooldown_gate(string $uid): void
{
    $state = chain_state_load($uid);
    $remaining = chain_failure_cooldown_remaining($state, time());
    if ($remaining <= 0) {
        return;
    }
    keeper_diag_note('chainCooldownSec', $remaining);
    if (isset($state['stage']) && is_string($state['stage'])) {
        keeper_diag_note('chainStage', $state['stage']);
    }
    if (isset($state['status']) && is_int($state['status'])) {
        keeper_diag_note('chainStatus', $state['status']);
    }
    $code = ($state['code'] ?? '') === 'reauth_required'
        ? 'reauth_required' : 'session_refresh_failed';
    fail_with_diag($code, $code === 'reauth_required' ? 401 : 502, 'chain_cooldown');
}

/** Record a chain failure (cooldown marker) and exit with the
 * distinct code: reauth_required ONLY when the refresh token
 * itself was rejected; device/Sisu/transient failures are
 * session_refresh_failed — the owner must not be told to
 * re-sign-in for a failure re-sign-in cannot fix. */
function chain_fail(string $uid, string $stage, int $status, ?string $err, string $code): void
{
    chain_state_save($uid, [
        'failedAt' => time(),
        'stage' => $stage,
        'status' => $status,
        'error' => $err,
        'code' => $code,
    ]);
    keeper_diag_note('chainStage', $stage);
    keeper_diag_note('chainStatus', $status);
    fail_with_diag($code, $code === 'reauth_required' ? 401 : 502, 'chain_' . $stage);
}

/**
 * Run the full chain refresh (refresh token -> device -> Sisu)
 * regardless of NotAfter. Caller MUST hold the account lock
 * (review H-2): the refresh token rotates, and two racing
 * refreshes can persist a dead token.
 *
 * App parity (src/xal/index.ts refreshTokens): device token
 * with 400-retries, Sisu authorize with NO SessionId. The
 * keeper previously replayed the original sign-in SessionId
 * here forever; that session is long dead, which is the
 * sisu_authorize half of the live failure. The stored
 * sisuSessionId is cleared on success so no future path can
 * resurrect it.
 *
 * $deps injects the three steps for offline tests:
 * refresh(rt)/device()/sisu(access,device), each returning
 * [data|null, status, errorCode|null].
 */
function vault_chain_refresh(string $uid, array $vault, ?array $deps = null): array
{
    $deps = $deps ?? [
        'refresh' => function (string $rt): array {
            return ms_refresh_user_token_try($rt);
        },
        'device' => function (): array {
            return device_token_with_retry(
                function (): array { return ms_device_token_try(); });
        },
        'sisu' => function (string $access, array $device): array {
            return sisu_authorize_with_recovery($access, $device, null,
                function (): array {
                    return device_token_with_retry(
                        function (): array { return ms_device_token_try(); });
                });
        },
    ];
    keeper_diag_note('chainStage', 'refresh_token');
    [$user, $status, $err] = $deps['refresh']($vault['refreshToken']);
    if ($user === null) {
        chain_fail($uid, 'refresh_token', $status, $err,
            refresh_reauth_required($status, $err)
                ? 'reauth_required' : 'session_refresh_failed');
    }
    // Review M-1 (A-12 discipline, as the app implements it): a
    // rotated refresh token is persisted IMMEDIATELY — before the
    // device/Sisu steps that might fail transiently — because the
    // old token may already be dead the moment the rotation lands.
    if ($user['refresh_token'] !== $vault['refreshToken']) {
        $vault['refreshToken'] = $user['refresh_token'];
        vault_save($uid, $vault);
    }
    keeper_diag_note('chainStage', 'device_token');
    [$device, $status, $err] = $deps['device']();
    if ($device === null) {
        chain_fail($uid, 'device_token', $status, $err, 'session_refresh_failed');
    }
    keeper_diag_note('chainStage', 'sisu_authorize');
    [$sisu, $status, $err] = $deps['sisu']($user['access_token'], $device);
    if ($sisu === null) {
        chain_fail($uid, 'sisu_authorize', $status, $err, 'session_refresh_failed');
    }
    $vault['sisuToken'] = $sisu;
    $vault['sisuSessionId'] = null;
    vault_save($uid, $vault);
    // Every cached XSTS token was derived from the old Sisu
    // session; none of them may outlive it.
    xsts_caches_invalidate_all($uid);
    chain_state_save($uid, [
        'failedAt' => null, 'stage' => null, 'status' => null,
        'error' => null, 'code' => null,
    ]);
    keeper_diag_note('chainStage', 'done');
    keeper_diag_note('chainRefreshed', true);
    klog('auth', 'chain_refreshed');
    return $vault;
}

/** Ensure the account's Sisu token is fresh; refresh the chain if not. */
function vault_fresh_sisu(string $uid, array $vault): array
{
    if (sisu_is_fresh($vault['sisuToken'] ?? null)) {
        return $vault;
    }
    chain_cooldown_gate($uid);
    return vault_chain_refresh($uid, $vault);
}

/**
 * Force one chain refresh after a mint proved the stored Sisu
 * session dead-but-unexpired. Serialised under the account lock
 * with the vault re-loaded inside it: if a concurrent request
 * already refreshed (or the account re-signed in) since the
 * caller's snapshot, its fresh Sisu is adopted WITHOUT rotating
 * the refresh token again; otherwise the refresh runs from the
 * newest stored vault, never the stale snapshot.
 */
function vault_force_refresh(string $uid, array $snapshot): array
{
    return with_user_lock($uid, function () use ($uid, $snapshot): array {
        $vault = vault_load($uid);
        if ($vault === null || empty($vault['refreshToken'])) {
            fail('not_signed_in', 401, 'session');
        }
        $snapshotToken = $snapshot['sisuToken']['UserToken']['Token'] ?? null;
        $currentToken = $vault['sisuToken']['UserToken']['Token'] ?? null;
        if ($currentToken !== null && $currentToken !== $snapshotToken
            && sisu_is_fresh($vault['sisuToken'] ?? null)) {
            xsts_caches_invalidate_all($uid);
            return $vault;
        }
        chain_cooldown_gate($uid);
        return vault_chain_refresh($uid, $vault);
    });
}

function require_vault(string $uid): array
{
    // Review H-2: the whole load-check-refresh runs under the
    // account's lock, and the vault is RE-LOADED inside it — a
    // concurrent request may already have refreshed while this
    // one waited.
    return with_user_lock($uid, function () use ($uid): array {
        $vault = vault_load($uid);
        if ($vault === null || empty($vault['refreshToken'])) {
            fail('not_signed_in', 401, 'session');
        }
        return vault_fresh_sisu($uid, $vault);
    });
}

// ---------------------------------------------------------------------
// Migration: pre-multi-user data directories hold ONE vault at
// vault.enc (global wrap key) plus gs_*.enc / lpt.enc caches,
// sess_*.json records {createdAt, generation} and handoff records
// {createdAt, generation}. On the first request that sees the
// legacy vault, move everything under the owner's account,
// preserving the generation and the session records (they gain
// the uid), so her signed-in browsers keep working untouched.
// Idempotent and serialised; a legacy vault whose account cannot
// be identified is left exactly as found (fail closed, nothing
// destroyed) for manual recovery.
// ---------------------------------------------------------------------

function migrate_legacy(): void
{
    if (!is_file(legacy_vault_path())) {
        return;
    }
    // A legacy vault that could not be identified is retried only
    // when the file changes, not on every request (log spam and
    // lock contention on a fail-closed path).
    $deferred = data_dir() . '/migration.deferred';
    if (is_file($deferred)
        && filemtime($deferred) >= filemtime(legacy_vault_path())) {
        return;
    }
    $fh = fopen(data_dir() . '/migration.lock', 'c');
    if ($fh === false) {
        return;
    }
    flock($fh, LOCK_EX);
    try {
        if (!is_file(legacy_vault_path())) {
            return; // a concurrent request already migrated
        }
        $legacy = load_json_file(legacy_vault_path());
        $xuid = $legacy !== null ? sisu_xuid($legacy['sisuToken'] ?? null) : null;
        if ($legacy === null || $xuid === null || empty($legacy['refreshToken'])) {
            klog('migration', 'deferred_unidentified');
            touch(data_dir() . '/migration.deferred');
            return;
        }
        $uid = uid_for_xuid($xuid);
        $generation = (string) ($legacy['generation'] ?? '');
        if ($generation === '') {
            $generation = bin2hex(random_bytes(16));
        }
        with_user_lock($uid, function () use ($uid, $xuid, $legacy, $generation): void {
            // An account vault already present wins: never let a
            // stale legacy file overwrite a live multi-user vault.
            if (vault_load($uid) === null) {
                $vault = $legacy;
                $vault['generation'] = $generation;
                $vault['xuid'] = $xuid;
                vault_save($uid, $vault);
                // Streaming caches move with the account,
                // re-encrypted under its wrap key. A cache that
                // does not decrypt is disposable: drop it.
                foreach (['gs_xcloud.enc', 'gs_xhome.enc', 'lpt.enc'] as $name) {
                    $old = data_dir() . '/' . $name;
                    if (is_file($old)) {
                        $cache = load_json_file($old);
                        if ($cache !== null) {
                            save_json_file(user_cache_path($uid, $name),
                                $cache, user_wrap_key($uid));
                        }
                    }
                }
            }
            // Browser sessions keep working: records from the
            // legacy generation gain the account binding. Records
            // of any other generation were already invalid and
            // stay unbound (hence invalid).
            foreach (glob(data_dir() . '/sess_*.json') ?: [] as $f) {
                $rec = json_decode((string) file_get_contents($f), true);
                if (is_array($rec) && !isset($rec['uid'])
                    && hash_equals($generation, (string) ($rec['generation'] ?? ''))) {
                    $rec['uid'] = $uid;
                    file_put_contents($f, json_encode($rec), LOCK_EX);
                    chmod($f, 0600);
                }
            }
            // Outstanding handoff links likewise gain the binding;
            // links of another generation are dead — shred them
            // rather than leave an unbound record behind.
            foreach (glob(data_dir() . '/handoff_*.enc') ?: [] as $f) {
                $rec = load_json_file($f);
                if ($rec !== null && !isset($rec['uid'])
                    && hash_equals($generation, (string) ($rec['generation'] ?? ''))) {
                    $rec['uid'] = $uid;
                    save_json_file($f, $rec);
                } elseif ($rec !== null && !isset($rec['uid'])) {
                    shred_file($f);
                }
            }
        });
        // Legacy custody files are gone once the account copy is
        // durable. device.enc and vault.key stay: the device key
        // is shared, and the global wrap key still protects
        // pending sign-ins and handoff records.
        shred_file(legacy_vault_path());
        foreach (['gs_xcloud.enc', 'gs_xhome.enc', 'lpt.enc'] as $name) {
            shred_file(data_dir() . '/' . $name);
        }
        klog('migration', 'legacy_migrated');
    } finally {
        flock($fh, LOCK_UN);
        fclose($fh);
    }
}

// ---------------------------------------------------------------------
// Browser session: a random id in an HttpOnly cookie; the id itself
// is stored only as a SHA-256 filename. The session record carries
// NO token material — it only proves "this browser completed
// sign-in for this account", bound to the account (uid) and to
// the account vault's generation.
// ---------------------------------------------------------------------

function session_id_from_cookie(): ?string
{
    $id = $_COOKIE[SESSION_COOKIE] ?? null;
    return is_string($id) && preg_match('/^[a-f0-9]{64}$/', $id) ? $id : null;
}

function session_path(string $id): string
{
    return data_dir() . '/sess_' . hash('sha256', $id) . '.json';
}

function session_start_new(string $uid): void
{
    $id = bin2hex(random_bytes(32));
    // Review M-3: the session is bound to the account vault's
    // generation. Logout destroys the vault, so the next sign-in
    // starts a new generation and a session from before the
    // logout (e.g. one stolen earlier) can never become valid
    // again. A same-account re-sign-in on another device keeps
    // the generation, so existing devices stay signed in.
    $vault = vault_load($uid);
    $rec = [
        'createdAt'  => time(),
        'generation' => $vault['generation'] ?? '',
        'uid'        => $uid,
    ];
    file_put_contents(session_path($id), json_encode($rec), LOCK_EX);
    chmod(session_path($id), 0600);
    setcookie(SESSION_COOKIE, $id, [
        'expires'  => time() + SESSION_TTL,
        'path'     => '/',
        'secure'   => true,
        'httponly' => true,
        'samesite' => 'Lax',
    ]);
}

/**
 * The account this browser is signed in as, or null. The record's
 * uid must be well-formed, its generation must match THAT
 * account's vault, and the vault must still exist — a record
 * edited to name another account fails the generation check
 * against that account's vault.
 */
function session_user(): ?string
{
    $id = session_id_from_cookie();
    if ($id === null) {
        return null;
    }
    $p = session_path($id);
    if (!is_file($p)) {
        return null;
    }
    $rec = json_decode((string) file_get_contents($p), true);
    if (!is_array($rec) || (time() - ($rec['createdAt'] ?? 0)) >= SESSION_TTL
        || !valid_uid($rec['uid'] ?? null)
        || ($rec['generation'] ?? '') === '') {
        return null;
    }
    $vault = vault_load($rec['uid']);
    if ($vault === null
        || !hash_equals((string) ($vault['generation'] ?? ''), (string) $rec['generation'])) {
        return null;
    }
    return $rec['uid'];
}

function session_valid(): bool
{
    return session_user() !== null;
}

function keeper_session_destroy(): void
{
    $id = session_id_from_cookie();
    if ($id !== null) {
        shred_file(session_path($id));
    }
    setcookie(SESSION_COOKIE, '', [
        'expires'  => time() - 3600,
        'path'     => '/',
        'secure'   => true,
        'httponly' => true,
        'samesite' => 'Lax',
    ]);
}

/** Logout destroys every session record OF THAT ACCOUNT only. */
function session_destroy_user(string $uid): void
{
    foreach (glob(data_dir() . '/sess_*.json') ?: [] as $f) {
        $rec = json_decode((string) file_get_contents($f), true);
        if (is_array($rec) && ($rec['uid'] ?? '') === $uid) {
            shred_file($f);
        }
    }
    keeper_session_destroy();
}

/** Logout also shreds that account's outstanding handoff links. */
function handoff_destroy_user(string $uid): void
{
    foreach (glob(data_dir() . '/handoff_*.enc') ?: [] as $f) {
        $rec = load_json_file($f);
        if ($rec !== null && ($rec['uid'] ?? '') === $uid) {
            shred_file($f);
        }
    }
}

/** The signed-in account, or a 401. Every custody action starts here. */
function require_session(): string
{
    $uid = session_user();
    if ($uid === null) {
        fail('not_signed_in', 401, 'session');
    }
    return $uid;
}

/**
 * Same-origin guard for state-changing actions. Review H-1: the
 * guard must FAIL CLOSED — an absent Origin is a failure, not a
 * pass (non-browser clients and cross-site GET navigations send
 * none, and they must not reach state-changing actions).
 */
function require_same_origin(): void
{
    $origin = $_SERVER['HTTP_ORIGIN'] ?? null;
    if ($origin === null) {
        fail('bad_origin', 403, 'origin');
    }
    // Delta re-review: the scheme must be https (the keeper only
    // serves over HTTPS — the session cookie is Secure — so an
    // http Origin is never legitimate), and when the Origin
    // carries an explicit port it must match the port this
    // request arrived on.
    if (parse_url($origin, PHP_URL_SCHEME) !== 'https') {
        fail('bad_origin', 403, 'origin');
    }
    $host = parse_url($origin, PHP_URL_HOST);
    if ($host !== ($_SERVER['HTTP_HOST'] ?? '')) {
        fail('bad_origin', 403, 'origin');
    }
    $originPort = parse_url($origin, PHP_URL_PORT);
    if ($originPort !== null
        && $originPort !== (int) ($_SERVER['SERVER_PORT'] ?? 0)) {
        fail('bad_origin', 403, 'origin');
    }
}

/** State-changing actions are POST-only (review H-1). */
function require_post(): void
{
    if (($_SERVER['REQUEST_METHOD'] ?? 'GET') !== 'POST') {
        fail('method_not_allowed', 405, 'method');
    }
}

// ---------------------------------------------------------------------
// Host allowlist for the proxies — ported from the app's A-07 rule
// (src/xCloud/index.ts isAllowedStreamingHost): the hostname must be
// xboxlive.com or end with .xboxlive.com. The API proxy additionally
// allows catalog.gamepass.com (the app's catalogue source).
// ---------------------------------------------------------------------

/**
 * Returns the VALIDATED hostname, or null. Review C-1: the previous
 * version truncated at the first ':' before checking, so
 * "xboxlive.com:443@attacker.example" validated as xboxlive.com
 * while the URL built from the RAW input went to attacker.example
 * with live tokens attached. This version follows the app's A-07
 * semantics and is stricter where the app is lenient: userinfo,
 * ports, schemes, fragments and whitespace are rejected outright,
 * and callers must build URLs from the RETURNED hostname only —
 * never from the raw input.
 */
function validated_host(string $host, bool $apiProxy): ?string
{
    $h = strtolower(trim($host));
    if ($h === '' || preg_match('/[\s@#]/', $h)) {
        return null;
    }
    $h = preg_replace('#^https?://#', '', $h);
    $h = explode('/', $h)[0];
    $h = explode('?', $h)[0];
    if (strpos($h, ':') !== false) {
        return null; // no ports — real Xbox hosts never carry one
    }
    if ($h === 'xboxlive.com' || substr($h, -13) === '.xboxlive.com') {
        return $h;
    }
    if ($apiProxy && $h === 'catalog.gamepass.com') {
        return $h;
    }
    return null;
}

/** Review M-6: proxy paths must not escape their prefix via dot segments. */
function path_is_clean(string $path): bool
{
    return strpos($path, '/') === 0
        && strpos($path, '..') === false
        && stripos($path, '%2e') === false
        && strpos($path, '//') === false;
}

// ---------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------

function action_start(): void
{
    require_same_origin();
    // Review M-5: sweep expired pending sign-ins so unauthenticated
    // starts cannot accumulate files (and upstream device tokens)
    // without bound.
    foreach (glob(data_dir() . '/pending_*.enc') ?: [] as $f) {
        if (is_file($f) && (time() - filemtime($f)) > PENDING_TTL) {
            shred_file($f);
        }
    }
    // Same sweep for expired handoff links, so they cannot
    // accumulate either (they are inert once expired — adopt
    // checks the timestamp itself — this is hygiene).
    foreach (glob(data_dir() . '/handoff_*.enc') ?: [] as $f) {
        if (is_file($f) && (time() - filemtime($f)) > HANDOFF_TTL) {
            shred_file($f);
        }
    }
    $device = ms_device_token();
    $verifier = b64url_encode(random_bytes(32));
    $challenge = b64url_encode(hash('sha256', $verifier, true));
    $state = bin2hex(random_bytes(16));
    $sisu = ms_sisu_authenticate($device, $challenge, $state);
    $pending = [
        'state'      => $state,
        'verifier'   => $verifier,
        'deviceToken' => $device,
        'sessionId'  => $sisu['_sessionId'],
        'createdAt'  => time(),
    ];
    save_json_file(data_dir() . '/pending_' . hash('sha256', $state) . '.enc', $pending);
    klog('auth', 'signin_started');
    json_out(['authUrl' => $sisu['MsaOauthRedirect']]);
}

/**
 * Extract the query parameters of a pasted sign-in finish
 * address, or null if the address is not a finish address at
 * all. Two shapes are genuine:
 *  - the desktop finish (current): the flow lands on
 *    https://login.live.com/oauth20_desktop.srf?code=…&state=…
 *    Scheme, host and path must match EXACTLY, with no userinfo
 *    or port — a lookalike host, an @-trick or an http downgrade
 *    is not the finish page. (The xal crate's
 *    parse_authorization_code_response reads the same two query
 *    parameters off this URL: code, and state which must be
 *    present and match.)
 *  - the legacy app-scheme finish (ms-xal-…://auth?code=…&
 *    state=…), so a sign-in started before the desktop switch
 *    can still complete inside its 10-minute window.
 * Either way the caller still demands a non-empty string code
 * AND state and binds them to a live pending record — the shape
 * check only decides what may be parsed, never what is trusted.
 */
function finish_query(string $redirectUrl): ?array
{
    $parts = parse_url($redirectUrl);
    if (is_array($parts)
        && strtolower((string) ($parts['scheme'] ?? '')) === 'https'
        && strtolower((string) ($parts['host'] ?? '')) === 'login.live.com'
        && ($parts['path'] ?? '') === '/oauth20_desktop.srf'
        && !isset($parts['user']) && !isset($parts['pass'])
        && !isset($parts['port'])) {
        $q = [];
        if (isset($parts['query'])) {
            parse_str($parts['query'], $q);
        }
        return $q;
    }
    if (strpos($redirectUrl, 'ms-xal-') === 0) {
        $q = [];
        $query = parse_url($redirectUrl, PHP_URL_QUERY);
        if (is_string($query)) {
            parse_str($query, $q);
        }
        return $q;
    }
    return null;
}

/**
 * Custody mutation of a completed sign-in, split out so tests can
 * drive it with fake accounts: the account is whoever the Sisu
 * token says it is. A new account creates its vault; a returning
 * account replaces ONLY its own vault, keeping its generation so
 * its other devices stay signed in. No other account's material
 * is read or touched.
 */
function complete_signin(string $refreshToken, array $sisu, ?string $sisuSessionId): string
{
    $xuid = sisu_xuid($sisu);
    if ($xuid === null) {
        // Without the account identity there is no vault to key
        // this sign-in to — fail closed rather than guess.
        fail('invalid_upstream_response', 502, 'validate_SisuClaims');
    }
    $uid = uid_for_xuid($xuid);
    with_user_lock($uid, function () use ($uid, $xuid, $refreshToken, $sisu, $sisuSessionId): void {
        $existing = vault_load($uid);
        vault_save($uid, [
            'refreshToken'  => $refreshToken,
            'sisuToken'     => $sisu,
            'sisuSessionId' => $sisuSessionId,
            // Generation (M-3) identifies the vault epoch: kept
            // across same-account re-sign-ins (other devices stay
            // signed in), fresh after a logout destroyed the vault.
            'generation'    => ($existing['generation'] ?? '') !== ''
                ? $existing['generation'] : bin2hex(random_bytes(16)),
            'xuid'          => $xuid,
        ]);
        // The vault (and its Sisu session) was just replaced:
        // XSTS tokens derived from the previous session must not
        // be served to the new one.
        xsts_caches_invalidate_all($uid);
        // A fresh interactive sign-in supersedes any recorded
        // chain failure (including reauth_required): the
        // cooldown must never block the new session.
        shred_file(user_cache_path($uid, 'chain-state.enc'));
        session_start_new($uid);
    });
    return $uid;
}

function action_complete(): void
{
    require_same_origin();
    $input = read_json_body();
    $redirectUrl = $input['redirectUrl'] ?? '';
    $q = is_string($redirectUrl) ? finish_query($redirectUrl) : null;
    if ($q === null) {
        fail('bad_redirect', 400, 'complete');
    }
    $code  = $q['code'] ?? '';
    $state = $q['state'] ?? '';
    if (!is_string($code) || !is_string($state) || $code === '' || $state === '') {
        fail('bad_redirect', 400, 'complete');
    }
    $pendingPath = data_dir() . '/pending_' . hash('sha256', $state) . '.enc';
    $pending = load_json_file($pendingPath);
    if ($pending === null || ($pending['state'] ?? '') !== $state
        || (time() - ($pending['createdAt'] ?? 0)) > PENDING_TTL) {
        fail('state_mismatch', 400, 'complete_state');
    }
    // State is single-use: burn the pending record before exchanging.
    shred_file($pendingPath);

    // Multi-user: there is no owner lock any more. Whoever
    // completes a Microsoft sign-in gets a session for THEIR
    // account and no one else's — the vault written is keyed by
    // the identity inside the Sisu token Microsoft just issued,
    // so completing a sign-in can never replace, read or destroy
    // another account's vault. The exchange runs outside any
    // account lock (the account is not known until it returns);
    // the save + session mint are serialised per account inside
    // complete_signin().
    $user = ms_exchange_code($code, $pending['verifier']);
    $sisu = ms_sisu_authorize($user['access_token'], $pending['deviceToken'], $pending['sessionId'] ?? null);
    complete_signin($user['refresh_token'], $sisu, $pending['sessionId'] ?? null);
    klog('auth', 'signin_completed');
    json_out(['signedIn' => true]);
}

/**
 * One-tap sign-in handoff: a browser that already holds a valid
 * session mints a single-use link; opening the link in ANOTHER
 * browser (e.g. Safari on the phone, after sign-in was completed
 * in a desktop browser) adopts the sign-in there — the session
 * cookie is minted for that browser by action_adopt. The link is
 * a bearer secret for its 10 minutes, so it is held to the same
 * standard as the pending sign-in records: 256 bits from
 * random_bytes, only its SHA-256 is ever stored (as the filename,
 * the session-record pattern), the record itself is encrypted,
 * single-use, generation-bound, and never logged.
 */
function action_handoff(): void
{
    $uid = require_session();
    require_same_origin();
    $vault = vault_load($uid);
    $token = bin2hex(random_bytes(32));
    save_json_file(data_dir() . '/handoff_' . hash('sha256', $token) . '.enc', [
        'createdAt'  => time(),
        // Bound to the minting account and its vault generation
        // (M-3 discipline): the link can only ever sign in as
        // that account, and that account's logout kills it even
        // if its record somehow survives.
        'generation' => $vault['generation'] ?? '',
        'uid'        => $uid,
    ]);
    klog('auth', 'handoff_created');
    // The keeper's only notion of its own address is the request's
    // Host (the same value require_same_origin trusts) plus the
    // script's path; the keeper serves HTTPS only.
    $url = 'https://' . ($_SERVER['HTTP_HOST'] ?? '')
        . ($_SERVER['SCRIPT_NAME'] ?? '')
        . '?action=adopt&t=' . $token;
    json_out(['url' => $url]);
}

function action_adopt(): void
{
    $token = $_GET['t'] ?? '';
    if (!is_string($token) || !preg_match('/^[a-f0-9]{64}$/', $token)) {
        fail('handoff_rejected', 400, 'handoff');
    }
    $path = data_dir() . '/handoff_' . hash('sha256', $token) . '.enc';
    $rec = load_json_file($path);
    if ($rec === null || !valid_uid($rec['uid'] ?? null)) {
        fail('handoff_rejected', 400, 'handoff');
    }
    $uid = $rec['uid'];
    // The lookup, the burn, the vault check and the session mint
    // run under the account's lock as one serialised custody
    // mutation: two taps of the same link cannot both redeem it,
    // and a concurrent logout of that account cannot interleave.
    with_user_lock($uid, function () use ($path, $uid): void {
        $rec = load_json_file($path);
        if ($rec === null) {
            fail('handoff_rejected', 400, 'handoff');
        }
        // Single-use: burn the record BEFORE anything is minted,
        // whatever happens next — a found record can never be
        // replayed or probed twice.
        shred_file($path);
        if ((time() - ($rec['createdAt'] ?? 0)) > HANDOFF_TTL
            || ($rec['uid'] ?? '') !== $uid
            || ($rec['generation'] ?? '') === '') {
            fail('handoff_rejected', 400, 'handoff');
        }
        // The vault must still be the one the link was minted
        // under: destroyed by that account's logout (new
        // generation on the next sign-in) and the link is dead.
        $vault = vault_load($uid);
        if ($vault === null
            || !hash_equals((string) ($vault['generation'] ?? ''), (string) $rec['generation'])) {
            fail('handoff_rejected', 400, 'handoff');
        }
        // Mint exactly like a completed sign-in: same record,
        // same cookie flags, bound to this account + generation.
        session_start_new($uid);
    });
    klog('auth', 'handoff_adopted');
    // Land in the app root, one level up from api/.
    header('Cache-Control: no-store');
    header('Location: ../', true, 302);
    exit;
}

function action_session(): void
{
    $uid = session_user();
    $out = ['signedIn' => $uid !== null];
    if ($uid !== null) {
        // The user's own Xbox user id — a public identifier, not
        // token material (it appears in profile URLs). The page
        // needs it to build the achievements API paths, which embed
        // the xuid; it is read from the account's stored vault, so
        // no extra mint happens for this check.
        $vault = vault_load($uid);
        $xid = $vault['xuid'] ?? sisu_xuid($vault['sisuToken'] ?? null);
        if (is_string($xid) && $xid !== '') {
            $out['xuid'] = $xid;
        }
    }
    json_out($out);
}

/**
 * A Microsoft correlation vector in the app's exact format
 * (src/web/index.ts makeCorrelationVector): base64 of 16 random
 * bytes with padding dropped (22 chars) plus a '.1' sequence
 * suffix. Emerald's entitlements door is served this header by
 * every working client of it — the app generates one per check;
 * psbox, the other observed client, sends its static
 * 'PSBoxProfile.1'.
 */
function make_correlation_vector(): string
{
    return substr(base64_encode(random_bytes(16)), 0, 22) . '.1';
}

/**
 * The frozen emerald attempt bodies, byte-identical to the app
 * (src/web/index.ts + PLAN_PRODUCTS in src/subscription/plan.ts):
 * A {ProductIds:[six ids]}, B {productSkuIds:[{productId,skuId?}]}
 * with only Ultimate's known skuId '0004'.
 */
function plan_attempt_bodies(): array
{
    $skuIds = [
        ['productId' => 'CFQ7TTC0KHS0', 'skuId' => '0004'],
        ['productId' => 'CFQ7TTC0P85B'],
        ['productId' => 'CFQ7TTC0KGQ8'],
        ['productId' => 'CFQ7TTC0K6L8'],
        ['productId' => 'CFQ7TTC0K5DJ'],
        ['productId' => 'CFQ7TTC10QFD'],
    ];
    return [
        ['A', json_encode(['ProductIds' => PLAN_PRODUCT_IDS])],
        ['B', json_encode(['productSkuIds' => $skuIds])],
    ];
}

/**
 * May this emerald response be cached/served as a plan result?
 * Only a 200 carrying a wrapper the app parser recognises
 * (src/subscription/plan.ts WRAPPER_KEYS, case-insensitive,
 * plus the captured recurrences field) with an array/dict
 * value — a scalar wrapper is a shape the parser calls
 * unknown, so serving/caching it would stick the banner on
 * "Couldn't check" for the cache hour. A bare list is the
 * parser's definitive empty answer. Failures are NEVER
 * cached (app parity, planCache.ts).
 */
function plan_response_cacheable(int $status, $data): bool
{
    if ($status !== 200 || !is_array($data)) {
        return false;
    }
    if ($data === [] || array_keys($data) === range(0, count($data) - 1)) {
        return true; // bare entitlement list (possibly empty)
    }
    $wrappers = ['entitlements', 'entitlementdetails', 'items',
        'results', 'data', 'recurrences'];
    foreach ($data as $k => $v) {
        if (is_string($k) && in_array(strtolower($k), $wrappers, true)
            && is_array($v)) {
            return true;
        }
    }
    return false;
}

/**
 * Does this emerald failure blame the token/session (as
 * opposed to throttling/outage/transport)? Any 4xx other than
 * 429 — not just 401/403: emerald can refuse a stale/poisoned
 * mp token or a revoked session with 400, and the old keeper
 * only invalidated the mp cache on 401/403, so a 400 repeated
 * identically on every tap until the cached token expired.
 * A 200 with an unrecognised/error shape is the same class.
 */
function plan_emerald_token_blaming(int $status, $data): bool
{
    if ($status === 200) {
        return !plan_response_cacheable($status, $data);
    }
    return $status >= 400 && $status < 500 && $status !== 429;
}

/** App attempt-loop stop rules (src/web/index.ts shouldStopAfter):
 * 429, 5xx, transport failure and non-4xx HTTP errors stop;
 * 4xx (not 429) and unparseable 200 advance to the next body. */
function plan_emerald_should_stop(int $status, $data): bool
{
    if (plan_response_cacheable($status, $data)) {
        return false;
    }
    return $status === 0 || $status === 429 || $status >= 500
        || ($status >= 300 && $status < 400);
}

/**
 * Emerald A/B attempts with bounded token recovery. Pure
 * orchestration (callables injected) so live-shaped failures
 * are testable offline:
 *   $attempt(variant, body): [status, data]
 *   $recover(mode): bool — mode 'remint' (invalidate mp cache,
 *     remint) or 'chain' (force chain refresh, then remint);
 *     returns whether the chain was refreshed along the way.
 *     The real recover may exit on mint/chain failure; the
 *     attempt log is mirrored into diag after every attempt so
 *     that exit still surfaces attempts + diag.
 * Recovery ladder, at most one rung each: a token that came
 * from cache is first reminted (cheap; the cached slot may be
 * poisoned in ways expiry cannot see); if emerald still
 * blames the token — or the token was already fresh — one
 * chain refresh + remint follows (dead-Sisu session whose
 * mint still issues tokens emerald refuses), unless the chain
 * was already refreshed this request / escalation cooldown
 * ($allowChain false). Stop-rule failures (429/5xx/0/3xx)
 * never recover: hammering a throttling/erroring emerald
 * with fresh tokens helps nothing.
 * Returns [data|null, attemptLog].
 */
function plan_run_attempts(
    callable $attempt,
    callable $recover,
    bool $tokenFromCache,
    bool $allowChain
): array {
    $attemptLog = [];
    $stage = $tokenFromCache ? 0 : 1; // 0 remint next, 1 chain next, 2 done
    while (true) {
        $allBlaming = true;
        foreach (plan_attempt_bodies() as [$variant, $body]) {
            [$status, $data] = $attempt($variant, $body);
            $entry = ['variant' => $variant, 'status' => $status];
            $err = upstream_error_code($data);
            if ($err !== null) {
                $entry['error'] = $err;
            }
            $keys = upstream_shape_keys($data);
            if ($keys !== []) {
                $entry['keys'] = $keys;
            }
            $attemptLog[] = $entry;
            keeper_diag_note('attempts', $attemptLog);
            if (plan_response_cacheable($status, $data)) {
                return [$data, $attemptLog];
            }
            if (plan_emerald_should_stop($status, $data)) {
                return [null, $attemptLog];
            }
            if (!plan_emerald_token_blaming($status, $data)) {
                $allBlaming = false;
            }
        }
        if (!$allBlaming) {
            return [null, $attemptLog];
        }
        if ($stage === 0) {
            $chainDone = $recover('remint');
            $stage = ($chainDone || !$allowChain) ? 2 : 1;
            continue;
        }
        if ($stage === 1 && $allowChain) {
            $recover('chain');
            $stage = 2;
            continue;
        }
        return [null, $attemptLog];
    }
}

function action_plan(): void
{
    $uid = require_session();
    // App parity (planCache.ts): a successful check is cached 1h
    // per account; failures never cached. Keeper previously hit
    // mint+emerald on every page load, racing the catalogue burst
    // on shared hosting and leaving the banner unknown all session
    // (owner live 2026-12-17).
    $cached = load_json_file(user_cache_path($uid, 'plan.enc'), user_wrap_key($uid));
    if ($cached !== null && ($cached['expiresAt'] ?? 0) > time()
        && plan_response_cacheable(200, $cached['raw'] ?? null)) {
        keeper_diag_note('planCache', 'hit');
        header('X-Keeper-Plan-Source: cache');
        json_out($cached['raw']);
    }
    if ($cached !== null && ($cached['expiresAt'] ?? 0) > time()) {
        // Unexpired but unusable shape: poisoned cache. Drop it
        // and check live instead of serving it until expiry.
        keeper_diag_note('planCache', 'invalid');
        shred_file(user_cache_path($uid, 'plan.enc'));
    } else {
        keeper_diag_note('planCache', 'miss');
    }
    $vault = require_vault($uid);
    $mp = ms_xsts_cached($uid, $vault, 'http://mp.microsoft.com/');
    $tokenFromCache = (keeper_diag()['xstsCache'] ?? '') === 'hit';
    // Chain escalation is bounded: never twice in one request
    // (require_vault/mint recovery may already have refreshed),
    // and at most once per PLAN_CHAIN_ESCALATION_COOLDOWN across
    // requests, so the frontend's backoff retries cannot rotate
    // the refresh token on every attempt.
    $allowChain = empty(keeper_diag()['chainRefreshed'])
        && chain_escalation_due(chain_state_load($uid), time());
    // Frozen emerald recipe (app src/web/index.ts): POST
    // entitlements/bulk?locale=en-US, mp-RP token, exactly four
    // headers, attempt A {ProductIds} then B {productSkuIds}.
    $cv = make_correlation_vector();
    [$data, $attemptLog] = plan_run_attempts(
        function (string $variant, string $body) use (&$mp, $cv): array {
            [$status, , $data] = http_json('POST',
                'https://emerald.xboxservices.com/xboxcomfd/entitlements/bulk?locale=en-US', [
                    'Authorization'    => xbl_auth_header($mp),
                    'Content-Type'     => 'application/json',
                    'x-ms-api-version' => '1.0',
                    'ms-cv'            => $cv,
                ], $body, true);
            klog('plan', 'attempt_' . $variant . '_status_' . $status);
            return [$status, $data];
        },
        function (string $mode) use ($uid, &$vault, &$mp): bool {
            keeper_diag_note('emeraldRecovery', $mode);
            klog('plan', 'emerald_token_blamed_' . $mode);
            if ($mode === 'chain') {
                chain_state_save($uid, ['lastEscalationAt' => time()]);
                $vault = vault_force_refresh($uid, $vault);
            }
            xsts_cache_invalidate($uid, 'http://mp.microsoft.com/');
            $mp = mint_xsts_recovering($uid, $vault, 'http://mp.microsoft.com/', true, true);
            return !empty(keeper_diag()['chainRefreshed']);
        },
        $tokenFromCache,
        $allowChain
    );
    if ($data !== null) {
        save_json_file(user_cache_path($uid, 'plan.enc'), [
            'raw' => $data, 'expiresAt' => time() + 3600,
        ], user_wrap_key($uid));
        header('X-Keeper-Plan-Source: live');
        json_out($data);
    }
    // Codes-only detail for the signed-in browser: attempt
    // variants/statuses/error codes/shape keys plus mint/chain
    // diagnostics. No token material, no upstream body.
    fail_with_diag('plan_check_failed', 502, 'plan', ['attempts' => $attemptLog]);
}
function action_xbox(): void
{
    $uid = require_session();
    require_same_origin();
    $input = read_json_body();
    $host = validated_host((string) ($input['host'] ?? ''), true);
    $path = (string) ($input['path'] ?? '');
    $method = strtoupper((string) ($input['method'] ?? 'GET'));
    if ($host === null || !path_is_clean($path)
        || !in_array($method, ['GET', 'POST', 'PUT', 'DELETE'], true)) {
        fail('bad_request', 400, 'xbox_proxy');
    }
    $vault = require_vault($uid);
    $url = 'https://' . $host . $path;
    $body = isset($input['body']) ? json_encode($input['body']) : null;
    // App sends NO auth to catalog.gamepass.com (sigl/v3 are
    // unauthenticated there); keeper attached XBL auth, which can
    // market/entitlement-filter the catalogue smaller than app.
    $headers = [];
    if ($host !== 'catalog.gamepass.com') {
        $web = ms_xsts_cached($uid, $vault, 'http://xboxlive.com');
        $headers['Authorization'] = xbl_auth_header($web);
    }
    $headers += [
        'x-xbl-contract-version' => '2',
        'Cache-Control' => 'no-store, must-revalidate, no-cache',
    ];
    // The app's WebApi sends per-endpoint contract/client headers
    // (xccs wants contract v4 + skillplatform for commands, v2 for
    // lists; the catalog v3 products door requires its calling-app
    // pair and refuses with MissingOrInvalidCallingAppName without
    // them). The page may pass values for an allowlist of header
    // NAMES only — Authorization and Host are never page-controlled.
    $allowedHeaders = ['x-xbl-contract-version', 'x-xbl-client-name',
        'x-xbl-client-type', 'x-xbl-client-version', 'skillplatform',
        'accept-language', 'ms-cv', 'calling-app-name',
        'calling-app-version', 'accept'];
    if (isset($input['headers']) && is_array($input['headers'])) {
        foreach ($input['headers'] as $hk => $hv) {
            $lk = strtolower((string) $hk);
            if (in_array($lk, $allowedHeaders, true) && is_string($hv)) {
                $headers[$lk] = $hv;
            }
        }
    }
    if ($body !== null) {
        $headers['Content-Type'] = 'application/json';
    }
    [$status, , $data, $raw] = http_json($method, $url, $headers, $body);
    http_response_code($status);
    header('Content-Type: application/json');
    header('Cache-Control: no-store');
    echo $data !== null ? json_encode($data) : $raw;
    exit;
}

function action_gssv(): void
{
    $uid = require_session();
    require_same_origin();
    $input = read_json_body();
    $offering = (string) ($input['offering'] ?? '');
    $host = validated_host((string) ($input['host'] ?? ''), false);
    $path = (string) ($input['path'] ?? '');
    $method = strtoupper((string) ($input['method'] ?? 'GET'));
    // Data-plane paths: session signalling for both offerings,
    // plus the cloud catalog reads the Xcloud tab is built on —
    // the app fetches /v2/titles and its MRU list from the region
    // host with this same streaming token. The catalog paths are
    // xcloud-only and matched exactly (a query string is allowed;
    // no other /v2/ path is admitted).
    $sessionPath = strpos($path, '/v5/sessions/') === 0;
    $catalogPath = $offering === 'xcloud'
        && ($path === '/v2/titles'
            || strpos($path, '/v2/titles?') === 0
            || $path === '/v2/titles/mru'
            || strpos($path, '/v2/titles/mru?') === 0);
    if (!in_array($offering, ['xcloud', 'xhome'], true)
        || $host === null
        || (!$sessionPath && !$catalogPath)
        || !path_is_clean($path)
        || !in_array($method, ['GET', 'POST', 'PUT', 'DELETE'], true)) {
        fail('bad_request', 400, 'gssv_proxy');
    }
    $vault = require_vault($uid);
    $gsToken = gssv_token($uid, $vault, $offering, $input);
    $url = 'https://' . $host . $path;
    $body = isset($input['body']) ? json_encode($input['body']) : null;
    $headers = [
        'Authorization' => 'Bearer ' . $gsToken,
        'Cache-Control' => 'no-store, must-revalidate, no-cache',
    ];
    // Session creation carries an X-MS-Device-Info header (a static
    // client description, not a secret); allow that and Accept.
    if (isset($input['headers']) && is_array($input['headers'])) {
        foreach ($input['headers'] as $hk => $hv) {
            $lk = strtolower((string) $hk);
            if (in_array($lk, ['x-ms-device-info', 'accept'], true) && is_string($hv)) {
                $headers[$lk] = $hv;
            }
        }
    }
    if ($body !== null) {
        $headers['Content-Type'] = 'application/json';
    }
    [$status, $respHeaders, $data, $raw] = http_json($method, $url, $headers, $body);
    // Session-create failures carried no stage/status the page
    // could show (a bare upstream body, or non-JSON): attach
    // codes-only diag (stage + upstream status + sanitised error
    // code + token-cache facts; never the body or any token).
    if ($status >= 400 && $method === 'POST'
        && preg_match('#^/v5/sessions/(cloud|home)/play$#', $path) === 1) {
        $diag = keeper_diag();
        $diag['stage'] = 'session_create';
        $diag['upstreamStatus'] = $status;
        $code = upstream_error_code($data);
        if ($code !== null) {
            $diag['upstreamError'] = $code;
        }
        $out = is_array($data) ? $data : ['error' => 'session_create_failed'];
        if (!isset($out['diag'])) {
            $out['diag'] = $diag;
        }
        http_response_code($status);
        header('Content-Type: application/json');
        header('Cache-Control: no-store');
        echo json_encode($out);
        exit;
    }
    http_response_code($status);
    header('Content-Type: application/json');
    header('Cache-Control: no-store');
    // Signalling answers are often EMPTY 2xx (POST /sdp, /ice,
    // keepalive; GET polls until exchangeResponse exists) — the
    // app reads '' and keeps polling. Echoing the empty body with
    // a JSON content-type made the page's JSON guard throw
    // unparseable_response at [sendSDPOffer] (live 2026-12-17).
    // Normalise empty success to {}; a non-JSON body (HTML error
    // page, truncated text) becomes a codes-only diag error —
    // stage/status/content-type/body-shape, never body content
    // (SDP/token material must not ride along).
    if ($data === null && $status >= 200 && $status < 300 && trim($raw) === '') {
        http_response_code(200);
        header('Content-Type: application/json');
        header('Cache-Control: no-store');
        echo '{}';
        exit;
    }
    if ($data === null && trim($raw) !== '') {
        $diag = keeper_diag();
        $diag['stage'] = 'gssv_proxy';
        $diag['upstreamStatus'] = $status;
        $ct = $respHeaders['content-type'] ?? '';
        if (is_string($ct) && preg_match('#^[a-z0-9.+-]+/[a-z0-9.+-]+#i', $ct, $m) === 1) {
            $diag['upstreamContentType'] = strtolower($m[0]);
        }
        $diag['bodyBytes'] = strlen($raw);
        $diag['bodyShape'] = str_starts_with(ltrim($raw), '<') ? 'html' : 'text';
        http_response_code($status >= 400 ? $status : 502);
        header('Content-Type: application/json');
        header('Cache-Control: no-store');
        echo json_encode(['error' => 'upstream_non_json', 'diag' => $diag]);
        exit;
    }
    echo $data !== null ? json_encode($data) : '{}';
    exit;
}

/**
 * Region IP the /connect handshake must mint/reuse its GSSV token
 * under. The app holds ONE streaming token (minted with the
 * force-region x-forwarded-for) and uses it for create, state and
 * sendMSALAuth alike. The keeper split that invariant: create/state
 * arrive via action_gssv carrying forceRegionIp, but the page's
 * streamconnect call did not — harmless while the token cache
 * ignored region (the Korea-minted token was reused), fatal once
 * the cache was keyed by region IP (d18407e, 2026-12-16): connect
 * then saw wantIp='' against a Korea cache entry, reminted WITHOUT
 * x-forwarded-for from the hosting egress, clobbered the cache, and
 * POSTed /connect with a token from a different market/region set
 * than the session was created under -> upstream refused ->
 * connect_failed (owner live 2026-12-17, Retro Classics; played
 * fine 2026-12-10). An explicit forceRegionIp in the input always
 * wins (including '' = deliberately unforced); when the key is
 * absent the session's own cached region is inherited, so even a
 * stale cached page bundle connects with the session's token.
 * Pure, so tests can pin the decision table.
 */
function streamconnect_region_ip(array $input, ?array $cached): string
{
    if (array_key_exists('forceRegionIp', $input)
        && is_string($input['forceRegionIp'])) {
        return $input['forceRegionIp'];
    }
    $ip = $cached['forceRegionIp'] ?? '';
    return is_string($ip) ? $ip : '';
}

/** Mint (and briefly cache in the session record) a GSSV streaming token. */
function gssv_token(string $uid, array &$vault, string $offering, array $input,
    bool $inheritCachedRegion = false): string
{
    // The streaming token is account material: cached per account,
    // encrypted under that account's wrap key.
    $cacheFile = user_cache_path($uid, 'gs_' . $offering . '.enc');
    $cached = load_json_file($cacheFile, user_wrap_key($uid));
    // Only /connect inherits the cached region (see
    // streamconnect_region_ip): regions/catalogue/session calls
    // always state the current setting, so a Korea -> Default
    // change still remints unforced there.
    $wantIp = $inheritCachedRegion
        ? streamconnect_region_ip($input, $cached)
        : ((!empty($input['forceRegionIp']) && is_string($input['forceRegionIp']))
            ? $input['forceRegionIp'] : '');
    keeper_diag_note('gsRegionForced', $wantIp !== '' ? 'yes' : 'no');
    if ($cached !== null && ($cached['expiresAt'] ?? 0) > time() + 60
        && !empty($cached['gsToken'])
        && ($cached['forceRegionIp'] ?? '') === $wantIp) {
        keeper_diag_note('gsCache', 'hit');
        return $cached['gsToken'];
    }
    keeper_diag_note('gsCache', 'miss');
    $xsts = mint_xsts_recovering($uid, $vault, 'http://gssv.xboxlive.com/', false, false);
    $headers = [
        'Content-Type'  => 'application/json',
        'Cache-Control' => 'no-store, must-revalidate, no-cache',
        'x-gssv-client' => 'XboxComBrowser',
    ];
    if ($wantIp !== '') {
        $headers['x-forwarded-for'] = $wantIp;
    }
    // Mirror the app's getStreamToken callers: cloud mints against
    // the xgpuweb offering first and falls back to xgpuwebf2p; the
    // offering label is both the host label and the offeringId.
    $labels = $offering === 'xcloud' ? ['xgpuweb', 'xgpuwebf2p'] : ['xhome'];
    $data = null;
    $status = 0;
    foreach ($labels as $label) {
        [$status, , $data] = http_json('POST',
            'https://' . $label . '.gssv-play-prod.xboxlive.com/v2/login/user',
            $headers, json_encode(['token' => $xsts['Token'], 'offeringId' => $label]));
        if ($status === 200 && is_array($data) && !empty($data['gsToken'])) {
            keeper_diag_note('gsOffering', $label);
            break;
        }
        $data = null;
    }
    keeper_diag_note('gsMintStatus', $status);
    // A-10: durationInSeconds is required too — validity derives from it.
    need($status === 200 && is_array($data) && !empty($data['gsToken'])
        && isset($data['durationInSeconds']) && (int) $data['durationInSeconds'] > 0, 'StreamingToken');
    $ttl = (int) $data['durationInSeconds'];
    save_json_file($cacheFile, [
        'gsToken'          => $data['gsToken'],
        'expiresAt'        => time() + $ttl,
        // Region endpoints are not secret (they are hostnames the
        // page must call through this proxy); the token is.
        'offeringSettings' => $data['offeringSettings'] ?? null,
        'market'           => $data['market'] ?? null,
        'forceRegionIp'    => $wantIp,
    ], user_wrap_key($uid));
    return $data['gsToken'];
}

/** Region list for an offering (from the GSSV login response). */
function action_streamregions(): void
{
    $uid = require_session();
    require_same_origin();
    $input = read_json_body();
    $offering = (string) ($input['offering'] ?? 'xcloud');
    if (!in_array($offering, ['xcloud', 'xhome'], true)) {
        fail('bad_request', 400, 'streamregions');
    }
    $vault = require_vault($uid);
    gssv_token($uid, $vault, $offering, $input); // ensures the login happened
    $cached = load_json_file(user_cache_path($uid, 'gs_' . $offering . '.enc'),
        user_wrap_key($uid));
    $regions = $cached['offeringSettings']['regions'] ?? [];
    json_out(['regions' => is_array($regions) ? $regions : [], 'market' => $cached['market'] ?? null]);
}

/**
 * The console-transfer (MSAL) exchange + GSSV /connect call, done
 * entirely server-side: the lpt never reaches the browser.
 * Mirrors exchangeRefreshTokenForXcloudTransferToken +
 * sendMSALAuth in the app, including A-12's discipline (cache the
 * lpt for its expires_in; persist a rotated refresh token at once)
 * and the v6.3.22 validator lesson: the success reply is
 * {lpt, refresh_token, user_id} — lpt is the ONLY required field.
 */
function action_streamconnect(): void
{
    $uid = require_session();
    require_same_origin();
    $input = read_json_body();
    $offering = (string) ($input['offering'] ?? '');
    $host = validated_host((string) ($input['host'] ?? ''), false);
    $sessionId = (string) ($input['sessionId'] ?? '');
    $type = $offering === 'xcloud' ? 'cloud' : 'home';
    if (!in_array($offering, ['xcloud', 'xhome'], true)
        || $host === null
        || !preg_match('/^[A-Za-z0-9\-]+$/', $sessionId)) {
        fail('bad_request', 400, 'streamconnect');
    }
    $vault = require_vault($uid);
    keeper_diag_note('connectStage', 'lpt');

    // The lpt is account material: per-account cache, account key.
    $cacheFile = user_cache_path($uid, 'lpt.enc');
    $cached = load_json_file($cacheFile, user_wrap_key($uid));
    $lpt = null;
    if ($cached !== null && ($cached['expiresAt'] ?? 0) > time() + 60 && !empty($cached['lpt'])) {
        $lpt = $cached['lpt'];
    } else {
        $body = http_build_query([
            'client_id'     => APP_ID,
            'grant_type'    => 'refresh_token',
            'scope'         => 'service::http://Passport.NET/purpose::PURPOSE_XBOX_CLOUD_CONSOLE_TRANSFER_TOKEN',
            'refresh_token' => $vault['refreshToken'],
            'code'          => '',
            'code_verifier' => '',
            'redirect_uri'  => '',
        ]);
        [$status, , $data] = http_json('POST', 'https://login.live.com/oauth20_token.srf', [
            'Content-Type'  => 'application/x-www-form-urlencoded',
            'Cache-Control' => 'no-store, must-revalidate, no-cache',
        ], $body);
        need($status === 200 && is_array($data) && !empty($data['lpt']), 'MsalToken');
        $lpt = $data['lpt'];
        if (!empty($data['refresh_token']) && $data['refresh_token'] !== $vault['refreshToken']) {
            // Persist under the vault lock, re-loading first so a
            // concurrent refresh's newer state is never clobbered
            // by this request's older copy (review H-2).
            $rotated = $data['refresh_token'];
            with_user_lock($uid, function () use ($uid, $rotated): void {
                $fresh = vault_load($uid);
                if ($fresh !== null && ($fresh['refreshToken'] ?? '') !== $rotated) {
                    $fresh['refreshToken'] = $rotated;
                    vault_save($uid, $fresh);
                }
            });
            $vault['refreshToken'] = $rotated;
        }
        $ttl = isset($data['expires_in']) ? (int) $data['expires_in'] : 0;
        if ($ttl > 0) {
            save_json_file($cacheFile, ['lpt' => $lpt, 'expiresAt' => time() + $ttl], user_wrap_key($uid));
        }
    }

    keeper_diag_note('connectStage', 'gssv_token');
    // Inherit the session's cached region when the page did not
    // state one: /connect must present the same token family the
    // session was created under (see streamconnect_region_ip).
    $gsToken = gssv_token($uid, $vault, $offering, $input, true);
    $url = 'https://' . $host
        . '/v5/sessions/' . $type . '/' . $sessionId . '/connect';
    keeper_diag_note('connectStage', 'connect_post');
    [$status, , $data] = http_json('POST', $url, [
        'Authorization' => 'Bearer ' . $gsToken,
        'Content-Type'  => 'application/json',
        'Cache-Control' => 'no-store, must-revalidate, no-cache',
    ], json_encode(['userToken' => $lpt]));
    if ($status < 200 || $status >= 300) {
        klog('stream', 'connect_status_' . $status);
        // Codes-only diag: stage, upstream status, sanitised
        // upstream error code, token-cache facts. No body, no
        // token material — the page shows these in the alert so a
        // live failure is diagnosable from a screenshot.
        keeper_diag_note('connectStatus', $status);
        $code = upstream_error_code($data);
        if ($code !== null) {
            keeper_diag_note('connectError', $code);
        }
        fail_with_diag('connect_failed', 502, 'streamconnect');
    }
    json_out(['connected' => true]);
}

function action_logout(): void
{
    // Review C-2: logout destroys custody material, so it requires
    // a valid session like every other custody operation — an
    // unauthenticated logout let anyone on the internet wipe the
    // owner's sign-in with a single request. Multi-user: it
    // destroys ONLY the caller's account — vault, wrap key,
    // streaming caches, sessions and handoff links of that
    // account; every other account is untouched, as are the
    // shared device key and other accounts' pending sign-ins.
    $uid = require_session();
    require_same_origin();
    // Delta re-review: the destroy sequence runs under the
    // account's lock, with the session re-validated inside it, so
    // a concurrent custody mutation (a refresh save, a completing
    // sign-in for this account) cannot interleave with — or
    // resurrect state after — the wipe.
    with_user_lock($uid, function () use ($uid): void {
        if (require_session() !== $uid) {
            fail('not_signed_in', 401, 'session');
        }
        handoff_destroy_user($uid);
        session_destroy_user($uid);
        user_destroy($uid);
    });
    klog('auth', 'logout');
    json_out(['signedIn' => false]);
}

/**
 * Codes-only stream diagnostics store (2026-12-17: web Retro stuck
 * at Connecting on the owner's iPhone; session/SDP/ICE exchange
 * succeed and the player bundle swallows every WebRTC error, so
 * the failure stage was invisible). The page posts flat
 * stage/state/count events; they are kept per account, short-lived
 * (2 h, 300 events), and read back by the signed-in account only.
 * Validation is an allowlist shape: flat scalars, short code-like
 * strings — SDP, candidate addresses, ufrag/pwd, fingerprints and
 * tokens cannot fit the shape and are rejected, never stored.
 */
function streamdiag_path(string $uid): string
{
    return user_dir($uid) . '/streamdiag.json';
}
function streamdiag_clean_event($event): ?array
{
    if (!is_array($event) || count($event) > 40) {
        return null;
    }
    $clean = [];
    foreach ($event as $k => $v) {
        if (!is_string($k) || preg_match('/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/', $k) !== 1) {
            return null;
        }
        if (is_bool($v) || is_int($v)) {
            $clean[$k] = $v;
        } elseif (is_float($v) && is_finite($v)) {
            $clean[$k] = $v;
        } elseif (is_string($v)
            && preg_match('/^[A-Za-z0-9_.\-+]{1,48}(,[A-Za-z0-9_.\-+]{1,24})*$/', $v) === 1) {
            $clean[$k] = $v;
        } else {
            return null;
        }
    }
    if (!isset($clean['stage']) || !is_string($clean['stage'])) {
        return null;
    }
    return $clean;
}
function streamdiag_load(string $uid): array
{
    // Plain JSON on purpose: codes/counts only, no custody
    // material — load_json_file() is the encrypted-vault reader
    // and would (correctly) refuse this file.
    $raw = @file_get_contents(streamdiag_path($uid));
    $data = $raw === false ? null : json_decode($raw, true);
    if (!is_array($data)) {
        $data = null;
    }
    $events = ($data !== null && isset($data['events']) && is_array($data['events']))
        ? $data['events'] : [];
    $cutoff = time() - 7200;
    return array_values(array_filter($events, function ($e) use ($cutoff) {
        return is_array($e) && isset($e['at']) && is_int($e['at']) && $e['at'] >= $cutoff;
    }));
}
function action_streamdiag(): void
{
    $uid = require_session();
    require_same_origin();
    $input = read_json_body();
    $event = streamdiag_clean_event($input['event'] ?? null);
    if ($event === null) {
        fail('bad_request', 400, 'streamdiag');
    }
    $path = streamdiag_path($uid);
    $fh = fopen($path, 'c+');
    if ($fh === false) {
        fail('internal_error', 500, 'streamdiag');
    }
    flock($fh, LOCK_EX);
    $events = streamdiag_load($uid);
    $events[] = ['at' => time(), 'event' => $event];
    if (count($events) > 300) {
        $events = array_slice($events, -300);
    }
    ftruncate($fh, 0);
    rewind($fh);
    fwrite($fh, json_encode(['events' => $events]));
    fflush($fh);
    flock($fh, LOCK_UN);
    fclose($fh);
    @chmod($path, 0600);
    json_out(['stored' => true, 'count' => count($events)]);
}
function action_streamdiagread(): void
{
    $uid = require_session();
    json_out(['events' => streamdiag_load($uid)]);
}

/** Beacon session delete on pagehide: the page is going away, so
 * fetch cannot be trusted to finish; sendBeacon (text/plain JSON,
 * same-origin, session cookie) lands here and the keeper performs
 * the upstream DELETE with the account's streaming token. Strict
 * shape: offering vocabulary, validated Xbox host, session id
 * charset. Always 204 — a beacon cannot read a response anyway,
 * and a failed delete is recovered by the overwrite-retry path. */
function action_streamstop(): void
{
    $uid = require_session();
    require_same_origin();
    $input = read_json_body();
    $offering = (string) ($input['offering'] ?? '');
    $host = validated_host((string) ($input['host'] ?? ''), false);
    $sessionId = (string) ($input['sessionId'] ?? '');
    if (!in_array($offering, ['xcloud', 'xhome'], true)
        || $host === null
        || preg_match('/^[A-Za-z0-9._-]{1,128}$/', $sessionId) !== 1) {
        fail('bad_request', 400, 'streamstop');
    }
    $vault = require_vault($uid);
    $gsToken = gssv_token($uid, $vault, $offering, $input);
    $type = $offering === 'xcloud' ? 'cloud' : 'home';
    http_json('DELETE',
        'https://' . $host . '/v5/sessions/' . $type . '/' . $sessionId,
        ['Authorization' => 'Bearer ' . $gsToken,
         'Cache-Control' => 'no-store, must-revalidate, no-cache'],
        null, true);
    http_response_code(204);
    header('Cache-Control: no-store');
    exit;
}

function read_json_body(): array
{
    $raw = file_get_contents('php://input');
    $data = json_decode($raw === false ? '' : $raw, true);
    return is_array($data) ? $data : [];
}

// ---------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------

$action = $_GET['action'] ?? '';
try {
    // A pre-multi-user data directory migrates on first touch,
    // whichever action arrives first (see migrate_legacy()).
    migrate_legacy();
    // Review H-1: state-changing actions are POST-only. (session
    // and plan change no custody state; plan still requires a valid
    // session. Delta re-review: streamregions is POST-only too —
    // it can trigger a GSSV login, which mints and caches a
    // streaming token, so it is treated as state-changing.)
    $stateChanging = ['start', 'complete', 'xbox', 'gssv', 'streamconnect', 'logout', 'streamregions', 'handoff', 'streamdiag', 'streamstop'];
    if (in_array($action, $stateChanging, true)) {
        require_post();
    }
    switch ($action) {
        case 'start':    action_start();    break;
        case 'complete': action_complete(); break;
        case 'handoff':  action_handoff();  break;
        // adopt is deliberately NOT state-changing at the router:
        // it is a link tap (GET). Its custody mutation is guarded
        // by the unguessable single-use token itself, the burn and
        // the vault lock inside action_adopt.
        case 'adopt':    action_adopt();    break;
        case 'session':  action_session();  break;
        case 'plan':     action_plan();     break;
        case 'xbox':     action_xbox();     break;
        case 'gssv':     action_gssv();     break;
        case 'streamconnect': action_streamconnect(); break;
        case 'streamregions': action_streamregions(); break;
        case 'logout':   action_logout();   break;
        case 'streamdiag':     action_streamdiag();     break;
        case 'streamdiagread': action_streamdiagread(); break;
        case 'streamstop': action_streamstop(); break;
        default:
            fail('unknown_action', 404, 'router');
    }
} catch (Throwable $e) {
    // Message-only logging: exception messages in this file never
    // contain token material (fail/http layers log codes only), but
    // keep the response opaque regardless.
    klog('error', 'uncaught');
    json_out(['error' => 'internal_error'], 500);
}
