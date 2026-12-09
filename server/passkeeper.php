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
 * Actions (POST JSON unless noted; same-origin only):
 *   ?action=start     -> {authUrl}            begin sign-in
 *   ?action=complete  {redirectUrl}           finish sign-in (paste-back)
 *   ?action=session   -> {signedIn}           (GET ok)
 *   ?action=plan      -> emerald raw JSON     plan banner data
 *   ?action=xbox      {host,path,method,body?}  allowlisted API proxy
 *   ?action=gssv      {offering,host,path,method,body?} stream signalling proxy
 *   ?action=logout    -> destroys vault + session
 */

declare(strict_types=1);

// ---------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------

const APP_ID       = '000000004c20a908';           // src/xal/index.ts _app
const TITLE_ID     = '328178078';
const REDIRECT_URI = 'ms-xal-000000004c20a908://auth';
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
    return $dir;
}

function vault_path(): string  { return data_dir() . '/vault.enc'; }
function key_path(): string    { return data_dir() . '/vault.key'; }
function device_path(): string { return data_dir() . '/device.enc'; }
function log_path(): string    { return data_dir() . '/keeper.log'; }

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
    json_out(['error' => $code], $status);
}

// ---------------------------------------------------------------------
// Encryption at rest (AES-256-GCM; key file 0600, outside web root
// when PASSKEEPER_DATA_DIR points there). The vault and the device
// key share the same wrapping key but live in separate files.
// ---------------------------------------------------------------------

function wrap_key(): string
{
    $path = key_path();
    if (is_file($path)) {
        $raw = file_get_contents($path);
        $key = $raw === false ? '' : b64url_decode(trim($raw));
        if (strlen($key) === 32) {
            return $key;
        }
    }
    $key = random_bytes(32);
    file_put_contents($path, b64url_encode($key), LOCK_EX);
    chmod($path, 0600);
    return $key;
}

function encrypt_to_file(string $path, string $plaintext): void
{
    $key = wrap_key();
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
    file_put_contents($path, $blob, LOCK_EX);
    chmod($path, 0600);
}

function decrypt_from_file(string $path): ?string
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
        wrap_key(),
        OPENSSL_RAW_DATA,
        b64url_decode($blob['iv']),
        b64url_decode($blob['tag'])
    );
    return $plain === false ? null : $plain;
}

function load_json_file(string $path): ?array
{
    $plain = decrypt_from_file($path);
    if ($plain === null) {
        return null;
    }
    $data = json_decode($plain, true);
    return is_array($data) ? $data : null;
}

function save_json_file(string $path, array $data): void
{
    encrypt_to_file($path, json_encode($data));
}

// ---------------------------------------------------------------------
// Device key (EC P-256) + Xbox proof-of-possession signing.
// In the app this lives in the native XalManager module; on web the
// keeper is the only place it can live. The key is generated once,
// stored encrypted, and bound to the vault: logout deletes both.
// ---------------------------------------------------------------------

