<?php
/* Multi-user pass-keeper tests — local rig ONLY, not a deliverable.
 *
 * Exercises the REAL passkeeper.php over HTTP (php -S) plus its
 * custody functions in-process, with fake accounts (no Microsoft
 * credentials): legacy single-owner migration preserving the
 * owner's session, per-account isolation (sessions, streaming
 * caches, handoff links, logout), same-account second-device
 * sign-in keeping the first device signed in, new-account
 * creation, and cross-account attacks (crafted session records,
 * tampered handoff records, replay).
 *
 * Usage: php tests-web/multiuser-keeper.php [keeperPath] [port]
 * Pointing it at a pre-multi-user keeper is the negative control:
 * migration and second-account completion must FAIL there.
 */
declare(strict_types=1);

$keeper = $argv[1] ?? __DIR__ . '/../server/passkeeper.php';
$port = (int) ($argv[2] ?? 8971);
$base = 'http://127.0.0.1:' . $port . '/api/passkeeper.php';

$root = sys_get_temp_dir() . '/xs-multi-' . bin2hex(random_bytes(4));
$dataDir = $root . '/keeper-data';
$webRoot = $root . '/public_html';
mkdir($dataDir, 0700, true);
mkdir($webRoot, 0700, true);
putenv('PASSKEEPER_DATA_DIR=' . $dataDir);
$_SERVER['DOCUMENT_ROOT'] = $webRoot;

$failures = [];
function ok(bool $cond, string $name): void
{
    global $failures;
    echo ($cond ? 'PASS ' : 'FAIL ') . $name . "\n";
    if (!$cond) {
        $failures[] = $name;
    }
}

// Definitions only (the router would route a request and exit).
$src = file_get_contents($keeper);
$cut = strpos($src, "\n// Router");
if ($cut === false) {
    fwrite(STDERR, "router marker not found\n");
    exit(1);
}
eval(substr($src, strlen('<?php'), $cut - strlen('<?php')));

function fake_sisu(string $xuid): array
{
    $future = gmdate('Y-m-d\TH:i:s\Z', time() + 86400);
    return [
        'TitleToken' => ['Token' => 'fake.title.' . $xuid, 'NotAfter' => $future],
        'UserToken' => ['Token' => 'fake.user.' . $xuid, 'NotAfter' => $future],
        'AuthorizationToken' => [
            'Token' => 'fake.auth.' . $xuid,
            'NotAfter' => $future,
            'DisplayClaims' => ['xui' => [['xid' => $xuid, 'uhs' => 'uhs' . $xuid]]],
        ],
    ];
}

$XUID_A = '2533274790000001';
$XUID_B = '2533274790000002';
$XUID_C = '2533274790000003';
$genA = bin2hex(random_bytes(16));

// ---- Phase 0: legacy single-owner fixture (pre-multi-user layout)
save_json_file(data_dir() . '/vault.enc', [
    'refreshToken' => 'refresh-A',
    'sisuToken' => fake_sisu($XUID_A),
    'sisuSessionId' => '',
    'generation' => $genA,
]);
save_json_file(device_path(), ['jwk' => ['x' => 'x', 'y' => 'y'], 'pem' => 'p', 'd' => 'ZA']);
save_json_file(data_dir() . '/gs_xcloud.enc', [
    'gsToken' => 'gs-A', 'expiresAt' => time() + 3600,
    'offeringSettings' => ['regions' => [['name' => 'REGIONA']]],
    'market' => 'market-A',
]);
save_json_file(data_dir() . '/lpt.enc', ['lpt' => 'lpt-A', 'expiresAt' => time() + 3600]);
$sessionA = bin2hex(random_bytes(32));
file_put_contents(session_path($sessionA),
    json_encode(['createdAt' => time(), 'generation' => $genA]), LOCK_EX);
$handoffLegacy = bin2hex(random_bytes(32));
save_json_file(data_dir() . '/handoff_' . hash('sha256', $handoffLegacy) . '.enc',
    ['createdAt' => time(), 'generation' => $genA]);
