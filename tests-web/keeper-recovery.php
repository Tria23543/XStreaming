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
    'plan_attempt_bodies', 'plan_response_cacheable', 'keeper_diag',
    'keeper_error_body', 'upstream_error_code', 'upstream_shape_keys',
    'clock_offset_from_date', 'signing_time', 'device_jwk',
    'device_record_repair', 'xal_json', 'device_token_payload',
    'sisu_authorize_payload', 'device_token_with_retry',
    'sisu_authorize_with_recovery', 'refresh_reauth_required',
    'xsts_mint_classify', 'chain_state_load', 'chain_state_save',
    'streamconnect_region_ip',
    'chain_failure_cooldown_remaining', 'chain_escalation_due',
    'plan_emerald_token_blaming', 'plan_emerald_should_stop',
    'plan_run_attempts'];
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


// ---- mint classification: 200-with-error-shape is a failed mint
[$tok, $st, $err] = xsts_mint_classify(200, ['XErr' => 2148916233, 'Message' => 'x']);
ok($tok === null && $st === 200 && $err === '2148916233',
    'mint classify: 200 error shape (XErr) is not a token');
[$tok, $st, $err] = xsts_mint_classify(200, fake_xsts('uhs-owner'));
ok($tok !== null && $err === null, 'mint classify: 200 valid token accepted');
[$tok, , $err] = xsts_mint_classify(400, ['error' => 'invalid_request']);
ok($tok === null && $err === 'invalid_request', 'mint classify: 400 error code captured');
[$tok, , $m, $r] = scenario([[null, 200], $good]);
ok($tok !== null && $m === 2 && $r === 1,
    'recovery: mint 200-error-shape triggers chain refresh, then mint ok');

// ---- device token retry (app getDeviceTokenHack parity)
function device_scenario(array $results): array
{
    $calls = 0;
    $sleeps = 0;
    $try = function () use (&$calls, $results): array {
        $r = $results[min($calls, count($results) - 1)];
        $calls++;
        return $r;
    };
    $sleep = function () use (&$sleeps): void { $sleeps++; };
    [$token, $status, , $attempts] = device_token_with_retry($try, $sleep);
    return [$token, $status, $attempts, $sleeps];
}
$devOk = [['Token' => 'fake.device', 'NotAfter' => gmdate('Y-m-d\TH:i:s\Z', time() + 3600)], 200, null];
[$tok, , $att, $sl] = device_scenario([[null, 400, 'BadRequest'], [null, 400, null], $devOk]);
ok($tok !== null && $att === 3 && $sl === 2, 'device: 400 retried twice then ok (app parity)');
[$tok, $st, $att] = device_scenario([[null, 400, null]]);
ok($tok === null && $st === 400 && $att === 3, 'device: persistent 400 stops after 3 attempts');
[$tok, , $att] = device_scenario([[null, 500, null], $devOk]);
ok($tok === null && $att === 1, 'device: 5xx never retried');
[$tok, , $att] = device_scenario([[null, 429, null], $devOk]);
ok($tok === null && $att === 1, 'device: 429 never retried into the throttle');
$GLOBALS['keeper_clock_offset'] = 3600;
[$tok, , $att] = device_scenario([[null, 401, null], $devOk]);
ok($tok !== null && $att === 2, 'device: 401 retried once after clock correction learned');
unset($GLOBALS['keeper_clock_offset']);
[$tok, , $att] = device_scenario([[null, 401, null], $devOk]);
ok($tok === null && $att === 1, 'device: 401 without clock skew not retried');

// ---- sisu authorize recovery: fresh device, NO SessionId
function sisu_scenario(array $results, array $fresh): array
{
    $calls = [];
    $try = function (string $at, array $dt, ?string $sid) use (&$calls, $results): array {
        $calls[] = $sid;
        return $results[min(count($calls) - 1, count($results) - 1)];
    };
    $freshDevice = function () use ($fresh): array { return $fresh; };
    [$sisu, $status, , $attempts] = sisu_authorize_with_recovery(
        'access', ['Token' => 'dev1'], 'stale-session', $freshDevice, $try);
    return [$sisu, $status, $attempts, $calls];
}
$sisuOk = [fake_sisu($XUID, 'uhs-owner', '9'), 200, null];
[$sisu, , $att, $sids] = sisu_scenario([[null, 400, 'BadRequest'], $sisuOk], $devOk);
ok($sisu !== null && $att === 2 && $sids === ['stale-session', null],
    'sisu: 400 retried once with fresh device and no SessionId');
