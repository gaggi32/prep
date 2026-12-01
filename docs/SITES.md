# From a website

Prep searches a website by itself (the owner, 2026-12-01): the user names it, says what they
need and what not, and gets one short document and few files for a new pack. Nothing has to be
installed. The browser extension (EXTENSION.md) does the same in the browser, and **stays for
websites where signing in doesn't work in Prep's window**.

## How it works

1. New pack → **Get them from a website**. The address is in its field, or in the message
   with `https://` or `www.`.
2. `settle()` opens that address once, to see where it leads on the same site
   ("school.example" → "www.school.example/home/").
3. Claude plans from the user's words and the host only. Then comes the search, the choice and the
   document, as EXTENSION.md §5 says ("From many pages to one document").
4. When one has to sign in, the search waits. **Sign in** opens the website in a window. Closing
   it, or "I'm signed in", goes on.
5. **Add to the new pack** downloads the chosen files, checks everything as if it came from the
   extension, and puts it into Web imports and New pack.

The screen is a chat with the result. **It has no lists of sources.** What was left out can be
asked for, and the result says how many pages could not be opened or read, and whether there were
more than one search goes through (500 pages, 5 links deep).

## Where it is

- `src-tauri/src/site.rs`: the window, its cookies, and one download at a time.
  `browser_app.rs` (`site_*`): Claude's questions (`ask.rs`) and Web imports for it.
- `src/lib/site/core/`, `adapters/` and `worker/`: **exact copies of the extension's files**,
  only `core/protocol.ts` is Prep's own. They use nothing of a browser or of Tauri. Change them in
  both repos: `sync.test.ts` compares them when both are there.
- `src/lib/site/`: `address.ts` (what the user named), `net.ts` (downloads, sign-in, Claude),
  `site.ts` (ties it together). It goes on while another screen is shown. `src/screens/Site.tsx`.
- What was found, the search and the chat are in the main window's IndexedDB, as in the
  extension. After a restart, a search waits for **Resume**.

## Signing in

The window has a profile of its own (`<local app data>/site` on Windows), apart from the app's
pages and from the user's browser. It stays, hidden and on an empty page, until Prep ends, because some
sign-ins end with their window. "Sign out of all websites" deletes everything in the profile.

Many schools sign in on another website, whose address doesn't always say what it is. So
when **the start** leads to another website, also after steps on its own, that counts as signing
in. From then on, so does every redirect to that host, for when the sign-in expires. Other
redirects to other websites are not followed.

## Security

| What | How |
|---|---|
| A website calls Prep | The window may call no command at all (`site::is_site` in lib.rs), besides Tauri's own check of the address |
| A website opens or frames Prep's pages | The window opens nothing that ends in `.localhost`, and no address of the app; `frame-ancestors 'none'` |
| A page pretends to be another to get a password | The title is the real origin (in Punycode), never the page's own title. SmartScreen is on |
| Popups, downloads, dropped files | Popups go on in the same window, downloads are refused, and drops aren't materials |
| A page makes the search go elsewhere | Rust only gets addresses on the origin that was named, only with GET, and follows no redirect. The page checks each one (`core/fetch.ts`, `isRisky`) |
| Cookies leak | Only Rust reads them, and only for the address it gets. The page never gets `Set-Cookie`, and nothing is logged. A download can set cookies for its own host only |
| Text meant to steer Claude | As EXTENSION.md §3: Claude has no tools and answers with numbers about pages, and no page is in the question that starts a search |

**This is an exception to "the UI never names a URL for Rust to use"**: the user types the
address. `site_open` takes any website, so code that ran in the main window could have one
requested with its sign-in. Against that there are the CSP and how text is shown, and
no question for each website, as the owner wants none.

**Left over:** a harmless-looking GET can still change something. Claude can choose wrongly. The
text of pages that may fit goes to Claude. Before macOS 14 the window has no profile of its own:
the websites are kept apart by their addresses only, and signing out also deletes the search.

## Limits

- **Google** usually refuses to let anyone sign in inside an app. Some Microsoft accounts only
  allow managed browsers. Passkeys and password managers may not work. Use the extension there.
- Pages that only show their content with scripts can't be read. The result says how many.
- A sign-in that needs two windows at once doesn't work: popups open in the same one.
- Downloads come from Prep and not from the window. A site that checks more than cookies, the
  browser's name and its languages may refuse them.

## Tested (2026-12-01, Windows)

- Unit tests in Rust and TypeScript, also against a small local server.
- `node scripts/site-e2e.mjs`: the real app, hidden, with an invented website and a stand-in for
  Claude. Signing in on another host after a redirect, an HttpOnly cookie, all pages up to three
  links away, the document word for word, a sign-in page instead of a file, New pack, another
  wish without a new search, a reload, and signing out. Its sign-in page tried five commands, a
  frame with Prep's page, reading it and going there: nothing worked.
- Found by it and fixed: when the start first led to another page of its own site and only then
  to the sign-in, the search ended with nothing.
- `real_claude_plans` and `real_claude_chooses` with the new words in `plan.md`.

**Not tested:** any real website or sign-in (Microsoft, Google, SWITCH edu-ID, Moodle), the window as
the user sees it (its title, closing it), a whole search with the real Claude in Prep, a large
site, an expired sign-in in the middle (only in unit tests), macOS.