function device_key(): array
{
    $stored = load_json_file(device_path());
    if ($stored !== null && isset($stored['jwk']['x'], $stored['jwk']['y'], $stored['pem'])) {
        return $stored;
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
    $x = str_pad($details['ec']['x'], 32, "\x00", STR_PAD_LEFT);
    $y = str_pad($details['ec']['y'], 32, "\x00", STR_PAD_LEFT);
    $record = [
        'pem' => $pem,
        'jwk' => [
            'use' => 'sig',
            'alg' => 'ES256',
            'kty' => 'EC',
            'crv' => 'P-256',
            'x'   => b64url_encode($x),
            'y'   => b64url_encode($y),
        ],
    ];
    save_json_file(device_path(), $record);
    return $record;
}

/** DER-encoded ECDSA signature -> raw r||s (64 bytes for P-256). */
function ecdsa_der_to_raw(string $der): string
{
    $offset = 0;
    $readLen = function () use ($der, &$offset): int {
        $b = ord($der[$offset++]);
        if ($b < 0x80) {
            return $b;
        }
        $n = $b & 0x7f;
        $len = 0;
        for ($i = 0; $i < $n; $i++) {
            $len = ($len << 8) | ord($der[$offset++]);
        }
        return $len;
    };
    if (ord($der[$offset++]) !== 0x30) {
        fail('crypto_failed', 500, 'der');
    }
    $readLen(); // sequence length
    $ints = [];
    for ($k = 0; $k < 2; $k++) {
        if (ord($der[$offset++]) !== 0x02) {
            fail('crypto_failed', 500, 'der');
        }
        $len = $readLen();
        $ints[] = substr($der, $offset, $len);
        $offset += $len;
    }
    $out = '';
    foreach ($ints as $int) {
        $int = ltrim($int, "\x00");
        $out .= str_pad($int, 32, "\x00", STR_PAD_LEFT);
    }
    return $out;
}

/**
 * The Xbox proof-of-possession Signature header, byte-identical to
 * the native XalManager's: base64( version(4B BE, 0) ||
 * filetime(8B BE) || rawSig ), where rawSig signs SHA-256 of
 * version || filetime || METHOD\0 || path+query\0 || auth\0 || body\0.
 */
function xbox_sign(string $url, string $authorization, string $body): string
{
    $key = device_key();
    $parts = parse_url($url);
    $path = ($parts['path'] ?? '/') . (isset($parts['query']) ? '?' . $parts['query'] : '');

    $filetime = (time() + 11644473600) * 10000000;
    $ts = pack('NN', intdiv($filetime, 4294967296), $filetime % 4294967296);
    $version = pack('N', 0);

    $toSign = $version . $ts
        . 'POST' . "\x00"
        . $path . "\x00"
        . $authorization . "\x00"
        . $body . "\x00";

    $der = '';
    $ok = openssl_sign(hash('sha256', $toSign, true), $der, $key['pem'], OPENSSL_ALGO_SHA256);
    if (!$ok) {
        fail('crypto_failed', 500, 'sign');
    }
    return base64_encode($version . $ts . ecdsa_der_to_raw($der));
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

function http_request(string $method, string $url, array $headers, ?string $body): array
{
    $ch = curl_init($url);
    $hdrs = [];
    foreach ($headers as $k => $v) {
        $hdrs[] = $k . ': ' . $v;
    }
    curl_setopt_array($ch, [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_CUSTOMREQUEST  => $method,
        CURLOPT_HTTPHEADER     => $hdrs,
        CURLOPT_TIMEOUT        => HTTP_TIMEOUT,
        CURLOPT_HEADER         => true,
    ]);
    if ($body !== null) {
        curl_setopt($ch, CURLOPT_POSTFIELDS, $body);
    }
    $raw = curl_exec($ch);
    if ($raw === false) {
        $errno = curl_errno($ch);
        curl_close($ch);
        klog('http', 'transport_error errno=' . $errno);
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
    return [$status, $respHeaders, $respBody];
}

function http_json(string $method, string $url, array $headers, ?string $body): array
{
    [$status, $headers, $raw] = http_request($method, $url, $headers, $body);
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

function ms_device_token(): array
{
    $key = device_key();
    $payload = [
        'Properties' => [
            'AuthMethod'   => 'ProofOfPossession',
            'Id'           => '{' . uuid4() . '}',
            'DeviceType'   => 'Android',
            'SerialNumber' => '{' . uuid4() . '}',
            'Version'      => '15.0',
            'ProofKey'     => $key['jwk'],
        ],
        'RelyingParty' => 'http://auth.xboxlive.com',
        'TokenType'    => 'JWT',
    ];
    $body = json_encode($payload);
    $url = 'https://device.auth.xboxlive.com/device/authenticate';
    [$status, , $data] = http_json('POST', $url, [
        'x-xbl-contract-version' => '1',
        'Cache-Control'          => 'no-store, must-revalidate, no-cache',
        'Signature'              => xbox_sign($url, '', $body),
        'Content-Type'           => 'application/json',
    ], $body);
    need($status === 200 && is_jwt_part($data), 'DeviceToken');
    return $data;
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
    $body = json_encode($payload);
    $url = 'https://sisu.xboxlive.com/authenticate';
    [$status, $headers, $data] = http_json('POST', $url, [
        'x-xbl-contract-version' => '1',
        'Cache-Control'          => 'no-store, must-revalidate, no-cache',
        'Signature'              => xbox_sign($url, '', $body),
        'Content-Type'           => 'application/json',
    ], $body);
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
    ], $body);
    need($status === 200 && is_array($data)
        && !empty($data['access_token']) && !empty($data['refresh_token']), 'UserToken');
    return $data;
}

function ms_refresh_user_token(string $refreshToken): array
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
    ], $body);
    need($status === 200 && is_array($data) && !empty($data['access_token']), 'UserTokenRefresh');
    return $data;
}

