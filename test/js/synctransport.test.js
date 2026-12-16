// Run with: node --test test/js/
// The browser's server backend (src/js/bstimer/synctransport.js) against the real
// sync.php, run through PHP's CLI on a throwaway SQLite database.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..', '..');
const ctx = { setTimeout, clearTimeout };
ctx.self = ctx;
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(root, 'src/js/lib/lzstring.js'), 'utf8') + ';this.LZString = LZString;', ctx);
vm.runInContext(fs.readFileSync(path.join(root, 'src/js/bstimer/synctransport.js'), 'utf8'), ctx);
const plain = (x) => JSON.parse(JSON.stringify(x));

function server(opts) {
	const db = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bssync-')), 'sync.db');
	const calls = [];
	const post = (params) => {
		calls.push(plain(params));
		const out = execFileSync('php', [path.join(root, 'test/php/sync_cli.php')], { input: JSON.stringify({ db, post: params, opts: opts || {} }) });
		return Promise.resolve(JSON.parse(out.toString()));
	};
	return { db, calls, post };
}
function transport(srv, extra = {}) {
	let cred = null;
	const cache = {};
	const deps = Object.assign({
		post: srv.post,
		sha256: (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex'),
		compress: (s) => ctx.LZString.compressToEncodedURIComponent(s),
		decompress: (s) => ctx.LZString.decompressFromEncodedURIComponent(s),
		cacheGet: (h) => Promise.resolve(cache[h]),
		cacheSet: (h, d) => { cache[h] = d; return Promise.resolve(); },
		credential: () => cred,
		setCredential: (c) => { cred = c; return Promise.resolve(); },
	}, extra);
	const t = ctx.syncServer.create(deps);
	return { t, cache, get cred() { return cred; }, set cred(c) { cred = c; } };
}

let ts = 1760000000;
const solve = (t) => [[0, t], "R U R' U' " + t, '', ts++];
function snapshot(n, name = 'A') {
	return { sessions: { u1: { meta: { name, opt: { scrType: '333' }, rank: 1 }, solves: Array.from({ length: n }, (_, i) => solve(1000 + i)) } }, properties: { useMilli: true } };
}
const actions = (srv, a) => srv.calls.filter((c) => c.action === a);

test('not available without a credential', () => {
	const x = transport(server());
	assert.equal(x.t.available(), false);
	x.cred = { code: 'X' };
	assert.equal(x.t.available(), true);
});

test('createCode creates a space and stores the code; an empty space reads as null', async () => {
	const srv = server(); const x = transport(srv);
	const code = await x.t.createCode();
	assert.match(code, /^[0-9A-Z]{26}$/);
	assert.deepEqual(plain(x.cred), { code });
	assert.equal(await x.t.get(), null);
});

test('put then get round-trips a snapshot exactly', async () => {
	const srv = server(); const x = transport(srv);
	await x.t.createCode();
	const snap = snapshot(5);
	const r = plain(await x.t.put(snap, null));
	assert.deepEqual(r, { ok: true, tag: '1' });
	const fresh = transport(srv); fresh.cred = x.cred; // another device, empty cache
	const got = plain(await fresh.t.get());
	assert.equal(got.tag, '1');
	assert.deepEqual(got.data, snap);
});

test('solves are split into slices of 1000; appending a solve uploads one slice', async () => {
	const srv = server(); const x = transport(srv);
	await x.t.createCode();
	const snap = snapshot(2500);
	await x.t.put(snap, null);
	const head = actions(srv, 'put').pop();
	assert.equal(JSON.parse(head.manifest).sessions.u1.slices.length, 3);
	const before = actions(srv, 'upload_slices').reduce((n, c) => n + Object.keys(JSON.parse(c.slices)).length, 0);
	assert.equal(before, 3);
	snap.sessions.u1.solves.push(solve(99999));
	await x.t.put(snap, '1');
	const after = actions(srv, 'upload_slices').reduce((n, c) => n + Object.keys(JSON.parse(c.slices)).length, 0);
	assert.equal(after - before, 1, 'only the changed last slice is sent');
});

test('a stale tag is a conflict', async () => {
	const srv = server(); const x = transport(srv);
	await x.t.createCode();
	await x.t.put(snapshot(1), null);
	assert.deepEqual(plain(await x.t.put(snapshot(2), null)), { conflict: true });
});

test('uploads are batched by slice count', async () => {
	const srv = server(); const x = transport(srv, { maxBatchSlices: 2 });
	await x.t.createCode();
	await x.t.put(snapshot(4500), null); // 5 slices
	assert.ok(actions(srv, 'upload_slices').length >= 3);
	const fresh = transport(srv); fresh.cred = x.cred;
	assert.equal(plain(await fresh.t.get()).data.sessions.u1.solves.length, 4500);
});

test('downloaded slices are cached: a second get fetches no slices', async () => {
	const srv = server(); const x = transport(srv);
	await x.t.createCode();
	await x.t.put(snapshot(1500), null);
	const reader = transport(srv); reader.cred = x.cred;
	await reader.t.get();
	const n = actions(srv, 'get_slices').length;
	await reader.t.get();
	assert.equal(actions(srv, 'get_slices').length, n);
});

test('a slice that does not match its hash is rejected', async () => {
	const srv = server(); const x = transport(srv);
	await x.t.createCode();
	await x.t.put(snapshot(3), null);
	const tamper = (p) => srv.post(p).then((r) => {
		if (p.action === 'get_slices') for (const k in r.slices) r.slices[k] = r.slices[k] + 'x';
		return r;
	});
	const reader = transport(srv, { post: tamper }); reader.cred = x.cred;
	await assert.rejects(reader.t.get());
});

test('server errors reject with the retcode', async () => {
	const x = transport(server());
	x.cred = { code: 'NOTAREALCODE' };
	await assert.rejects(x.t.get(), /401/);
});

test('versions and restore', async () => {
	const srv = server(); const x = transport(srv);
	await x.t.createCode();
	const first = snapshot(2, 'first');
	await x.t.put(first, null);
	await x.t.put(snapshot(3, 'second'), '1');
	const vs = plain(await x.t.versions());
	assert.deepEqual(vs.map((v) => v.version), [2, 1]);
	const r = plain(await x.t.restore(1, '2'));
	assert.deepEqual(r, { ok: true, tag: '3' });
	assert.equal(plain(await x.t.get()).data.sessions.u1.meta.name, 'first');
});

test('loginWca issues a session, links to the current code, and logout clears it', async () => {
	const srv = server(); const x = transport(srv);
	const code = await x.t.createCode();
	await x.t.put(snapshot(1), null);
	const token = crypto.createHash('sha256').update('salt42').digest('hex');
	const r = plain(await x.t.loginWca(token));
	assert.equal(r.created, false, 'linked to the code space');
	assert.ok(x.cred.session && x.cred.code === code, 'keeps the code and adds the session');
	assert.equal(plain(await x.t.get()).tag, '1');
	await x.t.logout();
	assert.equal(x.cred, null);
	const again = transport(srv);
	await again.t.loginWca(token);
	assert.equal(plain(await again.t.get()).tag, '1', 'signing in elsewhere reaches the same space');
	assert.ok(code);
});

test('loginGoogle signs in through the server and keeps the code', async () => {
	const srv = server({ google_client_id: 'cid', google_accounts: { tok1: 'sub-1', tok2: 'sub-1' } });
	const x = transport(srv);
	const code = await x.t.createCode();
	await x.t.put(snapshot(1), null);
	assert.equal(plain(await x.t.loginGoogle('tok1')).created, false, 'linked to the code space');
	assert.ok(x.cred.session && x.cred.code === code);
	const other = transport(srv);
	await other.t.loginGoogle('tok2');
	assert.equal(plain(await other.t.get()).tag, '1', 'a new token for the same account reaches the same space');
	await assert.rejects(transport(srv).t.loginGoogle('bad'), /server 401/);
});

test('deleteSpace deletes the server copy and forgets the credential', async () => {
	const srv = server(); const x = transport(srv);
	const code = await x.t.createCode();
	await x.t.put(snapshot(3), null);
	await x.t.deleteSpace();
	assert.equal(x.cred, null);
	const other = transport(srv); other.cred = { code };
	await assert.rejects(other.t.get(), /server 401/, 'the code no longer works');
	await assert.rejects(transport(srv).t.deleteSpace(), /server 401/, 'needs a credential');
});

test("loginApple sends Apple's authorization code with the token", async () => {
	const srv = server(); const x = transport(srv);
	await assert.rejects(x.t.loginApple('a.b.c', true, 'ac-1'), /server 404/); // not configured in this test
	assert.deepEqual(actions(srv, 'login_apple').map((c) => [c.token, c.auth_code]), [['a.b.c', 'ac-1']]);
	await assert.rejects(x.t.loginApple('a.b.c', true));
	assert.equal(actions(srv, 'login_apple')[1].auth_code, undefined, 'no code, no field');
});

// ---------- linked (automatic server sync only for accounts linked through the app) ----------
// See test/php/synclinked.test.php and test/js/syncpolicy.test.js.
const APP_AUD = 'org.example.app';
// Mark a space as linked the way the 6 accounts linked before this change are: an Apple grant
// stored for the app's bundle id.
function linkByGrant(srv, code) {
	execFileSync('php', ['-r', `
		define('BSTIMER_TEST', true); require ${JSON.stringify(path.join(root, 'src/sync.php'))};
		$db = new PDO('sqlite:' . ${JSON.stringify(srv.db)}, null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
		$t = bstimer_sync_tables($db, 'bstimer_sync_');
		$space = bstimer_sync_lookup_space($db, $t, bstimer_sync_key_hash('code', bstimer_sync_normalize_code(${JSON.stringify(code)})));
		$db->prepare('INSERT INTO bstimer_sync_apple (space_id, sub_hash, client_id, refresh_token, created) VALUES (?, ?, ?, ?, ?)')
			->execute([$space, bstimer_sync_key_hash('apple', 'apple:T'), ${JSON.stringify(APP_AUD)}, 'rt', 1]);
	`]);
}

test('every head reply passes linked to noteLinked', async () => {
	const srv = server({ apple_app_audience: APP_AUD });
	const seen = [];
	const x = transport(srv, { noteLinked: (v) => { seen.push(v); } });
	await x.t.createCode();
	await x.t.get();
	assert.deepEqual(seen, [false], 'a plain code is not linked');
	await x.t.put(snapshot(3), null);
	linkByGrant(srv, x.cred.code);
	await x.t.get();
	assert.equal(seen[seen.length - 1], true, 'after linking, the next head says linked');
});

test("checkLinked asks with one small 'linked' request and answers true or false", async () => {
	const srv = server({ apple_app_audience: APP_AUD });
	const seen = [];
	const x = transport(srv, { noteLinked: (v) => { seen.push(v); } });
	await x.t.createCode();
	const before = srv.calls.length;
	assert.equal(await x.t.checkLinked(), false);
	assert.deepEqual(srv.calls.slice(before).map((c) => c.action), ['linked'], "exactly one request, 'linked' (head would also send the manifest)");
	linkByGrant(srv, x.cred.code);
	assert.equal(await x.t.checkLinked(), true);
	assert.deepEqual(seen.slice(-2), [false, true], 'and tells noteLinked each time');
});

test('checkLinked without a credential makes no request', async () => {
	const srv = server({ apple_app_audience: APP_AUD });
	const x = transport(srv, { noteLinked: () => { throw new Error('must not be called'); } });
	assert.equal(await x.t.checkLinked(), null);
	assert.equal(srv.calls.length, 0);
});

test('without noteLinked the transport still works (older callers)', async () => {
	const srv = server({ apple_app_audience: APP_AUD });
	const x = transport(srv);
	await x.t.createCode();
	await x.t.put(snapshot(2), null);
	const got = await x.t.get();
	assert.equal(got.data.sessions.u1.solves.length, 2);
	assert.equal(await x.t.checkLinked(), false);
});

test('a sign-in reply with linked passes it on', async () => {
	const seen = [];
	const posts = [];
	const fake = (params) => { posts.push(params); return Promise.resolve({ retcode: 0, session: 'S', linked: true }); };
	const x = transport({ post: fake }, { noteLinked: (v) => { seen.push(v); } });
	x.cred = { code: 'ABCD' };
	await x.t.loginApple('tok', false, 'ac');
	assert.deepEqual(seen, [true]);
	assert.equal(x.cred.session, 'S');
});

test('after a sign-in, linked is reported only once the new credential is stored', async () => {
	// sync.js forgets the linked answer when the credential changes to another account, so the
	// answer for the new account must come after the credential.
	const order = [];
	const fake = () => Promise.resolve({ retcode: 0, session: 'S2', linked: true });
	const x = transport({ post: fake }, {
		noteLinked: (v) => { order.push('noteLinked'); },
		setCredential: (c) => { order.push('setCredential'); return Promise.resolve(); },
	});
	x.cred = null;
	await x.t.loginApple('tok', true, '');
	assert.deepEqual(order, ['setCredential', 'noteLinked']);
});

test('a linked answer for an account the page has since switched away from is ignored', async () => {
	// The check for code A is in flight when the page switches to code B: A's answer must not be
	// recorded as B's.
	const seen = [];
	let x;
	const fake = (params) => {
		if (params.action === 'linked' || params.action === 'head') {
			x.cred = { code: 'BBBB' }; // switched while the request was in flight
		}
		return Promise.resolve({ retcode: 0, linked: true, version: 0 });
	};
	x = transport({ post: fake }, { noteLinked: (v) => { seen.push(v); } });
	x.cred = { code: 'AAAA' };
	await x.t.checkLinked();
	assert.deepEqual(seen, [], 'checkLinked');
	x.cred = { code: 'AAAA' };
	await x.t.get();
	assert.deepEqual(seen, [], 'get');
	x.cred = { code: 'AAAA' };
	const steady = (params) => Promise.resolve({ retcode: 0, linked: true, version: 0 });
	const y = transport({ post: steady }, { noteLinked: (v) => { seen.push(v); } });
	y.cred = { code: 'AAAA' };
	await y.t.checkLinked();
	assert.deepEqual(seen, [true], 'an answer for the same account is still passed on');
});


// ---------- the slice cache stays the size of the synced copy ----------
// Every put makes a new last slice, so without pruning the cache keeps every old version forever.

function pruning(srv) {
	const x = transport(srv, {});
	x.prunes = 0;
	x.t = ctx.syncServer.create({
		post: srv.post,
		sha256: (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex'),
		compress: (s) => ctx.LZString.compressToEncodedURIComponent(s),
		decompress: (s) => ctx.LZString.decompressFromEncodedURIComponent(s),
		cacheGet: (h) => Promise.resolve(x.cache[h]),
		cacheSet: (h, d) => { x.cache[h] = d; return Promise.resolve(); },
		cachePrune: (keep) => {
			x.prunes++;
			for (const h of Object.keys(x.cache)) if (!keep[h]) delete x.cache[h];
			return Promise.resolve();
		},
		credential: () => x.cred,
		setCredential: (c) => { x.cred = c; return Promise.resolve(); },
	});
	return x;
}
const manifestHashes = async (srv, cred) => {
	const y = transport(srv); y.cred = cred;
	const head = await srv.post({ action: 'head', code: cred.code });
	const m = JSON.parse(head.manifest);
	return Object.values(m.sessions).flatMap((s) => s.slices).sort();
};

test('after a put, the cache holds only the slices of the copy just written', async () => {
	const srv = server(); const x = pruning(srv);
	await x.t.createCode();
	const snap = snapshot(1500);
	let r = await x.t.put(snap, null);
	snap.sessions.u1.solves.push(solve(9000));       // a new solve: a new last slice
	r = await x.t.put(snap, r.tag);
	assert.ok(r.ok);
	assert.deepEqual(Object.keys(x.cache).sort(), await manifestHashes(srv, x.cred), 'the old last slice is gone');
});

test('after a get, the cache holds only the slices of the copy just read', async () => {
	const srv = server(); const x = pruning(srv);
	await x.t.createCode();
	await x.t.put(snapshot(1500), null);
	x.cache['0'.repeat(64)] = 'left over from an older copy';
	await x.t.get();
	assert.deepEqual(Object.keys(x.cache).sort(), await manifestHashes(srv, x.cred));
	assert.ok(x.prunes >= 1);
});

test('a prune that fails does not fail the sync', async () => {
	const srv = server(); const x = pruning(srv);
	await x.t.createCode();
	x.t = ctx.syncServer.create({
		post: srv.post,
		sha256: (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex'),
		compress: (s) => ctx.LZString.compressToEncodedURIComponent(s),
		decompress: (s) => ctx.LZString.decompressFromEncodedURIComponent(s),
		cacheGet: (h) => Promise.resolve(x.cache[h]),
		cacheSet: (h, d) => { x.cache[h] = d; return Promise.resolve(); },
		cachePrune: () => Promise.reject(new Error('storage busy')),
		credential: () => x.cred,
		setCredential: (c) => { x.cred = c; return Promise.resolve(); },
	});
	const r = await x.t.put(snapshot(5), null);
	assert.ok(r.ok);
	const got = await x.t.get();
	assert.equal(got.data.sessions.u1.solves.length, 5);
});


// A transport whose cache can be told to fail, or whose prune can hang.
function cached(srv, opts = {}) {
	const x = { cache: {}, cred: null, prunes: [] };
	x.t = ctx.syncServer.create(Object.assign({
		post: srv.post,
		sha256: (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex'),
		compress: (s) => ctx.LZString.compressToEncodedURIComponent(s),
		decompress: (s) => ctx.LZString.decompressFromEncodedURIComponent(s),
		cacheGet: (h) => Promise.resolve(x.cache[h]),
		cacheSet: (h, d) => {
			if (x.full) { return Promise.reject(Object.assign(new Error('QuotaExceededError'), { name: 'QuotaExceededError' })); }
			x.cache[h] = d;
			return Promise.resolve();
		},
		cachePrune: (keep) => {
			x.prunes.push(Object.keys(keep).length);
			if (x.hang) { return new Promise(() => {}); }
			for (const h of Object.keys(x.cache)) { if (!keep[h]) { delete x.cache[h]; } }
			return Promise.resolve();
		},
		credential: () => x.cred,
		setCredential: (c) => { x.cred = c; return Promise.resolve(); },
		pruneTimeoutMs: 200,
	}, opts));
	return x;
}

test('a full cache does not stop an upload or a download (the cache is only a copy)', async () => {
	const srv = server(); const x = cached(srv);
	await x.t.createCode();
	x.full = true;                                    // the device's storage is full
	const r = await x.t.put(snapshot(1500), null);
	assert.ok(r.ok, 'uploaded');
	const got = await x.t.get();
	assert.equal(got.data.sessions.u1.solves.length, 1500, 'and read back');
	const other = cached(srv); other.cred = x.cred;
	assert.equal((await other.t.get()).data.sessions.u1.solves.length, 1500, 'another device has it');
});

test('an empty server space (a new code, or after "Delete synced data") empties the slice cache', async () => {
	const srv = server(); const x = cached(srv);
	await x.t.createCode();
	x.cache['a'.repeat(64)] = 'from the old account';
	x.cache['b'.repeat(64)] = 'from the old account';
	assert.equal(await x.t.get(), null);
	assert.deepEqual(Object.keys(x.cache), [], 'nothing left from before');
});

test('a prune that never finishes does not hold up a sync', async () => {
	const srv = server(); const x = cached(srv);
	await x.t.createCode();
	x.hang = true;
	const t0 = Date.now();
	const r = await x.t.put(snapshot(5), null);
	assert.ok(r.ok);
	const got = await x.t.get();
	assert.equal(got.data.sessions.u1.solves.length, 5);
	assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`);
	assert.equal(x.prunes.length, 2, 'it was tried both times');
});
