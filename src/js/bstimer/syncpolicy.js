'use strict';

// Who syncs with the bsTimer server automatically: only accounts linked through the iOS app's
// Sign in with Apple (the server says so with 'linked'). Then all their devices and the website
// sync automatically; everyone else syncs with the server only on "Sync now", like csTimer.
// iCloud sync in the app is always automatic. Pure functions, used by sync.js.
// ES5 only; compiled by Closure ADVANCED, so every property is quoted.
//
// A state is {'inApp': bool, 'cred': {'code'?, 'session'?} or null,
// 'linked': true / false / null (not known yet), 'linkCheckedAt': ms (0 = never)}.
var syncPolicy = (function() {
	var LINK_CHECK_MS = 3600000;
	// How long an automatic sync waits for the link check before going on without the server.
	var LINK_CHECK_TIMEOUT_MS = 5000;

	function hasCred(s) {
		var c = s['cred'];
		return !!(c && (c['code'] || c['session']));
	}

	function serverAuto(s) {
		return hasCred(s) && s['linked'] === true;
	}

	// The backends of an automatic sync: the server only for linked accounts.
	function autoNames(names, s) {
		var auto = serverAuto(s);
		var out = [];
		var i;
		for (i = 0; i < names.length; i++) {
			if (names[i] !== 'server' || auto) {
				out.push(names[i]);
			}
		}
		return out;
	}

	// "Sync now": every available backend.
	function manualNames(names, s) {
		return names.slice();
	}

	// Ask the server whether the account is linked: devices with a credential that don't know it
	// is linked ask at most once an hour (when the page opens or comes back).
	function needsLinkCheck(s, now) {
		if (!hasCred(s) || s['linked'] === true) {
			return false;
		}
		var at = s['linkCheckedAt'] || 0;
		return !at || at > now || now - at >= LINK_CHECK_MS;
	}

	function showAutosyncOption(s) {
		return !!s['inApp'];
	}

	// The website has no "Sync automatically" option: what it syncs automatically is decided by
	// autoNames alone. In the app the user can turn automatic syncing off.
	function autosyncOn(prefs, s) {
		return s['inApp'] ? prefs['autosync'] !== false : true;
	}

	return {
		'LINK_CHECK_MS': LINK_CHECK_MS,
		'LINK_CHECK_TIMEOUT_MS': LINK_CHECK_TIMEOUT_MS,
		'serverAuto': serverAuto,
		'autoNames': autoNames,
		'manualNames': manualNames,
		'needsLinkCheck': needsLinkCheck,
		'showAutosyncOption': showAutosyncOption,
		'autosyncOn': autosyncOn
	};
})();
