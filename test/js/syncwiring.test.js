// Run with: node --test test/js/
// How src/js/bstimer/sync.js uses syncpolicy.js (the rules are tested in syncpolicy.test.js,
// the behaviour end to end in test/browser/app_sync_e2e.py and sync_server_e2e.py).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const noComments = (s) => s.split('\n').map((l) => l.replace(/^\s*\/\/.*$/, '')).join('\n');
const SYNC = noComments(read('src/js/bstimer/sync.js'));

function fn(name) {
	const start = SYNC.indexOf(`\tfunction ${name}(`);
	assert.ok(start >= 0, `function ${name} in sync.js`);
	const end = SYNC.indexOf('\n\t}\n', start);
	return SYNC.slice(start, end + 3);
}

test('syncpolicy.js loads before sync.js, in the page and in the build', () => {
	const idx = read('src/index.php');
	const p = idx.indexOf('js/bstimer/syncpolicy.js');
	assert.ok(p >= 0, 'index.php loads syncpolicy.js');
	assert.ok(p < idx.indexOf('js/bstimer/sync.js"'), 'before sync.js');
	const mk = read('Makefile');
	const q = mk.indexOf('bstimer/syncpolicy.js');
	assert.ok(q >= 0, 'the Makefile builds syncpolicy.js');
	assert.ok(q < mk.indexOf('bstimer/sync.js \\'), 'before sync.js');
});

