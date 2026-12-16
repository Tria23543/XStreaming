<?php
/* Keeper XSTS/plan recovery tests — local rig ONLY, no network.
 *
 * Covers the 2026-12-17 live failure class (catalogue paints,
 * plan banner stuck on "Couldn't check"): dead-but-unexpired
 * Sisu, poisoned cached mp XSTS slot, uhs session binding,
 * cache invalidation on chain refresh / re-sign-in, emerald
 * recipe bytes, and the force-refresh retry discipline.
 *
 * Usage: php tests-web/keeper-recovery.php [keeperPath]
 * Pointing it at the pre-fix keeper (500d8d2) is the negative
 * control: the recovery helpers do not exist there and this
 * suite must FAIL.
 */
declare(strict_types=1);

$keeper = $argv[1] ?? __DIR__ . '/../server/passkeeper.php';

$root = sys_get_temp_dir() . '/xs-recovery-' . bin2hex(random_bytes(4));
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

$helpers = ['ms_xsts_try', 'token_uhs', 'sisu_uhs', 'xsts_usable_for_sisu',
    'xsts_mint_should_force_refresh', 'xsts_recovery_attempt',
    'xsts_cache_slot', 'xsts_cache_invalidate', 'xsts_caches_invalidate_all',
    'xsts_cache_load', 'xsts_cache_save', 'mint_xsts_recovering',
    'vault_chain_refresh', 'vault_force_refresh',
    'plan_attempt_bodies', 'plan_response_cacheable', 'keeper_diag'];
foreach ($helpers as $fn) {
    ok(function_exists($fn), "helper present: $fn");
}
if ($failures) {
    echo 'FAILURES: ' . count($failures) . " (recovery layer absent)\n";
    exit(1);
}

function fake_sisu(string $xuid, string $uhs, string $tag = '1'): array
{
    $future = gmdate('Y-m-d\TH:i:s\Z', time() + 86400);
    return [
        'TitleToken' => ['Token' => "fake.title.$tag", 'NotAfter' => $future],
        'UserToken' => [
            'Token' => "fake.user.$tag", 'NotAfter' => $future,
            'DisplayClaims' => ['xui' => [['xid' => $xuid, 'uhs' => $uhs]]],
        ],
        'AuthorizationToken' => [
            'Token' => "fake.auth.$tag", 'NotAfter' => $future,
            'DisplayClaims' => ['xui' => [['xid' => $xuid, 'uhs' => $uhs]]],
        ],
    ];
}
function fake_xsts(?string $uhs, int $ttl = 3600): array
{
    $t = ['Token' => 'fake.xsts.' . bin2hex(random_bytes(3)),
          'NotAfter' => gmdate('Y-m-d\TH:i:s\Z', time() + $ttl)];
    if ($uhs !== null) {
        $t['DisplayClaims'] = ['xui' => [['uhs' => $uhs]]];
    }
    return $t;
}

$XUID = '2533274790000009';
$sisu = fake_sisu($XUID, 'uhs-owner');

// ---- uhs session binding (app parity)
ok(xsts_usable_for_sisu(fake_xsts('uhs-owner'), $sisu, true),
    'uhs: matching mp token usable');
ok(!xsts_usable_for_sisu(fake_xsts('uhs-other'), $sisu, true),
    'uhs: mismatched mp token rejected');
ok(!xsts_usable_for_sisu(fake_xsts(null), $sisu, true),
    'uhs: missing uhs rejected when header needs it');
ok(xsts_usable_for_sisu(fake_xsts(null), $sisu, false),
    'uhs: missing uhs tolerated for raw-token (gssv) consumer');
ok(!xsts_usable_for_sisu(fake_xsts('uhs-other'), $sisu, false),
    'uhs: mismatched uhs rejected even for gssv');
$sisuNoUhs = fake_sisu($XUID, '');
unset($sisuNoUhs['UserToken']['DisplayClaims'], $sisuNoUhs['AuthorizationToken']['DisplayClaims']);
ok(xsts_usable_for_sisu(fake_xsts('uhs-owner'), $sisuNoUhs, true),
    'uhs: sisu without uhs claim does not block a claimed token');
ok(!xsts_usable_for_sisu(['Token' => '', 'NotAfter' => 'junk'], $sisu, true),
    'validator: empty token / junk NotAfter never usable');

