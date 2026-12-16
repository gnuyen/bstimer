// Run with: node --test test/js/
// Runs the real src/js/bstimer/sync.js (the sync controller) in a sandbox, against the real
// sync.php (through PHP's CLI on a throwaway SQLite database) and a fake iCloud bridge, so the
// tests check behaviour, not source text: which requests reached the server, what iCloud holds.
// Written after an ultra review found bugs that source-level tests had let through.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..');
const src = (f) => fs.readFileSync(path.join(ROOT, 'src', f), 'utf8');
const APP_AUD = 'org.example.app';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, what, ms = 5000) {
	const end = Date.now() + ms;
	while (!cond() && Date.now() < end) { await sleep(20); }
	assert.ok(cond(), 'waited for ' + what);
}

// ---------- the real server ----------
function server() {
	const db = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bscontroller-')), 'sync.db');
	const calls = [];
	let down = false;
	let hang = false;
	const srv = {
		db,
		calls,
		set down(v) { down = v; },
		set hang(v) { hang = v; },
		actions: (a) => calls.filter((c) => c === a).length,
		fetch(url, init) {
			const params = Object.fromEntries(new URLSearchParams(init.body));
			if (hang) {
				return new Promise(() => {});
			}
			if (down) {
				return Promise.reject(new TypeError('Load failed'));
			}
			calls.push(params.action);
			(srv.params || (srv.params = [])).push(params);
			const out = execFileSync('php', [path.join(ROOT, 'test/php/sync_cli.php')],
				{ input: JSON.stringify({ db, post: params, opts: { apple_app_audience: APP_AUD } }) });
			const body = out.toString();
			return Promise.resolve({ json: () => Promise.resolve(JSON.parse(body)) });
		},
		create() {
			const out = execFileSync('php', [path.join(ROOT, 'test/php/sync_cli.php')],
				{ input: JSON.stringify({ db, post: { action: 'create' }, opts: {} }) });
			return JSON.parse(out.toString()).code;
		},
		link(code) { // as the app's Sign in with Apple does: an Apple grant for the bundle id
			execFileSync('php', ['-r', `
				define('BSTIMER_TEST', true); require ${JSON.stringify(path.join(ROOT, 'src/sync.php'))};
				$db = new PDO('sqlite:' . ${JSON.stringify(db)}, null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
				$t = bstimer_sync_tables($db, 'bstimer_sync_');
				$space = bstimer_sync_lookup_space($db, $t, bstimer_sync_key_hash('code', bstimer_sync_normalize_code(${JSON.stringify(code)})));
				$db->prepare('INSERT INTO bstimer_sync_apple (space_id, sub_hash, client_id, refresh_token, created) VALUES (?, ?, ?, ?, ?)')
					->execute([$space, bstimer_sync_key_hash('apple', 'apple:' . $space), ${JSON.stringify(APP_AUD)}, 'rt', 1]);
			`]);
		},
	};
	return srv;
}

// ---------- a fake iCloud (the app's bsCloud bridge) ----------
function icloud(code, delayMs) {
	const st = { code: code || null, data: null, tag: null, n: 0, settings: null, puts: 0 };
	st.post = (msg) => (delayMs ? sleep(delayMs) : Promise.resolve()).then(() => st.answer(msg));
	st.answer = (msg) => {
		switch (msg.op) {
			case 'status': return Promise.resolve({ available: true, code: st.code });
			case 'get': return Promise.resolve(st.data === null ? null : { data: st.data, tag: st.tag });
			case 'put':
				if ((msg.tag === undefined ? null : msg.tag) !== st.tag) { return Promise.resolve({ conflict: true }); }
				st.n++; st.puts++; st.data = msg.data; st.tag = 't' + st.n;
				return Promise.resolve({ ok: true, tag: st.tag });
			case 'setCode': st.code = msg.code; return Promise.resolve(true);
			case 'getSettings': return Promise.resolve(st.settings);
			case 'setSettings': st.settings = msg.data; return Promise.resolve(true);
			case 'deleteAll': st.data = null; st.tag = null; st.code = null; return Promise.resolve(true);
			default: return Promise.reject(new Error('unknown op ' + msg.op));
		}
	};
	return st;
}