$pendingState = bin2hex(random_bytes(16));
save_json_file(data_dir() . '/pending_' . hash('sha256', $pendingState) . '.enc', [
    'state' => $pendingState, 'verifier' => 'verifier',
    'deviceToken' => ['Token' => 'fake.device', 'NotAfter' => gmdate('Y-m-d\TH:i:s\Z', time() + 3600)],
    'sessionId' => null, 'createdAt' => time(),
]);

// ---- Serve the real keeper
$router = $root . '/router.php';
file_put_contents($router, '<?php require ' . var_export(realpath($keeper), true) . ';');
$proc = proc_open(
    ['php', '-S', '127.0.0.1:' . $port, '-t', $webRoot, $router],
    [['pipe', 'r'], ['file', $root . '/server.log', 'a'], ['file', $root . '/server.log', 'a']],
    $pipes,
    null,
    ['PASSKEEPER_DATA_DIR' => $dataDir, 'PATH' => getenv('PATH')]
);
register_shutdown_function(function () use ($proc) {
    if (is_resource($proc)) {
        proc_terminate($proc);
    }
});

function http(string $method, string $url, ?array $json = null, ?string $cookie = null): array
{
    $ch = curl_init($url);
    $headers = ['Host: keeper.test', 'Origin: https://keeper.test'];
    if ($json !== null) {
        $headers[] = 'Content-Type: application/json';
    }
    if ($cookie !== null) {
        $headers[] = 'Cookie: xs_session=' . $cookie;
    }
    curl_setopt_array($ch, [
        CURLOPT_CUSTOMREQUEST => $method,
        CURLOPT_HTTPHEADER => $headers,
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_HEADER => true,
        CURLOPT_TIMEOUT => 30,
    ]);
    if ($json !== null) {
        curl_setopt($ch, CURLOPT_POSTFIELDS, json_encode($json));
    }
    $raw = curl_exec($ch);
    $status = curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
    $hsize = curl_getinfo($ch, CURLINFO_HEADER_SIZE);
    curl_close($ch);
    $head = substr((string) $raw, 0, $hsize);
    $body = substr((string) $raw, $hsize);
    $setCookie = null;
    if (preg_match('/^Set-Cookie: xs_session=([a-f0-9]{64})/mi', $head, $m)) {
        $setCookie = $m[1];
    }
    return [$status, json_decode($body, true), $body, $setCookie];
}
function session_of(?string $cookie): array
{
    global $base;
    [, $data] = http('GET', $base . '?action=session', null, $cookie);
    return is_array($data) ? $data : [];
}
function regions_of(string $cookie): array
{
    global $base;
    [, $data] = http('POST', $base . '?action=streamregions',
        ['offering' => 'xcloud'], $cookie);
    return is_array($data) ? $data : [];
}

// Wait for the server.
for ($i = 0; $i < 50; $i++) {
    [$st] = http('GET', $base . '?action=session');
    if ($st === 200) {
        break;
    }
    usleep(100000);
}

// ---- Migration: owner's session survives, files move per-account
$sess = session_of($sessionA);
ok(($sess['signedIn'] ?? false) === true && ($sess['xuid'] ?? '') === $XUID_A,
    'migration: legacy session still signed in as owner, no re-sign-in');
$uidA = function_exists('uid_for_xuid') ? uid_for_xuid($XUID_A) : '';
ok(!is_file(data_dir() . '/vault.enc')
    && $uidA !== '' && is_file(data_dir() . '/users/' . $uidA . '/vault.enc'),
    'migration: legacy vault moved under the owner account');
ok(!is_file(data_dir() . '/gs_xcloud.enc') && !is_file(data_dir() . '/lpt.enc'),
    'migration: legacy caches moved out of the shared layout');
$regions = regions_of($sessionA);
ok(($regions['regions'][0]['name'] ?? '') === 'REGIONA'
    && ($regions['market'] ?? '') === 'market-A',
    'migration: owner streaming cache preserved per-account');
[$st, , , $adoptedA] = http('GET', $base . '?action=adopt&t=' . $handoffLegacy);
ok($st === 302 && $adoptedA !== null
    && (session_of($adoptedA)['xuid'] ?? '') === $XUID_A,
    'migration: pre-migration handoff link still adopts as owner');