test('the app never creates a server code on its own', () => {
	assert.doesNotMatch(fn('reconcileCode'), /createCode/, 'reconcileCode only adopts or stores a code');
	// createCode is only called from the buttons that ask for a code
	const calls = SYNC.split("['createCode']()").length - 1;
	assert.ok(calls >= 1 && calls <= 2, `createCode is called from at most the two "Show my sync code" buttons (${calls})`);
	for (const m of SYNC.matchAll(/\['createCode'\]\(\)/g)) {
		const before = SYNC.slice(Math.max(0, m.index - 900), m.index);
		const inReveal = before.lastIndexOf('\tfunction revealCode(') > before.lastIndexOf('\n\t}\n');
		const inWebButton = /Show my sync code/.test(before) && /\.on\('click'/.test(before.slice(before.lastIndexOf('Show my sync code')));
		assert.ok(inReveal || inWebButton, 'each createCode call is in revealCode or the website\'s "Show my sync code" click handler');
	}
});

test('automatic syncs use autoNames, "Sync now" uses manualNames', () => {
	assert.match(SYNC, /(?:syncPolicy|policy)\['autoNames'\]\(/);
	assert.match(SYNC, /(?:syncPolicy|policy)\['manualNames'\]\(/);
	const ready = fn('syncNowReady');
	assert.match(ready, /reason === 'manual'/, 'the choice depends on whether the user pressed Sync now');
	assert.match(ready, /(?:syncPolicy|policy)\['autoNames'\]|(?:syncPolicy|policy)\['manualNames'\]|namesFor\(/, 'syncNowReady picks the names through the policy');
	assert.match(fn('schedule'), /(?:syncPolicy|policy)\['autosyncOn'\]\(/, 'schedule asks the policy');
});

test('the "Sync automatically" checkbox only appears in the app', () => {
	const at = SYNC.indexOf("' Sync automatically'");
	assert.ok(at >= 0, 'the checkbox still exists for the app');
	const before = SYNC.slice(Math.max(0, at - 700), at);
	assert.match(before, /(?:syncPolicy|policy)\['showAutosyncOption'\]\(/, 'guarded by showAutosyncOption');
});

test('the linked answer is kept, and unlinked devices ask at most hourly, on open and on return', () => {
	assert.match(SYNC, /'noteLinked':/, 'the server transport is given noteLinked');
	assert.match(SYNC, /prefs\['linked'\]/, 'the answer is kept in prefs (per device, survives reloads)');
	assert.match(SYNC, /prefs\['linkCheckedAt'\]/, 'with the time it was checked');
	assert.match(SYNC, /(?:syncPolicy|policy)\['needsLinkCheck'\]\(/);
	assert.match(SYNC, /\['checkLinked'\]\(\)/, 'asks the server through checkLinked');
	const init = fn('init');
	const vis = init.slice(init.indexOf("'visibilitychange'"));
	assert.ok(vis.length > 0, 'a visibilitychange handler');
	assert.match(init, /checkLink|needsLinkCheck/, 'checked when the page loads');
	assert.match(vis.slice(0, 400), /checkLink|needsLinkCheck/, 'and when the app comes back');
});

test('"Delete synced data" still deletes the server copy whenever a credential exists', () => {
	assert.match(fn('deleteSyncedData'), /if \(transports\['server'\] && cred\)/, 'not only when the account syncs automatically');
});

test('a server error on an automatic sync of an unlinked device cannot happen: the server is not contacted', () => {
	// guard against reintroducing automatic server traffic through reconcileCode or the link check
	assert.doesNotMatch(fn('reconcileCode'), /\['head'\]|checkLinked|syncNow/);
});

// ---------- found while comparing implementations ----------

test('a "Sync now" interrupted by a reload continues as a manual sync (the server is not skipped)', () => {
	// runChain stores the rest of the run in prefs['followUp'] when an apply reloads the page;
	// the next run (automatic, after the reload) must still use the manual backends.
	const chain = fn('runChain');
	assert.match(chain, /prefs\['followUp'\] = rest\.length \? \{[^}]*'manual':/, 'the follow-up remembers it was manual');
	const ready = fn('syncNowReady');
	assert.match(ready, /fu\['manual'\]/, 'the next run reads it');
	const at = ready.indexOf("fu['manual']");
	assert.match(ready.slice(at - 300, at + 400), /(?:syncPolicy|policy)\['manualNames'\]/, 'and then uses the manual backends');
});

test('"Show my sync code (for the website)" never replaces an existing credential with a new account', () => {
	const r = fn('revealCode');
	const create = r.indexOf("['createCode']()");
	assert.ok(create >= 0, 'it can create a code');
	assert.match(r.slice(Math.max(0, create - 200), create), /if \(cred\)|!cred|cred \?/,
		'only when there is no credential at all (a signed-in device without a code keeps its account)');
	assert.match(r.slice(create, create + 300), /resetState\('server'\)/,
		'and then forgets sync state from any earlier account before the first sync');
});

test('the badge says automatic only when something actually syncs automatically', () => {
	const b = fn('badgeInfo');
	assert.doesNotMatch(b, /'autosync': prefs\['autosync'\]/, 'not just the app setting (the website has none)');
});

test('setCredential saves the reset of the linked state', () => {
	const sc = fn('setCredential');
	const reset = sc.indexOf("prefs['linked'] = null");
	assert.ok(reset >= 0);
	assert.match(sc.slice(reset, reset + 200), /savePrefs\(\)/, 'saved, so a reload does not bring back the old account\'s answer');
});

// ---------- found by Grok's review ----------

test('an automatic sync asks whether the account is linked before choosing backends, when it does not know yet', () => {
	// A new device or reinstall: the code only comes from iCloud during the sync (reconcileCode),
	// which resets linked to unknown. Asking then lets a linked account's first sync include the server.
	const ready = fn('syncNowReady');
	const rec = ready.indexOf('reconcileCode()');
	const ask = ready.indexOf('checkLink()', rec);
	const pick = ready.indexOf("policy['autoNames']", rec);
	assert.ok(rec >= 0 && ask > rec && ask < pick, 'after reconcileCode, before the backends are chosen');
	const cl = fn('checkLink');
	assert.match(cl, /policy\['needsLinkCheck'\]/, 'only when the device does not know yet');
	assert.match(cl, /\['checkLinked'\]\(\)/, 'it asks the server');
	assert.match(cl, /Promise\.race/, 'with a time limit');
	assert.match(cl, /\.catch\(function\(\) \{[\s\S]{0,120}prefs\['linkCheckedAt'\] = Date\.now\(\)/, 'a failed check counts toward the hourly limit and does not stop the sync');
});

test('when another device changes the code in iCloud, the link is checked again', () => {
	const at = SYNC.indexOf("'cloudCodeChanged': function(code) {");
	assert.ok(at >= 0);
	assert.match(SYNC.slice(at, at + 400), /checkLink\(\)/);
});

test('a sync asked for while one is running is not lost, and "Sync now" is never downgraded', () => {
	// syncNow returns the running sync before syncNowReady is reached, so the note must be made there
	const now = fn('syncNow');
	assert.match(now, /if \(syncing && syncPromise\) \{\s*notePending\(reason\);/, 'syncNow notes it');
	assert.match(fn('notePending'), /if \(pendingReason !== 'manual'\)/, 'an automatic reason never replaces a pending manual one');
	assert.match(SYNC, /var pendingReason = null;/);
	const ready = fn('syncNowReady');
	assert.match(ready, /pendingReason[\s\S]{0,300}schedule\(/, 'and it runs when the current sync ends');
});

test('ticking "Sync automatically" starts an automatic sync, not a manual one (no server for unlinked accounts)', () => {
	const at = SYNC.indexOf("$autosyncCb.on('change'");
	assert.ok(at >= 0);
	const handler = SYNC.slice(at, at + 400);
	assert.doesNotMatch(handler, /schedule\('manual'/);
	assert.match(handler, /schedule\('change', 0\)/);
});

// ---------- found by the Safari test (app_sync_e2e step 6) ----------

test('a saved value is only reported saved once IndexedDB has committed it', () => {
	// sync saves prefs (linked, followUp) and then reloads the page; a write that was accepted but
	// not yet committed is lost when the page goes away.
	const kv = fn('kvSet');
	assert.match(kv, /tx\.oncomplete = function\(\) \{ resolve\(\); \};/, 'resolve on commit');
	assert.match(kv, /tx\.onabort = /, 'an aborted transaction rejects');
	assert.doesNotMatch(kv, /req\.onsuccess = function\(\) \{ resolve\(\); \};/, 'not when the request is merely accepted');
});

// ---------- found by the ultra review ----------

test('reconcileCode no longer says it creates a code', () => {
	const start = SYNC.indexOf('\tfunction reconcileCode(');
	const header = read('src/js/bstimer/sync.js').split('function reconcileCode(')[0].split('\n').slice(-4).join('\n');
	assert.ok(start >= 0);
	assert.doesNotMatch(header, /create one/);
});

test('the "Show my sync code" button uses revealCode, which looks in iCloud before creating a code', () => {
	const r = fn('revealCode');
	const rec = r.indexOf('reconcileCode()');
	const create = r.indexOf("['createCode']()");
	assert.ok(rec >= 0 && create > rec, 'reconcileCode first, then a new code only if there is still none');
	assert.match(r, /codeShown = false/, 'a failure offers the link again');
	const at = SYNC.indexOf("'Show my sync code (for the website)'");
	assert.match(SYNC.slice(at, at + 400), /revealCode\(\)/, 'the button calls it');
});
