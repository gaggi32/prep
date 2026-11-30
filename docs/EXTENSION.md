# The browser extension

Design, threat model, protocol and checklist for the Prep browser extension (its repo:
`C:\dev\prep-extension`, planned as `gaggi32/prep-extension`) and for Prep's side of it
(this repo). **A new session starts at "Checklist" and goes on there.** Nothing here is
released. A browser, system or school platform counts as supported only after the owner
has confirmed it on the real thing ("Untested").

## 1. What talks to what

```
web page ──(content script, only after a click)──┐
site ──(fetch with the browser's own login)── extension ──native messaging── helper ──local IPC── Prep
```

| part | does | never does |
|---|---|---|
| extension | collects, shows, lets the user choose, sends | runs page HTML, reads cookies, picks a path, starts Claude |
| helper (`prep-bridge`) | checks the caller's origin, starts Prep, passes frames on | writes files, reads packs, opens a port, logs content |
| Prep (Rust) | approves, checks, stores in "Web imports" | trusts a name, type, size or hash it was sent |
| Prep (UI) | shows imports by id, adds chosen ones to New pack | gives Rust a path or URL |

**Why a helper and not Prep itself.** The browser starts one host per connection and ties
its life to the port. Prep is a tray app with a single instance: as the host it would start
a second Tauri app each time. The helper has no web view and no Tauri.

**Why browsers run a copy of the helper.** The bundle holds it as an `externalBin`. Setup
copies it to `<app data>/browser/host/<sha256 prefix>/` and the host manifest names that
copy. So a helper that is in use never locks a file the installer replaces (there are
reports of Tauri's NSIS installer leaving a running sidecar as it was, tauri#15134: open, no
maintainer answer), and a translocated or moved Prep.app doesn't break the manifest. At each
start a connected Prep compares hashes, adds a new copy beside the old one, writes the
manifest anew (tmp + rename) and deletes old copies that aren't in use. Beside the copy,
`bridge.json` (written only by Prep) has the program to start, the IPC name and the allowed
extension ids.

## 2. Documentation checked (2026-11-30)

- Native messaging (Chrome, Edge): 32-bit native-order length + UTF-8 JSON. Host to browser
  1 MB. Browser to host 64 MiB (Chrome); Edge's page says 4 GB. Stay far below both. The first
  argument is the caller's origin. `connectNative` keeps the host until the port is gone.
  Windows needs binary mode. `allowed_origins` has no wildcards. The path may be relative
  only on Windows.
- Windows keys (HKCU): `Software\Google\Chrome\NativeMessagingHosts\<name>` and
  `Software\Microsoft\Edge\NativeMessagingHosts\<name>`. Edge then looks at Chromium's and
  Chrome's keys and reads **only the first manifest it finds**, so one manifest lists every
  allowed id. macOS: `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/`
  and `…/Microsoft Edge/NativeMessagingHosts/`.
- Policies can block user-level hosts (`NativeMessagingUserLevelHosts`,
  `NativeMessagingBlocklist`): "managed browser" in the guide.
- Ids: the manifest's `key` fixes the id of an unpacked extension. Chrome's page says to
  upload a draft without publishing it and take the public key from the Package tab, so the
  direct install and the Chrome store can share an id. Microsoft's page says the store id can
  differ from the sideloaded one: plan for a separate Edge id. Whether a store upload must
  leave `key` out is **not stated** on the pages read; store packages leave it out, and the
  id is compared before anything is published.
- Fees: Edge says there is none. Chrome has a one-time fee; its page **names no amount**,
  so read it in the dashboard before paying.
- Service worker: ends after 30 s idle, or when a fetch's response takes over 30 s. A native
  port keeps it alive (Chrome 105+), and messages on ports do (114+). `sidePanel.open`
  needs 116. **Minimum: Chrome 116 and Edge 116** (by the docs, not run on 116).
- `activeTab` comes from clicking the action, a context menu item or a shortcut. Whether a
  click that opens the panel by `openPanelOnActionClick` counts is not documented. It didn't (§9).
