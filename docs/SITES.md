# From a website

Prep searches a website by itself (the owner, 2026-12-01): the user names it, says what they
need and what not, and gets one short document and few files for a new pack. Nothing has to be
installed. Until 0.5.1 there also was a browser extension, which was never released (the owner
removed it on 2026-12-01). `old_extension.rs` takes out what it left on a computer.

## How it works

1. New pack → **From a website** opens Prep's browser at once; the main window stays on
   New pack, where what is found goes. The address is in its field, or in the message
   with `https://` or `www.`.
2. `settle()` opens that address once, to see where it leads on the same site
   ("school.example" → "www.school.example/home/").
3. Claude plans from the user's words and the host only. Then comes the search, the choice and the
   document (below).
4. When one has to sign in, the search waits. **Sign in** opens the website in a tab of Prep's
   browser. "I'm signed in", or closing the browser, goes on. During a search, the browser shows
   its pages (below).
5. **Add to the new pack** downloads the chosen files, checks the size and content of everything
   (`imports.rs`), and puts it into Web imports and New pack.

It is a chat with the result. **It has no lists of sources.** What was left out can be
asked for, and the result says how many pages could not be opened or read, and whether there were
more than one search goes through (500 pages, 5 links deep).

## From many pages to one document

In `condense.ts` and `worker/chat.ts`:

1. **plan**: what to do with the message. Only the user's words and the host go to Claude, so
   the search may start without another click. `wants` puts all messages together.
2. **Search** (`scan.ts`): everything found is kept
   (`place: found`), so that "also week 3" needs no new search.
3. **choose**, over all that was found: pages generously, files sparingly (the final version, one
   type, no repetition). In as many questions as it takes.
4. **Passages**: each chosen page is split into blocks. Code, formulas and tables stay whole.
   What is there again on another page is left out, but the first is always kept, and a short
   text only counts as repeated when it is on many pages ("Answer: yes").
5. **pick**, over all passages: Claude names ranges to keep and the order of the pages.
6. **Document**: the kept passages word for word, with the headings above them, and an
   introduction ("The types are:") stays with its list. Only links become their text, and headings
   go two levels down. It is split between pages above 160,000 characters.

Why numbers and not a summary: a summary can lose or make up something, costs more, and lets
a page write into the document. An answer that makes no sense is asked for once more; then all of
it ends, and nothing was changed ("Go on"). More than 12 `pick` questions are too many: what fits
best comes first, and the number of unread pages is said.

Addresses kept with files have no user info, fragments or parameters that look like secrets. A hash
of each searched address and its content says which pages changed since.

## Prep's browser

A window of its own (the owner, 2026-12-01) with tabs, back, forward, reload and an address bar,
and the chat beside the page. **From a website** opens it, and so do **Sign in** and
the start of a search (the owner, 2026-12-01: directly, with no screen before it). A search only does so while the user is in Prep. One can go to any
website in it, but only the one that was named is searched: typed, or put in the chat's field with
**use the page I'm on**.

- **How it is built.** The window is Prep's own (`browser.html`). Each page is a web view made
  with **wry**, as a child of that window. Tauri's own way to do this needs its `unstable` feature,
  which builds all of Prep's windows in another way, and commands that take a `WebviewWindow` fail
  in a window with several web views. This way, pages also have no way to call Prep at all.
- **Where pages are** is worked out in Rust (`lay_out`), so no page can cover the address bar.
  Nothing in `browser.html` can be drawn over a page: it would be behind it.
- **The search tab** shows each page of a search **after** it was checked and downloaded, for 4
  seconds at most. A page that shows nothing without its scripts (`needsBrowser`) is read there:
  up to 12 seconds, until its text stays the same. This is in `parse` (`site.ts`). With the browser closed, only those pages are
  opened, hidden. A search that can't show or read a page goes on without it.
- **The chat** is only in the browser's window. The main window does the work and has the
  database, from its start (`main.tsx`), and the chat gets its state and calls it with events
  (`remote.ts`). What it asks is asked beside the page: a dialog would be behind it.
- **Motion** (DESIGN.md): the window is shown once it is drawn (`tabs_ready`), and a page once it
  begins to be there, so neither flashes white. Pages are the system's own views and don't
  animate; what is around them does. The light that runs down a page of a search comes after it
  was read, so it is never part of what was read.
- Closing the window closes all tabs. The sign-ins stay.

## Where it is

- `src-tauri/src/tabs.rs`: the browser. `src/browser/`, `src/lib/site/tabs.ts` and `remote.ts`: its
  window. `src/components/SiteChat.tsx`: the chat. `OpenWebsite.tsx`: the link that opens it.
- `src-tauri/src/site.rs`: the profile, its cookies, and one download at a time.
  `imports_app.rs` (`site_*`): Claude's questions (`ask.rs`) and Web imports for it.
- `src/lib/site/core/`, `adapters/` and `worker/`: the search and the chat. They use nothing of
  Tauri: that comes in with `App` and `Deps`.
- `src/lib/site/`: `address.ts` (what the user named), `net.ts` (downloads, sign-in, Claude),
  `site.ts` (ties it together).
- What was found, the search and the chat are in the main window's IndexedDB. After a restart, a search waits for **Resume**.

