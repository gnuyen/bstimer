<?php
// Test router for app_sync_e2e.py: php -S 127.0.0.1:8080 test/browser/app_router.php (from src/).
// Ports 8080 and 8081 act as two iOS app installs signed in to the same iCloud account: their
// config.local.js defines a fake webkit.messageHandlers.bsCloud bridge backed by
// /fakecloud (a JSON file). Port 8082 is a plain web browser.
$path = parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH);
$store = getenv('FAKECLOUD_FILE') ?: sys_get_temp_dir() . '/bstimer-fakecloud.json';

if ($path === '/fakecloud') {
	header('Content-Type: application/json');
	$msg = json_decode(file_get_contents('php://input'), true) ?: [];
	$fp = fopen($store, 'c+');
	flock($fp, LOCK_EX);
	$st = json_decode(stream_get_contents($fp), true) ?: ['data' => null, 'tag' => null, 'code' => null, 'n' => 0];
	$out = null;
	switch ($msg['op'] ?? '') {
		case 'status': $out = ['available' => true, 'code' => $st['code']]; break;
		case 'get': $out = $st['data'] === null ? null : ['data' => $st['data'], 'tag' => $st['tag']]; break;
		case 'put':
			if (($msg['tag'] ?? null) !== $st['tag']) { $out = ['conflict' => true]; break; }
			$st['n']++;
			$st['data'] = $msg['data'];
			$st['tag'] = 't' . $st['n'];
			$out = ['ok' => true, 'tag' => $st['tag']];
			break;
		case 'setCode': $st['code'] = $msg['code']; $out = true; break;
		case 'deleteAll': $st['data'] = null; $st['tag'] = null; $st['code'] = null; $st['settings'] = null; $out = true; break;
		case 'getSettings': $out = $st['settings'] ?? null; break;
		case 'setSettings': $st['settings'] = $msg['data']; $out = true; break;
		case 'reset': $st = ['data' => null, 'tag' => null, 'code' => null, 'n' => 0]; $out = true; break;
		case 'peek': $out = $st; break;
	}
	ftruncate($fp, 0);
	rewind($fp);
	fwrite($fp, json_encode($st));
	fclose($fp);
	echo json_encode($out);
	return true;
}

// Stand-in for oauthwca.php: counts sign-in code exchanges (GET /oauthhits reads the count).
$hits = sys_get_temp_dir() . '/bstimer-oauthhits';
if ($path === '/oauthwca.php') {
	file_put_contents($hits, (string)((int)@file_get_contents($hits) + 1));
	header('Content-Type: application/json');
	echo '{"error":"test stand-in"}';
	return true;
}
if ($path === '/oauthhits') {
	header('Content-Type: application/json');
	if (($_GET['reset'] ?? '') === '1') {
		@unlink($hits);
	}
	echo (int)@file_get_contents($hits);
	return true;
}

// Counts sync.php requests per port (GET /synchits[?reset=1] reads {"8080": {"head": 2, ...}, ...}),
// so the test can prove a device did not contact the server at all.
$synchits = sys_get_temp_dir() . '/bstimer-synchits.json';
if ($path === '/sync.php') {
	$host = $_SERVER['HTTP_HOST'] ?? '';
	$port = substr($host, strrpos($host, ':') + 1);
	$fp = fopen($synchits, 'c+');
	flock($fp, LOCK_EX);
	$h = json_decode(stream_get_contents($fp), true) ?: [];
	$action = (string)($_POST['action'] ?? '?');
	$h[$port][$action] = ($h[$port][$action] ?? 0) + 1;
	ftruncate($fp, 0);
	rewind($fp);
	fwrite($fp, json_encode($h));
	fclose($fp);
	return false; // the real sync.php answers
}
if ($path === '/synchits') {
	header('Content-Type: application/json');
	echo @file_get_contents($synchits) ?: '{}';
	if (($_GET['reset'] ?? '') === '1') {
		@unlink($synchits);
	}
	return true;
}

// Test only: link the account behind ?code= as the app's Sign in with Apple does, by storing an
// Apple grant for the app's bundle id (the test config must set apple_bundle_id). A real Apple
// sign-in can't run in this test; test/php/synclinked.test.php covers that path.
if ($path === '/testlink') {
	define('BSTIMER_TEST', true);
	require __DIR__ . '/../../src/sync.php';
	$c = bstimer_config();
	$db = new PDO($c['sync_dsn'], null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
	$t = bstimer_sync_tables($db, $c['sync_table_prefix'] ?? 'bstimer_sync_');
	$space = bstimer_sync_lookup_space($db, $t, bstimer_sync_key_hash('code', bstimer_sync_normalize_code((string)($_GET['code'] ?? ''))));
	header('Content-Type: application/json');
	if ($space === null || ($c['apple_bundle_id'] ?? '') === '') {
		echo '{"ok":false}';
		return true;
	}
	$db->prepare("INSERT INTO " . $t['apple'] . " (space_id, sub_hash, client_id, refresh_token, created) VALUES (?, ?, ?, ?, ?)")
		->execute([$space, bstimer_sync_key_hash('apple', 'apple:e2e:' . $space), $c['apple_bundle_id'], 'rt', time()]);
	echo '{"ok":true}';
	return true;
}

if ($path === '/js/bstimer/config.local.js') {
	header('Content-Type: application/javascript');
	echo "var SITE_CONFIG = {'syncServer': 'sync.php', 'compServer': '', 'battleSocket': '', 'supportUrl': 'help.html', 'privacyUrl': 'policy.html'};\n";
	$port = (int)($_SERVER['SERVER_PORT'] ?? 0);
	$host = $_SERVER['HTTP_HOST'] ?? '';
	if (substr($host, -5) !== ':8082') {
		echo <<<'JS'
window.webkit = {messageHandlers: {bsCloud: {postMessage: function (msg) {
	return fetch('/fakecloud', {method: 'POST', body: JSON.stringify(msg)}).then(function (r) { return r.json(); });
}}}};
JS;
	}
	return true;
}
return false;