- `permissions.request` needs a user gesture. Without `tabs`, tabs have no URL or title.
- `--load-extension` is gone from branded Chrome 137+, so automatic tests use Chrome for
  Testing or Chromium. They say nothing certain about branded Chrome or Edge.
- Tauri: `externalBin` files need a `-<target triple>` suffix. NSIS hooks are
  `NSIS_HOOK_PREINSTALL`, `_POSTINSTALL`, `_PREUNINSTALL`, `_POSTUNINSTALL`. The pages read
  don't say where the file is installed or whether macOS signs it: check the bundle.

## 3. Threat model

| who or what | could try | what stops it |
|---|---|---|
| A hostile page | run script in the extension, forge messages | page HTML is only parsed inertly, and shown as text; no `externally_connectable`; every message is checked for schema and sender, and content scripts may send only their own kinds |
| A hostile page | make a scan act (log out, enrol, delete) | GET only, no clicks or forms; risky links skipped; the user's scope; every redirect checked before it is followed. **Left over:** a harmless-looking GET can still change something, and the user is told so |
| A hostile page | send the scan elsewhere | exact origins the user approved; redirects not followed by the browser |
| A hostile file | escape its folder, pose as another type, fill the disk | Prep makes the names; content checked against the type; limits per file, transfer and store; a zip is unpacked only with the limits in §7 |
| Text meant to steer Claude | reach outside the pack | Claude's flags don't change: no network, no shell, file tools in the pack only |
| Another extension | talk to Prep | exact ids in the manifest, and again in the helper and in Prep |
| A program of the **same user** | pose as the extension | **Not stopped for certain**: it can start the helper with any arguments, or read Prep's files anyway. An extension id is public, not a secret. Approval in Prep shows that something new wants in, and the small set of messages limits what it can do: add items to a list, nothing else |
| Another user of the computer | connect to Prep, or pose as Prep | Windows: a pipe whose access list has only this user, first instance only, no remote clients. macOS: a socket in a 0700 folder, peer's user id checked. The helper also checks that Prep's end belongs to this user |
| A changed release | put another extension in the managed folder | signature checked with a built-in public key over the exact ZIP and its version; no downgrade; safe unpacking |
| Logs and diagnostics | leak | codes, versions and counts only: no URLs, names, paths or content |

The approval is a random pairing secret that the extension keeps in `chrome.storage.local`
and of which Prep keeps only a hash. It tells browser profiles apart and makes Disconnect
work. It protects against nothing that can read the user's files.

## 4. Protocol v1

JSON objects in native-messaging frames. The helper passes the same frames to Prep after
one of its own, `{"bridge":1,"origin":"chrome-extension://…/"}`. Unknown fields, types or
versions are refused. Ids are UUIDs.

Request `{"v":1,"id":<uuid>,"type":…,…}`. Answer `{"v":1,"id":<same>,"ok":true,…}` or
`{"v":1,"id":<same>,"ok":false,"code":…}`. Codes are fixed, and each side has its own
texts for them: no text from the other side is shown.

| type | fields | answer |
|---|---|---|
| `hello` | `start?` (the helper may start Prep), `ext` version, `protocols` `[min,max]`, `features`, `pairing?` | `app` version, `protocol`, `features`, `limits`, `types`, `paired`, `minExt` |
| `pair` | – | `pairing` once the user approves it in Prep, else `denied` |
| `begin` | `transfer`, `name`, `kind`, `size`, `sha256`, `source` `{title,url}`, `test?` | `offset` to go on from, or `done` with the import's id (same transfer again) |
| `chunk` | `transfer`, `offset`, `data` (base64) | `offset` |
| `commit` | `transfer` | `item`, `duplicate` |
| `cancel` | `transfer` | – |
| `show` | – | Prep shows Web imports |

- Only `hello` and `pair` work before pairing. Transfers belong to the pairing that began
  them.
- Limits: a frame 1 MB, a chunk 256 KiB (before base64), 4 open transfers, 60 s without a
  chunk before a transfer is idle (its partial file stays 24 h so it can go on), file size
  and types from `materials.rs`/`packs.rs`, 2 GB for all imports. `limits` carries them, so
  the extension has none of its own.
- Repeating is safe: `begin` with a known `transfer` goes on or says `done`; a `chunk`
  from before `offset` is ignored, one after it is `bad_offset`.