## Signing in

The tabs have a profile of their own (`<local app data>/site` on Windows), apart from the app's
pages and from the user's browser. A hidden, empty window of site.rs keeps it in use until Prep
ends, because some sign-ins end with it, and is how cookies are read. It and the tabs must ask
for the same options, or they don't share the profile. "Sign out of all websites" closes the
tabs and deletes everything in the profile.

Many schools sign in on another website, whose address doesn't always say what it is. So
when **the start** leads to another website, also after steps on its own, that counts as signing
in. From then on, so does every redirect to that host, for when the sign-in expires. Other
redirects to other websites are not followed.

## Security

| What | How |
|---|---|
| A website calls Prep | The tabs are not Tauri's web views, so there is nothing to call. The profile's window may call no command (`site::is_site`), and the browser's window only those in `tabs::COMMANDS` |
| A website opens or frames Prep's pages | A tab opens nothing that ends in `.localhost`, and no address of the app; `frame-ancestors 'none'` |
| A page pretends to be another to get a password | The address bar shows the page that is there, never one that was only asked for, with its host (in Punycode) set apart, and "not secure" without https. No page can cover it. A page's title is only in its tab, as text. SmartScreen is on |
| Popups, downloads, dropped files | Popups become tabs (12 at most), only from the page in front and never from the search tab. Downloads are refused, and drops aren't materials. No camera, microphone, location or notifications |
| A page's scripts during a search | Only pages that passed the checks are opened. The search tab shows no page of another website. On Windows, requests for one, also in frames, are answered with 403 before they are sent (`refuse_elsewhere`): the navigation handler alone is too late for that. A page is only read if it is still at the address that was asked for. What it says is untrusted, as a downloaded page is: it is parsed without running anything, and its links are checked like all others |
| A page makes the search go elsewhere | Rust only gets addresses on the origin that was named, only with GET, and follows no redirect. The page checks each one (`core/fetch.ts`, `isRisky`) |
| Cookies leak | Only Rust reads them, and only for the address it gets. The page never gets `Set-Cookie`, and nothing is logged. A download can set cookies for its own host only |
| Text meant to steer Claude | A search is planned from the user's words and the host only: that question has no field for a page. About pages, Claude (no tools, empty folder) only answers with numbers of a list, which Prep checks, and Prep copies the passages itself. Addresses are taken out of the texts |

**This is an exception to "the UI never names a URL for Rust to use"**: the user types the
address. `site_open` takes any website, so code that ran in the main window could have one
requested with its sign-in. Against that there are the CSP and how text is shown, and
no question for each website, as the owner wants none.

**Left over:** whether a server's redirect from the search tab to another website is also stopped before
it is sent is not tested (WebView2 may not ask about redirects); the page isn't shown either way.
Scripts can still send other requests, such as for pictures, to any website. Opening a page in the search tab loads it a second time and runs its scripts with the
sign-in, as a visit would. They can send requests, also ones that change something, and go to
other pages of the same website. A harmless-looking GET can still change something. Claude can choose wrongly. The
text of pages that may fit goes to Claude. Before macOS 14 the tabs have no profile of its own:
the websites are kept apart by their addresses only, and signing out also deletes the search.

## Limits

- **Google** usually refuses to let anyone sign in inside an app. Some Microsoft accounts only
  allow managed browsers. Passkeys and password managers may not work. There, the
  user downloads the files in their own browser and adds them to New pack.
- Pages that need scripts can't be read if they take longer than 12 seconds, change their own
  address, or have almost no text. The result says how many. A hidden tab is slower.
- What is in a sign-in's popup can't talk to the page that opened it: they are separate tabs.
- Downloads come from Prep and not from the browser. A site that checks more than cookies, the
  browser's name and its languages may refuse them.

## Tested (2026-12-01, Windows)

- Unit tests in Rust and TypeScript, also against a small local server.
- `node scripts/site-e2e.mjs`: the real bundled app, hidden, with an invented website and a
  stand-in for Claude. Signing in on another host in a tab, an HttpOnly cookie, tabs, back and
  forward, the address bar, what the browser's window may not call, animations stopped halfway, every
  page followed, one read after its scripts and a page only linked there, the document word for
  word, a sign-in page instead of a file, New pack, another wish without a new search, a reload, and
  signing out. Its sign-in page tried five commands (there was nothing to call them with), a frame
  with Prep's page, reading it and going there: nothing worked. A page's size is the room for it.
- Found by it and fixed: the address bar stayed empty when it had the focus as a page came. A page
  in the search tab could send a request for a page of another website, though it wasn't shown.
- Found by it and fixed: when the start first led to another page of its own site and only then
  to the sign-in, the search ended with nothing.
- `real_claude_plans` and `real_claude_chooses` with the new words in `plan.md`.

**Not tested:** any real website or sign-in (Microsoft, Google, SWITCH edu-ID, Moodle), the browser as
the user sees it (pages can't be on the hidden app's pictures: where they are drawn, resizing,
other screen scaling, focus, hiding the chat, closing the window), popups, refused downloads, a whole search with the real Claude in Prep, a large
site, an expired sign-in in the middle (only in unit tests), macOS.
