<?php
/* Local test rig ONLY — not part of the deliverable.
 * Router for `php -S localhost:80 -t web tests-web/php-router.php`:
 * serves the web/ frontend statically, generates the classic bundle
 * jsdom needs at /__bundle.js (same packaging as the stub server),
 * and routes /api/passkeeper.php to the REAL keeper. The keeper's
 * same-origin rule needs an https Origin whose host equals the
 * server's Host — on port 80 the test driver sends
 * `Origin: https://localhost`, which is the documented local-run
 * condition (see real-keeper-stream.mjs).
 */
$root = __DIR__ . '/../web';
$path = parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH);

if ($path === '/api/passkeeper.php') {
    require __DIR__ . '/../server/passkeeper.php';
    return true;
}
if ($path === '/__bundle.js') {
    $strip = function (string $s): string {
        $s = preg_replace('/^import .*$/m', '', $s);
        return preg_replace('/^export (default )?/m', '', $s);
    };
    header('Content-Type: text/javascript');
    echo $strip(file_get_contents($root . '/lib/scrub.js')), "\n",
         $strip(file_get_contents($root . '/lib/plan.js')), "\n",
         $strip(file_get_contents($root . '/app.js'));
    return true;
}
return false; // static file from the docroot