- Receiving: `<app data>/imports/partial/<uuid>`; then size, SHA-256 and content are
  checked, the file is flushed and renamed to `imports/files/<uuid>.<kind>`, then its row is
  added. At start, files without a row and rows without a file are cleaned up.
- Codes: `bad_message`, `too_large`, `unsupported_version`, `update_prep`,
  `update_extension`, `wrong_origin`, `not_paired`, `denied`, `busy`, `prep_unavailable`,
  `timeout`, `unsupported_type`, `type_mismatch`, `bad_offset`, `bad_hash`, `store_full`,
  `disk_full`, `cancelled`, `internal`.

**Versions.** Each side states a range of protocols and the highest shared one is used.
None shared: `update_prep` or `update_extension`, whichever is behind. New abilities are
`features`, never assumed. Release order: a Prep that speaks old and new first, then the
extension; a protocol is dropped only when no supported release needs it.

## 5. Extension

Manifest V3. Required: `activeTab`, `scripting`, `sidePanel`, `storage`,
`nativeMessaging`, `unlimitedStorage`, and `offscreen` once the scan needs it (collected files wait in IndexedDB).
Optional, each asked for when it is first used: `tabs` (open tabs), `downloads` (the
Downloads fallback), `webRequest` (reading where a redirect leads, see below), and
`https://*/*` and `http://*/*` one origin at a time. Never: cookies, history, debugger, or
required access to sites. M0 can still change this list.

- **Service worker**: owns jobs, the scan and transfers. After every step the state goes
  to IndexedDB. A job found "running" at start becomes "interrupted", with Resume.
- **Offscreen document**: `DOMParser` for fetched pages (inert: no scripts, no loading).
- **Side panel**: the only UI. It asks the worker and draws text, never HTML.
- **Redirects**: `fetch` with `redirect: "manual"` doesn't follow, but hides the target. A
  non-blocking `webRequest` listener, limited to this extension's own requests on approved
  origins, reads the `Location` header and nothing else. The scanner checks that URL like
  any other before requesting it. Shown to work (§9); without a target, the scanner stops at that link.
- **Adapters** (`src/adapters/`): `matches(page)`, `classify(link)`, `sections(page)`.
  Generic first, then Moodle. A platform is "supported" only after a real test.
- **Saved source links** lose user info, fragments and parameters that look like secrets
  (token, key, session, sid, auth, code, signature …).
- **History** for Check for changes: per item a hashed URL, ETag, Last-Modified, size and
  content hash. With none of the last four, it says "can't tell".

## 6. Setup, updates, removal

Ids: development uses its own key and the host `com.gaggi32.prep.dev`. The direct install
has the id `adfppfenohabmlggapmmipkjefbianma` (no store for now, decided 2026-11-30). A store's id is
added before its version is published. Prep has the exact list. No private key is ever in a repo.

- Registration is HKCU or the user's folder, only during setup or repair. An entry is
  written or removed only when its name is ours **and** it points into our data folder;
  otherwise Prep says so and leaves it.
- Uninstalling Prep on Windows: the NSIS hook removes only such entries. On macOS there is
  no uninstaller, so Remove comes first, and the guide says so.
- Direct install: `<app data>/browser/extension/` is the one fixed folder the browser loads.
  A release is downloaded to a staging folder, checked, and unpacked beside it. A journal
  records each step of the swap, so a start after a crash finishes or undoes it. The previous
  version is kept for restoring. M0 tests replacing the files in place and reloading.
- Signing: minisign (as the updater), with **a separate key**. The signed `release.json`
  names the version, the ZIP's SHA-256 and size, the protocols, the smallest Prep version and
  the permissions. The tag, `release.json` and the manifest must agree.

## 7. Folder and ZIP import (no extension needed)

Read in Rust, shown as a tree of ids, and only the chosen files are added. Links, devices,
"..", doubles and encrypted entries are refused; limits on files, depth, size per file and in
total, all counted as data comes out. Name checks are `share::check_name`.

## 8. Checklist

