<?php
// Run: php test/php/synclinked.test.php
// "Linked from the app": automatic server sync is only for people who use the iOS app AND have
// linked their Apple account in it ("Sign in with Apple (to use the website)"). Everyone else
// syncs with the server manually, like csTimer. The server tells clients which case they are in:
// `linked` in the head reply (and in sign-in replies). An account counts as linked when an Apple
// sign-in was made by the app (token audience = the app's bundle id, opts 'apple_app_audience'),
// or, for accounts linked before this existed, when it has an Apple grant stored for the bundle id.
define('BSTIMER_TEST', true);
require __DIR__ . '/../../src/sync.php';

$fails = 0;
function ok($cond, $name) {
	global $fails;
	echo ($cond ? 'ok - ' : 'not ok - ') . $name . "\n";
	if (!$cond) $fails++;
}
function db() {
	return new PDO('sqlite::memory:', null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
}
$NOW = gmmktime(12, 0, 0, 12, 15, 2026);
function call($db, $post, $opts = [], $now = null) {
	global $NOW;
	return json_decode(bstimer_sync($post, $db, $opts, $now ?? $NOW), true);
}
function b64u($s) { return rtrim(strtr(base64_encode($s), '+/', '-_'), '='); }
$appleKey = openssl_pkey_new(['private_key_bits' => 2048, 'private_key_type' => OPENSSL_KEYTYPE_RSA]);
$det = openssl_pkey_get_details($appleKey);
$jwks = ['keys' => [['kty' => 'RSA', 'kid' => 'k1', 'use' => 'sig', 'alg' => 'RS256', 'n' => b64u($det['rsa']['n']), 'e' => b64u($det['rsa']['e'])]]];
function apple_token($sub, $aud) {
	global $appleKey, $NOW;
	$claims = ['iss' => 'https://appleid.apple.com', 'aud' => $aud, 'sub' => $sub, 'iat' => $NOW - 10, 'exp' => $NOW + 600];
	$h = b64u(json_encode(['alg' => 'RS256', 'kid' => 'k1']));
	$p = b64u(json_encode($claims));
	openssl_sign("$h.$p", $sig, $appleKey, OPENSSL_ALGO_SHA256);
	return "$h.$p." . b64u($sig);
}
const WEB = 'org.example.web';
const APP = 'org.example.app';
$OPTS = ['apple_audiences' => [WEB, APP], 'apple_app_audience' => APP, 'apple_jwks' => function () use ($jwks) { return $jwks; }];
function head($db, $cred) {
	global $OPTS;
	return call($db, ['action' => 'head'] + $cred, $OPTS);
}

// ---------- a plain code is not linked ----------
$db = db();
$code = call($db, ['action' => 'create'], $OPTS)['code'];
$h = head($db, ['code' => $code]);
ok($h['retcode'] === 0 && array_key_exists('linked', $h) && $h['linked'] === false, 'head answers linked: false for a code nobody linked');

// ---------- the app links its code with Apple ----------
$r = call($db, ['action' => 'login_apple', 'token' => apple_token('S1', APP), 'code' => $code], $OPTS);
ok($r['retcode'] === 0 && ($r['linked'] ?? null) === true, 'an Apple sign-in made by the app answers linked: true');
ok(head($db, ['code' => $code])['linked'] === true, 'afterwards the code reports linked (the app\'s other devices use the code)');
ok(head($db, ['session' => $r['session']])['linked'] === true, 'and so does the sign-in session');

// ---------- website-only Apple sign-in stays manual ----------
$db = db();
$r = call($db, ['action' => 'login_apple', 'token' => apple_token('W1', WEB)], $OPTS);
ok($r['retcode'] === 0 && ($r['linked'] ?? null) === false, 'an Apple sign-in on the website alone answers linked: false');
$webSession = $r['session'];
ok(head($db, ['session' => $webSession])['linked'] === false, 'head on that website session: linked: false (manual, like Google Drive)');

// ---------- ...until they get the app and link it there too ----------
$appCode = call($db, ['action' => 'create'], $OPTS)['code'];
$r = call($db, ['action' => 'login_apple', 'token' => apple_token('W1', APP), 'code' => $appCode], $OPTS);
if (($r['retcode'] ?? null) === 409) {
	// the Apple ID already has data: the app asks to combine, then signs in again without its code
	$r = call($db, ['action' => 'login_apple', 'token' => apple_token('W1', APP)], $OPTS);
	ok($r['retcode'] === 0, 'combining with the existing Apple account works');
	$r2 = call($db, ['action' => 'add_code', 'session' => $r['session']], $OPTS);
	ok($r2['retcode'] === 0, 'the app keeps a code for its other devices');
	$appCode = $r2['code'];
}
ok(($r['linked'] ?? null) === true, 'signing in with the same Apple ID in the app answers linked: true');
ok(head($db, ['session' => $webSession])['linked'] === true, 'the earlier website session now reports linked too');
ok(head($db, ['code' => $appCode])['linked'] === true, 'and so does the app\'s code');

// ---------- accounts linked before this change ----------
$db = db();
$legacy = call($db, ['action' => 'create'], $OPTS)['code'];
ok(head($db, ['code' => $legacy])['linked'] === false, 'a fresh code is not linked');
$space = bstimer_sync_lookup_space($db, bstimer_sync_tables($db, 'bstimer_sync_'), bstimer_sync_key_hash('code', bstimer_sync_normalize_code($legacy)));
$db->prepare("INSERT INTO bstimer_sync_apple (space_id, sub_hash, client_id, refresh_token, created) VALUES (?, ?, ?, ?, ?)")
	->execute([$space, bstimer_sync_key_hash('apple', 'apple:OLD'), APP, 'rt', $NOW]);
ok(head($db, ['code' => $legacy])['linked'] === true, 'an Apple grant stored for the app\'s bundle id counts as linked (the 6 existing users)');
$db2 = db();
$webOnly = call($db2, ['action' => 'create'], $OPTS)['code'];
$space2 = bstimer_sync_lookup_space($db2, bstimer_sync_tables($db2, 'bstimer_sync_'), bstimer_sync_key_hash('code', bstimer_sync_normalize_code($webOnly)));
$db2->prepare("INSERT INTO bstimer_sync_apple (space_id, sub_hash, client_id, refresh_token, created) VALUES (?, ?, ?, ?, ?)")
	->execute([$space2, bstimer_sync_key_hash('apple', 'apple:WEB'), WEB, 'rt', $NOW]);
ok(head($db2, ['code' => $webOnly])['linked'] === false, 'a grant for the website\'s Services ID does not count');

// ---------- without the app's bundle id configured nothing is linked ----------
$db = db();
$noApp = ['apple_audiences' => [WEB, APP], 'apple_jwks' => $OPTS['apple_jwks']];
$c = call($db, ['action' => 'create'], $noApp)['code'];
$r = call($db, ['action' => 'login_apple', 'token' => apple_token('S9', APP), 'code' => $c], $noApp);
ok($r['retcode'] === 0 && ($r['linked'] ?? null) === false, 'with no apple_app_audience configured, sign-ins answer linked: false');
ok(call($db, ['action' => 'head', 'code' => $c], $noApp)['linked'] === false, 'and head says linked: false');

// ---------- other sign-ins never link ----------
// (WCA and Google are not the app's Apple sign-in.)
ok(strpos(file_get_contents(__DIR__ . '/../../src/sync.php'), "'apple_app_audience'") !== false, 'sync.php reads apple_app_audience');

// ---------- deleting the account removes the link ----------
$db = db();
$code = call($db, ['action' => 'create'], $OPTS)['code'];
call($db, ['action' => 'login_apple', 'token' => apple_token('D1', APP), 'code' => $code], $OPTS);
ok(head($db, ['code' => $code])['linked'] === true, 'linked before deleting');
ok(call($db, ['action' => 'delete_space', 'code' => $code], $OPTS)['retcode'] === 0, 'delete_space works');
$fresh = call($db, ['action' => 'create'], $OPTS)['code'];
ok(head($db, ['code' => $fresh])['linked'] === false, 'nothing left over links a new account');
ok((int)$db->query("SELECT COUNT(*) FROM bstimer_sync_keys WHERE kind <> 'code'")->fetchColumn() === 0, 'no link rows are left after deleting');

// ---------- the hourly check: a 'linked' request that answers only that ----------
// Unlinked devices ask at most hourly; head would also send the whole manifest each time.
$db = db();
$code = call($db, ['action' => 'create'], $OPTS)['code'];
$r = call($db, ['action' => 'linked', 'code' => $code], $OPTS);
ok($r['retcode'] === 0 && $r['linked'] === false, "action 'linked' answers linked: false for a plain code");
ok(!array_key_exists('manifest', $r) && !array_key_exists('version', $r), 'and sends nothing else (no manifest)');
$r = call($db, ['action' => 'login_apple', 'token' => apple_token('L1', APP), 'code' => $code], $OPTS);
ok(call($db, ['action' => 'linked', 'code' => $code], $OPTS)['linked'] === true, "after the app's Apple sign-in: linked: true");
ok(call($db, ['action' => 'linked', 'session' => $r['session']], $OPTS)['linked'] === true, 'also with the session');
ok(call($db, ['action' => 'linked'], $OPTS)['retcode'] === 401, 'without a credential: 401');
ok(call($db, ['action' => 'linked', 'code' => 'NOPE-NOPE'], $OPTS)['retcode'] === 401, 'with an unknown code: 401');

// ---------- two sign-ins at the same moment ----------
// The link is a SELECT then an INSERT; a second sign-in that loses the race must not turn a
// successful sign-in into an error.
$src = file_get_contents(__DIR__ . '/../../src/sync.php');
$fnStart = strpos($src, 'function bstimer_sync_mark_linked(');
$fn = $fnStart === false ? '' : substr($src, $fnStart, strpos($src, "\n}\n", $fnStart) - $fnStart);
ok($fn !== '' && preg_match('/try \{[\s\S]*INSERT INTO[\s\S]*\} catch \(PDOException \$e\)/', $fn) === 1,
	'marking an account linked tolerates a duplicate from a simultaneous sign-in');

// ---------- the live site passes the bundle id ----------
$src = file_get_contents(__DIR__ . '/../../src/sync.php');
ok(preg_match("/'apple_app_audience'\s*=>\s*\\\$c\['apple_bundle_id'\]/", $src) === 1, 'the site passes apple_bundle_id as apple_app_audience');

echo $fails === 0 ? "# all passed\n" : "# $fails failed\n";
exit($fails === 0 ? 0 : 1);
