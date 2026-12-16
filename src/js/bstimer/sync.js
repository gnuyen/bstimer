'use strict';

var bsSync = execMain(function() {
	// syncpolicy.js decides automatic server sync. An old cached page may not load it: then never
	// sync the server on its own and never check the link (iCloud still syncs).
	var policy = (typeof syncPolicy !== 'undefined') ? syncPolicy : {
		'LINK_CHECK_MS': 3600000,
		'LINK_CHECK_TIMEOUT_MS': 5000,
		'serverAuto': function() { return false; },
		'autoNames': function(names) {
			var out = [];
			var i;
			for (i = 0; i < names.length; i++) {
				if (names[i] !== 'server') {
					out.push(names[i]);
				}
			}
			return out;
		},
		'manualNames': function(names) { return names.slice(); },
		'needsLinkCheck': function() { return false; },
		'showAutosyncOption': function(s) { return !!s['inApp']; },
		'autosyncOn': function(prefs, s) { return s['inApp'] ? prefs['autosync'] !== false : true; }
	};
	var prefs = { 'autosync': true, 'settings': 'off', 'lastSync': 0, 'lastError': '', 'linked': null, 'linkCheckedAt': 0 };
	var cred = null;
	var timerRunning = false;
	var pendingSync = false;
	var syncing = false;
	var syncPromise = null;
	var syncTimer = null;
	var pendingReason = null; // a sync asked for while one was running, run when it ends
	var runNames = null; // backends of the running sync, once chosen
	var autoErrorLogged = false;
	var debugTag = 0;
	var kvFallback = {};
	var kvAvailable = false;
	var kvDb = null;
	var ui = { 'status': null, 'autosync': null, 'settings': null };
	var syncSection = null;
	var codeShown = false;
	var ready = null;
	var isReady = false;

	// IndexedDB key-value store
	function openKV() {
		if (typeof indexedDB === 'undefined') {
			kvAvailable = false;
			return Promise.resolve();
		}
		return new Promise(function(resolve, reject) {
			var req = indexedDB.open('bstimer-sync', 1);
			req.onupgradeneeded = function() {
				var db = req.result;
				if (!db.objectStoreNames.contains('kv')) {
					db.createObjectStore('kv');
				}
			};
			req.onsuccess = function() {
				kvDb = req.result;
				kvAvailable = true;
				resolve();
			};
			req.onerror = function() {
				kvAvailable = false;
				reject(req.error);
			};
		});
	}

	function kvGet(key) {
		if (!kvAvailable || !kvDb) {
			return Promise.resolve(kvFallback[key]);
		}
		return new Promise(function(resolve) {
			var tx = kvDb.transaction('kv', 'readonly');
			var req = tx.objectStore('kv').get(key);
			req.onsuccess = function() { resolve(req.result); };
			req.onerror = function() { resolve(undefined); };
		});
	}

	function kvSet(key, value) {
		if (!kvAvailable || !kvDb) {
			kvFallback[key] = value;
			return Promise.resolve();
		}
		return new Promise(function(resolve, reject) {
			var tx = kvDb.transaction('kv', 'readwrite');
			tx.objectStore('kv').put(value, key);
			// Resolve only once committed: sync often reloads the page right after saving, and a
			// write that is accepted but not yet committed is lost when the page goes away.
			tx.oncomplete = function() { resolve(); };
			tx.onerror = function() { reject(tx.error); };
			tx.onabort = function() { reject(tx.error || new Error('IndexedDB write aborted')); };
		});
	}

	// Read a key, but unlike kvGet a read error is an error (private browsing still resolves the fallback).
	function kvGetStrict(key) {
		if (!kvAvailable || !kvDb) {
			return Promise.resolve(kvFallback[key]);
		}
		return new Promise(function(resolve, reject) {
			var settled = false;
			var tx = kvDb.transaction('kv', 'readonly');
			var req = tx.objectStore('kv').get(key);
			req.onsuccess = function() {
				if (settled) { return; }
				settled = true;
				resolve(req.result);
			};
			req.onerror = function() {
				if (settled) { return; }
				settled = true;
				reject(new Error('could not read sync state: ' + key));
			};
			tx.onerror = function() {
				if (settled) { return; }
				settled = true;
				reject(new Error('could not read sync state: ' + key));
			};
			tx.onabort = function() {
				if (settled) { return; }
				settled = true;
				reject(new Error('could not read sync state: ' + key));
			};
		});
	}

	// Remove every key that starts with prefix whose rest is not in keep ({suffix: true}); stillValid,
	// when given and returning false, stops before the next batch. Resolves when done or stopped.
	function kvPrune(prefix, keep, stillValid) {
		if (!kvAvailable || !kvDb) {
			var toDelete = [];
			for (var k in kvFallback) {
				if (Object.prototype.hasOwnProperty.call(kvFallback, k) && k.indexOf(prefix) === 0 && !keep[k.substring(prefix.length)]) {
					toDelete.push(k);
				}
			}
			for (var i = 0; i < toDelete.length; i++) {
				delete kvFallback[toDelete[i]];
			}
			return Promise.resolve();
		}
		return new Promise(function(resolve, reject) {
			var toDelete = [];
			var tx = kvDb.transaction('kv', 'readonly');
			var store = tx.objectStore('kv');
			var range = (typeof IDBKeyRange !== 'undefined') ? IDBKeyRange['bound'](prefix, prefix + '\uffff') : undefined;
			var req = range ? store['openKeyCursor'](range) : store['openKeyCursor']();
			req.onsuccess = function() {
				var cursor = req.result;
				if (!cursor) {
					return;
				}
				var key = String(cursor['key']);
				if (key.indexOf(prefix) === 0 && !keep[key.substring(prefix.length)]) {
					toDelete.push(key);
				}
				cursor['continue']();
			};
			tx.oncomplete = function() {
				var i = 0;
				function nextBatch() {
					if (stillValid && !stillValid()) {
						resolve();
						return;
					}
					if (i >= toDelete.length) {
						resolve();
						return;
					}
					var batch = toDelete.slice(i, i + 200);
					i += batch.length;
					var dtx = kvDb.transaction('kv', 'readwrite');
					var dstore = dtx.objectStore('kv');
					for (var j = 0; j < batch.length; j++) {
						dstore['delete'](batch[j]);
					}
					dtx.oncomplete = function() { nextBatch(); };
					dtx.onerror = function() { reject(dtx.error || new Error('IndexedDB prune failed')); };
					dtx.onabort = function() { reject(dtx.error || new Error('IndexedDB prune failed')); };
				}
				nextBatch();
			};
			tx.onerror = function() { reject(tx.error || new Error('IndexedDB prune failed')); };
			tx.onabort = function() { reject(tx.error || new Error('IndexedDB prune failed')); };
		});
	}

	var SYNC_PROTO = 1; // the sync protocol: bump only when the synced data format changes

	// What this device reports to the server: the protocol, the page version and the app version.
	function syncClient() {
		var page = '';
		if (typeof CSTIMER_VERSION === 'string' && /^[0-9A-Za-z._-]{1,40}$/.test(CSTIMER_VERSION)) {
			page = CSTIMER_VERSION;
		}
		var app = '';
		if (typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string') {
			var m = navigator.userAgent.match(/bsTimer\/(\d{1,10})/);
			if (m) {
				app = m[1];
			}
		}
		return { 'proto': SYNC_PROTO, 'page': page, 'app': app };
	}

	// Marker
	// Import detection: the sync state remembers a random mark that is also stored as a
	// csTimer setting (bsSyncMark, never synced). csTimer's own import replaces the
	// settings, so after an import the two differ. (localStorage keys can't be used:
	// csTimer deletes unknown localStorage keys on every load.) The mark changes after
	// every successful sync, so re-importing an older exported file is detected too.
	var currentMark = null;
	var nextMark = null;
	var markWritten = false;

	function getNextMark() {
		if (!nextMark) {
			nextMark = newUid();
		}
		return nextMark;
	}

	function markerPresent() {
		if (!currentMark) {
			return true; // state from before marks existed
		}
		return kernel.getProp('bsSyncMark') === currentMark;
	}

	function setMarker() {
		var mark = getNextMark();
		// After an apply the mark is already in the written settings. Calling setProp then
		// would make csTimer's session manager write its stale session list back.
		if (!markWritten) {
			kernel.setProp('bsSyncMark', mark);
		}
		currentMark = mark;
		nextMark = null;
		markWritten = false;
	}

	// Transports
	var transports = {};

	transports['debug'] = {
		'label': 'Debug',
		'available': function() {
			return !!(siteConfig && siteConfig['syncDebug']);
		},
		'get': function() {
			return kvGet('debugCloud').then(function(val) {
				if (val === undefined || val === null) {
					return null;
				}
				return { 'data': val['data'], 'tag': val['tag'] };
			});
		},
		'put': function(data, tag) {
			return kvGet('debugCloud').then(function(val) {
				var storedTag = (val && val['tag'] !== undefined) ? val['tag'] : null;
				if (storedTag !== tag) {
					return { 'conflict': true };
				}
				debugTag++;
				var newTag = String(debugTag);
				return kvSet('debugCloud', { 'data': data, 'tag': newTag }).then(function() {
					return { 'ok': true, 'tag': newTag };
				});
			});
		}
	};

	// Same account: the same code or the same session (adding a session to a code keeps it).
	function sameAccount(a, b) {
		if (!a || !b) {
			return !a && !b;
		}
		return !!((a['code'] && a['code'] === b['code']) || (a['session'] && a['session'] === b['session']));
	}

	function setCredential(c) {
		var changed = !sameAccount(cred, c);
		cred = c;
		var icloud = transports['icloud'];
		var p = kvSet('serverCred', c);
		if (changed) {
			// another account: what was known about the old one no longer applies
			prefs['linked'] = null;
			prefs['linkCheckedAt'] = 0;
			p = p.then(function() {
				return savePrefs();
			});
		}
		// In the app, the server code is kept in iCloud so other devices and reinstalls find it.
		if (c && c['code'] && icloud && icloud['available']() && icloud['code']() !== c['code']) {
			p = p.then(function() {
				return icloud['setCode'](c['code']);
			}).catch(function() {
				// not fatal: written again on the next sync
			});
		}
		return p;
	}

	// iOS app: iCloud transport through the native bridge (bsTimer mode only).
	var cloudHandler = window['webkit'] && window['webkit']['messageHandlers'] && window['webkit']['messageHandlers']['bsCloud'];
	if (cloudHandler && typeof syncICloud !== 'undefined') {
		transports['icloud'] = syncICloud['create'](function(msg) {
			return cloudHandler['postMessage'](msg);
		});
	}

	if (siteConfig && typeof siteConfig['syncServer'] === 'string' && siteConfig['syncServer'] !== '') {
		transports['server'] = syncServer['create']({
			'post': function(params) {
				return fetch(siteConfig['syncServer'], {
					method: 'POST',
					headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
					body: $.param(params),
					credentials: 'same-origin'
				}).then(function(response) {
					return response.json();
				});
			},
			'sha256': function(s) {
				return $.sha256(s);
			},
			'compress': function(s) {
				return LZString.compressToEncodedURIComponent(s);
			},
			'decompress': function(s) {
				return LZString.decompressFromEncodedURIComponent(s);
			},
			'cacheGet': function(h) {
				return kvGet('slice:' + h);
			},
			'cacheSet': function(h, d) {
				return kvSet('slice:' + h, d);
			},
			'cachePrune': function(keep, stillValid) {
				return kvPrune('slice:', keep, stillValid);
			},
			'client': syncClient,
			'credential': function() {
				return cred;
			},
			'setCredential': setCredential,
			'noteLinked': function(linked) {
				var was = prefs['linked'] === true;
				prefs['linked'] = linked;
				prefs['linkCheckedAt'] = Date.now();
				savePrefs();
				if (linked && !was && !(syncing && (runNames === null || runNames.indexOf('server') !== -1))) {
					schedule('linked', 1000);
				}
				updateUI();
			}
		});
	}

	// The state syncpolicy.js decides on. In the app means the iOS bridge exists (even when
	// iCloud itself is not available).
	function policyState() {
		return {
			'inApp': !!transports['icloud'],
			'cred': cred,
			'linked': prefs['linked'] === true ? true : (prefs['linked'] === false ? false : null),
			'linkCheckedAt': prefs['linkCheckedAt'] || 0
		};
	}

	// Backends an automatic sync uses: iCloud always, the server only for linked accounts.
	function autoActive() {
		return policy['autosyncOn'](prefs, policyState()) && policy['autoNames'](activeNames(), policyState()).length > 0;
	}

	// Linked accounts sync with the server automatically; other devices with a credential ask at
	// most once an hour (when the page opens or comes back). A failed check also counts, so an
	// offline device or an expired session doesn't ask on every focus.
	function checkLink() {
		if (!transports['server'] || !policy['needsLinkCheck'](policyState(), Date.now())) {
			return Promise.resolve();
		}
		var asked = transports['server']['checkLinked']();
		var timeout = new Promise(function(resolve, reject) {
			setTimeout(function() {
				reject(new Error('link check timed out'));
			}, policy['LINK_CHECK_TIMEOUT_MS'] || 5000);
		});
		return Promise.race([asked, timeout]).catch(function() {
			prefs['linkCheckedAt'] = Date.now();
			savePrefs();
		});
	}

	// Every available backend, in sync order. In the app that is iCloud and then the server
	// copy (which is what the web can reach); on the web it is just the server.
	function activeNames() {
		var order = ['icloud', 'debug', 'server'];
		var out = [];
		var i;
		for (i = 0; i < order.length; i++) {
			var t = transports[order[i]];
			if (t && t['available']()) {
				out.push(order[i]);
			}
		}
		return out;
	}

	function pickTransport() {
		var names = activeNames();
		return names.length ? transports[names[0]] : null;
	}

	function icloudOn() {
		return !!(transports['icloud'] && transports['icloud']['available']());
	}

	// App: use the server code stored in iCloud (another device or an earlier install made
	// it), or store ours there. The app never creates a code on its own (see revealCode).
	function reconcileCode() {
		if (!icloudOn() || !transports['server']) {
			return Promise.resolve();
		}
		var kv = transports['icloud']['code']();
		if (kv && (!cred || cred['code'] !== kv)) {
			return setCredential({ 'code': kv }).then(function() {
				return resetState('server');
			});
		}
		if (!kv && cred && cred['code']) {
			return transports['icloud']['setCode'](cred['code']).catch(function() {});
		}
		// The app never creates a server code on its own: only "Show my sync code" does.
		return Promise.resolve();
	}

	// Prefs
	function loadPrefs() {
		return kvGet('prefs').then(function(p) {
			if (p && typeof p === 'object') {
				prefs = p;
			}
			return prefs;
		});
	}

	function savePrefs() {
		return kvSet('prefs', prefs);
	}

	// Engine deps
	function readLocal() {
		return storage.exportAll().then(function(exportObj) {
			var props = mathlib.str2obj(localStorage['properties'] || '{}');
			// csTimer only stores settings that differ from their defaults, so take the
			// session bookkeeping from kernel.getProp, which includes defaults.
			props['sessionN'] = ~~kernel.getProp('sessionN');
			props['sessionData'] = kernel.getProp('sessionData');
			props['session'] = ~~kernel.getProp('session');
			return {
				'exportObj': exportObj,
				'properties': props
			};
		});
	}

	function saveSessionData(json) {
		kernel.setProp('sessionData', json);
	}

	function applyLocal(d) {
		var keep = {};
		var keys = ['devData', 'wcaData', 'gglData', 'locData'];
		var i;
		for (i = 0; i < keys.length; i++) {
			var k = keys[i];
			if (localStorage[k] !== undefined) {
				keep[k] = localStorage[k];
			}
		}
		localStorage.clear();
		for (var k2 in keep) {
			if (Object.prototype.hasOwnProperty.call(keep, k2)) {
				localStorage[k2] = keep[k2];
			}
		}
		d['properties']['bsSyncMark'] = getNextMark();
		markWritten = true;
		localStorage['properties'] = mathlib.obj2str(d['properties']);
		kernel.loadProp();
		return storage.importAll(d['exportObj']);
	}

	function reload() {
		location.reload();
	}

	// App: all of this device's settings are also kept in iCloud, apart from sync (which
	// shares only some settings, and only when asked), so a fresh install or another Apple
	// device starts set up the same way. Restored once, on the first run at this site.
	var APP_SETTINGS_SKIP = { 'session': 1, 'sessionData': 1, 'sessionN': 1, 'bsSyncMark': 1 };
	var appSettingsTimer = null;

	function appSettingsText() {
		var props = mathlib.str2obj(localStorage['properties'] || '{}');
		var out = {};
		for (var k in props) {
			if (Object.prototype.hasOwnProperty.call(props, k) && !APP_SETTINGS_SKIP[k]) {
				out[k] = props[k];
			}
		}
		return JSON.stringify(out);
	}

	function saveAppSettings() {
		if (!icloudOn()) {
			return;
		}
		if (appSettingsTimer) {
			clearTimeout(appSettingsTimer);
		}
		appSettingsTimer = setTimeout(function() {
			appSettingsTimer = null;
			var text = appSettingsText();
			if (text.length < 500000) { // iCloud key-value storage holds 1 MB in all
				transports['icloud']['setSettings'](text).catch(function() {});
			}
		}, 3000);
	}

	// Resolves true when settings were restored (the page then has to reload).
	function restoreAppSettings() {
		return transports['icloud']['getSettings']().then(function(text) {
			var saved = text ? JSON.parse(text) : null;
			if (!saved || typeof saved !== 'object') {
				return false;
			}
			var props = mathlib.str2obj(localStorage['properties'] || '{}');
			for (var k in saved) {
				if (Object.prototype.hasOwnProperty.call(saved, k) && !APP_SETTINGS_SKIP[k]) {
					props[k] = saved[k];
				}
			}
			localStorage['properties'] = mathlib.obj2str(props);
			kernel.loadProp();
			return true;
		}).catch(function() {
			return false;
		});
	}

	// Each backend has its own merge base. The server's key stays 'state' (as before
	// iCloud existed). The import mark is shared, so one backend's sync doesn't look like an
	// import to the next.
	function stateKey(name) {
		return (!name || name === 'server') ? 'state' : 'state:' + name;
	}

	function loadState(name) {
		// a read error must not look like a first sync (that would bring deleted solves back)
		return Promise.all([kvGetStrict(stateKey(name)), kvGetStrict('mark')]).then(function(r) {
			var st = r[0];
			currentMark = r[1] || (st && st['marker']) || null;
			return st;
		});
	}

	function saveState(name, s) {
		var mark = getNextMark();
		if (s && typeof s === 'object') {
			s['marker'] = mark;
		}
		return kvSet(stateKey(name), s).then(function() {
			return kvSet('mark', mark);
		});
	}

	function resetState(name) {
		if (name) {
			return kvSet(stateKey(name), null);
		}
		return Promise.all([kvSet('state', null), kvSet('state:icloud', null), kvSet('state:debug', null)]);
	}

	function confirmImport() {
		return new Promise(function(resolve) {
			var c1 = confirm("bsTimer sync: this device's data was replaced (for example by importing a file).\n\nOK: combine it with your synced data (recommended).\nCancel: more options.");
			if (c1) {
				resolve('combine');
			} else {
				var c2 = confirm('Replace your synced data with this device\'s data?\n\nOK: replace.\nCancel: pause sync for now.');
				if (c2) {
					resolve('replace');
				} else {
					resolve('cancel');
				}
			}
		});
	}

	// 'combine' keeps everything (a union with the synced copy), true deletes, false pauses sync.
	function confirmDeletion(info, label) {
		var parts = [];
		if (info['localSolvesRemoved']) {
			parts.push(info['localSolvesRemoved'] + ' solves on this device');
		}
		if (info['cloudSolvesRemoved']) {
			parts.push(info['cloudSolvesRemoved'] + ' solves in the synced copy');
		}
		if (info['localSessionsRemoved']) {
			parts.push(info['localSessionsRemoved'] + ' session' + (info['localSessionsRemoved'] === 1 ? '' : 's') + ' on this device');
		}
		if (info['cloudSessionsRemoved']) {
			parts.push(info['cloudSessionsRemoved'] + ' session' + (info['cloudSessionsRemoved'] === 1 ? '' : 's') + ' in the synced copy');
		}
		var what = 'bsTimer sync' + (label ? ' (' + label + ')' : '') + ' would delete ' + parts.join(', ') + '.';
		if (confirm(what + "\n\nOK: keep everything, and combine this device's data with the synced copy (recommended).\nCancel: more options.")) {
			return 'combine';
		}
		return confirm(what + '\n\nDelete them?\n\nOK: delete.\nCancel: pause sync and keep everything.');
	}

	function backupLocal(d) {
		return kvGet('backups').then(function(arr) {
			if (!arr || Object.prototype.toString.call(arr) !== '[object Array]') {
				arr = [];
			}
			arr.push({ 'time': Date.now(), 'data': d });
			while (arr.length > 5) {
				arr.shift();
			}
			return kvSet('backups', arr);
		});
	}

	function newUid() {
		var bytes = new Uint8Array(16);
		if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
			crypto.getRandomValues(bytes);
		} else {
			for (var i = 0; i < 16; i++) {
				bytes[i] = Math.floor(Math.random() * 256);
			}
		}
		var hex = '';
		for (var j = 0; j < 16; j++) {
			var b = bytes[j];
			var h = b.toString(16);
			if (h.length < 2) { h = '0' + h; }
			hex += h;
		}
		return hex;
	}

	// run: shared by the backends of one sync, so a deletion confirmed for the first one
	// isn't asked again for the next, and the page reloads once at the end.
	function getDeps(name, run) {
		return {
			'readLocal': readLocal,
			'saveSessionData': saveSessionData,
			'applyLocal': applyLocal,
			'reload': function() {
				run['reload'] = true;
			},
			'loadState': function() {
				return loadState(name);
			},
			'saveState': function(s) {
				return saveState(name, s);
			},
			'markerPresent': markerPresent,
			'setMarker': setMarker,
			'confirmImport': confirmImport,
			'confirmDeletion': function(info) {
				if (run['deletionOk']) {
					return run['deletionOk'];
				}
				var ok = confirmDeletion(info, transports[name]['label']);
				if (ok) {
					run['deletionOk'] = ok;
				}
				return ok;
			},
			'backupLocal': backupLocal,
			'newUid': newUid,
			'transport': transports[name]
		};
	}

	// Sign in with Apple
	// Website: Apple posts to applelogin.php, which returns here with #bsapple=<token>&state=..
	// App: the native sheet (bsCloud op 'appleSignIn') returns the token directly.
	function appleEnabled() {
		return !!(siteConfig && siteConfig['appleServicesId'] && transports['server']);
	}

	function startAppleSignIn() {
		if (icloudOn()) {
			cloudHandler['postMessage']({ 'op': 'appleSignIn' }).then(function(r) {
				return finishAppleLogin(r['token'], r['code']);
			}, function(e) {
				if (String(e).indexOf('cancel') === -1) {
					prefs['lastError'] = String(e);
					renderSync();
				}
			});
			return;
		}
		var state = newUid();
		try {
			window['sessionStorage']['bsAppleState'] = state;
		} catch (e) {
			// without sessionStorage the reply can't be checked, so it will be refused
		}
		var redirect = siteConfig['appleRedirectUri'] || (location.origin + location.pathname.replace(/[^\/]*$/, '') + 'applelogin.php');
		location.href = 'https://appleid.apple.com/auth/authorize?client_id=' + encodeURIComponent(siteConfig['appleServicesId'])
			+ '&redirect_uri=' + encodeURIComponent(redirect)
			+ '&response_type=' + encodeURIComponent('code id_token')
			+ '&response_mode=form_post&state=' + encodeURIComponent(state);
	}

	// Read and remove Apple's reply from the URL. Returns null, {'token'} or {'error'}.
	function takeAppleResult() {
		var h = location.hash || '';
		if (h.indexOf('bsapple=') === -1) {
			return null;
		}
		var params = {};
		var pairs = h.replace(/^#/, '').split('&');
		var i;
		for (i = 0; i < pairs.length; i++) {
			var kv = pairs[i].split('=');
			params[decodeURIComponent(kv[0])] = decodeURIComponent((kv[1] || '').replace(/\+/g, ' '));
		}
		try {
			history.replaceState(null, '', location.pathname + location.search);
		} catch (e) {
			location.hash = '';
		}
		var expected = null;
		try {
			expected = window['sessionStorage']['bsAppleState'] || null;
			delete window['sessionStorage']['bsAppleState'];
		} catch (e) {
			expected = null;
		}
		if (params['error'] || !params['bsapple']) {
			return { 'error': params['error'] || 'no token' };
		}
		if (!expected || params['state'] !== expected) {
			return { 'error': 'the sign-in did not start on this page' };
		}
		return { 'token': params['bsapple'], 'code': params['bsapplecode'] || '' };
	}

	// authCode lets the server revoke this Sign in with Apple when the data is deleted.
	function finishAppleLogin(token, authCode) {
		var server = transports['server'];
		setStatus('Syncing…');
		return server['loginApple'](token, false, authCode).catch(function(e) {
			if (String(e).indexOf('server 409') === -1) {
				throw e;
			}
			if (!confirm("This Apple ID already has synced bsTimer data. Combine this device's data with it?")) {
				return 'cancel';
			}
			return server['loginApple'](token, true, authCode).then(function() {
				// the app keeps its server copy by code (stored in iCloud for its other devices)
				return icloudOn() ? server['addCode']() : null;
			});
		}).then(function(r) {
			if (r === 'cancel') {
				return null;
			}
			return resetState('server').then(function() {
				return syncNow('manual');
			});
		}).then(function() {
			renderSync();
		}, function(e) {
			prefs['lastError'] = String(e);
			renderSync();
		});
	}

	// UI
	function updateUI() {
		if (syncSection) {
			renderSync();
		}
		updateBadge();
	}

	// The status dot on the logo (syncbadge.js).
	var badge = null;

	function badgeInfo() {
		return { 'configured': !!pickTransport(), 'autosync': autoActive(), 'paused': userPaused, 'syncing': syncing,
			'lastSync': prefs['lastSync'], 'lastError': prefs['lastError'], 'now': Date.now() };
	}

	function updateBadge() {
		if (badge) {
			badge['update'](badgeInfo());
		}
	}

	function groupCode(code) {
		var out = '';
		var i;
		for (i = 0; i < code.length; i++) {
			if (i > 0 && i % 4 === 0) {
				out += '-';
			}
			out += code.charAt(i);
		}
		return out;
	}

	function copyText(text) {
		if (navigator.clipboard && navigator.clipboard.writeText) {
			return navigator.clipboard.writeText(text);
		}
		return new Promise(function(resolve, reject) {
			var ta = document.createElement('textarea');
			ta.value = text;
			ta.style.position = 'fixed';
			ta.style.left = '-9999px';
			document.body.appendChild(ta);
			ta.select();
			var ok = false;
			try {
				ok = document.execCommand('copy');
			} catch (e) {
				ok = false;
			}
			document.body.removeChild(ta);
			if (ok) {
				resolve();
			} else {
				reject(new Error('copy failed'));
			}
		});
	}

	function setStatus(msg) {
		if (ui['status']) {
			ui['status'].text(msg);
		}
	}

	function statusText() {
		var text;
		if (syncing) {
			text = 'Syncing…';
		} else {
			if (prefs['lastSync'] > 0) {
				text = 'Last synced: ' + new Date(prefs['lastSync']).toLocaleString();
			} else {
				text = 'Never synced';
			}
			if (prefs['lastError']) {
				text += ' — ' + prefs['lastError'];
			}
		}
		return text;
	}

	// Each action link gets a bordered cell, like csTimer's .expUpDown table cells.
	function cells($d) {
		$d.children('a.click').wrap('<div class="bsSyncCell">');
		return $d;
	}

	function renderSync() {
		if (!syncSection) {
			return;
		}
		syncSection.empty();
		if (!isReady) {
			// iCloud status and saved credentials decide what to show; wait for them
			syncSection.append($('<div class="bsSync">').text('Sync…'));
			(ready || Promise.resolve()).then(renderSync, renderSync);
			return;
		}
		var $div = $('<div class="bsSync">');
		var $heading = $('<div class="bsSyncHeading">');
		var transport = pickTransport();
		var serverPossible = !!(transports['server'] && transports['server']['available']);
		var icloud = icloudOn();
		var debug = !!(transports['debug'] && transports['debug']['available']);
		var anyEver = !!transports['icloud'] || debug || !!(siteConfig && siteConfig['syncServer']);

		if (!anyEver) {
			$heading.text('Sync');
			$div.append($heading);
			$div.append($('<div class="bsSyncMsg">').text("Sync isn't available here yet."));
			syncSection.append(cells($div));
			return;
		}

		if (!transport && serverPossible && !icloud && !cred) {
			$heading.text('Sync between devices');
			$div.append($heading);

			var $show = $('<a class="click">').text('Show my sync code');
			$show.on('click', function() {
				setStatus('Syncing…');
				transports['server']['createCode']().then(function() {
					return resetState();
				}).then(function() {
					return syncNow('manual');
				}).then(function() {
					renderSync();
				}).catch(function(e) {
					prefs['lastError'] = String(e);
					renderSync();
				});
			});
			$div.append($show);

			var $use = $('<a class="click">').text('Use a code from another device');
			$use.on('click', function() {
				var code = prompt('Enter the sync code from your other device:');
				if (!code) {
					return;
				}
				setStatus('Syncing…');
				setCredential({ 'code': code.replace(/[\s-]/g, '').toUpperCase() }).then(function() {
					return resetState();
				}).then(function() {
					return syncNow('manual');
				}).then(function() {
					renderSync();
				}).catch(function(e) {
					var msg = String(e);
					if (msg.indexOf('server 401') !== -1) {
						setCredential(null).then(function() {
							alert('That sync code was not found.');
						});
					}
					prefs['lastError'] = msg;
					renderSync();
				});
			});
			$div.append($use);

			var $wca = $('<a class="click">').text('Sign in with WCA');
			$wca.on('click', function() {
				var token = null;
				try {
					var wca = JSON.parse(localStorage['wcaData'] || 'null');
					if (wca && wca['cstimer_token']) {
						token = wca['cstimer_token'];
					}
				} catch (e) {
					token = null;
				}
				if (!token) {
					alert('Sign in with your WCA account above first, then press this again.');
					return;
				}
				setStatus('Syncing…');
				transports['server']['loginWca'](token).then(function() {
					return resetState();
				}).then(function() {
					return syncNow('manual');
				}).then(function() {
					renderSync();
				}).catch(function(e) {
					prefs['lastError'] = String(e);
					renderSync();
				});
			});
			$div.append($wca);

			var $ggl = $('<a class="click">').text('Sign in with Google');
			$ggl.on('click', function() {
				var token = null;
				try {
					var ggl = JSON.parse(localStorage['gglData'] || 'null');
					if (ggl && ggl['access_token']) {
						token = ggl['access_token'];
					}
				} catch (e) {
					token = null;
				}
				if (!token) {
					alert('Sign in with your Google account above first, then press this again.');
					return;
				}
				setStatus('Syncing…');
				transports['server']['loginGoogle'](token).then(function() {
					return resetState();
				}).then(function() {
					return syncNow('manual');
				}).then(function() {
					renderSync();
				}).catch(function(e) {
					var msg = String(e);
					if (msg.indexOf('server 401') !== -1) {
						alert('Google sign-in has expired. Sign in with Google above again, then press this.');
					}
					prefs['lastError'] = msg;
					renderSync();
				});
			});
			$div.append($ggl);

			if (appleEnabled()) {
				var $apple = $('<a class="click">').text('Sign in with Apple');
				$apple.on('click', startAppleSignIn);
				$div.append($apple);
			}

			syncSection.append(cells($div));
			return;
		}

		if (!transport) {
			$heading.text('Sync');
			$div.append($heading);
			$div.append($('<div class="bsSyncMsg">').text("Sync isn't available here yet."));
			syncSection.append(cells($div));
			return;
		}

		$heading.text('Sync');
		$heading.append(' (' + transport['label'] + ')');
		$div.append($heading);

		if (icloud && transports['server'] && !codeShown) {
			var $reveal = $('<a class="click">').text('Show my sync code (for the website)');
			$reveal.on('click', function() {
				revealCode().catch(function() {});
			});
			$div.append($reveal);
		}

		if (icloud && transports['server']) {
			var $join = $('<a class="click">').text('Use a code from another device');
			$join.on('click', function() {
				var code = prompt('Enter the sync code from the website or another device. Its data is combined with this device\'s:');
				if (!code) {
					return;
				}
				setStatus('Syncing…');
				setCredential({ 'code': code.replace(/[\s-]/g, '').toUpperCase() }).then(function() {
					return resetState('server');
				}).then(function() {
					return syncNow('manual');
				}).then(function(r) {
					if (r && r['error'] && String(r['error']).indexOf('401') !== -1) {
						alert('That sync code was not found.');
					}
					codeShown = true;
					renderSync();
				});
			});
			$div.append($join);
		}

		if (cred && cred['code'] && (!icloud || codeShown)) {
			var $codeRow = $('<div class="bsSyncCode">');
			$codeRow.append(document.createTextNode('Sync code: ' + groupCode(cred['code'])));
			var $copy = $('<span class="click" title="Copy">').text('\uD83D\uDCCB');
			$copy.on('click', function() {
				copyText(cred['code']).then(function() {
					$copy.text('Copied');
					setTimeout(function() {
						$copy.text('\uD83D\uDCCB');
					}, 2000);
				}).catch(function() {
					// ignore
				});
			});
			$codeRow.append($copy);
			$div.append($codeRow);
		}

		if (appleEnabled() && transports['server']['available']() && !(cred && cred['session'])) {
			var $appleLink = $('<a class="click">').text(icloud ? 'Sign in with Apple (to use the website)' : 'Sign in with Apple');
			$appleLink.on('click', startAppleSignIn);
			$div.append($appleLink);
		}

		// The website syncs with the server only on "Sync now" (unless the account is linked
		// through the app): no option there.
		var $autosyncCb = null;
		if (policy['showAutosyncOption'](policyState())) {
			var $autosync = $('<label>');
			$autosyncCb = $('<input type="checkbox">');
			$autosyncCb.prop('checked', prefs['autosync']);
			$autosync.append($autosyncCb);
			$autosync.append(document.createTextNode(' Sync automatically'));
			$div.append($autosync);
		}

		var $settings = $('<label>');
		var $settingsCb = $('<input type="checkbox">');
		$settingsCb.prop('checked', prefs['settings'] === 'settings');
		$settings.append($settingsCb);
		$settings.append(document.createTextNode(' Also sync settings (display and input settings stay per device)'));
		$div.append($settings);

		var $syncNow = $('<a class="click">').text('Sync now');
		$syncNow.on('click', function() {
			syncNow('manual').then(function() {
				renderSync();
			}).catch(function(e) {
				prefs['lastError'] = String(e);
				renderSync();
			});
		});
		$div.append($syncNow);

		var hist = (transports['server'] && transports['server']['available']()) ? transports['server'] : null;
		if (hist) {
			var $versions = $('<a class="click">').text('Earlier versions…');
			$versions.on('click', function() {
				hist['versions']().then(function(versions) {
					$div.find('.bsSyncVersions').remove();
					var $list = $('<div class="bsSyncVersions">');
					var i;
					for (i = 0; i < versions.length; i++) {
						(function(v) {
							var $row = $('<div class="bsSyncVersion">');
							$row.append(document.createTextNode(new Date(v['created'] * 1000).toLocaleString()));
							var $restore = $('<a class="click">').text('Restore');
							$restore.on('click', function() {
								var date = new Date(v['created'] * 1000).toLocaleString();
								if (!confirm('Restore the synced copy from ' + date + '? Your devices will receive it on their next sync.')) {
									return;
								}
								setStatus('Syncing…');
								hist['get']().then(function(cur) {
									var tag = cur ? cur['tag'] : null;
									return hist['restore'](v['version'], tag);
								}).then(function() {
									return syncNow('manual', 'replaceLocal', 'server');
								}).then(function() {
									renderSync();
								}).catch(function(e) {
									prefs['lastError'] = String(e);
									renderSync();
								});
							});
							$row.append($restore);
							$list.append($row);
						})(versions[i]);
					}
					$list.insertBefore($status);
				}).catch(function(e) {
					prefs['lastError'] = String(e);
					renderSync();
				});
			});
			$div.append($versions);
		}

		var $download = $('<a class="click">').text('Download synced copy');
		$download.on('click', function() {
			if (!confirm('Replace this device\'s data with the synced copy?')) {
				return;
			}
			setStatus('Syncing…');
			syncNow('manual', 'replaceLocal').then(function() {
				renderSync();
			}).catch(function(e) {
				prefs['lastError'] = String(e);
				renderSync();
			});
		});
		$div.append($download);

		var $replace = $('<a class="click">').text('Replace synced copy with this device');
		$replace.on('click', function() {
			if (!confirm('Replace the synced copy with this device\'s data?')) {
				return;
			}
			setStatus('Syncing…');
			syncNow('manual', 'replaceRemote').then(function() {
				renderSync();
			}).catch(function(e) {
				prefs['lastError'] = String(e);
				renderSync();
			});
		});
		$div.append($replace);

		var $backups = $('<a class="click">').text('Local backups…');
		$backups.on('click', function() {
			kvGet('backups').then(function(arr) {
				if (!arr || Object.prototype.toString.call(arr) !== '[object Array]' || arr.length === 0) {
					alert('No local backups yet.');
					return;
				}
				var sorted = arr.slice().sort(function(a, b) {
					return b['time'] - a['time'];
				});
				$div.find('.bsSyncBackups').remove();
				var $list = $('<div class="bsSyncBackups">');
				var i;
				for (i = 0; i < sorted.length; i++) {
					(function(bk) {
						var $row = $('<div class="bsSyncBackup">');
						$row.append(document.createTextNode(new Date(bk['time']).toLocaleString()));
						var $restore = $('<a class="click">').text('Restore');
						$restore.on('click', function() {
							if (!confirm('Restore this local backup? Your current data will be replaced.')) {
								return;
							}
							applyLocal(bk['data']).then(function() {
								location.reload();
							}).catch(function(e) {
								prefs['lastError'] = String(e);
								renderSync();
							});
						});
						$row.append($restore);
						$list.append($row);
					})(sorted[i]);
				}
				$list.insertBefore($status);
			}).catch(function(e) {
				prefs['lastError'] = String(e);
				renderSync();
			});
		});
		$div.append($backups);

		if (!icloud && transports['server'] && transports['server']['logout']) {
			var $stop = $('<a class="click">').text('Stop syncing on this device');
			$stop.on('click', function() {
				if (!confirm('Stop syncing on this device? Your data stays, but it will no longer sync.')) {
					return;
				}
				transports['server']['logout']().then(function() {
					return setCredential(null);
				}).then(function() {
					return resetState('server');
				}).then(function() {
					renderSync();
				}).catch(function(e) {
					prefs['lastError'] = String(e);
					renderSync();
				});
			});
			$div.append($stop);
		}

		if ((transports['server'] && cred) || icloud) {
			var $delete = $('<a class="click">').text('Delete synced data…');
			$delete.on('click', function() {
				deleteSyncedData(icloud);
			});
			$div.append($delete);
		}

		var $status = $('<span class="bsSyncStatus">');
		$div.append($status);

		syncSection.append(cells($div));
		// The site's own help and privacy pages, when its settings name them
		var $pages = $('<div class="bsSyncPrivacy">');
		if (siteConfig['supportUrl']) {
			$pages.append($('<a target="_blank">').attr('href', siteConfig['supportUrl']).text('Help'));
		}
		if (siteConfig['privacyUrl']) {
			$pages.append($pages.children().length ? ' · ' : '', $('<a target="_blank">').attr('href', siteConfig['privacyUrl']).text('Privacy'));
		}
		if ($pages.children().length) {
			syncSection.append($pages);
		}

		ui['status'] = $status;
		ui['autosync'] = $autosyncCb;
		ui['settings'] = $settingsCb;

		if ($autosyncCb) {
			$autosyncCb.on('change', function() {
				prefs['autosync'] = $autosyncCb.prop('checked');
				savePrefs();
				if (prefs['autosync']) {
					schedule('change', 0);
				}
			});
		}

		$settingsCb.on('change', function() {
			prefs['settings'] = $settingsCb.prop('checked') ? 'settings' : 'off';
			savePrefs();
		});

		ui['status'].text(statusText());
	}

	// Sync
	// Wait for saved prefs and credentials before choosing a backend.
	// strategy applies to the first backend (or to `first`, if given); the ones after it merge,
	// or are replaced by this device's data if the first one replaced anything.
	function syncNow(reason, strategy, first) {
		if (syncing && syncPromise) {
			notePending(reason);
			return syncPromise;
		}
		return (ready || Promise.resolve()).then(function() {
			return syncNowReady(reason, strategy, first);
		});
	}

	// Sync each backend in turn. An apply ends the run with a reload; the rest continue
	// after it (prefs['followUp']), so nothing runs on a page whose data was just replaced.
	function runChain(names, strategy, run) {
		var results = [];
		var follow = run['follow'] || 'merge';
		var i = 0;
		function next() {
			if (i >= names.length) {
				return Promise.resolve(results);
			}
			var name = names[i++];
			var strat = (results.length === 0 && !run['follow']) ? (strategy || 'merge') : follow;
			var engine = syncEngine['create'](getDeps(name, run));
			return engine['syncNow']({ 'settings': prefs['settings'], 'strategy': strat }).then(function(r) {
				r['transport'] = name;
				results.push(r);
				if (r['status'] === 'paused') {
					return results;
				}
				if (r['status'] === 'ok' && (strat !== 'merge' || r['strategy'] === 'replaceRemote')) {
					follow = 'replaceRemote';
				}
				if (r['status'] === 'ok' && r['applied']) {
					var rest = names.slice(i);
					prefs['followUp'] = rest.length ? { 'names': rest, 'strategy': follow, 'deletionOk': run['deletionOk'] || false, 'manual': !!run['manual'] } : null;
					return results;
				}
				return next();
			});
		}
		return next();
	}

	function combine(results) {
		if (results.length === 1) {
			return results[0];
		}
		var out = { 'status': 'ok', 'pushed': false, 'applied': false, 'conflicts': 0, 'results': results };
		var errors = [];
		var i;
		for (i = 0; i < results.length; i++) {
			var r = results[i];
			out['pushed'] = out['pushed'] || !!r['pushed'];
			out['applied'] = out['applied'] || !!r['applied'];
			out['conflicts'] += r['conflicts'] || 0;
			if (r['status'] === 'paused') {
				out['status'] = 'paused';
				out['reason'] = r['reason'];
			} else if (r['status'] !== 'ok') {
				errors.push((transports[r['transport']] ? transports[r['transport']]['label'] : r['transport']) + ': ' + (r['error'] || r['status']));
			}
		}
		if (errors.length && out['status'] === 'ok') {
			out['status'] = 'error';
			out['error'] = errors.join('; ');
		}
		return out;
	}

	// Remember a sync asked for while another runs; "Sync now" is never replaced by an automatic one.
	function notePending(reason) {
		if (pendingReason !== 'manual') {
			pendingReason = reason;
		}
	}

	function syncNowReady(reason, strategy, first) {
		if (syncing && syncPromise) {
			notePending(reason);
			return syncPromise;
		}
		if (reason === 'manual') {
			userPaused = false;
		} else if (userPaused) {
			// also catches autosyncs scheduled before the user declined
			return Promise.resolve({ 'status': 'paused', 'reason': 'user' });
		}
		if (!pickTransport()) {
			return Promise.resolve({ 'status': 'unavailable' });
		}
		var manual = reason === 'manual';
		if (!manual && !prefs['followUp'] && policy['autoNames'](activeNames(), policyState()).length === 0) {
			// e.g. the website, or the app on a device whose account is not linked and has no iCloud
			return Promise.resolve({ 'status': 'unavailable' });
		}
		if (timerRunning && reason !== 'manual') {
			pendingSync = true;
			return Promise.resolve({ 'status': 'deferred' });
		}
		function runPending() {
			var again = pendingReason;
			pendingReason = null;
			if (!again) {
				return;
			}
			if (again === 'manual') {
				setTimeout(function() {
					syncNow('manual');
				}, 0);
			} else {
				schedule(again, 1000);
			}
		}
		syncing = true;
		updateUI();
		var run = { 'reload': false, 'deletionOk': false, 'follow': null, 'manual': manual };
		syncPromise = ready.then(function() {
			return reconcileCode();
		}).then(function() {
			// A new device or reinstall gets its code from iCloud just now (reconcileCode), which
			// resets linked: ask before choosing, so a linked account's first sync includes the server.
			if (!manual) {
				return checkLink();
			}
			return null;
		}).then(function() {
			var fu = prefs['followUp'];
			// A run interrupted by a reload continues with the backends of how it started: a
			// "Sync now" that reloaded after iCloud must still reach the server.
			var asManual = manual || !!(fu && fu['manual'] && !strategy && !first);
			var names = asManual ? policy['manualNames'](activeNames(), policyState())
				: policy['autoNames'](activeNames(), policyState());
			runNames = names;
			prefs['followUp'] = null;
			if (fu && !strategy && !first) {
				// finish the run that an apply interrupted
				run['follow'] = fu['strategy'];
				run['deletionOk'] = fu['deletionOk'] || false;
				var rest = [];
				var j;
				for (j = 0; j < fu['names'].length; j++) {
					if (names.indexOf(fu['names'][j]) !== -1) {
						rest.push(fu['names'][j]);
					}
				}
				for (j = 0; j < names.length; j++) {
					if (rest.indexOf(names[j]) === -1) {
						rest.push(names[j]);
					}
				}
				names = rest;
			} else if (first && names.indexOf(first) > 0) {
				names.splice(names.indexOf(first), 1);
				names.unshift(first);
			}
			return runChain(names, strategy, run).then(combine);
		}).then(function(result) {
			if (result['status'] === 'ok') {
				prefs['lastSync'] = Date.now();
				prefs['lastError'] = '';
				if (result['conflicts'] > 0) {
					logohint.push('bsTimer sync: ' + result['conflicts'] + " conflicting change(s), this device's version was kept");
				}
			} else if (result['status'] === 'error' || result['status'] === 'paused') {
				if (result['status'] === 'paused') {
					userPaused = true;
				}
				if (result['status'] === 'paused' && result['reason'] === 'deletion') {
					prefs['lastError'] = 'paused: deletion not confirmed';
				} else {
					prefs['lastError'] = result['error'] || result['status'];
				}
				if (result['status'] === 'error' && reason !== 'manual' && !autoErrorLogged) {
					logohint.push('bsTimer sync failed: ' + (result['error'] || result['status']));
					autoErrorLogged = true;
				}
			}
			return savePrefs().then(function() {
				if (run['reload']) {
					reload();
				} else if (transports['server'] && transports['server']['cleanCache']) {
					// the merge base is saved: now clean the slice cache, without holding up anything
					transports['server']['cleanCache']().catch(function() {});
				}
				return result;
			});
		}).then(function(result) {
			syncing = false;
			syncPromise = null;
			runNames = null;
			updateUI();
			runPending();
			return result;
		}).catch(function(e) {
			syncing = false;
			syncPromise = null;
			runNames = null;
			updateUI();
			runPending();
			return { 'status': 'error', 'error': String(e) };
		});
		return syncPromise;
	}

	// "Show my sync code (for the website)": use the code iCloud already holds (another device made
	// it); only when there is none anywhere, make one. Replacing iCloud's code would move every
	// device to a new, empty account and lose the Sign in with Apple link.
	function revealCode() {
		codeShown = true;
		if (cred && cred['code']) {
			renderSync();
			return Promise.resolve();
		}
		setStatus('Syncing…');
		return (ready || Promise.resolve()).then(function() {
			return reconcileCode();
		}).then(function() {
			if (cred) {
				return null;
			}
			return transports['server']['createCode']().then(function() {
				return resetState('server');
			});
		}).then(function() {
			return syncNow('manual');
		}).then(function() {
			renderSync();
		}, function(e) {
			codeShown = false;
			prefs['lastError'] = String(e);
			renderSync();
			throw e;
		});
	}

	// Autosync
	// Set when the user declines a sync (deletion warning or import question): autosync
	// stays off until they press "Sync now" or reload, so they aren't asked again and again.
	var userPaused = false;

	function schedule(reason, delayMs) {
		if (userPaused || !policy['autosyncOn'](prefs, policyState())) { return; }
		if (policy['autoNames'](activeNames(), policyState()).length === 0) { return; }
		if (syncTimer) {
			clearTimeout(syncTimer);
		}
		syncTimer = setTimeout(function() {
			syncTimer = null;
			syncNow(reason);
		}, delayMs);
	}

	// Delete the synced copies (server space with its versions and linked sign-ins, and the
	// iCloud copy in the app) and turn sync off here. Data on this device is kept.
	function deleteSyncedData(icloud) {
		var where = icloud ? 'the copy in your iCloud and the copy on the bsTimer server' : 'the copy on the bsTimer server';
		if (!confirm('Delete your synced data?\n\nThis deletes ' + where + ', with all earlier versions and linked sign-ins. '
			+ 'The data on this device stays. This cannot be undone.')) {
			return;
		}
		var steps = Promise.resolve();
		if (transports['server'] && cred) {
			steps = steps.then(function() {
				return transports['server']['deleteSpace']();
			});
		}
		if (icloud) {
			steps = steps.then(function() {
				return transports['icloud']['deleteAll']();
			});
		}
		steps.then(function() {
			prefs['autosync'] = false;
			prefs['lastSync'] = 0;
			return savePrefs();
		}).then(function() {
			return resetState();
		}).then(function() {
			return resetState('server');
		}).then(function() {
			alert('Your synced data was deleted, and sync is off on this device.\n\n'
				+ 'Other devices still have their own data. Turn sync off on them too, or they will upload it again.');
			renderSync();
		}).catch(function(e) {
			prefs['lastError'] = String(e);
			renderSync();
		});
	}

	// Attach
	function attach(exportDiv, typedIdRow) {
		if (siteConfig['customIdSync'] === false && typedIdRow) {
			typedIdRow.remove();
		}
		syncSection = $('<div class="bsSyncSection">');
		exportDiv.append(syncSection);
		renderSync();
	}

	// Init
	var appleResult = takeAppleResult();

	function init() {
		var prefsStored = false;
		// Without IndexedDB, keep going with the in-memory fallback.
		ready = openKV().catch(function() {
			kvAvailable = false;
		}).then(function() {
			return Promise.all([
				kvGet('prefs').then(function(p) {
					if (p && typeof p === 'object') {
						prefs = p;
						prefsStored = true;
					}
				}),
				kvGet('serverCred').then(function(c) {
					cred = (c && typeof c === 'object') ? c : null;
				})
			]);
		}).then(function() {
			return transports['icloud'] ? transports['icloud']['init']() : null;
		}).then(function() {
			// First run at this site in the app: bring back this person's app settings.
			if (prefsStored || !icloudOn()) {
				return false;
			}
			return savePrefs().then(restoreAppSettings);
		}).then(function(restored) {
			if (restored) {
				location.reload();
				return new Promise(function() {}); // stop here; the page is reloading
			}
			isReady = true;
			if (appleResult && appleResult['token'] && transports['server']) {
				finishAppleLogin(appleResult['token'], appleResult['code']);
			} else if (appleResult && appleResult['error'] && appleResult['error'] !== 'user_cancelled_authorize') {
				logohint.push('Sign in with Apple failed: ' + appleResult['error']);
			}
			$(function() {
				schedule('load', 2000);
				checkLink();
				// syncbadge.js can be missing when a cached index.php predates it, and an error here
				// would stop csTimer's other ready handlers.
				if (typeof syncBadge !== 'undefined') {
					try {
						badge = syncBadge['attach'](document, function() {
							updateBadge();
							logohint.push(syncBadge['state'](badgeInfo())['text']);
						});
						updateBadge();
						setInterval(updateBadge, 60000);
					} catch (e) {
						badge = null;
					}
				}
			});

			try {
				kernel.regListener('bssync', 'time', function() {
					schedule('change', 5000);
				});
			} catch (e) {
				// ignore
			}

			try {
				kernel.regListener('bssync', 'property', function() {
					schedule('change', 5000);
				}, /^sessionData$/);
			} catch (e) {
				// ignore
			}

			try {
				// a module name of its own: csTimer keeps one listener per module and signal
				kernel.regListener('bssyncapp', 'property', function(signal, value) {
					if (!(value && APP_SETTINGS_SKIP[value[0]])) {
						saveAppSettings();
					}
				});
			} catch (e) {
				// ignore
			}
			saveAppSettings();

			try {
				kernel.regListener('bssync', 'timerStatus', function(signal, value) {
					timerRunning = value !== -1;
					if (!timerRunning && pendingSync) {
						pendingSync = false;
						schedule('change', 1000);
					}
				});
			} catch (e) {
				// ignore
			}

			$(document).on('visibilitychange', function() {
				if (document.visibilityState === 'visible') {
					schedule('visible', 1000);
					checkLink();
				}
			});

			$(window).on('online', function() {
				schedule('online', 1000);
			});
		});
	}

	init();

	var api = {
		'busy': function() { return !!(syncing || syncTimer); },
		'attach': attach,
		'syncNow': syncNow,
		'setCredential': setCredential,
		'transports': transports,
		'running': function() { return !!syncing; },
		'revealCode': revealCode,
		'credential': function() { return cred; },
		'codeShown': function() { return codeShown; },
		// called by the iOS app when another device changed the server code in iCloud
		'cloudCodeChanged': function(code) {
			if (transports['icloud']) {
				transports['icloud']['noteCode'](code);
				schedule('change', 1000);
				checkLink();
			}
		}
	};
	window['bsSync'] = api;
	return api;
});