// ---------- the page ----------
// opts: { srv, cloud (fake iCloud or null for the website), policy: false to leave out
// syncpolicy.js, policyOverrides, cred, prefs }
// Just enough IndexedDB for sync.js's key-value store, kept in a Map: get, put, delete and a key
// cursor; a transaction completes once every request in it has finished.
function fakeIndexedDB(map) {
	const copy = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
	return {
		open() {
			const req = {};
			req.result = {
				objectStoreNames: { contains: () => true },
				createObjectStore() {},
				transaction() {
					const tx = {};
					let pending = 0, done = false, deletes = 0;
					const settle = () => {
						if (pending === 0 && !done) {
							done = true;
							if (deletes) { (map.txDeletes || (map.txDeletes = [])).push(deletes); }
							setTimeout(() => { if (tx.oncomplete) tx.oncomplete(); }, 0);
						}
					};
					const request = (fn) => {
						const r = {};
						pending++;
						setTimeout(() => { r.result = fn(); if (r.onsuccess) r.onsuccess({ target: r }); pending--; settle(); }, 0);
						return r;
					};
					tx.objectStore = () => ({
						get: (k) => {
							if (map.failGet && map.failGet(k)) { // a read error (IndexedDB can fail a request)
								const r = {};
								pending++;
								setTimeout(() => { r.error = new Error('UnknownError'); if (r.onerror) r.onerror({ target: r }); pending--; settle(); }, 0);
								return r;
							}
							return request(() => copy(map.get(k)));
						},
						put: (v, k) => { map.set(k, copy(v)); (map.log || (map.log = [])).push('put ' + k); return request(() => k); },
						delete: (k) => { map.delete(k); deletes++; (map.log || (map.log = [])).push('delete ' + k); return request(() => undefined); },
						openKeyCursor(range) {
							const keys = Array.from(map.keys()).sort().filter((k) => !range || (k >= range.lower && k <= range.upper));
							map.walked = (map.walked || 0) + keys.length;
							let i = 0;
							const r = {};
							const step = () => {
								pending++;
								setTimeout(() => {
									r.result = i < keys.length ? { key: keys[i], continue() { i++; step(); } } : null;
									if (r.onsuccess) r.onsuccess({ target: r });
									pending--;
									settle();
								}, 0);
							};
							step();
							return r;
						},
					});
					return tx;
				},
			};
			setTimeout(() => req.onsuccess(), 0);
			return req;
		},
	};
}