### M0 · Docs and spikes
- [x] Docs checked (§2), design, threat model and protocol written
- [x] Download of a signed-in file with the browser's login; redirects read before they are followed
- [x] Stable id from `key`; does opening the panel by a click give `activeTab`?
- [x] Native messaging to a real helper (Linux); wrong origin refused
- [x] The helper starts Prep when it is closed (a stand-in; the real Prep in M1)
- [x] The installed helper can be replaced while a copy of it runs
- [x] An unpacked extension is updated in place and reloaded

### M1 · Connection
- [x] `prep-bridge` (framing, origin, IPC, start) with tests
- [x] Prep: IPC server, pairing, transfers, migration 007, clean-up. Code: `browser.rs` (messages),
      `imports.rs` (files), `browser_setup.rs` (helper and browser entries), `browser_app.rs` (the app)
- [x] Web imports (list, source, size, delete, add to New pack with the 40 limit). Clicked in the
      test: select all and add. Not clicked: delete, more than 40
- [x] One page and one file, from the helper to New pack (§9)
- [x] The same from the real extension (§9)

### M2 · Collecting
- [x] Page, selection, picked part, linked files, images, pasted links
- [x] Open tabs with the files they link to, and scans that start from several tabs, one after
      another (`test:scan`; the browser's own permission question isn't in it)
- [x] Esc while the side panel has the keys, and its "Stop picking" button (`test:browser`)
- [ ] Screenshot: built, not tested yet. Permission questions can't be answered headless
- [x] Groups, search, filters, sorting, select all/none, preview, rename, duplicates, totals. Not
      clicked in the test: rename, group select, the filters and sorting lists
- [x] Combining pages, sending with Retry failed, Downloads fallback. Cancel: only its code in a unit test
- [x] Status "changed"

### M3 · Course scan
- [x] Scope, limits, risky links, redirects, back-off, sign-in and error pages, resume (§9). Pause and
      Stop: in unit tests, not clicked
- [x] Moodle adapter (invented pages only), history, Check for changes
- [x] Pages that need a tab are listed with a hint to use "This page". The other way, a controlled
      background tab, isn't built: there, the browser follows redirects before they can be checked
- [x] The whole site with its menus, media, and what the user looks for (`core/find.ts`: words
      only, it orders and filters, and never decides what may be opened)
- [ ] Not tested: the whole of a Moodle site, and a worker stopped between two scans
- [ ] Not clicked yet: scanning a part of a page, a changed path

### M4 · Setup and updates
- [x] The guide, detection, register, pairing, test transfer, repair, disconnect, remove. Tested:
      register, pairing, test transfer, disconnect and remove (their commands). The guide itself was only looked
      at (its first step): nobody has clicked through it
- [x] Signed direct-install updates, restore, diagnostics. Rust tests with throwaway keys; a
      release signed by the real minisign is accepted. Not tested: a download from GitHub
      (there is none yet), and "Reload to update" in the panel
- [x] The release key is in Prep (2026-11-30). Not yet checked against a real signed release
- [ ] Moving to the store: only a text so far. A store button comes with a real listing

### M5 · Folder and ZIP import, finishing
- [x] Folder and ZIP in New pack; overlay drops still work (`scripts/drop-e2e.mjs`, simulated drops).
      Links in folders aren't followed: that test only runs on macOS and Linux, and passes on Linux
- [x] Every error code has its own text. Names of all controls in the panel are checked
- [ ] A full keyboard and screen reader check, of the panel and Prep's new screens

### M6 · Release preparation
- [x] Docs of both repos, CI, release workflow, store texts and pictures. The workflows haven't run
- [x] Review by the author of the code, packages and installer looked through, histories searched.
      Found and fixed: the connection never closed, a request to show Web imports could be lost,
      ZIP names with "./" were refused. Not an independent review, and the installer wasn't run

## 9. Spike results

All in Chrome for Testing 158 on Windows, headless, with a throwaway profile
(`prep-extension/spike/run.mjs`). Not in branded Chrome or Edge, and not on macOS.

- **Signed-in download: works.** With access to the site, the worker's
  `fetch(credentials: "include")` sends HttpOnly cookies with SameSite Lax and Strict. The
  extension never reads them. Tested on `http://localhost`, not on a real site.