[$sisu, , $att, $sids] = sisu_scenario([[null, 200, '2148916233'], $sisuOk], $devOk);
ok($sisu !== null && $att === 2 && $sids[1] === null,
    'sisu: 200 error shape retried without SessionId');
[$sisu, , $att] = sisu_scenario([[null, 429, null], $sisuOk], $devOk);
ok($sisu === null && $att === 1, 'sisu: 429 stops, no retry into throttle');
[$sisu, , $att] = sisu_scenario([[null, 503, null], $sisuOk], $devOk);
ok($sisu === null && $att === 1, 'sisu: 5xx stops');
[$sisu, , $att, $sids] = sisu_scenario([[null, 400, null], $sisuOk], [null, 400, null]);
ok($sisu === null && $att === 1 && count($sids) === 1,
    'sisu: fresh-device failure ends recovery, no second authorize');

// ---- XAL payload bytes vs app JSON.stringify
$jwk = device_jwk(str_repeat("\x01", 32), str_repeat("\x02", 32));
$devBody = xal_json(device_token_payload($jwk, '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'));
ok(strpos($devBody, '"RelyingParty":"http://auth.xboxlive.com"') !== false
    && strpos($devBody, '\\/') === false
    && strpos($devBody, '{"Properties":{"AuthMethod":"ProofOfPossession","Id":"{11111111-') === 0,
    'bytes: device payload matches app JSON.stringify (no \\/ escapes)');
$sisuPayload = sisu_authorize_payload('acc', 'devtok', $jwk, null);
ok(!array_key_exists('SessionId', $sisuPayload)
    && array_keys($sisuPayload) === ['AccessToken', 'AppId', 'DeviceToken',
        'Sandbox', 'SiteName', 'UseModernGamertag', 'ProofKey'],
    'bytes: sisu refresh payload has no SessionId, app field order');
$sisuPayloadSid = sisu_authorize_payload('acc', 'devtok', $jwk, 'sess');
ok(array_key_last($sisuPayloadSid) === 'SessionId',
    'bytes: SessionId, when present, is last (app spread order)');

// ---- reauth classification: only a dead refresh token says so
ok(refresh_reauth_required(400, 'invalid_grant'), 'reauth: invalid_grant');
ok(refresh_reauth_required(401, null), 'reauth: bare 401');
ok(!refresh_reauth_required(400, 'invalid_request'), 'reauth: other 400 is not reauth');
ok(!refresh_reauth_required(429, null), 'reauth: throttled is not reauth');
ok(!refresh_reauth_required(500, null), 'reauth: 5xx is not reauth');
ok(!refresh_reauth_required(200, null), 'reauth: 200 shape failure is not reauth');
ok(!refresh_reauth_required(0, null), 'reauth: transport failure is not reauth');

// ---- signing clock correction
$now = 1800000000;
ok(clock_offset_from_date(gmdate('D, d M Y H:i:s', $now + 3600) . ' GMT', $now) === 3600,
    'clock: +1h host skew learned from Date header');
ok(clock_offset_from_date(gmdate('D, d M Y H:i:s', $now + 10) . ' GMT', $now) === 0,
    'clock: small skew ignored');
ok(clock_offset_from_date('junk', $now) === 0 && clock_offset_from_date(null, $now) === 0,
    'clock: junk/missing Date ignored');
ok(clock_offset_from_date(gmdate('D, d M Y H:i:s', $now + 90000) . ' GMT', $now) === 0,
    'clock: absurd offset rejected');
$GLOBALS['keeper_clock_offset'] = 3600;
ok(abs(signing_time() - (time() + 3600)) <= 1, 'clock: signing_time applies learned offset');
unset($GLOBALS['keeper_clock_offset']);

// ---- upstream error-code / shape-key sanitisation
ok(upstream_error_code(['error' => 'invalid_grant']) === 'invalid_grant',
    'diag code: bare error code kept');
ok(upstream_error_code(['error' => 'see https://example.test/?t=secret']) === null,
    'diag code: message/URI-shaped error withheld');