// ---- force-refresh decision table
ok(xsts_mint_should_force_refresh(401, false, false), 'force: mint 401 (dead sisu)');
ok(xsts_mint_should_force_refresh(403, false, false), 'force: mint 403');
ok(xsts_mint_should_force_refresh(400, false, false), 'force: mint 400');
ok(xsts_mint_should_force_refresh(200, false, false), 'force: mint 200 invalid shape');
ok(xsts_mint_should_force_refresh(200, true, false), 'force: minted token wrong session');
ok(!xsts_mint_should_force_refresh(200, true, true), 'no force: mint ok');
ok(!xsts_mint_should_force_refresh(429, false, false), 'no force: throttled');
ok(!xsts_mint_should_force_refresh(500, false, false), 'no force: upstream 5xx');
ok(!xsts_mint_should_force_refresh(503, false, false), 'no force: upstream 503');
ok(!xsts_mint_should_force_refresh(0, false, false), 'no force: transport failure');

// ---- recovery orchestration: exactly one refresh, one retry
function scenario(array $mintResults): array
{
    $mints = 0;
    $refreshes = 0;
    $mint = function () use (&$mints, $mintResults): array {
        $r = $mintResults[min($mints, count($mintResults) - 1)];
        $mints++;
        return $r;
    };
    $usable = function (array $t): bool {
        return ($t['uhs'] ?? '') === 'uhs-owner';
    };
    $refresh = function () use (&$refreshes): void {
        $refreshes++;
    };
    [$token, $status] = xsts_recovery_attempt($mint, $usable, $refresh);
    return [$token, $status, $mints, $refreshes];
}
$good = [['Token' => 't', 'uhs' => 'uhs-owner'], 200];
[$tok, , $m, $r] = scenario([$good]);
ok($tok !== null && $m === 1 && $r === 0, 'recovery: healthy mint, no refresh');
[$tok, , $m, $r] = scenario([[null, 401], $good]);
ok($tok !== null && $m === 2 && $r === 1, 'recovery: dead sisu -> refresh once -> mint ok');
[$tok, $st, $m, $r] = scenario([[null, 401], [null, 401]]);
ok($tok === null && $st === 401 && $m === 2 && $r === 1,
    'recovery: still dead after refresh -> fail, no second refresh');
[$tok, , $m, $r] = scenario([[null, 500], $good]);
ok($tok === null && $m === 1 && $r === 0, 'recovery: 5xx never churns the chain');
[$tok, , $m, $r] = scenario([[null, 0], $good]);
ok($tok === null && $m === 1 && $r === 0, 'recovery: transport failure never churns');
[$tok, , $m, $r] = scenario([[['Token' => 't', 'uhs' => 'uhs-other'], 200], $good]);
ok($tok !== null && $m === 2 && $r === 1, 'recovery: wrong-session mint -> refresh -> ok');

// ---- slot keying: RPs cannot collide
$slots = [
    xsts_cache_slot('http://mp.microsoft.com/'),
    xsts_cache_slot('http://xboxlive.com'),
    xsts_cache_slot('http://gssv.xboxlive.com/'),
];
ok(count(array_unique($slots)) === 3, 'slots: mp/web/gssv RPs key to distinct files');
ok($slots[0] === 'xsts_6a65f4e83dd4.enc' && $slots[1] === 'xsts_8df825534bd7.enc',
    'slots: deployed slot names unchanged (existing caches still read)');

// ---- cache load: poisoned slots read as misses
$uid = uid_for_xuid($XUID);
vault_save($uid, [
    'refreshToken' => 'refresh-owner', 'sisuToken' => $sisu,
    'sisuSessionId' => null, 'generation' => bin2hex(random_bytes(16)),
    'xuid' => $XUID,
]);
xsts_cache_save($uid, 'http://mp.microsoft.com/', fake_xsts('uhs-owner'));
ok(xsts_cache_load($uid, 'http://mp.microsoft.com/', $sisu, true) !== null,
    'cache: healthy mp slot honoured');
xsts_cache_save($uid, 'http://mp.microsoft.com/', fake_xsts('uhs-other'));
ok(xsts_cache_load($uid, 'http://mp.microsoft.com/', $sisu, true) === null,
    'cache: wrong-session mp slot is a miss, not served');
xsts_cache_save($uid, 'http://mp.microsoft.com/', fake_xsts(null));
ok(xsts_cache_load($uid, 'http://mp.microsoft.com/', $sisu, true) === null,
    'cache: uhs-less mp slot is a miss, not served');
// Lying expiresAt: token itself already expired.
save_json_file(user_cache_path($uid, xsts_cache_slot('http://mp.microsoft.com/')), [
    'xsts' => fake_xsts('uhs-owner', -3600), 'expiresAt' => time() + 86400,
], user_wrap_key($uid));
ok(xsts_cache_load($uid, 'http://mp.microsoft.com/', $sisu, true) === null,
    'cache: expired NotAfter beats a future expiresAt');

// ---- invalidation scope
xsts_cache_save($uid, 'http://mp.microsoft.com/', fake_xsts('uhs-owner'));
xsts_cache_save($uid, 'http://xboxlive.com', fake_xsts('uhs-owner'));
save_json_file(user_cache_path($uid, 'plan.enc'),
    ['raw' => ['entitlements' => []], 'expiresAt' => time() + 3600], user_wrap_key($uid));