function page(opts) {
	const handlers = { ready: [], doc: {}, win: {} };
	const props = {
		sessionN: 1, session: 1,
		sessionData: JSON.stringify({ 1: { name: 'Main', opt: {}, rank: 1, uid: 'uid-main' } }),
	};
	let solves = Array.from({ length: 30 }, (_, i) => [[0, 9000 + i], 'R U R\' U\' ' + i, '', 1760000000 + i]);
	const ls = { properties: JSON.stringify({ sessionN: 1, sessionData: props.sessionData }) };
	Object.defineProperty(ls, 'clear', { value: () => { for (const k of Object.keys(ls)) delete ls[k]; } });
	const $ = (x) => {
		if (typeof x === 'function') { handlers.ready.push(x); return undefined; }
		const target = x && x.nodeType === 9 ? handlers.doc : handlers.win;
		const chain = { on: (ev, fn) => { target[ev] = fn; return chain; } };
		return chain;
	};
	$.param = (o) => new URLSearchParams(o).toString();
	$.sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
	const document = { nodeType: 9, visibilityState: 'visible', body: {}, createTextNode: () => ({}) };
	const ctx = {
		console, Promise, setTimeout, clearTimeout, setInterval: () => 0, JSON, Math, Date, Object, Array, String,
		execMain: (fn) => fn(),
		siteConfig: { syncServer: 'sync.php', appleServicesId: '' },
		kernel: {
			getProp: (k) => props[k], setProp: (k, v) => { props[k] = v; },
			regListener: () => {}, loadProp: () => {}, pushSignal: () => {},
		},
		storage: {
			exportAll: () => Promise.resolve({ session1: solves.slice() }),
			importAll: (o) => { solves = (o.session1 || []).slice(); return Promise.resolve(); },
		},
		localStorage: ls,
		mathlib: { str2obj: (s) => { try { return JSON.parse(s); } catch (e) { return {}; } }, obj2str: (o) => JSON.stringify(o) },
		logohint: { push: () => {} },
		location: { reload: () => { ctx.reloads++; }, pathname: '/', hash: '', search: '', origin: 'http://test' },
		history: { replaceState: () => {} },
		confirm: () => true, alert: () => {}, prompt: () => null,
		fetch: (u, i) => opts.srv.fetch(u, i),
		document,
		$,
		reloads: 0,
	};
	if (opts.ua) {
		ctx.navigator = { userAgent: opts.ua };
	}
	if (opts.pageVersion) {
		ctx.CSTIMER_VERSION = opts.pageVersion;
	}
	if (opts.kv) {
		ctx.indexedDB = fakeIndexedDB(opts.kv);
		ctx.IDBKeyRange = { bound: (lower, upper) => ({ lower, upper }) };
	}
	ctx.window = ctx;
	ctx.self = ctx;
	if (opts.cloud) {
		ctx.webkit = { messageHandlers: { bsCloud: { postMessage: (m) => opts.cloud.post(m) } } };
	}
	vm.createContext(ctx);
	const load = (f, extra) => vm.runInContext(src(f) + (extra || ''), ctx, { filename: f });
	load('js/lib/lzstring.js', '\nthis.LZString = LZString;');
	for (const f of ['syncmerge', 'syncdata', 'syncengine', 'synctransport', 'syncicloud']) {
		load(`js/bstimer/${f}.js`);
	}
	if (opts.policy !== false) {
		load('js/bstimer/syncpolicy.js');
		if (opts.policyOverrides) {
			vm.runInContext('Object.assign(syncPolicy, ' + JSON.stringify(opts.policyOverrides) + ');', ctx);
		}
	}
	load('js/bstimer/sync.js', '\nthis.bsSync = bsSync;');
	ctx.bsSyncRunning = () => !!(ctx.bsSync.running && ctx.bsSync.running());
	const api = ctx.bsSync;
	return {
		ctx, api, handlers, document,
		solves: () => solves,
		async ready() {
			// let init finish (kv store, iCloud status), then run the page-ready handlers
			for (let i = 0; i < 50 && handlers.ready.length === 0; i++) { await sleep(10); }
			for (const fn of handlers.ready) { fn(); }
			handlers.ready = [];
			await sleep(20);
		},
		async idle(timeout = 20000) {
			const end = Date.now() + timeout;
			while (Date.now() < end && api.busy()) { await sleep(50); }
			assert.equal(api.busy(), false, 'sync settles');
		},
		async visible() {
			document.visibilityState = 'visible';
			if (handlers.doc.visibilitychange) { handlers.doc.visibilitychange(); }
			await sleep(20);
		},
	};
}

// ---------- bug 1 (ultra review): a "Sync now" during an automatic sync was lost ----------

test('"Sync now" pressed during an automatic iCloud-only sync still syncs with the server afterwards', async () => {
	const srv = server();
	const code = srv.create();
	const cloud = icloud(code, 150); // an existing app user: code in iCloud, account not linked
	const p = page({ srv, cloud });
	await p.ready();
	await p.idle();
	const auto = p.api.syncNow('change');   // automatic: iCloud only
	for (let i = 0; i < 100 && !p.ctx.bsSyncRunning(); i++) { await sleep(2); }
	assert.ok(p.ctx.bsSyncRunning(), 'the automatic sync is underway');
	const manual = p.api.syncNow('manual'); // pressed while it runs
	await auto;
	await manual;
	await sleep(200);
	await p.idle();
	assert.ok(srv.actions('head') >= 1, `the server was read (${srv.calls})`);
	assert.ok(srv.actions('put') >= 1, `and this device's solves were uploaded (${srv.calls})`);
});