ok(upstream_error_code(['error' => str_repeat('a', 200)]) === null,
    'diag code: overlong (token-shaped) error withheld');
ok(upstream_shape_keys(['entitlements' => [], 'bad key!' => 1]) === ['entitlements'],
    'diag keys: field names only, junk filtered');

// ---- error body surfaces attempts + diag
$GLOBALS['keeper_diag'] = ['planCache' => 'miss', 'chainStage' => 'sisu_authorize',
    'sisuStatus' => 400];
$body = keeper_error_body('plan_check_failed',
    ['attempts' => [['variant' => 'A', 'status' => 400, 'error' => 'BadRequest']]]);
ok(($body['attempts'][0]['status'] ?? null) === 400
    && ($body['diag']['chainStage'] ?? null) === 'sisu_authorize'
    && ($body['diag']['sisuStatus'] ?? null) === 400,
    'error body: attempts and diag both surface');
$GLOBALS['keeper_diag'] = [];

// ---- chain failure cooldown / escalation state
ok(chain_failure_cooldown_remaining(['failedAt' => 1000], 1010) === CHAIN_FAILURE_COOLDOWN - 10,
    'cooldown: remaining seconds after a chain failure');
ok(chain_failure_cooldown_remaining(['failedAt' => 1000], 1000 + CHAIN_FAILURE_COOLDOWN) === 0,
    'cooldown: expires');
ok(chain_failure_cooldown_remaining([], 1000) === 0, 'cooldown: no failure, no pause');
ok(chain_escalation_due([], 1000), 'escalation: due when never tried');
ok(!chain_escalation_due(['lastEscalationAt' => 1000], 1100),
    'escalation: not due inside cooldown');
ok(chain_escalation_due(['lastEscalationAt' => 1000], 1000 + PLAN_CHAIN_ESCALATION_COOLDOWN),
    'escalation: due after cooldown');
chain_state_save($uid, ['failedAt' => time(), 'stage' => 'device_token',
    'status' => 400, 'code' => 'session_refresh_failed']);
$state = chain_state_load($uid);
ok(($state['stage'] ?? null) === 'device_token' && ($state['status'] ?? null) === 400,
    'chain state: failure marker round-trips per account');

// ---- chain refresh: no stale SessionId, rotation persisted first
vault_save($uid, [
    'refreshToken' => 'refresh-old', 'sisuToken' => fake_sisu($XUID, 'uhs-owner', 'stale'),
    'sisuSessionId' => 'stale-session-id',
    'generation' => vault_load($uid)['generation'], 'xuid' => $XUID,
]);
xsts_cache_save($uid, 'http://mp.microsoft.com/', fake_xsts('uhs-owner'));
$rotatedPersistedBeforeSisu = false;
$refreshed = vault_chain_refresh($uid, vault_load($uid), [
    'refresh' => function (string $rt): array {
        return [['access_token' => 'access-new', 'refresh_token' => 'refresh-rotated'], 200, null];
    },
    'device' => function (): array {
        return [['Token' => 'fake.device', 'NotAfter' => gmdate('Y-m-d\TH:i:s\Z', time() + 3600)], 200, null];
    },
    'sisu' => function (string $access, array $device) use ($uid, $XUID, &$rotatedPersistedBeforeSisu): array {
        $rotatedPersistedBeforeSisu = vault_load($uid)['refreshToken'] === 'refresh-rotated';
        return [fake_sisu($XUID, 'uhs-owner', 'fresh'), 200, null];
    },
]);
ok($rotatedPersistedBeforeSisu, 'chain: rotated refresh token persisted before Sisu step');
ok($refreshed['refreshToken'] === 'refresh-rotated'
    && $refreshed['sisuSessionId'] === null
    && vault_load($uid)['sisuSessionId'] === null,
    'chain: stale sign-in SessionId cleared, never replayed');
ok(!is_file(user_cache_path($uid, xsts_cache_slot('http://mp.microsoft.com/'))),
    'chain: xsts caches invalidated on refresh');
ok((chain_state_load($uid)['failedAt'] ?? null) === null,
    'chain: success clears the failure marker');

