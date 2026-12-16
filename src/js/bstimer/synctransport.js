'use strict';

// Browser-side client for the bsTimer sync server (src/sync.php).
// ES5 only; compiled by Closure ADVANCED, so every property is quoted.
var syncServer = (function() {

	function create(deps) {
		var sliceSize = deps['sliceSize'] || 1000;
		var maxBatchSlices = deps['maxBatchSlices'] || 100;
		var maxBatchBytes = deps['maxBatchBytes'] || 4000000;

		// Attach the current credential to a params object.
		function auth(params) {
			var cred = deps['credential']();
			if (cred && cred['session']) {
				params['session'] = cred['session'];
			} else if (cred && cred['code']) {
				params['code'] = cred['code'];
			}
			return params;
		}

		// Every request says which sync protocol, page build and app build sends it (none for
		// older callers, as deployed pages send none).
		function post(params) {
			var client = deps['client'] ? deps['client']() : null;
			if (client) {
				params['proto'] = String(client['proto']);
				params['page'] = String(client['page'] || '');
				params['app'] = String(client['app'] || '');
			}
			return deps['post'](params);
		}

		// Post and reject on a non-zero retcode.
		function call(params) {
			return post(auth(params)).then(function(reply) {
				if (reply['retcode'] === 0) {
					return reply;
				}
				if (reply['retcode'] === 426) {
					throw new Error('This page is out of date: reload to update');
				}
				var reason = reply['reason'] ? ' ' + reply['reason'] : '';
				throw new Error('server ' + reply['retcode'] + reason);
			});
		}

		// The cache is only a copy of what the server has: a write that fails (a full disk)
		// never fails a sync.
		function cacheSet(h, d) {
			return Promise.resolve().then(function() {
				return deps['cacheSet'](h, d);
			}).then(function() {}, function() {});
		}

		// Split a snapshot into compressed slices plus a manifest.
		function buildSlices(snapshot) {
			var sessions = snapshot['sessions'] || {};
			var uids = [];
			var uid;
			for (uid in sessions) {
				if (Object.prototype.hasOwnProperty.call(sessions, uid)) {
					uids.push(uid);
				}
			}
			uids.sort();
			var manifest = { 'sessions': {}, 'properties': snapshot['properties'] || {} };
			var slices = {};
			var i, j, k, solves, n, start, chunk, data, hash;
			for (i = 0; i < uids.length; i++) {
				uid = uids[i];
				solves = sessions[uid]['solves'] || [];
				n = solves.length;
				var hashes = [];
				for (start = 0; start < n; start += sliceSize) {
					chunk = solves.slice(start, start + sliceSize);
					data = deps['compress'](JSON.stringify(chunk));
					hash = deps['sha256'](data);
					slices[hash] = data;
					hashes.push(hash);
				}
				manifest['sessions'][uid] = { 'meta': sessions[uid]['meta'], 'slices': hashes };
			}
			return { 'manifest': manifest, 'slices': slices };
		}

		// Unique values of an array, preserving first-seen order.
		function unique(arr) {
			var seen = {};
			var out = [];
			var i, v;
			for (i = 0; i < arr.length; i++) {
				v = arr[i];
				if (!Object.prototype.hasOwnProperty.call(seen, v)) {
					seen[v] = true;
					out.push(v);
				}
			}
			return out;
		}

		// Split an array into chunks of at most size.
		function chunk(arr, size) {
			var out = [];
			var i;
			for (i = 0; i < arr.length; i += size) {
				out.push(arr.slice(i, i + size));
			}
			return out;
		}

		// Split hashes into batches of at most maxBatchSlices.
		function hashBatches(hashes) {
			return chunk(hashes, maxBatchSlices);
		}

		// Split slice entries into batches limited by count and total bytes.
		function sliceBatches(entries) {
			var out = [];
			var cur = [];
			var total = 0;
			var i, e, len;
			for (i = 0; i < entries.length; i++) {
				e = entries[i];
				len = e['data'].length;
				if (cur.length > 0 && (cur.length >= maxBatchSlices || total + len > maxBatchBytes)) {
					out.push(cur);
					cur = [];
					total = 0;
				}
				cur.push(e);
				total += len;
			}
			if (cur.length > 0) {
				out.push(cur);
			}
			return out;
		}

		// Upload a batch of slice entries as one upload_slices call.
		function uploadBatch(batch) {
			var obj = {};
			var i;
			for (i = 0; i < batch.length; i++) {
				obj[batch[i]['hash']] = batch[i]['data'];
			}
			return call({ 'action': 'upload_slices', 'slices': JSON.stringify(obj) });
		}

		function available() {
			var cred = deps['credential']();
			return !!(cred && (cred['code'] || cred['session']));
		}

		// Tell the page whether this account syncs with the server automatically (linked
		// through the app's Sign in with Apple).
		function noteLinked(reply) {
			if (reply && typeof reply['linked'] === 'boolean' && deps['noteLinked']) {
				deps['noteLinked'](reply['linked']);
			}
		}

		// The same account: same code and same session (both may be absent).
		function sameCredential(a, b) {
			a = a || {};
			b = b || {};
			return (a['code'] || null) === (b['code'] || null) && (a['session'] || null) === (b['session'] || null);
		}

		// Ask the server whether the account is linked: one small request, none without a credential.
		function checkLinked() {
			if (!available()) {
				return Promise.resolve(null);
			}
			var asked = deps['credential']();
			return call({ 'action': 'linked' }).then(function(reply) {
				if (sameCredential(asked, deps['credential']())) {
					noteLinked(reply);
				}
				return reply['linked'] === true;
			});
		}

		// The credential of the last successful get, used to detect a sync code change before a put.
		var lastRead = null;

		// Tracks which slices the account's copy uses after a successful sync, so the page can
		// clean the cache once the sync has finished and saved its merge base.
		var armed = null;
		var gen = 0;

		function get() {
			var asked = deps['credential']();
			return call({ 'action': 'head' }).then(function(reply) {
				if (!sameCredential(asked, deps['credential']())) {
					throw new Error('sync code changed');
				}
				noteLinked(reply);
				if (reply['version'] === 0) {
					lastRead = asked;
					armed = { 'keep': [], 'cred': asked, 'gen': ++gen };
					return null;
				}
				var manifest = JSON.parse(reply['manifest']);
				var sessions = manifest['sessions'] || {};
				var uids = [];
				var uid;
				for (uid in sessions) {
					if (Object.prototype.hasOwnProperty.call(sessions, uid)) {
						uids.push(uid);
					}
				}
				uids.sort();
				var all = [];
				var i, j, h;
				for (i = 0; i < uids.length; i++) {
					for (j = 0; j < sessions[uids[i]]['slices'].length; j++) {
						all.push(sessions[uids[i]]['slices'][j]);
					}
				}
				var hashes = unique(all);
				var data = {};
				// read cached slices first; only the rest are downloaded
				var chain = Promise.all(hashes.map(function(hh) {
					return Promise.resolve(deps['cacheGet'](hh)).then(function(d) {
						if (typeof d === 'string') {
							data[hh] = d;
						}
					});
				}));
				var need = [];
				var batches = [];
				chain = chain.then(function() {
					for (i = 0; i < hashes.length; i++) {
						if (!Object.prototype.hasOwnProperty.call(data, hashes[i])) {
							need.push(hashes[i]);
						}
					}
					batches = hashBatches(need);
				});
				chain = chain.then(function() {
					var inner = Promise.resolve();
					for (var bi = 0; bi < batches.length; bi++) {
						(function(batch) {
						inner = inner.then(function() {
							if (batch.length === 0) {
								return;
							}
							if (!sameCredential(asked, deps['credential']())) {
								throw new Error('sync code changed');
							}
							return call({ 'action': 'get_slices', 'hashes': batch.join(',') }).then(function(r) {
								if (!sameCredential(asked, deps['credential']())) {
									throw new Error('sync code changed');
								}
								var got = r['slices'] || {};
								var k, d;
								for (k = 0; k < batch.length; k++) {
									h = batch[k];
									if (!Object.prototype.hasOwnProperty.call(got, h)) {
										throw new Error('slice ' + h + ' is corrupt');
									}
									d = got[h];
									if (deps['sha256'](d) !== h) {
										throw new Error('slice ' + h + ' is corrupt');
									}
									data[h] = d;
									cacheSet(h, d);
								}
							});
						});
						})(batches[bi]);
					}
					return inner;
				});
				return chain.then(function() {
					var snapshot = { 'sessions': {}, 'properties': manifest['properties'] || {} };
					var u, meta, sh, arr, m;
					for (i = 0; i < uids.length; i++) {
						u = uids[i];
						meta = sessions[u]['meta'];
						sh = sessions[u]['slices'];
						arr = [];
						for (j = 0; j < sh.length; j++) {
							arr = arr.concat(JSON.parse(deps['decompress'](data[sh[j]])));
						}
						snapshot['sessions'][u] = { 'meta': meta, 'solves': arr };
					}
					var result = { 'data': snapshot, 'tag': String(reply['version']) };
					lastRead = asked;
					armed = { 'keep': hashes, 'cred': asked, 'gen': ++gen };
					return result;
				});
			});
		}

		function put(snapshot, tag) {
			var asked = deps['credential']();
			if (lastRead && !sameCredential(lastRead, asked)) {
				return Promise.reject(new Error('sync code changed'));
			}
			var built = buildSlices(snapshot);
			var manifest = built['manifest'];
			var slices = built['slices'];
			var hashes = unique(Object.keys(slices));
			var chain = Promise.resolve();
			var i;
			for (i = 0; i < hashes.length; i++) {
				(function(h) {
					chain = chain.then(function() {
						return cacheSet(h, slices[h]);
					});
				})(hashes[i]);
			}
			var batches = hashBatches(hashes);
			for (i = 0; i < batches.length; i++) {
				(function(batch) {
					chain = chain.then(function() {
						if (batch.length === 0) {
							return;
						}
						if (!sameCredential(asked, deps['credential']())) {
							throw new Error('sync code changed');
						}
						return call({ 'action': 'missing', 'hashes': batch.join(',') }).then(function(r) {
							if (!sameCredential(asked, deps['credential']())) {
								throw new Error('sync code changed');
							}
							var missing = r['missing'] || [];
							var entries = [];
							var k;
							for (k = 0; k < missing.length; k++) {
								entries.push({ 'hash': missing[k], 'data': slices[missing[k]] });
							}
							var sb = sliceBatches(entries);
							var up = Promise.resolve();
							var m;
							for (m = 0; m < sb.length; m++) {
								(function(b) {
									up = up.then(function() {
										if (!sameCredential(asked, deps['credential']())) {
											throw new Error('sync code changed');
										}
										return uploadBatch(b).then(function() {
											if (!sameCredential(asked, deps['credential']())) {
												throw new Error('sync code changed');
											}
										});
									});
								})(sb[m]);
							}
							return up;
						});
					});
				})(batches[i]);
			}
			return chain.then(function() {
				if (!sameCredential(asked, deps['credential']())) {
					throw new Error('sync code changed');
				}
				var params = {
					'action': 'put',
					'expected': String(tag ? Number(tag) : 0),
					'manifest': JSON.stringify(manifest),
					'slices': '{}'
				};
				return post(auth(params)).then(function(r) {
					if (!sameCredential(asked, deps['credential']())) {
						throw new Error('sync code changed');
					}
					if (r['retcode'] === 0) {
						var result = { 'ok': true, 'tag': String(r['version']) };
						armed = { 'keep': hashes, 'cred': asked, 'gen': ++gen };
						return result;
					}
					if (r['retcode'] === 409) {
						return { 'conflict': true };
					}
					if (r['retcode'] === 426) {
						throw new Error('This page is out of date: reload to update');
					}
					var reason = r['reason'] ? ' ' + r['reason'] : '';
					throw new Error('server ' + r['retcode'] + reason);
				});
			});
		}

		function versions() {
			return call({ 'action': 'versions' }).then(function(r) {
				return r['versions'];
			});
		}

		function restore(version, tag) {
			var params = {
				'action': 'restore',
				'version': String(version),
				'expected': String(tag ? Number(tag) : 0)
			};
			return post(auth(params)).then(function(r) {
				if (r['retcode'] === 0) {
					return { 'ok': true, 'tag': String(r['version']) };
				}
				if (r['retcode'] === 409) {
					return { 'conflict': true };
				}
				if (r['retcode'] === 426) {
					throw new Error('This page is out of date: reload to update');
				}
				var reason = r['reason'] ? ' ' + r['reason'] : '';
				throw new Error('server ' + r['retcode'] + reason);
			});
		}

		function createCode() {
			lastRead = null;
			return post({ 'action': 'create' }).then(function(r) {
				if (r['retcode'] !== 0) {
					var reason = r['reason'] ? ' ' + r['reason'] : '';
					throw new Error('server ' + r['retcode'] + reason);
				}
				var code = r['code'];
				return deps['setCredential']({ 'code': code }).then(function() {
					return code;
				});
			});
		}

		// Sign in with a WCA (cstimer_token) or Google (access token) account; keeps the code.
		// noCode: sign in to the account's own space instead of linking it to the current code.
		// authCode: Sign in with Apple's authorization code, so the server can revoke the sign-in later.
		function login(action, token, noCode, authCode) {
			var cred = noCode ? null : deps['credential']();
			var params = { 'action': action, 'token': token };
			if (cred && cred['code']) {
				params['code'] = cred['code'];
			}
			if (authCode) {
				params['auth_code'] = authCode;
			}
			return post(params).then(function(r) {
				if (r['retcode'] !== 0) {
					var reason = r['reason'] ? ' ' + r['reason'] : '';
					throw new Error('server ' + r['retcode'] + reason);
				}
				var next = { 'session': r['session'] };
				if (cred && cred['code']) {
					next['code'] = cred['code'];
				}
				return deps['setCredential'](next).then(function() {
					lastRead = null;
					// after the credential: a new credential forgets what was known about the old one
					noteLinked(r);
					return { 'created': r['created'] };
				});
			});
		}

		function logout() {
			var cred = deps['credential']();
			var p;
			if (cred && cred['session']) {
				p = post({ 'action': 'logout', 'session': cred['session'] }).then(function() {}, function() {});
			} else {
				p = Promise.resolve();
			}
			return p.then(function() {
				lastRead = null;
				return deps['setCredential'](null);
			});
		}

		// Called by the page once a sync has finished and saved its merge base: removes cached
		// slices the account's copy no longer uses. Once per successful sync; never for another
		// account; an older cleanup stops when a newer sync has run (stillValid). Never rejects.
		function cleanCache() {
			var job = armed;
			armed = null;
			if (!job || !deps['cachePrune']) { return Promise.resolve(); }
			function stillValid() { return job['gen'] === gen && sameCredential(job['cred'], deps['credential']()); }
			if (!stillValid()) { return Promise.resolve(); }
			var keep = {};
			var i;
			for (i = 0; i < job['keep'].length; i++) { keep[job['keep'][i]] = true; }
			return Promise.resolve().then(function() {
				return deps['cachePrune'](keep, stillValid);
			}).then(function() {}, function() {});
		}

		return {
			'label': 'bsTimer server',
			'available': available,
			'get': get,
			'checkLinked': checkLinked,
			'put': put,
			'versions': versions,
			'restore': restore,
			'createCode': createCode,
			'loginWca': function(token) { return login('login_wca', token); },
			'loginGoogle': function(token, noCode) { return login('login_google', token, noCode); },
			'loginApple': function(token, noCode, authCode) { return login('login_apple', token, noCode, authCode); },
			// Delete everything the server keeps for this space, then forget the credential.
			'deleteSpace': function() {
				return post(auth({ 'action': 'delete_space' })).then(function(r) {
					if (r['retcode'] !== 0) {
						var reason = r['reason'] ? ' ' + r['reason'] : '';
						throw new Error('server ' + r['retcode'] + reason);
					}
					lastRead = null;
					return deps['setCredential'](null);
				});
			},
			// Give the signed-in space a sync code too, and keep it with the session.
			'addCode': function() {
				return post(auth({ 'action': 'add_code' })).then(function(r) {
					if (r['retcode'] !== 0) {
						throw new Error('server ' + r['retcode']);
					}
					var c = deps['credential']() || {};
					return deps['setCredential']({ 'session': c['session'], 'code': r['code'] }).then(function() {
						return r['code'];
					});
				});
			},
			'logout': logout,
			'cleanCache': cleanCache
		};
	}

	return { 'create': create };
})();