test('a later automatic request does not replace a pending "Sync now"', async () => {
	const srv = server();
	const code = srv.create();
	const cloud = icloud(code, 150);
	const p = page({ srv, cloud });
	await p.ready();
	await p.idle();
	const first = p.api.syncNow('change');
	for (let i = 0; i < 100 && !p.ctx.bsSyncRunning(); i++) { await sleep(2); }
	assert.ok(p.ctx.bsSyncRunning(), 'the automatic sync is underway');
	const runs = [first, p.api.syncNow('manual'), p.api.syncNow('change')];
	await Promise.all(runs);
	await sleep(200);
	await p.idle();
	assert.ok(srv.actions('put') >= 1, `the manual sync still reached the server (${srv.calls})`);
});

// ---------- bug 2: "Show my sync code" could replace the shared iCloud code ----------

test('"Show my sync code" right after launch uses the code already in iCloud instead of making a new account', async () => {
	const srv = server();
	const code = srv.create();
	srv.link(code); // the account linked with Sign in with Apple
	const cloud = icloud(code);
	const p = page({ srv, cloud }); // a fresh device: no credential stored yet
	await p.ready();
	const before = srv.actions('create');
	await p.api.revealCode();
	await p.idle();
	assert.equal(srv.actions('create'), before, 'no new server account was created');
	assert.equal(cloud.code, code, "iCloud still holds the account's code (the other devices keep the link)");
	assert.equal(p.api.credential() && p.api.credential().code, code, 'this device now uses it');
});

test('"Show my sync code" with no code anywhere makes one, keeps it in iCloud and uploads', async () => {
	const srv = server();
	const cloud = icloud(null);
	const p = page({ srv, cloud });
	await p.ready();
	await p.idle();
	await p.api.revealCode();
	await p.idle();
	assert.equal(srv.actions('create'), 1, 'one new account');
	assert.ok(cloud.code && p.api.credential().code === cloud.code, 'its code is in iCloud for the other devices');
	assert.ok(srv.actions('put') >= 1, 'and the data is on the server, so the website finds it');
});

// ---------- bug 3: a failed "Show my sync code" left no way to retry ----------

test('a failed "Show my sync code" can be tried again', async () => {
	const srv = server();
	const cloud = icloud(null);
	const p = page({ srv, cloud });
	await p.ready();
	await p.idle();
	srv.down = true;
	await p.api.revealCode().catch(() => {});
	await p.idle();
	assert.equal(p.api.codeShown(), false, 'the link to ask again is offered again');
	srv.down = false;
	await p.api.revealCode();
	await p.idle();
	assert.ok(p.api.credential() && p.api.credential().code, 'the second try works');
	assert.equal(p.api.codeShown(), true);
});

// ---------- nits ----------

test('without syncpolicy.js (an old cached page) sync.js still loads and never syncs the server on its own', async () => {
	const srv = server();
	const code = srv.create();
	const cloud = icloud(code);
	const p = page({ srv, cloud, policy: false });
	await p.ready();
	await p.idle();
	await p.api.syncNow('change');
	await p.idle();
	assert.equal(srv.calls.length, 0, `no server request (${srv.calls})`);
	assert.ok(cloud.puts >= 1, 'iCloud still syncs');
});

test('a failed link check is not repeated on every open, focus and sync', async () => {
	const srv = server();
	const code = srv.create();
	const p = page({ srv, cloud: null }); // the website, with a code
	await p.api.setCredential({ code });
	srv.down = true; // offline from the start: the check when the page opens fails too
	await p.ready();
	await p.visible();
	await p.api.syncNow('change');
	await p.visible();
	await p.idle();
	srv.down = false;
	await p.visible();
	await p.api.syncNow('change');
	await p.idle();
	assert.equal(srv.actions('linked') + srv.actions('head'), 0,
		`after a failed check, the next one waits an hour (${srv.calls})`);
});

test('a server that does not answer does not hold up iCloud sync', async () => {
	const srv = server();
	const code = srv.create();
	const cloud = icloud(code);
	const p = page({ srv, cloud, policyOverrides: { LINK_CHECK_TIMEOUT_MS: 300 } });
	await p.ready();
	srv.hang = true;
	const t0 = Date.now();
	await p.api.syncNow('change');
	assert.ok(Date.now() - t0 < 5000, `the automatic sync finished without the server (${Date.now() - t0} ms)`);
	assert.ok(cloud.puts >= 1, 'and iCloud was synced');
});