// ---- device key consistency repair
$key = device_key();
$tampered = $key;
$tampered['jwk']['x'] = b64url_encode(str_repeat("\x09", 32));
$tampered['jwk']['y'] = b64url_encode(str_repeat("\x08", 32));
save_json_file(device_path(), $tampered);
$repairedKey = device_key();
ok($repairedKey['jwk'] === $key['jwk'] && $repairedKey['d'] === $key['d'],
    'device key: mismatched ProofKey repaired from private material');
$fromScalar = device_record_repair(['pem' => 'junk', 'd' => $key['d'],
    'jwk' => $tampered['jwk']]);
ok($fromScalar !== null && $fromScalar['jwk'] === $key['jwk'],
    'device key: public point re-derived from scalar alone');
ok(device_record_repair(['pem' => 'junk', 'd' => 'ZA', 'jwk' => $tampered['jwk']]) === null,
    'device key: unusable private material reported, not trusted');

// ---- emerald token-blaming / stop classification
ok(plan_emerald_token_blaming(400, ['error' => 'BadRequest']), 'emerald blame: 400');
ok(plan_emerald_token_blaming(401, null), 'emerald blame: 401');
ok(plan_emerald_token_blaming(200, ['error' => 'BadRequest']), 'emerald blame: 200 error shape');
ok(!plan_emerald_token_blaming(429, null), 'emerald blame: 429 is throttle, not token');
ok(!plan_emerald_token_blaming(500, null), 'emerald blame: 5xx is outage, not token');
ok(!plan_emerald_token_blaming(0, null), 'emerald blame: transport is not token');
ok(plan_emerald_should_stop(429, null) && plan_emerald_should_stop(500, null)
    && plan_emerald_should_stop(0, null) && plan_emerald_should_stop(302, null),
    'emerald stop: 429/5xx/transport/3xx stop (app rules)');
ok(!plan_emerald_should_stop(400, null) && !plan_emerald_should_stop(200, ['error' => 'x']),
    'emerald stop: 4xx and unparseable 200 advance to B');

// ---- plan attempts orchestration (live-shaped failures)
function plan_scenario(array $results, bool $fromCache, bool $allowChain, bool $remintChains = false): array
{
    $GLOBALS['keeper_diag'] = [];
    $calls = 0;
    $modes = [];
    $attempt = function (string $variant, string $body) use (&$calls, $results): array {
        $r = $results[min($calls, count($results) - 1)];
        $calls++;
        return $r;
    };
    $recover = function (string $mode) use (&$modes, $remintChains): bool {
        $modes[] = $mode;
        return $mode === 'remint' && $remintChains;
    };
    [$data, $log] = plan_run_attempts($attempt, $recover, $fromCache, $allowChain);
    return [$data, $log, $modes, $calls];
}
$planOk = [200, ['entitlements' => [], 'recurrences' => []]];
$em400 = [400, ['error' => 'BadRequest', 'message' => 'nope']];
[$data, $log, $modes, $calls] = plan_scenario([$em400, $em400, $planOk], true, true);
ok($data !== null && $modes === ['remint'] && $calls === 3,
    'plan: cached mp + emerald 400 A/B -> invalidate/remint -> A ok');
ok(($log[0]['error'] ?? null) === 'BadRequest'
    && ($log[0]['keys'] ?? null) === ['error', 'message'],
    'plan: attempt log carries error code + shape keys, no body');
ok(count(keeper_diag()['attempts'] ?? []) === count($log),
    'plan: attempts mirrored into diag for mid-recovery exits');
[$data, , $modes, $calls] = plan_scenario([$em400, $em400, $planOk], false, true);
ok($data !== null && $modes === ['chain'] && $calls === 3,
    'plan: fresh mp + emerald 400 A/B -> chain refresh -> A ok');
$em401 = [401, ['error' => 'Unauthorized']];
[$data, , $modes, $calls] = plan_scenario(
    [$em401, $em401, $em401, $em401, $planOk], true, true);
ok($data !== null && $modes === ['remint', 'chain'] && $calls === 5,
    'plan: 401 ladder remint then chain, one rung each');
$em200err = [200, ['error' => 'BadRequest']];
[$data, , $modes] = plan_scenario([$em200err, $em200err, $planOk], true, true);
ok($data !== null && $modes === ['remint'],
    'plan: emerald 200-error-shape invalidates cached mp');