function ms_sisu_authorize(string $accessToken, array $deviceToken, ?string $sessionId): array
{
    $key = device_key();
    $payload = [
        'AccessToken'       => 't=' . $accessToken,
        'AppId'             => APP_ID,
        'DeviceToken'       => $deviceToken['Token'],
        'Sandbox'           => 'RETAIL',
        'SiteName'          => 'user.auth.xboxlive.com',
        'UseModernGamertag' => true,
        'ProofKey'          => $key['jwk'],
    ];
    if ($sessionId !== null && $sessionId !== '') {
        $payload['SessionId'] = $sessionId;
    }
    $body = json_encode($payload);
    $url = 'https://sisu.xboxlive.com/authorize';
    [$status, , $data] = http_json('POST', $url, [
        'x-xbl-contract-version' => '1',
        'Cache-Control'          => 'no-store, must-revalidate, no-cache',
        'Signature'              => xbox_sign($url, '', $body),
        'Content-Type'           => 'application/json',
    ], $body);
    // Exactly the app's validateSisuTokenData: all three parts,
    // Token + parseable NotAfter each (A-09).
    need($status === 200 && is_array($data)
        && is_jwt_part($data['UserToken'] ?? null)
        && is_jwt_part($data['TitleToken'] ?? null)
        && is_jwt_part($data['AuthorizationToken'] ?? null), 'SisuToken');
    return $data;
}

function ms_xsts(array $sisuToken, string $relyingParty): array
{
    $payload = [
        'Properties' => [
            'SandboxId'  => 'RETAIL',
            'UserTokens' => [$sisuToken['UserToken']['Token']],
        ],
        'RelyingParty' => $relyingParty,
        'TokenType'    => 'JWT',
    ];
    $body = json_encode($payload);
    $url = 'https://xsts.auth.xboxlive.com/xsts/authorize';
    [$status, , $data] = http_json('POST', $url, [
        'x-xbl-contract-version' => '1',
        'Cache-Control'          => 'no-store, must-revalidate, no-cache',
        'Signature'              => xbox_sign($url, '', $body),
        'Content-Type'           => 'application/json',
    ], $body);
    need($status === 200 && is_jwt_part($data), 'XstsToken');
    return $data;
}

function xbl_auth_header(array $xsts): string
{
    $uhs = $xsts['DisplayClaims']['xui'][0]['uhs'] ?? '';
    return 'XBL3.0 x=' . $uhs . ';' . $xsts['Token'];
}

// ---------------------------------------------------------------------
// Vault: the ONLY long-life material. {refreshToken, sisuToken,
// sisuSessionId, updatedAt}. Everything else is minted on demand and
// cached in memory of the request only (PHP is per-request; short
// caches live in the session record below, never the refresh token).
// ---------------------------------------------------------------------

function vault_load(): ?array
{
    return load_json_file(vault_path());
}

function vault_save(array $vault): void
{
    $vault['updatedAt'] = time();
    save_json_file(vault_path(), $vault);
}

function vault_destroy(): void
{
    foreach ([vault_path(), device_path()] as $p) {
        if (is_file($p)) {
            // Overwrite before unlink: shared hosting, best effort.
            $len = filesize($p);
            if ($len > 0) {
                file_put_contents($p, random_bytes($len));
            }
            unlink($p);
        }
    }
}

/** Ensure the vault's Sisu token is fresh; refresh the chain if not. */
function vault_fresh_sisu(array $vault): array
{
    $sisu = $vault['sisuToken'] ?? null;
    $fresh = false;
    if (is_array($sisu)) {
        $fresh = true;
        foreach (['TitleToken', 'UserToken', 'AuthorizationToken'] as $part) {
            $na = $sisu[$part]['NotAfter'] ?? null;
            if (!is_string($na) || strtotime($na) === false || strtotime($na) < time() + 60) {
                $fresh = false;
                break;
            }
        }
    }
    if ($fresh) {
        return $vault;
    }
    $user = ms_refresh_user_token($vault['refreshToken']);
    // A-12 discipline (app v6.3.29): a rotated refresh token replaces
    // the stored one immediately; the old one may already be dead.
    if (!empty($user['refresh_token']) && $user['refresh_token'] !== $vault['refreshToken']) {
        $vault['refreshToken'] = $user['refresh_token'];
    }
    $device = ms_device_token();
    $vault['sisuToken'] = ms_sisu_authorize(
        $user['access_token'],
        $device,
        $vault['sisuSessionId'] ?? null
    );
    vault_save($vault);
    klog('auth', 'chain_refreshed');
    return $vault;
}