test('a linked account found linked during a sync is not synced a second time right after', async () => {
	const srv = server();
	const code = srv.create();
	srv.link(code);
	const cloud = icloud(code);
	const p = page({ srv, cloud });
	await p.ready();
	await p.idle();
	const heads = srv.actions('head');
	const puts = srv.actions('put');
	await sleep(2500); // a redundant 'linked' sync would run about a second later
	await p.idle();
	assert.ok(heads >= 1 && puts >= 1, `the first automatic sync included the server (${srv.calls})`);
	assert.equal(srv.actions('head'), heads, `and no second sync followed (${srv.calls})`);
});


// ---------- the server slice cache stays the size of the synced copy ----------

test('a server sync drops cached slices the synced copy no longer uses, and nothing else', async () => {
	const srv = server();
	const cloud = icloud(null);
	const kv = new Map();
	const dead = 'slice:' + 'd'.repeat(64);
	kv.set(dead, 'an old version of a slice');
	kv.set('backups', [{ at: 1, note: 'a backup that must stay' }]);
	kv.set('debugCloud', { data: '{}', tag: 't' });
	const p = page({ srv, cloud, kv });
	await p.ready();
	await p.idle();
	await p.api.revealCode();                      // makes a server account and uploads
	await p.idle();
	assert.ok(srv.actions('put') >= 1, 'uploaded');
	await waitFor(() => !kv.has(dead), 'the cleanup that follows the sync');
	const sliceKeys = [...kv.keys()].filter((k) => k.startsWith('slice:'));
	assert.ok(!kv.has(dead), 'the old slice is gone');
	assert.ok(sliceKeys.length >= 1, `the current slices stay (${sliceKeys.length})`);
	assert.deepEqual(kv.get('backups'), [{ at: 1, note: 'a backup that must stay' }], 'other data stays');
	assert.ok(kv.has('debugCloud') && kv.has('prefs') && kv.has('serverCred') && kv.has('state'), `and so does sync's own state (${[...kv.keys()].filter((k) => !k.startsWith('slice:'))})`);
});

test('the cache cleanup walks only the slice keys, not the rest of the store', async () => {
	const srv = server();
	const cloud = icloud(null);
	const kv = new Map();
	for (let i = 0; i < 50; i++) { kv.set('slice:' + String(i).padStart(64, '0'), 'dead'); }
	for (let i = 0; i < 30; i++) { kv.set('zz-other-' + i, 'not a slice'); kv.set('a-other-' + i, 'not a slice'); }
	const p = page({ srv, cloud, kv });
	await p.ready();
	await p.idle();
	kv.walked = 0;
	await p.api.revealCode();
	await p.idle();
	await waitFor(() => ![...kv.keys()].some((k) => k.startsWith('slice:' + '0'.repeat(10))), 'the cleanup');
	const slices = [...kv.keys()].filter((k) => k.startsWith('slice:')).length;
	assert.ok(kv.walked > 0 && kv.walked <= 50 + slices * 2, `walked ${kv.walked} keys for ${slices} slices`);
	assert.equal([...kv.keys()].filter((k) => k.includes('-other-')).length, 60, 'the other keys stay');
});


test('a merge base that cannot be read stops the sync instead of acting like a first sync', async () => {
	const srv = server();
	const cloud = icloud(null);
	const kv1 = new Map();
	const p1 = page({ srv, cloud, kv: kv1 });
	await p1.ready();
	await p1.idle();
	await p1.api.revealCode();                     // synced: the server and iCloud have the 30 solves
	await p1.idle();
	const p2 = page({ srv, cloud, kv: new Map() });  // the user's other device
	await p2.ready();
	await p2.idle();
	await p2.api.syncNow('manual');
	await p2.idle();
	p2.solves().splice(0, 3);                      // deletes three solves there
	await p2.api.syncNow('manual');
	await p2.idle();
	const puts = srv.actions('put') + cloud.puts;
	kv1.failGet = (k) => k === 'state' || k === 'state:icloud' || k === 'mark';
	await p1.api.syncNow('manual').catch(() => {});
	await p1.idle();
	assert.equal(srv.actions('put') + cloud.puts, puts, 'nothing written: the deleted solves are not brought back');
	assert.equal(JSON.parse(cloud.data).sessions[Object.keys(JSON.parse(cloud.data).sessions)[0]].solves.length, 27);
});