// Second-account completion must not hit the old owner lock. The
// code is fake, so Microsoft refuses the exchange — the assertion
// is that it GETS to the exchange instead of vault_exists, and
// that the owner is untouched by the attempt.
[, $data] = http('POST', $base . '?action=complete', [
    'redirectUrl' => 'https://login.live.com/oauth20_desktop.srf?code=fake&state=' . $pendingState,
]);
ok(($data['error'] ?? '') !== 'vault_exists' && ($data['error'] ?? '') !== '',
    'complete: no owner lock (fake code reaches the exchange)');
ok((session_of($sessionA)['xuid'] ?? '') === $XUID_A,
    'complete: failed attempt leaves owner signed in');

if (!function_exists('complete_signin') || !function_exists('user_dir')) {
    ok(false, 'multi-user custody API present');
    echo 'FAILURES: ' . count($failures) . " (data dir kept: $root)\n";
    exit(1);
}

// ---- Phase 1: second account, isolation
$uidB = complete_signin('refresh-B', fake_sisu($XUID_B), null);
ok($uidB === uid_for_xuid($XUID_B) && vault_load($uidB)['refreshToken'] === 'refresh-B',
    'new account: vault created keyed by its own identity');
$genB = vault_load($uidB)['generation'];
$sessionB = bin2hex(random_bytes(32));
file_put_contents(session_path($sessionB), json_encode([
    'createdAt' => time(), 'generation' => $genB, 'uid' => $uidB,
]), LOCK_EX);
save_json_file(user_cache_path($uidB, 'gs_xcloud.enc'), [
    'gsToken' => 'gs-B', 'expiresAt' => time() + 3600,
    'offeringSettings' => ['regions' => [['name' => 'REGIONB']]],
    'market' => 'market-B',
], user_wrap_key($uidB));
save_json_file(user_cache_path($uidB, 'lpt.enc'),
    ['lpt' => 'lpt-B', 'expiresAt' => time() + 3600], user_wrap_key($uidB));

ok((session_of($sessionB)['xuid'] ?? '') === $XUID_B
    && (session_of($sessionA)['xuid'] ?? '') === $XUID_A,
    'isolation: each session reports its own account');
ok((regions_of($sessionB)['regions'][0]['name'] ?? '') === 'REGIONB'
    && (regions_of($sessionA)['regions'][0]['name'] ?? '') === 'REGIONA',
    'isolation: streaming caches are per-account');
ok((session_of(bin2hex(random_bytes(32)))['signedIn'] ?? true) === false,
    'isolation: forged session cookie signed out');

// Crafted session records: account/generation mismatches die.
foreach ([[$uidB, $genA], [$uidA, $genB]] as [$u, $g]) {
    $crafted = bin2hex(random_bytes(32));
    file_put_contents(session_path($crafted), json_encode([
        'createdAt' => time(), 'generation' => $g, 'uid' => $u,
    ]), LOCK_EX);
    ok((session_of($crafted)['signedIn'] ?? true) === false,
        'attack: session record naming another account/generation rejected');
}

// Handoff isolation + replay + tamper.
function mint_handoff(string $cookie): ?string
{
    global $base;
    [, $data] = http('POST', $base . '?action=handoff', [], $cookie);
    if (!isset($data['url']) || !preg_match('/t=([a-f0-9]{64})/', $data['url'], $m)) {
        return null;
    }
    return $m[1];
}
$tokA = mint_handoff($sessionA);
[$st, , , $cookieA2] = http('GET', $base . '?action=adopt&t=' . $tokA);
ok($st === 302 && (session_of($cookieA2)['xuid'] ?? '') === $XUID_A,
    'handoff: owner link adopts as owner');
[$st, $data, , $replayCookie] = http('GET', $base . '?action=adopt&t=' . $tokA);
ok($st === 400 && ($data['error'] ?? '') === 'handoff_rejected' && $replayCookie === null,
    'handoff: replay rejected, no cookie');
$tokB = mint_handoff($sessionB);
[$st, , , $cookieB2] = http('GET', $base . '?action=adopt&t=' . $tokB);
ok($st === 302 && (session_of($cookieB2)['xuid'] ?? '') === $XUID_B,
    'handoff: friend link adopts as friend');
