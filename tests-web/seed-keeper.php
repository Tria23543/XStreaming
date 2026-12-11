<?php
/* Local test rig ONLY — not part of the deliverable.
 * Seeds a fake account vault + browser session into a keeper data
 * dir so the
 * REAL passkeeper.php can be exercised end to end without Microsoft
 * credentials. The fake Sisu token is "fresh" (far-future NotAfter),
 * so the keeper skips the refresh chain and goes straight to minting
 * an XSTS token from it; Microsoft rejects the fake material, which
 * lands the request exactly at the mint stage (validate_XstsToken)
 * the stream test asserts on.
 *
 * Usage: PASSKEEPER_DATA_DIR=<dir> php seed-keeper.php
 * Prints the browser session id (adopt it via the xs_session cookie).
 */
$src = file_get_contents(__DIR__ . '/../server/passkeeper.php');
$cut = strpos($src, "\n// Router");
if ($cut === false) {
    fwrite(STDERR, "router marker not found\n");
    exit(1);
}
// Definitions only: everything above the router (the router itself
// would route a request and exit).
eval(substr($src, strlen('<?php'), $cut - strlen('<?php')));

$generation = bin2hex(random_bytes(16));
$future = gmdate('Y-m-d\TH:i:s\Z', time() + 86400);
$vault = [
    'refreshToken' => 'seed-refresh-token',
    'sisuToken' => [
        'TitleToken' => ['Token' => 'seed.title.token', 'NotAfter' => $future],
        'UserToken' => ['Token' => 'seed.user.token', 'NotAfter' => $future],
        'AuthorizationToken' => [
            'Token' => 'seed.auth.token',
            'NotAfter' => $future,
            'DisplayClaims' => ['xui' => [['xid' => '2533274790000099', 'uhs' => 'seeduhs']]],
        ],
    ],
    'sisuSessionId' => '',
    'generation' => $generation,
];
$vault['xuid'] = '2533274790000099';
$uid = uid_for_xuid($vault['xuid']);
vault_save($uid, $vault);

$id = bin2hex(random_bytes(32));
file_put_contents(
    session_path($id),
    json_encode(['createdAt' => time(), 'generation' => $generation, 'uid' => $uid]),
    LOCK_EX
);
echo $id, "\n";