test('the cache cleanup starts only after the merge base is saved, and deletes at most 200 keys at a time', async () => {
	const srv = server();
	const cloud = icloud(null);
	const kv = new Map();
	for (let i = 0; i < 450; i++) { kv.set('slice:' + String(i).padStart(64, '0'), 'dead'); }
	const p = page({ srv, cloud, kv });
	await p.ready();
	await p.idle();
	kv.log = [];
	kv.txDeletes = [];
	await p.api.revealCode();
	await p.idle();
	await waitFor(() => ![...kv.keys()].some((k) => k.startsWith('slice:' + '0'.repeat(20))), 'the cleanup');
	const lastBase = kv.log.lastIndexOf('put state');
	const firstDelete = kv.log.findIndex((x) => x.startsWith('delete slice:'));
	assert.ok(lastBase >= 0 && firstDelete > lastBase, `base saved at ${lastBase}, first delete at ${firstDelete}`);
	assert.ok(Math.max(...kv.txDeletes) <= 200, `deletes per transaction: ${kv.txDeletes}`);
	assert.ok(kv.txDeletes.reduce((a, b) => a + b, 0) >= 450);
});

test('a missing merge base is still a first sync (only a read error stops it)', async () => {
	const srv = server();
	const cloud = icloud(null);
	const p = page({ srv, cloud, kv: new Map() });
	await p.ready();
	await p.idle();
	await p.api.revealCode();
	await p.idle();
	assert.ok(srv.actions('put') >= 1 && cloud.puts >= 1, 'a device with no base syncs');
});

test('the app page tells the server its sync protocol, page version and app build', async () => {
	const srv = server();
	const cloud = icloud(null);
	const p = page({ srv, cloud, kv: new Map(), ua: 'Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 bsTimer/41', pageVersion: '2026.12.16' });
	await p.ready();
	await p.idle();
	await p.api.revealCode();
	await p.idle();
	assert.ok(srv.params.length >= 3);
	for (const q of srv.params) {
		assert.deepEqual([q.proto, q.page, q.app], ['1', '2026.12.16', '41'], q.action);
	}
});

test('a website page with no known version still says its protocol', async () => {
	const srv = server();
	const code = srv.create();
	const p = page({ srv, cloud: null, kv: new Map([['serverCred', { code }]]) });
	await p.ready();
	await p.idle();
	await p.api.syncNow('manual');
	await p.idle();
	const q = srv.params.find((x) => x.action === 'head');
	assert.deepEqual([q.proto, q.page, q.app], ['1', '', '']);
});

test('a sync that changes this device and reloads the page starts no cleanup (the reload would cut it off)', async () => {
	const srv = server();
	const cloud = icloud(null);
	const kv1 = new Map();
	const p1 = page({ srv, cloud, kv: kv1 });
	await p1.ready();
	await p1.idle();
	await p1.api.revealCode();
	await p1.idle();
	const web = page({ srv, cloud: null, kv: new Map([['serverCred', { code: cloud.code }]]) }); // the website
	await web.ready();
	await web.idle();
	await web.api.syncNow('manual');
	await web.idle();
	web.solves().splice(0, 2);
	await web.api.syncNow('manual');
	await web.idle();
	kv1.set('slice:' + 'e'.repeat(64), 'old');
	kv1.log = [];
	await p1.api.syncNow('manual');                // iCloud has nothing new; the server's change is applied
	await p1.idle();
	await sleep(300);
	assert.ok(p1.ctx.reloads > 0, 'the page reloads');
	assert.equal(kv1.log.filter((x) => x.startsWith('delete ')).length, 0, 'and deleted nothing first');
});
