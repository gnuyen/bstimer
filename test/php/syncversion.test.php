<?php
// Run: php test/php/syncversion.test.php
// Which pages and app builds sync, and a gate for the day the data format changes.
//
// New pages send proto (the sync protocol, 1 now), page (the page's build version) and app (the
// iOS build, or empty) with every request. Pages already deployed, and pages a service worker
// keeps, send none of them: proto 0. Both must keep working exactly as before.
//
// Counts: accepted puts per day, protocol, page version and app build, in their own table, with
// no account, code or address: enough to see when old pages have stopped writing. A failing
// counter never fails a sync.
//
// The gate: each account has a format number, 0 for today's data. It only rises when an accepted
// put says it wrote a newer format the server knows (opts max_format, 0 in production: nothing
// can raise it yet) and the page's protocol covers. Once raised, writes (put, upload_slices,
// restore) from a lower protocol are refused with 426 "update required"; a deployed page treats
// that as an error and writes nothing. Reads stay open, so an old page can still look and sign out.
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
$NOW = gmmktime(12, 0, 0, 12, 16, 2026);
function call($db, $post, $opts = [], $now = null) {
	global $NOW;
	return json_decode(bstimer_sync($post, $db, $opts, $now ?? $NOW), true);
}
// A put of one session with one slice, as a page does it: upload_slices, then put.
function put($db, $code, $expected, $extra = [], $opts = [], $text = null) {
	$text = $text ?? ('slice ' . $expected . ' ' . random_int(0, 1 << 30));
	$h = hash('sha256', $text);
	$up = call($db, ['action' => 'upload_slices', 'code' => $code, 'slices' => json_encode([$h => $text])] + $extra, $opts);
	if ($up['retcode'] !== 0) {
		return $up;
	}
	$manifest = json_encode(['sessions' => ['u1' => ['meta' => ['name' => 'A'], 'slices' => [$h]]], 'properties' => []]);
	return call($db, ['action' => 'put', 'code' => $code, 'expected' => (string)$expected, 'manifest' => $manifest] + $extra, $opts);
}
function counts($db) {
	$rows = $db->query('SELECT * FROM "bstimer_sync_page_puts" ORDER BY proto, page, app')->fetchAll(PDO::FETCH_ASSOC);
	return array_map(function ($r) { return [$r['day'], (int)$r['proto'], $r['page'], $r['app'], (int)$r['puts']]; }, $rows);
}
const NEW_PAGE = ['proto' => '1', 'page' => '2026.12.16', 'app' => '41'];

// ---------- deployed pages (no proto) keep working ----------
$db = db();
$code = call($db, ['action' => 'create'])['code'];
ok(put($db, $code, 0)['retcode'] === 0, 'a deployed page (no proto) can put');
ok(call($db, ['action' => 'head', 'code' => $code])['version'] === 1, 'and read');
ok(call($db, ['action' => 'restore', 'code' => $code, 'version' => '1', 'expected' => '1'])['retcode'] === 0, 'and restore');
ok(put($db, $code, 2, NEW_PAGE)['retcode'] === 0, 'a new page can put to the same account');
ok(put($db, $code, 3)['retcode'] === 0, 'and a deployed page after it');

// ---------- counts: accepted puts only, nothing that identifies anyone ----------
$db = db();
$code = call($db, ['action' => 'create'])['code'];
put($db, $code, 0);
put($db, $code, 1, NEW_PAGE);
put($db, $code, 2, NEW_PAGE);
call($db, ['action' => 'head', 'code' => $code] + NEW_PAGE);
put($db, $code, 0, NEW_PAGE); // a conflict: not counted
put($db, $code, 3, ['proto' => '1', 'page' => '2026.12.16', 'app' => '']);
ok(counts($db) === [
	['2026-12-16', 0, '', '', 1],
	['2026-12-16', 1, '2026.12.16', '', 1],
	['2026-12-16', 1, '2026.12.16', '41', 2],
], 'accepted puts are counted per day, protocol, page and app; reads and conflicts are not');
$cols = array_column($db->query('PRAGMA table_info("bstimer_sync_page_puts")')->fetchAll(PDO::FETCH_ASSOC), 'name');
sort($cols);
ok($cols === ['app', 'day', 'page', 'proto', 'puts'], 'the table holds no account, code or address (' . implode(',', $cols) . ')');