- **Redirects before following: works.** `redirect: "manual"` gives `opaqueredirect`, and
  `webRequest.onHeadersReceived` gave the target of both redirects (another origin, and
  `/logout`). The site's logs show neither was requested. If no target is seen, stop there.
- **Stable id: works.** The installed id is the one computed from `key`.
- **`activeTab`: not through `openPanelOnActionClick`.** The panel opened, but reading the
  page was refused. `action.onClicked` with `sidePanel.open({ windowId })` opened it **and**
  gave access. Use that. Clicks were simulated (`triggerAction`), not made by hand.
- **Update in place: works only with Developer mode on.** Files replaced, then
  `chrome.runtime.reload()`: 0.0.1 became 0.0.2, with the same id and stored data. With
  Developer mode off, the reload turned the extension off (`unsupportedDeveloperExtension`).
  So for a direct install it has to **stay on**; the guide says so, and Repair covers it.

The helper (`src-tauri/bridge/`, `cargo test` there, on Windows with a stand-in for Prep):

- It refuses other origins without starting Prep, and starts it only for a `hello` with
  `"start": true`. Prep stays when the helper ends, and doesn't hold its stdout open.
- The installed file can be replaced while a copy runs; the running copy itself is locked.
  **Not tested:** a real update by the NSIS installer.

Browser and helper together (`npm run test:native` in the extension's repo: Chromium 156 on
Linux, in a container without a network):

- The browser refuses an extension that isn't in the manifest ("forbidden"). When it is put
  there, the helper still refuses it. 350 KB came back as sent.
- **Why not on Windows, with a browser:** Chrome for Testing has no key of its own. The only two in its
  chrome.dll are `Software\Chromium` and `Software\Google\Chrome`, which real browsers use too
  (Edge falls back to both), and both have other programs' entries here. Tests don't write
  there, so finding the helper through the registry is the owner's test.

Helper and real Prep together (`scripts/browser-e2e.mjs`: bundled debug build on Windows with
its real CSP, hidden, with its own identifier, packs folder and registry key; a script in
place of the browser). 25 checks pass:

- Setup registers Chrome only. A closed Prep stays closed, unless `hello` may start it: 526 ms.
- The question in Prep (Enter says no), a 640 KB page in pieces, a PDF, the same file twice, a
  sign-in page sent as a PDF (refused), the test file (never listed), links without secrets.
- Prep killed, then started by the helper: still connected, and it shows Web imports.
- Both files get to New pack under their names. Disconnect and remove work, and nothing stays.
- Found by it: "2048.0 MB", and checkboxes of two sizes. Fixed, but not looked at since.
- **Not tested:** a release build, the window coming to the front, macOS.

The extension in Chrome for Testing 158 on Windows (headless, panel as a 360 px tab):

- `npm run test:browser`, without Prep: 30 checks, six runs in a row. Found by it and fixed: the list's
  order was random (fractions too small for a date's number), older answers could replace newer
  ones, a failed selection wasn't shown, and "saved" was said when a download only began.
- `npm run test:prep`: the real extension, helper and Prep, 13 checks. **Replaced:** only how
  the browser finds and starts the helper (registry keys shared with real browsers).
- `npm run test:scan`: 28 checks, twice in a row, with the site's log as proof: exactly the
  expected pages, no other site, no sign-in page, no form. It waits for Retry-After, and after the
  worker was stopped or the sign-in expired it goes on only after Resume. Changed and new
  pages are found. A change in a file that is only linked is not, and the panel says so.
- **Not tested:** a real side panel, real permission questions, screen readers, 116.

## 10. Untested

Real Chrome and Edge (also finding the helper through the registry, and permission
questions), version 116, every school platform, macOS, the installer (install, update,
uninstall), downloads of releases from GitHub, the workflows, full disks, very large files
through the extension (only 640 KB were sent), "Save to Downloads" with large files,
screenshots, open tabs, Cancel while sending, Pause and Stop of a scan by click, the guide
clicked through, "Reload to update", screen readers, store review.

## 11. Ideas, not now

Adapters for ILIAS and SharePoint; Firefox and Safari; reliable full-page capture.
