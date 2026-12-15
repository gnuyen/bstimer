// Run with: node --test test/js/
// src/js/bstimer/syncpolicy.js: who syncs with the server automatically.
//
// The rule (2026-12-15): automatic server sync only for people who use the iOS app AND linked
// their Apple account there ("Sign in with Apple (to use the website)"). The server says so with
// `linked` (see test/php/synclinked.test.php). Then every device of theirs and the website sync
// automatically. Everyone else syncs with the server manually ("Sync now"), like csTimer. iCloud
// sync in the app stays automatic. The app never creates a server code on its own.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'js', 'bstimer', 'syncpolicy.js'), 'utf8');
function load() {
	const ctx = {};
	vm.createContext(ctx);
	vm.runInContext(SRC + '\nthis.syncPolicy = syncPolicy;', ctx);
	return ctx.syncPolicy;
}
const P = load();
// results come from the vm sandbox (its own Array): copy them before deep comparisons
const arr = (x) => Array.from(x);
const HOUR = 3600 * 1000;
const code = { code: 'ABCD' };
const session = { session: 's1' };
const both = { session: 's1', code: 'ABCD' };
const ALL = ['icloud', 'debug', 'server'];
// a state: inApp (the page runs in the iOS app), cred (server credential or null),
// linked (true / false / null = not known yet), linkCheckedAt (ms, 0 = never)
const st = (o) => Object.assign({ inApp: false, cred: null, linked: null, linkCheckedAt: 0 }, o);

test('ES5 only, and every property quoted (Closure ADVANCED)', () => {
	assert.doesNotMatch(SRC, /=>|\blet\b|\bconst\b|`/, 'no arrow functions, let, const or template strings');
	for (const name of ['serverAuto', 'autoNames', 'manualNames', 'needsLinkCheck', 'showAutosyncOption', 'autosyncOn', 'LINK_CHECK_MS']) {
		assert.match(SRC, new RegExp(`'${name}'`), `${name} is quoted`);
	}
	assert.equal(P.LINK_CHECK_MS, HOUR, 'unlinked devices ask the server at most once an hour');
});

test('serverAuto: only a linked account with a credential syncs with the server automatically', () => {
	const cases = [
		// [state, expected]
		[st({ inApp: true, cred: code, linked: true }), true],
		[st({ inApp: true, cred: both, linked: true }), true],
		[st({ inApp: false, cred: session, linked: true }), true],
		[st({ inApp: false, cred: code, linked: true }), true],
		[st({ inApp: true, cred: code, linked: false }), false],
		[st({ inApp: true, cred: code, linked: null }), false],
		[st({ inApp: true, cred: both, linked: false }), false],
		[st({ inApp: false, cred: session, linked: false }), false],
		[st({ inApp: false, cred: code, linked: null }), false],
		[st({ inApp: true, cred: null, linked: true }), false],
		[st({ inApp: false, cred: null, linked: true }), false],
		[st({ inApp: true, cred: {}, linked: true }), false],
	];
	for (const [s, want] of cases) {
		assert.equal(P.serverAuto(s), want, JSON.stringify(s));
	}
});

test('autoNames: iCloud and debug always; the server only when serverAuto', () => {
	const linked = st({ inApp: true, cred: code, linked: true });
	const unlinked = st({ inApp: true, cred: code, linked: false });
	assert.deepEqual(arr(P.autoNames(ALL, linked)), ALL);
	assert.deepEqual(arr(P.autoNames(ALL, unlinked)), ['icloud', 'debug']);
	assert.deepEqual(arr(P.autoNames(['icloud', 'server'], unlinked)), ['icloud'], 'app with iCloud, not linked: iCloud only');
	assert.deepEqual(arr(P.autoNames(['server'], st({ cred: code, linked: false }))), [], 'website, not linked: nothing automatic');
	assert.deepEqual(arr(P.autoNames(['server'], st({ cred: session, linked: true }))), ['server'], 'website, linked through the app: automatic');
	assert.deepEqual(arr(P.autoNames(['server'], st({ inApp: true, cred: code, linked: null }))), [], 'app without iCloud, not known to be linked: nothing automatic');
	assert.deepEqual(arr(P.autoNames([], linked)), []);
	const input = ['icloud', 'server'];
	P.autoNames(input, unlinked);
	assert.deepEqual(input, ['icloud', 'server'], 'does not change its argument');
	assert.deepEqual(arr(P.autoNames(['server', 'icloud'], linked)), ['server', 'icloud'], 'keeps the order it was given');
});

test('manualNames: "Sync now" uses every available backend, the server included', () => {
	assert.deepEqual(arr(P.manualNames(ALL, st({ inApp: true, cred: code, linked: false }))), ALL);
	assert.deepEqual(arr(P.manualNames(['server'], st({ cred: code, linked: null }))), ['server']);
	const input = ['icloud', 'server'];
	assert.notEqual(P.manualNames(input, st({})), input, 'returns a copy');
});

test('needsLinkCheck: an unlinked device with a credential asks again after an hour', () => {
	const now = 1765800000000;
	assert.equal(P.needsLinkCheck(st({ cred: code, linked: null, linkCheckedAt: 0 }), now), true, 'never asked: ask');
	assert.equal(P.needsLinkCheck(st({ cred: code, linked: false, linkCheckedAt: now - HOUR + 1 }), now), false, 'asked under an hour ago: wait');
	assert.equal(P.needsLinkCheck(st({ cred: code, linked: false, linkCheckedAt: now - HOUR }), now), true, 'an hour later: ask again');
	assert.equal(P.needsLinkCheck(st({ inApp: true, cred: both, linked: false, linkCheckedAt: now - 2 * HOUR }), now), true);
	assert.equal(P.needsLinkCheck(st({ cred: code, linked: true, linkCheckedAt: 0 }), now), false, 'linked: every automatic sync refreshes it anyway');
	assert.equal(P.needsLinkCheck(st({ cred: null, linked: null, linkCheckedAt: 0 }), now), false, 'no credential: no server contact at all');
	assert.equal(P.needsLinkCheck(st({ cred: {}, linked: null, linkCheckedAt: 0 }), now), false, 'an empty credential is no credential');
	assert.equal(P.needsLinkCheck(st({ cred: code, linked: false, linkCheckedAt: now + HOUR }), now), true, 'a clock that went backwards does not stop checks for good');
});

test('the "Sync automatically" option is only in the app; the website never autosyncs unless linked', () => {
	assert.equal(P.showAutosyncOption(st({ inApp: true })), true);
	assert.equal(P.showAutosyncOption(st({ inApp: false })), false);
	assert.equal(P.autosyncOn({ autosync: true }, st({ inApp: true })), true);
	assert.equal(P.autosyncOn({ autosync: false }, st({ inApp: true })), false, 'the app user turned it off');
	assert.equal(P.autosyncOn({ autosync: false }, st({ inApp: false, cred: session, linked: true })), true,
		'website: an old saved "off" does not matter, there is no checkbox; linked accounts sync');
	assert.equal(P.autosyncOn({ autosync: true }, st({ inApp: false, cred: code, linked: false })), true,
		'website: autosyncOn only gates; autoNames is what leaves the server out');
	assert.deepEqual(arr(P.autoNames(['server'], st({ inApp: false, cred: code, linked: false }))), []);
});