$db = db();
$code = call($db, ['action' => 'create'])['code'];
put($db, $code, 0, ['proto' => 'x', 'page' => '1.0 beta/2+', 'app' => '41a']);
put($db, $code, 1, ['proto' => '-3', 'page' => str_repeat('a', 41), 'app' => '12345678901']);
ok(counts($db) === [['2026-12-16', 0, '', '', 2]], 'odd values are counted as unknown and never refuse a sync');

$db = db();
$code = call($db, ['action' => 'create'])['code'];
put($db, $code, 0, NEW_PAGE); // the table exists now
$db->exec('CREATE TRIGGER no_counts BEFORE INSERT ON "bstimer_sync_page_puts" BEGIN SELECT RAISE(ABORT, \'disk full\'); END');
$db->exec('CREATE TRIGGER no_count_updates BEFORE UPDATE ON "bstimer_sync_page_puts" BEGIN SELECT RAISE(ABORT, \'disk full\'); END');
$r = put($db, $code, 1, NEW_PAGE);
ok($r['retcode'] === 0 && call($db, ['action' => 'head', 'code' => $code])['version'] === 2, 'a counter that fails does not fail the put');

// ---------- the format gate ----------
$OPTS = ['max_format' => 1]; // a future server that knows format 1
$db = db();
$code = call($db, ['action' => 'create'])['code'];
ok(put($db, $code, 0, NEW_PAGE + ['format' => '1'])['retcode'] === 400, 'a format this server does not know is refused (production: max_format 0)');
ok(put($db, $code, 0, ['proto' => '1', 'page' => 'x', 'format' => '2'], ['max_format' => 2])['retcode'] === 400, 'a format above the page\'s own protocol is refused');
ok(put($db, $code, 0, NEW_PAGE + ['format' => '1'], $OPTS)['retcode'] === 0, 'a page writing format 1 is accepted');
$old = put($db, $code, 1, [], $OPTS);
ok($old['retcode'] === 426 && ($old['reason'] ?? '') === 'update required', 'then a deployed page (proto 0) is refused: 426 update required');
$h = hash('sha256', 'x');
ok(call($db, ['action' => 'upload_slices', 'code' => $code, 'slices' => json_encode([$h => 'x'])], $OPTS)['retcode'] === 426, 'its slice uploads too');
ok(call($db, ['action' => 'restore', 'code' => $code, 'version' => '1', 'expected' => '1'], $OPTS)['retcode'] === 426, 'and its restores');
ok(call($db, ['action' => 'head', 'code' => $code], $OPTS)['retcode'] === 0, 'it can still read');
ok(call($db, ['action' => 'versions', 'code' => $code], $OPTS)['retcode'] === 0, 'and list versions');
ok(call($db, ['action' => 'linked', 'code' => $code], $OPTS)['retcode'] === 0, 'and ask whether it is linked');
ok(put($db, $code, 1, NEW_PAGE, $OPTS)['retcode'] === 0, 'a protocol-1 page that does not name a format can still write');
ok(call($db, ['action' => 'restore', 'code' => $code, 'version' => '1', 'expected' => '2'] + NEW_PAGE, $OPTS)['retcode'] === 0, 'and restore an older version');
ok(put($db, $code, 3, [], $OPTS)['retcode'] === 426, 'the format is never lowered: not by a put without one, not by a restore');
$other = call($db, ['action' => 'create'])['code'];
ok(put($db, $other, 0, [], $OPTS)['retcode'] === 0, "another account's format is its own");
$gone = call($db, ['action' => 'delete_space', 'code' => $code], $OPTS);
ok($gone['retcode'] === 0, 'an old page can still delete the account');

echo $fails === 0 ? "# all passed\n" : "# $fails FAILED\n";
exit($fails === 0 ? 0 : 1);
