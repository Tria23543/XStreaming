<?php
/* Local test rig ONLY — not part of the deliverable.
 * Transport capture for the keeper's action_xbox: serves the REAL
 * passkeeper.php definitions with http_request() replaced by a
 * recording stub, so tests-web/capture-xbox.mjs can assert exactly
 * which headers the keeper forwards upstream for a page-supplied
 * xbox proxy call. This is the rig class that catches an allowlist
 * silently stripping a header the upstream door requires (the
 * catalog MissingOrInvalidCallingAppName failure).
 *
 * The stub answers the XSTS mint with a valid-shaped fake token and
 * every other upstream with an empty 200, and appends one JSON line
 * per call to <data dir>/capture.jsonl. A fake vault + a fixed-id
 * browser session are seeded on first use (same fake-Sisu shape as
 * seed-keeper.php), so the driver can authenticate with the
 * xs_session cookie. CAPTURE_SESSION_ID must match capture-xbox.mjs.
 *
 * Run (port 80, for the keeper's same-origin rule — see
 * real-keeper-stream.mjs):
 *   PASSKEEPER_DATA_DIR=/tmp/xcap/data \
 *     php -S localhost:80 -t /tmp/xcap/docroot \
 *       tests-web/capture-xbox-server.php
 */

const CAPTURE_SESSION_ID = 'abababababababababababababababababababababababababababababababab';

/* The recording transport. Defined BEFORE the keeper definitions are
 * loaded (their own http_request is cut out of the source below), so
 * every upstream call the keeper makes lands here. */
function http_request(string $method, string $url, array $headers, ?string $body): array
{
    $line = json_encode([
        'method' => $method, 'url' => $url,
        'headers' => $headers, 'body' => $body,
    ]);
    file_put_contents(
        data_dir() . '/capture.jsonl',
        $line . "\n",
        FILE_APPEND | LOCK_EX
    );
    if (strpos($url, 'xsts.auth.xboxlive.com') !== false) {
        $future = gmdate('Y-m-d\TH:i:s\Z', time() + 86400);
        return [200, [], json_encode([
            'Token' => 'CAPTURE_XSTS_TOKEN',
            'NotAfter' => $future,
            'DisplayClaims' => ['xui' => [[
                'uhs' => 'captureuhs', 'xid' => '2533274790000099',
            ]]],
        ])];
    }
    return [200, [], '{}'];
}

/* Load the real keeper's definitions with its own http_request cut
 * out (the stub above replaces it) and the router cut off. */
$src = file_get_contents(__DIR__ . '/../server/passkeeper.php');
$start = strpos($src, "\nfunction http_request(");
if ($start === false) {
    fwrite(STDERR, "http_request definition not found\n");
    exit(1);
}
$next = strpos($src, "\nfunction ", $start + 1);
$src = substr($src, 0, $start) . substr($src, $next);
$cut = strpos($src, "\n// Router");
if ($cut === false) {
    fwrite(STDERR, "router marker not found\n");
    exit(1);
}
eval(substr($src, strlen('<?php'), $cut - strlen('<?php')));

/* Seed the fake vault + fixed session once (keeper storage functions,
 * the seed-keeper.php pattern). */
$captureUid = uid_for_xuid('2533274790000099');
if (vault_load($captureUid) === null) {
    $generation = bin2hex(random_bytes(16));
    $future = gmdate('Y-m-d\TH:i:s\Z', time() + 86400);
    vault_save($captureUid, [
        'refreshToken' => 'capture-refresh-token',
        'sisuToken' => [
            'TitleToken' => ['Token' => 'capture.title.token', 'NotAfter' => $future],
            'UserToken' => ['Token' => 'capture.user.token', 'NotAfter' => $future],
            'AuthorizationToken' => [
                'Token' => 'capture.auth.token',
                'NotAfter' => $future,
                'DisplayClaims' => ['xui' => [[
                    'xid' => '2533274790000099', 'uhs' => 'captureuhs',
                ]]],
            ],
        ],
        'sisuSessionId' => '',
        'generation' => $generation,
        'xuid' => '2533274790000099',
    ]);
    file_put_contents(
        session_path(CAPTURE_SESSION_ID),
        json_encode(['createdAt' => time(), 'generation' => $generation, 'uid' => $captureUid]),
        LOCK_EX
    );
}

$path = parse_url($_SERVER['REQUEST_URI'] ?? '', PHP_URL_PATH);
if ($path === '/api/passkeeper.php') {
    action_xbox(); // exits with the proxied response
    exit;
}
http_response_code(404);
echo 'capture rig: POST /api/passkeeper.php?action=xbox only';