$tampered = bin2hex(random_bytes(32));
save_json_file(data_dir() . '/handoff_' . hash('sha256', $tampered) . '.enc', [
    'createdAt' => time(), 'generation' => $genA, 'uid' => $uidB,
]);
[$st, $data] = http('GET', $base . '?action=adopt&t=' . $tampered);
ok($st === 400 && ($data['error'] ?? '') === 'handoff_rejected'
    && (session_of($sessionB)['xuid'] ?? '') === $XUID_B,
    'attack: handoff record re-pointed at another account rejected');

// Same-account second device: generation kept, first device stays in.
complete_signin('refresh-A2', fake_sisu($XUID_A), null);
ok(vault_load($uidA)['refreshToken'] === 'refresh-A2'
    && vault_load($uidA)['generation'] === $genA
    && (session_of($sessionA)['xuid'] ?? '') === $XUID_A
    && (session_of($sessionB)['xuid'] ?? '') === $XUID_B
    && vault_load($uidB)['refreshToken'] === 'refresh-B',
    'second device: same account re-sign-in keeps other devices + accounts');

// Third account coexists.
$uidC = complete_signin('refresh-C', fake_sisu($XUID_C), null);
ok(vault_load($uidC)['refreshToken'] === 'refresh-C'
    && (session_of($sessionA)['signedIn'] ?? false) === true
    && (session_of($sessionB)['signedIn'] ?? false) === true,
    'new account: third account coexists with the first two');

// Identity extraction fails closed on junk.
ok(sisu_xuid(null) === null && sisu_xuid(['AuthorizationToken' => []]) === null
    && sisu_xuid(fake_sisu('../../etc')) === null,
    'identity: missing/malformed xid yields no account');

// ---- Logout destroys only the caller account
$tokAPreLogout = mint_handoff($sessionA);
[, $data] = http('POST', $base . '?action=logout', [], $sessionA);
ok(($data['signedIn'] ?? true) === false, 'logout: caller signed out');
ok((session_of($sessionA)['signedIn'] ?? true) === false
    && (session_of($cookieA2)['signedIn'] ?? true) === false,
    'logout: all of that account\'s sessions dead');
ok(!is_file(data_dir() . '/users/' . $uidA . '/vault.enc')
    && !is_file(data_dir() . '/users/' . $uidA . '/vault.key')
    && !is_file(data_dir() . '/users/' . $uidA . '/gs_xcloud.enc')
    && !is_file(data_dir() . '/users/' . $uidA . '/lpt.enc'),
    'logout: that account\'s vault, key and caches destroyed');
[$st] = http('GET', $base . '?action=adopt&t=' . $tokAPreLogout);
ok($st === 400, 'logout: outstanding handoff links of that account dead');
ok((session_of($sessionB)['xuid'] ?? '') === $XUID_B
    && (regions_of($sessionB)['regions'][0]['name'] ?? '') === 'REGIONB'
    && vault_load($uidC)['refreshToken'] === 'refresh-C'
    && is_file(device_path()) && is_file(key_path()),
    'logout: other accounts, device key and global key untouched');
$tokB2 = mint_handoff($sessionB);
[$st, , , $cookieB3] = http('GET', $base . '?action=adopt&t=' . $tokB2);
ok($st === 302 && (session_of($cookieB3)['xuid'] ?? '') === $XUID_B,
    'logout: friend handoff still works afterwards');

// Re-sign-in after logout: new generation, old sessions stay dead.
complete_signin('refresh-A3', fake_sisu($XUID_A), null);
ok(vault_load($uidA)['generation'] !== $genA
    && (session_of($sessionA)['signedIn'] ?? true) === false,
    're-sign-in after logout: new generation, old sessions stay dead');

// Migration stays idempotent.
session_of($sessionB);
ok(!is_file(data_dir() . '/vault.enc')
    && (session_of($sessionB)['xuid'] ?? '') === $XUID_B,
    'migration: idempotent on later requests');

proc_terminate($proc);
echo $failures ? ('FAILURES: ' . count($failures) . " (data dir kept: $root)\n") : "ALL PASS\n";
exit($failures ? 1 : 0);