function require_vault(): array
{
    $vault = vault_load();
    if ($vault === null || empty($vault['refreshToken'])) {
        fail('not_signed_in', 401, 'session');
    }
    return vault_fresh_sisu($vault);
}

// ---------------------------------------------------------------------
// Browser session: a random id in an HttpOnly cookie; the id itself
// is stored only as a SHA-256 filename. The session record carries
// NO token material — it only proves "this browser completed
// sign-in while the vault exists".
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

function session_start_new(): void
{
    $id = bin2hex(random_bytes(32));
    file_put_contents(session_path($id), json_encode(['createdAt' => time()]), LOCK_EX);
    setcookie(SESSION_COOKIE, $id, [
        'expires'  => time() + SESSION_TTL,
        'path'     => '/',
        'secure'   => true,
        'httponly' => true,
        'samesite' => 'Lax',
    ]);
}

function session_valid(): bool
{
    $id = session_id_from_cookie();
    if ($id === null) {
        return false;
    }
    $p = session_path($id);
    if (!is_file($p)) {
        return false;
    }
    $rec = json_decode((string) file_get_contents($p), true);
    return is_array($rec) && (time() - ($rec['createdAt'] ?? 0)) < SESSION_TTL
        && vault_load() !== null;
}

function session_destroy(): void
{
    $id = session_id_from_cookie();
    if ($id !== null && is_file(session_path($id))) {
        unlink(session_path($id));
    }
    setcookie(SESSION_COOKIE, '', [
        'expires'  => time() - 3600,
        'path'     => '/',
        'secure'   => true,
        'httponly' => true,
        'samesite' => 'Lax',
    ]);
}

function require_session(): void
{
    if (!session_valid()) {
        fail('not_signed_in', 401, 'session');
    }
}

/** Same-origin guard for state-changing actions. */
function require_same_origin(): void
{
    $origin = $_SERVER['HTTP_ORIGIN'] ?? null;
    if ($origin !== null) {
        $host = parse_url($origin, PHP_URL_HOST);
        if ($host !== ($_SERVER['HTTP_HOST'] ?? '')) {
            fail('bad_origin', 403, 'origin');
        }
    }
}

// ---------------------------------------------------------------------
// Host allowlist for the proxies — ported from the app's A-07 rule
// (src/xCloud/index.ts isAllowedStreamingHost): the hostname must be
// xboxlive.com or end with .xboxlive.com. The API proxy additionally
// allows catalog.gamepass.com (the app's catalogue source).
// ---------------------------------------------------------------------

function host_allowed(string $host, bool $apiProxy): bool
{
    $h = strtolower(trim($host));
    $h = preg_replace('#^https?://#', '', $h);
    $h = explode('/', $h)[0];
    $h = explode('?', $h)[0];
    $colon = strpos($h, ':');
    if ($colon !== false) {
        $h = substr($h, 0, $colon);
    }
    if ($h === '') {
        return false;
    }
    if ($h === 'xboxlive.com' || substr($h, -13) === '.xboxlive.com') {
        return true;
    }
    return $apiProxy && $h === 'catalog.gamepass.com';
}

// ---------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------