[$data, , $modes, $calls] = plan_scenario([[429, null], $planOk], true, true);
ok($data === null && $modes === [] && $calls === 1, 'plan: 429 stops, no B, no recovery');
[$data, , $modes, $calls] = plan_scenario([[500, null], $planOk], true, true);
ok($data === null && $modes === [] && $calls === 1, 'plan: 5xx stops, no B, no recovery');
[$data, , $modes, $calls] = plan_scenario([[0, null], $planOk], false, true);
ok($data === null && $modes === [] && $calls === 1, 'plan: transport stops');
[$data, , $modes, $calls] = plan_scenario([$em400, $em400, $planOk], false, false);
ok($data === null && $modes === [] && $calls === 2,
    'plan: chain escalation cooldown respected');
[$data, , $modes, $calls] = plan_scenario(
    [$em400, $em400, $em400, $em400, $planOk], true, true, true);
ok($data === null && $modes === ['remint'] && $calls === 4,
    'plan: chain already done during remint -> no second chain');
[$data, , $modes, $calls] = plan_scenario([$planOk], true, true);
ok($data !== null && $modes === [] && $calls === 1, 'plan: healthy A, no recovery');

// ---- plan cacheable shape widened to parser wrappers, tightened
ok(plan_response_cacheable(200, ['Entitlements' => []]), 'plan cache: capitalised wrapper');
ok(plan_response_cacheable(200, ['items' => ['CFQ7TTC0KHS0' => []]]), 'plan cache: items dict');
ok(plan_response_cacheable(200, []), 'plan cache: bare empty list is a definitive answer');
ok(!plan_response_cacheable(200, ['entitlements' => 'scalar']),
    'plan cache: scalar wrapper never cached/served');
ok(!plan_response_cacheable(200, ['error' => 'BadRequest']),
    'plan cache: 200 error shape never cached');

// ---- streamconnect region inheritance (2026-12-17 connect_failed)
// The page's streamconnect call omitted forceRegionIp; once the
// GSSV cache was keyed by region IP, connect reminted unforced
// instead of reusing the session's Korea token. Absent key must
// inherit the session cache region; an explicit value (incl. '')
// always wins.
$koreaCache = ['forceRegionIp' => '168.126.63.1', 'gsToken' => 'fake.gs'];
ok(streamconnect_region_ip([], $koreaCache) === '168.126.63.1',
    'connect region: absent key inherits session cache region (Korea)');
ok(streamconnect_region_ip(['forceRegionIp' => '168.126.63.1'], null) === '168.126.63.1',
    'connect region: explicit Korea honoured without cache');
ok(streamconnect_region_ip(['forceRegionIp' => ''], $koreaCache) === '',
    'connect region: explicit empty = deliberately unforced, no inherit');
ok(streamconnect_region_ip(['forceRegionIp' => '4.2.2.2'], $koreaCache) === '4.2.2.2',
    'connect region: explicit region beats cached region');
ok(streamconnect_region_ip([], null) === '',
    'connect region: absent key + no cache = unforced');
ok(streamconnect_region_ip([], ['forceRegionIp' => 42]) === '',
    'connect region: junk cached region never trusted');
ok(streamconnect_region_ip(['forceRegionIp' => ['x']], $koreaCache) === '168.126.63.1',
    'connect region: junk input type falls back to session cache');
// Connect failure diag shape: stage/status/cache surface, codes only.
$GLOBALS['keeper_diag'] = ['connectStage' => 'connect_post',
    'connectStatus' => 403, 'gsCache' => 'hit', 'gsRegionForced' => 'yes'];
$body = keeper_error_body('connect_failed');
ok(($body['error'] ?? null) === 'connect_failed'
    && ($body['diag']['connectStage'] ?? null) === 'connect_post'
    && ($body['diag']['connectStatus'] ?? null) === 403
    && ($body['diag']['gsCache'] ?? null) === 'hit',
    'connect diag: stage/status/cache surface in error body');
$GLOBALS['keeper_diag'] = [];

// ---- diagnostics carry codes only
keeper_diag_note('mintStatus', 401);
$diagJson = json_encode(keeper_diag());
ok(strpos($diagJson, 'fake.') === false && strpos($diagJson, 'uhs-owner') === false,
    'diag: no token material / uhs values');

echo $failures ? ('FAILURES: ' . count($failures) . " (data dir kept: $root)\n") : "ALL PASS\n";
exit($failures ? 1 : 0);
