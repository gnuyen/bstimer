# bsTimer

bsTimer is csTimer with a few changes that are useful when you host it yourself or run it in the bsTimer iOS app (https://github.com/gnuyen/bstimer-ios), which adds Web Bluetooth on iPhone. It tracks upstream closely; all credit for csTimer goes to cs0x7f and its contributors. Licence stays GPL-3.0.

## Changes from csTimer

- Site config: server URLs and sign-in client ids live in `src/js/bstimer/config.js` instead of being spread through the code. Defaults are csTimer's own, so an unconfigured copy behaves like upstream.
- Server settings: `src/siteconfig.php` loads WCA secrets and other server-side settings from one file outside git (see below); `oauthwca.php` reads them from there.
- Error reports: `src/bug.php` stores the JavaScript error reports csTimer sends, without the browser fingerprint or IP address, in a size-capped log outside the web root.
- Unconfigured online tools are hidden: an empty `compServer` hides Online Competition, an empty `battleSocket` hides Online battle.
- App update notice: when the bsTimer iOS app's user agent (`bsTimer/<revision>`) is older than `latestAppRevision`, the page shows a logo hint at most once a day (`src/js/bstimer/appupdate.js`).
- Offline support: `src/sw.js` is a working service worker. The page loads from the network when it can and from a cached copy when offline or slow (4 s). Scripts and styles follow the page: when it came from the network they are revalidated as well, so a deploy shows up on the next load with no mix of old and new files.
- `src/js/bstimer/app-auth.js`: hands Google sign-in back to the bsTimer iOS app. It only acts when the sign-in's `state` ends in `.cstimer-ios`, a marker only the app adds.
- Sign-in state check (`export.js`): the WCA and Google sign-in links carry a random `state`, kept per tab in sessionStorage, and a sign-in result that comes back without it is ignored. This stops another site from signing you in to its own account (login CSRF).
- Help and privacy pages: each site writes its own (they describe that site and its operator). The Sync section links them from the `supportUrl` and `privacyUrl` settings.
- Rate limits: `src/ratelimit.php` limits requests per client for sync and `userdata2.php`, keyed by a salted hash of the IP address.
- `src/userdata2.php`: the export/import-to-server backend, with prepared statements, validated ids, content-checked write-once slices, size limits and no cross-origin access. Settings come from the server settings file.
- Sync between devices: the Export dialog has a "Sync" section (`src/js/bstimer/sync*.js`, `src/sync.php`). It keeps sessions and solves in step across the devices that share a sync code.
- `src/js/bstimer/keepawake.js`: re-requests the screen wake lock when a timer starts. It works in an installed web app, where the page's own wake lock is not enough.
- `src/js/bstimer/syncicloud.js`: syncs to the user's iCloud when the page runs inside the bsTimer iOS app.
- `src/js/bstimer/syncbadge.js`: the small sync status dot on the logo (green synced, blue syncing, red failed, amber paused, hollow off or not yet synced). Tapping it shows the details.
- `src/applelogin.php`: receives Sign in with Apple's reply and passes it to the page in the URL fragment.

## Sync

### On the web

Nothing syncs until the user opens Export and chooses "Show my sync code" (creates a code and uploads everything), "Use a code from another device", "Sign in with WCA", "Sign in with Google" or "Sign in with Apple" (after signing in to that account in the Export dialog). After that the website syncs with the server when the user presses "Sync now", like csTimer's own export; there is no automatic sync on the website, unless the account is linked through the iOS app (see below). Only sessions and solves sync by default; "Also sync settings" adds settings, but display and input settings always stay per device.

Typed-ID saves ("upload to server" with an ID you choose, via `userdata2.php`) are separate from sync: what you upload is what you download, and every save is kept as history.

### Merging

Sync merges rather than overwrites. Each session gets a permanent id stored in csTimer's session data; solves are matched by time stamp, time and scramble. Untouched default sessions (empty, numbered, no options) are not uploaded.

If the device's data was replaced by an import of a csTimer file, sync asks whether to combine, replace the synced copy, or pause. If a sync would delete solves (more than 10, or 5%) or sessions, it asks first; declining pauses automatic sync until "Sync now". A sync requested while another runs ("Sync now", for instance) runs right after it. Before applying anything, the device keeps a local backup (the last 5, under "Local backups…").

### In the iOS app

In bsTimer mode the app syncs to the user's iCloud automatically, with no sign-in, and does not use the sync server on its own. "Show my sync code (for the website)" uses the code kept in iCloud key-value storage if another Apple device or an earlier install made one, otherwise creates one and stores it there; it then uploads, so the website can join with that code. After that the app syncs with the server on "Sync now" (iCloud stays automatic). The page talks to the app through `webkit.messageHandlers.bsCloud` (see `syncicloud.js`). In csTimer.net mode (chosen in the iOS Settings app) none of this runs.

"Sign in with Apple (to use the website)" links the Apple ID to the app's synced data, so signing in with Apple on the website reaches it without a code. If that Apple ID already has synced data from the website, the app offers to combine them. A linked account syncs with the server automatically, on all its devices and on the website: the server says so (`linked` in its replies), and a device that has a code but doesn't know yet asks at most once an hour with a small `linked` request (when the page opens or comes back). Signing in with Apple on the website alone does not link; that stays manual.

Which backends sync automatically is decided in `src/js/bstimer/syncpolicy.js`.

### Server history

The server keeps the newest 20 synced versions plus one per day for 120 days (`sync_keep_recent` and `sync_keep_days`); "Earlier versions…" restores one. Sign-in sessions end after 180 days without use (`sync_session_days`).

### Deleting synced data

"Delete synced data…" in the Sync section deletes the server copy with all its versions, codes, sessions and linked sign-ins; in the iOS app it also deletes the iCloud copy and code. With the Sign in with Apple key configured, the server first revokes each linked Apple sign-in (Apple requires this when an app lets users delete their account). Sync is then turned off on that device; its local data stays.

### Setting up Sign in with Apple

1. On developer.apple.com, the app's App ID needs Sign in with Apple.
2. Create a Services ID for the website, enable Sign in with Apple, and configure it with the app's App ID as primary, your domain, and the return URL `https://<your domain>/applelogin.php`.
3. Set `appleServicesId` in `config.local.js` and `apple_services_id` / `apple_bundle_id` in the server settings.
4. For revoking sign-ins on deletion: create a Sign in with Apple key, put the .p8 outside the web root (mode 600), and set `apple_team_id`, `apple_key_id` and `apple_key_file`. On sign-in the server then exchanges Apple's authorization code for a refresh token, which it keeps only to revoke.

## Hosting your own copy

Serve the `src/` folder with PHP (index.php picks the language).

### Site settings

Don't edit `src/js/bstimer/config.js`. Create `src/js/bstimer/config.local.js` (git ignores it) and set only what differs; index.php loads it before config.js. For example:

```js
var SITE_CONFIG = {
	'dataServer': 'https://timer.example.org/',
	'wcaClientId': '<your WCA application id>',
	'googleClientId': '<your id>.apps.googleusercontent.com'
};
```

| Setting | Used for | Default |
|---|---|---|
| dataServer | Base URL (with trailing slash) of `userdata2.php` (Export → upload/download to server). That script isn't part of csTimer's source; leave the default or host your own. | `https://cstimer.net/` |
| customIdSync | Show "Export to server" with an id the user types. That id is the only key (no password), so anyone who guesses it can read or overwrite the backup. false leaves only the WCA-account server export. | `true` |
| syncServer | The sync endpoint, e.g. `sync.php`. Empty turns server sync off. | empty |
| syncDebug | Testing only: a fake cloud stored in the browser. | `false` |
| compServer | Base URL of `comp.php` for online competitions. Empty hides the Online Competition tool. | `https://cstimer.net/` |
| battleSocket | WebSocket for the battle tool. Empty hides the Online battle tool. | `wss://cstimer.net/ws20230409` |
| wcaClientId | WCA sign-in. Register an application at worldcubeassociation.org and add your page URL as a redirect URI. Put the application id and secret in the server settings file (below). | csTimer's |
| googleClientId | Google Drive backup sign-in. Create an OAuth client in Google Cloud and list your redirect URI. | csTimer's |
| wcaRedirectUri, googleRedirectUri | Redirect URI sent when signing in, if it must differ from the page's own URL (for example without a trailing slash). | the page URL without its query |
| latestAppRevision | Newest bsTimer iOS app revision; older apps get an update hint. 0 turns the check off. | `0` |
| appleServicesId | your Sign in with Apple Services ID; empty (default) hides Sign in with Apple. | empty |
| appleRedirectUri | the return URL registered for the Services ID; empty means `applelogin.php` next to the page. | empty |
| supportUrl, privacyUrl | Your site's help and privacy pages, linked under the Sync section; empty hides each link. A public site that syncs should have a privacy page saying what it stores, and (csTimer being GPL-3.0) say where its modified source is published. | empty |

### Server settings

Server-side PHP reads its settings through `src/siteconfig.php` from the first of these files that exists:
1. the path in the `BSTIMER_CONFIG` environment variable,
2. `bstimer-config.php` one level above the web root (recommended: the web server can't serve it),
3. `config.local.php` in the web root (git ignores it).
The file returns an array with only the settings you change:
```php
<?php
return [
	'wca_application_id' => '<your WCA application id>',
	'wca_application_secret' => '<your WCA application secret>',
	'wca_token_salt' => '<a long random string>',
	'wca_referrer_pattern' => '/^(https:\/\/timer\.example\.org\/)(\?.*)?$/i',
	'userdata_dsn' => 'mysql:host=localhost;dbname=cstimer;charset=utf8mb4',
	'userdata_db_user' => '<db user>',
	'userdata_db_password' => '<db password>',
	'userdata_table' => 'my_cstimer_saves',
	'userdata_allow_custom_ids' => true,
	'userdata_max_item_bytes' => 1048576,
	'userdata_max_items' => 200,
];
```

| Setting | Used for |
|---|---|
| wca_application_id / wca_application_secret | your WCA application |
| wca_token_salt | salt for the anonymous `cstimer_token` given to signed-in users; keep it secret and don't change it once in use |
| wca_referrer_pattern | regex the page URL must match; its first capture group is the redirect URI sent to WCA |
| bug_log | where bug.php writes; default `bstimer-logs/bug.log` one level above the web root |
| bug_log_max_bytes | log size before it rotates to `.1`; default 1 MiB |
| userdata_dsn, userdata_db_user, userdata_db_password | Database for `userdata2.php` (PDO DSN, e.g. `mysql:host=localhost;dbname=cstimer;charset=utf8mb4`). Empty DSN disables it. |
| userdata_table | Table with columns `username` (primary key), `save_data`, `value_hash`, `upload_time`. |
| userdata_allow_custom_ids | false refuses typed ids: main backup rows must be WCA tokens. Pair it with `customIdSync: false`. |
| userdata_max_item_bytes, userdata_max_items | Largest stored value, and most ids in one request. |
| sync_dsn, sync_db_user, sync_db_password | Database for sync; empty means the userdata database settings. |
| sync_table_prefix | Prefix for the sync tables; default `bstimer_sync_`. Tables are created on first use. |
| sync_keep_recent | Newest synced versions always kept; default 20. |
| sync_keep_days | Additionally keep the newest version of each UTC day within this many days; default 120. |
| sync_max_space_bytes | Most bytes of solve data one sync space may hold; default 64 MiB. When full, old versions and abandoned uploads are cleared first. |
| sync_session_days | Sign-in sessions end after this many days without use; default 180, 0 never. |
| sync_rate_limits | Requests per client as `bucket => [count, seconds]`: `create` (new codes and deletion), `login`, `write` (uploads). Default 20, 60 and 1200 an hour. A count of 0 turns a limit off. |
| userdata_rate_limits | The same for `userdata2.php`: `write` (uploads) and `read`. Default 120 and 600 an hour. |
| google_client_id | Your Google OAuth client id (the same as googleClientId); turns on "Sign in with Google" for sync. sync.php asks Google to confirm that each token was issued to this client. Empty (the default) turns it off. |
| apple_services_id, apple_bundle_id | identity tokens issued to the website (Services ID) or the iOS app (bundle id) are accepted; both empty turns Sign in with Apple off. sync.php checks the token's signature against Apple's published keys; no Apple key file is needed for signing in. |
| apple_team_id, apple_key_id, apple_key_file | Your Sign in with Apple key, used only to revoke sign-ins when data is deleted; keep the .p8 outside the web root with mode 600. |
| apple_redirect_uri | The website's Sign in with Apple return URL, if it isn't `applelogin.php` next to `sync.php`. |

Only hashes of codes, session tokens and account ids are stored. Rate limits count clients by a hash of the IP address salted with `wca_token_salt`, kept for at most a day.

### Deploying

Upload `src/` to your web server, including your `src/js/bstimer/config.local.js`. Keep secrets out of the PHP files: put them in the server settings file, then the PHP files can be uploaded like everything else.

### Security notes

- Use WCA sign-in for server backups and set `customIdSync: false` with `userdata_allow_custom_ids => false`: typed ids work like passwords anyone can guess.
- `wca_token_salt` must be a long random secret: `oauthwca.php` refuses to sign anyone in while it is the all-zero placeholder. Changing it changes every WCA user's storage id.
- Keep the server settings file outside the web root, and don't leave logs or old copies of PHP scripts in it: anything PHP-executable or readable there is public.

## Keeping up with csTimer

Branches: `master` mirrors upstream; `bstimer` holds the changes and is the default branch. To update:

```sh
git remote add upstream https://github.com/cs0x7f/cstimer.git   # once
git fetch upstream
git switch master && git merge --ff-only upstream/master && git push origin master
git switch bstimer && git merge master
```

Conflicts are usually limited to the few files listed under "Changes from csTimer". Keep site-specific values out of the repository: they belong in `config.local.js`.

### Before deploying a merge

If an App Store app shows your site (as the bsTimer iOS app does), what a merge brings in has to pass App Store review too. `test/js/externalhosts.test.js` fails when a merge adds an outside host or a new network call, and lists them. Before adding them to the test and deploying, check what the merge adds against:

- Payments and donations (guideline 3.1.1): no links or buttons to outside payment, tips or purchases. The bsTimer app hides csTimer's donate button; anything new needs hiding the same way in its `bluetooth-shim.js`.
- Ads, analytics and trackers (5.1.2): none, unless the app's App Privacy answers declare them.
- Seeing other people's content: chat, rooms, leaderboards or shared solves (1.2). Apple requires filtering, reporting and blocking. Leave such tools hidden, the way an empty `compServer` and `battleSocket` hide Online Competition and Online battle.
- Sign-in: a new third-party sign-in also needs Sign in with Apple (4.8).
- Data sent elsewhere: a new service the page sends data to must go into the site's privacy page and the app's App Privacy answers.
- A large new feature changes what the app is; it should go through App Store review first, in a new app build (2.5.2).

## Notes on csTimer's own deployment

- `dist/` is csTimer's built site for cstimer.net. Its `timer.php` includes `baidutongji.php`, which loads Baidu Analytics with cstimer.net's site id. `src/index.php` does not. If you host `dist/`, remove that include.
- csTimer sends JavaScript error reports to `bug.php` on the same site, including a browser fingerprint; bsTimer's `bug.php` stores them without the fingerprint.
- The defaults in config.js point to cstimer.net's servers and sign-in apps. The sign-in apps only accept cstimer.net's redirect URIs, so WCA and Google sign-in need your own ids on another domain.

## Tests

Unit tests: `node --test test/js/` (including the service worker, `sw.test.js`, and the merge check of outside hosts and network calls, `externalhosts.test.js`). PHP tests: `php test/php/<name>.test.php`.

Browser tests live in `test/browser/` and run with safaridriver:
- `sync_e2e.py` — the debug transport.
- `sync_server_e2e.py` — two web devices against the real `sync.php`.
- `app_sync_e2e.py` — two app devices with a fake iCloud bridge from `test/browser/app_router.php`, plus a web device.
- `account_e2e.py` — the sign-in state check, and deleting synced data on the web and in the app (same router).

Warning: the browser tests erase the site data of the origin they run on, so only point them at a local test server.