function action_start(): void
{
    require_same_origin();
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

function action_complete(): void
{
    require_same_origin();
    $input = read_json_body();
    $redirectUrl = $input['redirectUrl'] ?? '';
    if (!is_string($redirectUrl) || strpos($redirectUrl, 'ms-xal-') !== 0) {
        fail('bad_redirect', 400, 'complete');
    }
    $q = [];
    $query = parse_url($redirectUrl, PHP_URL_QUERY);
    if (is_string($query)) {
        parse_str($query, $q);
    }
    $code  = $q['code'] ?? '';
    $state = $q['state'] ?? '';
    if ($code === '' || $state === '') {
        fail('bad_redirect', 400, 'complete');
    }
    $pendingPath = data_dir() . '/pending_' . hash('sha256', $state) . '.enc';
    $pending = load_json_file($pendingPath);
    if ($pending === null || ($pending['state'] ?? '') !== $state
        || (time() - ($pending['createdAt'] ?? 0)) > PENDING_TTL) {
        fail('state_mismatch', 400, 'complete_state');
    }
    // State is single-use: burn the pending record before exchanging.
    unlink($pendingPath);

    $user = ms_exchange_code($code, $pending['verifier']);
    $sisu = ms_sisu_authorize($user['access_token'], $pending['deviceToken'], $pending['sessionId'] ?? null);
    vault_save([
        'refreshToken'  => $user['refresh_token'],
        'sisuToken'     => $sisu,
        'sisuSessionId' => $pending['sessionId'] ?? null,
    ]);
    session_start_new();
    klog('auth', 'signin_completed');
    json_out(['signedIn' => true]);
}

function action_session(): void
{
    json_out(['signedIn' => session_valid()]);
}

function action_plan(): void
{
    require_session();
    $vault = require_vault();
    $mp = ms_xsts($vault['sisuToken'], 'http://mp.microsoft.com/');
    $body = json_encode(['ProductIds' => PLAN_PRODUCT_IDS]);
    [$status, , $data, $raw] = http_json('POST',
        'https://emerald.xboxservices.com/xboxcomfd/entitlements/bulk?locale=en-US', [
            'Authorization'      => xbl_auth_header($mp),
            'X-MS-API-Version'   => '1.0',
            'Content-Type'       => 'application/json',
            'Cache-Control'      => 'no-store, must-revalidate, no-cache',
        ], $body);
    if ($status !== 200 || $data === null) {
        klog('plan', 'emerald_status_' . $status);
        fail('plan_check_failed', 502, 'plan');
    }
    // Raw entitlements JSON; the page parses it with the app's own
    // plan.ts so banner semantics can never drift from the app.
    json_out($data);
}

function action_xbox(): void
{
    require_session();
    require_same_origin();
    $input = read_json_body();
    $host = (string) ($input['host'] ?? '');
    $path = (string) ($input['path'] ?? '');
    $method = strtoupper((string) ($input['method'] ?? 'GET'));
    if (!host_allowed($host, true) || strpos($path, '/') !== 0
        || !in_array($method, ['GET', 'POST', 'PUT', 'DELETE'], true)) {
        fail('bad_request', 400, 'xbox_proxy');
    }
    $vault = require_vault();
    $web = ms_xsts($vault['sisuToken'], 'http://xboxlive.com');
    $url = 'https://' . preg_replace('#^https?://#', '', $host) . $path;
    $body = isset($input['body']) ? json_encode($input['body']) : null;
    $headers = [
        'Authorization' => xbl_auth_header($web),
        'x-xbl-contract-version' => '2',
        'Cache-Control' => 'no-store, must-revalidate, no-cache',
    ];
    // The app's WebApi sends per-endpoint contract/client headers
    // (xccs wants contract v4 + skillplatform for commands, v2 for
    // lists). The page may pass values for an allowlist of header
    // NAMES only — Authorization and Host are never page-controlled.
    $allowedHeaders = ['x-xbl-contract-version', 'x-xbl-client-name',
        'x-xbl-client-type', 'x-xbl-client-version', 'skillplatform',
        'accept-language', 'ms-cv'];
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
    require_session();
    require_same_origin();
    $input = read_json_body();
    $offering = (string) ($input['offering'] ?? '');
    $host = (string) ($input['host'] ?? '');
    $path = (string) ($input['path'] ?? '');
    $method = strtoupper((string) ($input['method'] ?? 'GET'));
    if (!in_array($offering, ['xcloud', 'xhome'], true)
        || !host_allowed($host, false)
        || strpos($path, '/v5/sessions/') !== 0
        || !in_array($method, ['GET', 'POST', 'PUT', 'DELETE'], true)) {
        fail('bad_request', 400, 'gssv_proxy');
    }
    $vault = require_vault();
    $gsToken = gssv_token($vault, $offering, $input);
    $url = 'https://' . preg_replace('#^https?://#', '', $host) . $path;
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
    [$status, , $data, $raw] = http_json($method, $url, $headers, $body);
    http_response_code($status);
    header('Content-Type: application/json');
    header('Cache-Control: no-store');
    echo $data !== null ? json_encode($data) : $raw;
    exit;
}

/** Mint (and briefly cache in the session record) a GSSV streaming token. */
function gssv_token(array $vault, string $offering, array $input): string
{
    $cacheFile = data_dir() . '/gs_' . $offering . '.enc';
    $cached = load_json_file($cacheFile);
    if ($cached !== null && ($cached['expiresAt'] ?? 0) > time() + 60
        && !empty($cached['gsToken'])) {
        return $cached['gsToken'];
    }
    $xsts = ms_xsts($vault['sisuToken'], 'http://gssv.xboxlive.com/');
    $headers = [
        'Content-Type'  => 'application/json',
        'Cache-Control' => 'no-store, must-revalidate, no-cache',
        'x-gssv-client' => 'XboxComBrowser',
    ];
    if (!empty($input['forceRegionIp']) && is_string($input['forceRegionIp'])) {
        $headers['x-forwarded-for'] = $input['forceRegionIp'];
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
            break;
        }
        $data = null;
    }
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
    ]);
    return $data['gsToken'];
}