save_json_file(user_cache_path($uid, 'gs_xcloud.enc'),
    ['gsToken' => 'gs', 'expiresAt' => time() + 3600], user_wrap_key($uid));
xsts_cache_invalidate($uid, 'http://mp.microsoft.com/');
ok(!is_file(user_cache_path($uid, xsts_cache_slot('http://mp.microsoft.com/')))
    && is_file(user_cache_path($uid, xsts_cache_slot('http://xboxlive.com'))),
    'invalidate: one RP slot only (emerald 401 path)');
xsts_caches_invalidate_all($uid);
ok(!is_file(user_cache_path($uid, xsts_cache_slot('http://xboxlive.com')))
    && is_file(user_cache_path($uid, 'plan.enc'))
    && is_file(user_cache_path($uid, 'gs_xcloud.enc')),
    'invalidate-all: xsts slots gone, plan/gs caches survive');

// ---- re-sign-in replaces vault -> xsts caches dropped, plan/gs kept
xsts_cache_save($uid, 'http://mp.microsoft.com/', fake_xsts('uhs-owner'));
$genBefore = vault_load($uid)['generation'];
complete_signin('refresh-owner-2', fake_sisu($XUID, 'uhs-owner', '2'), null);
ok(!is_file(user_cache_path($uid, xsts_cache_slot('http://mp.microsoft.com/')))
    && is_file(user_cache_path($uid, 'plan.enc'))
    && vault_load($uid)['generation'] === $genBefore
    && vault_load($uid)['refreshToken'] === 'refresh-owner-2',
    're-sign-in: xsts caches invalidated, generation + plan cache kept');

// ---- force refresh dedup: a concurrent refresh is adopted, the
// refresh token is NOT rotated again (fake token: any network
// refresh attempt would fail this test outright).
xsts_cache_save($uid, 'http://mp.microsoft.com/', fake_xsts('uhs-owner'));
$snapshot = vault_load($uid);
$snapshot['sisuToken'] = fake_sisu($XUID, 'uhs-owner', 'stale-snapshot');
$adopted = vault_force_refresh($uid, $snapshot);
ok($adopted['refreshToken'] === 'refresh-owner-2'
    && $adopted['sisuToken']['UserToken']['Token'] === 'fake.user.2'
    && !is_file(user_cache_path($uid, xsts_cache_slot('http://mp.microsoft.com/'))),
    'force-refresh: newer stored sisu adopted without rotating again');

// ---- emerald recipe bytes (frozen vs app)
$bodies = plan_attempt_bodies();
ok($bodies[0][0] === 'A'
    && $bodies[0][1] === '{"ProductIds":["CFQ7TTC0KHS0","CFQ7TTC0P85B","CFQ7TTC0KGQ8","CFQ7TTC0K6L8","CFQ7TTC0K5DJ","CFQ7TTC10QFD"]}',
    'recipe: attempt A body byte-identical');
ok($bodies[1][0] === 'B'
    && $bodies[1][1] === '{"productSkuIds":[{"productId":"CFQ7TTC0KHS0","skuId":"0004"},{"productId":"CFQ7TTC0P85B"},{"productId":"CFQ7TTC0KGQ8"},{"productId":"CFQ7TTC0K6L8"},{"productId":"CFQ7TTC0K5DJ"},{"productId":"CFQ7TTC10QFD"}]}',
    'recipe: attempt B body byte-identical');
ok(preg_match('/^[A-Za-z0-9+\/]{22}\.1$/', make_correlation_vector()) === 1,
    'recipe: ms-cv is 22 base64 chars + .1');

// ---- plan cache discipline: failures never cacheable
ok(plan_response_cacheable(200, ['entitlements' => []]), 'plan cache: 200 entitlements cacheable');
ok(plan_response_cacheable(200, ['recurrences' => []]), 'plan cache: 200 recurrences cacheable');
ok(!plan_response_cacheable(401, ['entitlements' => []]), 'plan cache: 401 never cached');
ok(!plan_response_cacheable(500, null), 'plan cache: 500 never cached');
ok(!plan_response_cacheable(200, ['something' => 'else']), 'plan cache: unrecognised 200 never cached');
ok(!plan_response_cacheable(200, null), 'plan cache: unparseable 200 never cached');

// ---- diagnostics carry codes only
keeper_diag_note('mintStatus', 401);
$diagJson = json_encode(keeper_diag());
ok(strpos($diagJson, 'fake.') === false && strpos($diagJson, 'uhs-owner') === false,
    'diag: no token material / uhs values');

echo $failures ? ('FAILURES: ' . count($failures) . " (data dir kept: $root)\n") : "ALL PASS\n";
exit($failures ? 1 : 0);