/** Region list for an offering (from the GSSV login response). */
function action_streamregions(): void
{
    require_session();
    $input = read_json_body();
    $offering = (string) ($input['offering'] ?? 'xcloud');
    if (!in_array($offering, ['xcloud', 'xhome'], true)) {
        fail('bad_request', 400, 'streamregions');
    }
    $vault = require_vault();
    gssv_token($vault, $offering, $input); // ensures the login happened
    $cached = load_json_file(data_dir() . '/gs_' . $offering . '.enc');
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
    require_session();
    require_same_origin();
    $input = read_json_body();
    $offering = (string) ($input['offering'] ?? '');
    $host = (string) ($input['host'] ?? '');
    $sessionId = (string) ($input['sessionId'] ?? '');
    $type = $offering === 'xcloud' ? 'cloud' : 'home';
    if (!in_array($offering, ['xcloud', 'xhome'], true)
        || !host_allowed($host, false)
        || !preg_match('/^[A-Za-z0-9\-]+$/', $sessionId)) {
        fail('bad_request', 400, 'streamconnect');
    }
    $vault = require_vault();

    $cacheFile = data_dir() . '/lpt.enc';
    $cached = load_json_file($cacheFile);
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
            $vault['refreshToken'] = $data['refresh_token'];
            vault_save($vault);
        }
        $ttl = isset($data['expires_in']) ? (int) $data['expires_in'] : 0;
        if ($ttl > 0) {
            save_json_file($cacheFile, ['lpt' => $lpt, 'expiresAt' => time() + $ttl]);
        }
    }

    $gsToken = gssv_token($vault, $offering, $input);
    $url = 'https://' . preg_replace('#^https?://#', '', $host)
        . '/v5/sessions/' . $type . '/' . $sessionId . '/connect';
    [$status, , , $raw] = http_json('POST', $url, [
        'Authorization' => 'Bearer ' . $gsToken,
        'Content-Type'  => 'application/json',
        'Cache-Control' => 'no-store, must-revalidate, no-cache',
    ], json_encode(['userToken' => $lpt]));
    if ($status < 200 || $status >= 300) {
        klog('stream', 'connect_status_' . $status);
        fail('connect_failed', 502, 'streamconnect');
    }
    json_out(['connected' => true]);
}

function action_logout(): void
{
    require_same_origin();
    vault_destroy();
    if (is_file(data_dir() . '/lpt.enc')) {
        unlink(data_dir() . '/lpt.enc');
    }
    foreach (glob(data_dir() . '/gs_*.enc') ?: [] as $f) {
        unlink($f);
    }
    foreach (glob(data_dir() . '/pending_*.enc') ?: [] as $f) {
        unlink($f);
    }
    session_destroy();
    klog('auth', 'logout');
    json_out(['signedIn' => false]);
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
    switch ($action) {
        case 'start':    action_start();    break;
        case 'complete': action_complete(); break;
        case 'session':  action_session();  break;
        case 'plan':     action_plan();     break;
        case 'xbox':     action_xbox();     break;
        case 'gssv':     action_gssv();     break;
        case 'streamconnect': action_streamconnect(); break;
        case 'streamregions': action_streamregions(); break;
        case 'logout':   action_logout();   break;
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
