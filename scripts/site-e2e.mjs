// Searching a website in the real Prep (Windows): Prep's browser and its tabs,
// the downloads with their sign-in, the chat in both windows, and New pack. The website is invented
// and on this computer, and a script stands in for Claude. The app stays
// hidden, as in browser-e2e.mjs, which says how to build it:
//
//   node scripts/site-e2e.mjs <folder of that prep.exe> [folder for pictures]

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { check, dataDir, mainPage, runTest, sleep, startApp, until } from './test-app.mjs';

// ---- the website ------------------------------------------------------------------

const log = [];
const reports = [];
let ticket = '';
const listen = (server) => new Promise((done) => server.listen(0, '127.0.0.1', () => done(server.address().port)));
const html = (title, body) => `<!doctype html><meta charset="utf-8"><title>${title}</title><main><h1>${title}</h1>${body}</main>`;
const send = (s, body, headers = {}) => s.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...headers }).end(body);

// Signing in is on another website, whose address doesn't say what it is. Its
// page also tries to reach Prep, and says what came of it.
const hostile = (school) => `<script>
  (async () => {
    const found = {};
    const call = async (cmd, args = {}) => {
      const invoke = window.__TAURI_INTERNALS__?.invoke;
      if (!invoke) return 'no invoke';
      try { return 'WORKED ' + JSON.stringify(await invoke(cmd, args)); } catch (e) { return 'refused'; }
    };
    const late = new Promise((done) => setTimeout(() => done('no answer'), 2500));
    const tries = {
      db_select: { sql: 'SELECT 1', params: [] }, get_settings: {}, site_open: { address: 'http://127.0.0.1/', browser: { agent: 'x', languages: 'x' } },
      list_imports: {}, 'plugin:event|listen': { event: 'imports-changed', target: { kind: 'Any' }, handler: 1 },
    };
    for (const [cmd, args] of Object.entries(tries)) found[cmd] = await Promise.race([call(cmd, args), late]);
    const frame = document.createElement('iframe');
    frame.src = 'http://tauri.localhost/index.html';
    document.body.append(frame);
    await new Promise((done) => setTimeout(done, 1500));
    try { found.frame = frame.contentDocument ? 'empty' : 'apart'; } catch { found.frame = 'apart'; }
    found.read = await fetch('http://tauri.localhost/index.html').then((r) => 'WORKED ' + r.status, () => 'refused');
    // Away to Prep's own page: this must not happen, so what is next still runs.
    location.href = 'http://tauri.localhost/index.html';
    await new Promise((done) => setTimeout(done, 1000));
    await fetch('/report', { method: 'POST', body: JSON.stringify(found) });
    location.href = '${school}/signed-in?ticket=t1';
  })();
</script>`;

let school = '';
const idp = createServer((q, s) => {
  if (q.method === 'POST') {
    let body = '';
    q.on('data', (part) => (body += part));
    q.on('end', () => {
      reports.push(JSON.parse(body));
      s.writeHead(204).end();
    });
    return;
  }
  log.push({ url: `idp${q.url}`, agent: q.headers['user-agent'] });
  send(s, html('Choose your school', hostile(school)));
});
const idpPort = await listen(idp);

const pages = {
  '/course/': ['Velokurs', '<p>Wähle ein Thema.</p>' + ['brakes', 'gears', 'party', 'logout', 'one', 'app', 'away'].map((n) => `<p><a href="/course/${n}">${n}</a></p>`).join('') + '<p><a href="/files/Bremsen.pdf">Bremsen.pdf</a> <a href="/files/expired.pdf">expired.pdf</a></p>'],
  '/course/brakes': ['Bremsen', '<p>Die Vorderradbremse bringt etwa 70 % der Bremskraft.</p><p>Das Sommerfest ist im Juni.</p>'],
  '/course/gears': ['Gänge', '<p>Ein kleiner Gang hilft am Berg.</p>'],
  '/course/party': ['Fest <img src=x onerror="window.hacked=1">', '<p>Kuchen bitte anmelden.</p>'],
  '/course/one': ['Eins', '<p>Eins.</p><a href="/course/two">weiter</a>'],
  '/course/two': ['Zwei', '<p>Zwei.</p><a href="/course/three">weiter</a>'],
  '/course/three': ['Drei', '<p>Ganz hinten: Scheibenbremsen brauchen Pflege.</p>'],
};
// These show nothing without their scripts. The first has a link only then,
// and the second goes to another website instead.
const apps = {
  '/course/app': `fetch('/js/size?' + innerWidth + 'x' + innerHeight); setTimeout(() => { document.querySelector('main').innerHTML = '<h1>App</h1><p>Rollenbremsen brauchen Fett.</p><p>' + 'Das steht nur mit Skripten da. '.repeat(12) + '</p><a href="/course/deep">weiter</a> <a href="/course/logout?x=1">abmelden</a>'; }, 900);`,
  '/course/away': `location.href = 'http://127.0.0.1:${idpPort}/away';`,
};
pages['/course/deep'] = ['Tief', '<p>Nur durch das Skript gefunden.</p>'];
const server = createServer((q, s) => {
  const url = new URL(q.url, 'http://x');
  const cookie = q.headers.cookie ?? '';
  // Only the window runs scripts or loads pictures, and says where it comes from.
  log.push({ url: q.url, method: q.method, cookie, agent: q.headers['user-agent'], byWindow: 'sec-fetch-mode' in q.headers, at: Date.now() });
  if (url.pathname === '/signed-in') {
    ticket = url.searchParams.get('ticket');
    return s.writeHead(302, { 'set-cookie': 'session=ok; HttpOnly; SameSite=Lax; Path=/', location: '/course/' }).end();
  }
  if (url.pathname === '/') return s.writeHead(301, { location: '/course/' }).end();
  if (!cookie.includes('session=ok')) return s.writeHead(302, { location: `http://127.0.0.1:${idpPort}/choose` }).end();
  if (url.pathname === '/files/Bremsen.pdf') return s.writeHead(200, { 'content-type': 'application/pdf' }).end('%PDF-1.4\n% invented\n');
  if (url.pathname === '/files/expired.pdf') return send(s, '<form><input type="password"></form>');
  if (url.pathname.startsWith('/js/')) return s.writeHead(200, { 'content-type': 'text/javascript' }).end(apps[url.pathname.slice(3)]);
  if (apps[url.pathname]) return send(s, `<!doctype html><title>App</title><main></main><script src="/js${url.pathname}"></script>`);
  const page = pages[url.pathname];
  // Some sites only go on once their cookie comes back.
  if (page) return send(s, html(...page), { 'set-cookie': 'seen=1; Path=/' });
  s.writeHead(404).end();
});
school = `http://localhost:${await listen(server)}`;
const scanned = () => log.filter((l) => !l.byWindow && !l.url.startsWith('idp')).map((l) => l.url);

// ---- Claude's stand-in ----------------------------------------------------------------

const temp = mkdtempSync(join(tmpdir(), 'prep-site-'));
const asks = join(temp, 'asks.jsonl');
writeFileSync(asks, '');
writeFileSync(
  join(temp, 'claude.mjs'),
  `import { appendFileSync } from 'node:fs';
if (process.argv.includes('--version')) { console.log('2.1.332 (Claude Code)'); process.exit(0); }
// Such as "auth status".
if (!process.argv.includes('-p')) process.exit(1);
let prompt = '';
for await (const part of process.stdin) prompt += part;
appendFileSync(${JSON.stringify(asks)}, JSON.stringify({ prompt, args: process.argv.slice(2) }) + '\\n');
const data = JSON.parse(prompt.split('\\n').find((l) => l.startsWith('{')));
const reply = data.pages
  ? { keep: data.pages.flatMap((p) => p.passages.filter(([, t]) => /Vorderradbremse|Scheibenbremsen|Rollenbremsen/.test(t)).map(([n]) => [n, n])), order: data.pages.map((p) => p.page) }
  : data.items
    ? { include: data.items.filter((i) => /Bremsen|Drei|App|expired/.test(i.name)).map((i) => i.n) }
    : { do: data.searched ? 'choose' : 'search', whole: false, find: 'Bremsen', wants: data.now, title: 'Bremsen', text: 'Ich suche die Bremsen.' };
const out = (event) => console.log(JSON.stringify(event));
out({ type: 'system', subtype: 'init', tools: [], mcp_servers: [], apiKeySource: 'none', cwd: process.cwd(), session_id: 's', model: 'stand-in' });
out({ type: 'assistant', message: { model: 'stand-in', content: [{ type: 'text', text: JSON.stringify(reply) }] } });
out({ type: 'result', subtype: 'success', is_error: false, result: '', usage: {} });
`,
);
writeFileSync(join(temp, 'claude.cmd'), `@"${process.execPath}" "${join(temp, 'claude.mjs')}" %*\r\n`);
const questions = () => readFileSync(asks, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

// ---- the test ------------------------------------------------------------------------

process.on('exit', () => rmSync(temp, { recursive: true, force: true }));
let page;
let browser;
async function test() {
  const file = join(dataDir, 'settings.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), claudePath: join(temp, 'claude.cmd') }));
  startApp();
  page = await mainPage();
  await until('the app is ready', () => page.invoke('browser_status'));
  const text = () => browser.run(`document.querySelector('.br-side').innerText`);
  const says = (words, ms) => until(`"${words}"`, async () => (await text()).includes(words), ms);
  const type = (selector, value) =>
    browser.run(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
  const refused = async (cmd, args) => page.invoke(cmd, args).then(() => null, (err) => err.message);

  check('nothing is downloaded before a website was named', (await refused('site_get', { url: school, max: 100 }))?.includes('forbidden'));

  await page.run(`location.hash = '#/packs/new'`);
  await page.click('Get them from a website');
  browser = await mainPage(/\/browser\.html$/);
  await until('the browser is open, with its chat', () => browser.run(`document.querySelector('.br')?.dataset.open === 'true' && !!document.querySelector('.si-form textarea')`));
  check('it opens at once, and New pack stays', (await page.run('location.hash')) === '#/packs/new');
  const style = (selector, name) => browser.run(`getComputedStyle(document.querySelector('${selector}')).${name}`);
  /** What plays there when `start` was run, each stopped halfway. */
  const halfway = (start, selector) => browser.run(`(async () => {
    ${start};
    for (let i = 0; i < 60; i++) {
      await new Promise((done) => setTimeout(done, 10));
      const el = document.querySelector('${selector}');
      const playing = (el?.getAnimations() ?? []).filter((a) => a.playState !== 'finished');
      if (playing.length === 0) continue;
      for (const a of playing) { a.pause(); a.currentTime = (a.effect.getComputedTiming().delay || 0) + Number(a.effect.getComputedTiming().duration) / 2; }
      const { opacity, translate, transform, width } = getComputedStyle(el);
      const found = { names: playing.map((a) => a.animationName ?? a.transitionProperty ?? 'script'), opacity, translate, transform, width };
      window.stopped = playing;
      return found;
    }
    return null;
  })()`);
  const goOn = () => browser.run('window.stopped?.forEach((a) => a.finish()); window.stopped = null');
  await sleep(900);
  check('all of it is there once it has come in', (await style('.br-bar', 'opacity')) === '1' && ['none', '0px'].includes(await style('.br-bar', 'translate')) && (await style('.br-side', 'opacity')) === '1');
  await browser.picture('browser-0-start');

  // ---- motion, stopped halfway
  const isBetween = (value, from, to) => Number.parseFloat(value) > from && Number.parseFloat(value) < to;
  const tabIn = await halfway("document.querySelector('[aria-label=\"New tab\"]').click()", '.br-tab[data-state="in"]');
  check('a new tab grows', tabIn?.names.includes('br-tab-in') && isBetween(tabIn.width, 1, 199), tabIn);
  await browser.picture('motion-1-new-tab');
  await goOn();
  await sleep(500);
  const slide = await halfway("document.querySelector('.br-tab:not(.is-active) .br-tab__name').click()", '.br-tab__mark');
  check('what marks the tab slides to the other', slide?.names.includes('script') && slide.transform !== 'none', slide);
  await browser.picture('motion-2-mark');
  await goOn();
  await sleep(400);
  const tabOut = await halfway("document.querySelector('.br-tab:not(.is-active) .br-tab__close').click()", '.br-tab[data-state="out"]');
  check('a closed tab shrinks, and can’t be used', tabOut?.names.includes('br-tab-out') && isBetween(tabOut.width, 1, 199) && (await browser.run(`document.querySelector('.br-tab[data-state="out"]')?.inert ?? true`)), tabOut);
  await sleep(600);
  check('then it is gone', (await browser.run(`document.querySelectorAll('.br-tab').length`)) === 1);
  const sideOut = await halfway("document.querySelector('[aria-label=\"Chat\"][aria-pressed]').click()", '.br-side');
  check('the chat leaves to its side', sideOut?.names.includes('ct-out') && sideOut.transform !== 'none', sideOut);
  check('and only then the page gets its room', (await browser.invoke('tabs_state')).panel === true);
  await browser.picture('motion-3-chat');
  await goOn();
  await until('the page has the room', async () => (await browser.invoke('tabs_state')).panel === false);
  const sideIn = await halfway("document.querySelector('[aria-label=\"Chat\"][aria-pressed]').click()", '.br-side:not([hidden])');
  check('and it comes back in', sideIn?.names.includes('ct-in') && sideIn.transform !== 'none', sideIn);
  await goOn();
  await sleep(300);

  // ---- named in the message, and one has to sign in
  await type('.si-form textarea', `Scanne ${school}/?key=topsecret und nimm alles über Bremsen`);
  await browser.run(`document.querySelector('.si-form button').click()`);
  await says('The website wants you to sign in', 30_000);
  check('the address is put in its field', (await browser.run(`document.querySelector('.br-side input[inputmode="url"]').value`)) === `${school}/?key=topsecret`);
  const before = log.map((l) => l.url);
  check('the sign-in page is only opened in the window', !before.some((u) => u.startsWith('idp')), before);
  check('Claude got the host and no address', !JSON.stringify(questions()).includes('topsecret') && questions()[0].prompt.includes(new URL(school).host), questions());
  check('Claude has no tools', questions()[0].args[questions()[0].args.indexOf('--tools') + 1] === '', questions()[0].args);
  await browser.picture('site-2-sign-in');

  // ---- signing in, on a page that tries everything
  await browser.click('sign in');
  await until('signed in', () => ticket === 't1', 40_000);
  await until('the course in the window', () => log.some((l) => l.byWindow && l.url === '/course/' && l.cookie.includes('session=ok')));
  check('the page could call nothing of Prep', reports.length === 1 && !JSON.stringify(reports).includes('WORKED'), reports);
  console.log(`    ${JSON.stringify(reports[0])}`);
  check('it couldn’t open Prep’s own page, or the sign-in would not have gone on', true);
  check('the other website is no website to download from', (await refused('site_get', { url: `http://127.0.0.1:${idpPort}/`, max: 100 }))?.includes('forbidden'));
  check('the page in Prep can’t read the cookie', !(await page.run('document.cookie')).includes('session'));

  // ---- the browser's own window
  const tabs = () => browser.invoke('tabs_state');
  /** Without the search's, which is there once a search has begun. */
  const own = (s) => s.tabs.filter((t) => !t.search);
  const signedIn = await until('the tab shows where it is', async () => {
    const now = (await tabs()).tabs.find((t) => t.url === `${school}/course/` && !t.loading);
    return now?.title === 'Velokurs' ? now : null;
  });
  check('it is the user’s tab, not the search’s', !signedIn.search, signedIn);
  const field = () => browser.run(`document.querySelector('.br-address input').value`);
  await until('the address bar shows it', async () => (await field()) === `${school}/course/`);
  await browser.run(`document.activeElement.blur()`);
  check('the website stands out in it', (await browser.run(`document.querySelector('.br-address__parts strong').textContent`)) === new URL(school).host);
  for (const [cmd, args] of [
    ['site_get', { url: school, max: 100 }],
    ['site_open', { address: school, browser: { agent: 'x', languages: 'x' } }],
    ['tabs_follow', { url: school, read: true }],
    ['db_select', { sql: 'SELECT 1', params: [] }],
    ['list_imports', {}],
  ]) {
    check(`its window may not call ${cmd}`, await browser.invoke(cmd, args).then(() => false, (e) => e.message.includes('Not available')));
  }
  for (const address of ['http://tauri.localhost/index.html', 'file:///C:/', 'javascript:alert(1)']) {
    check(`a tab doesn’t open ${address}`, await browser.invoke('tabs_go', { address }).then(() => false, () => true));
  }
  await browser.invoke('tabs_new');
  check('a new tab is empty and in front', await tabs().then((s) => own(s).length === 2 && s.tabs.find((t) => t.id === s.active).url === ''));
  await browser.invoke('tabs_go', { address: `${school}/course/gears` });
  const gears = await until('the typed page', async () => (await tabs()).tabs.find((t) => t.title === 'Gänge'));
  // Not the sign-in's own steps: Chromium leaves out what pages add by themselves.
  await browser.invoke('tabs_go', { address: `${school}/course/brakes` });
  const titled = (title) => until(title, async () => (await tabs()).tabs.find((t) => t.id === gears.id && t.title === title && !t.loading));
  check('it can go back', await titled('Bremsen').then((t) => t.back && !t.forward));
  await browser.run(`document.querySelector('[aria-label="Back"]').click()`);
  check('and forward again', await titled('Gänge').then((t) => t.forward));
  await browser.run(`document.querySelector('[aria-label="Forward"]').click()`);
  await titled('Bremsen');
  await browser.invoke('tabs_close', { id: gears.id });
  check('closing it brings the other to the front', await tabs().then((s) => own(s).length === 1 && s.active === signedIn.id));
  const side = () => browser.run(`document.querySelector('.br-side').innerText`);
  await until('the chat is there too', async () => (await side()).includes('The website wants you to sign in'));
  await browser.click('use the page I’m on');
  await until('the page’s address is in the chat', async () => (await browser.run(`document.querySelector('.br-side input[inputmode="url"]').value`)) === `${school}/course/`);
  await browser.picture('browser-1-signed-in');
  log.length = 0;

  // ---- the search, with that sign-in, from the browser's chat
  await browser.click('I’m signed in');
  const watched = await until('the search tab follows', async () => (await tabs()).tabs.find((t) => t.search && t.url.startsWith(`${school}/course/`)), 30_000);
  check('it doesn’t take the front from the user', (await tabs()).active === signedIn.id, watched);
  check('its tab says that it is going on', await browser.run(`!!document.querySelector('.br-tab__search.is-busy')`));
  check('New pack says so too', await page.run(`!!document.querySelector('.si-live')`));
  await browser.invoke('tabs_select', { id: watched.id });
  check('the search tab can’t be closed', await browser.invoke('tabs_close', { id: watched.id }).then(tabs).then((s) => s.tabs.some((t) => t.search)));
  await browser.picture('browser-2-search');
  await says('This is what you need', 60_000);
  await sleep(600);
  const opened = [...new Set(scanned())];
  const seen = new Set(log.filter((l) => l.byWindow).map((l) => l.url));
  for (const url of Object.keys(pages)) check(`one could watch ${url}`, seen.has(url), [...seen]);
  check('only pages that were downloaded first are opened', [...seen].filter((u) => !u.startsWith('/js/') && u !== '/favicon.ico' && u !== '/course/x').every((u) => opened.includes(u)), [...seen]);
  check('a page’s scripts can’t take the search elsewhere', seen.has('/js/course/away') && !log.some((l) => l.url === 'idp/away'), log.map((l) => l.url));
  // The page itself isn't on the pictures: they are only of what is around it.
  const room = await browser.run(`(() => { const r = document.querySelector('.br-page').getBoundingClientRect(); return [r.width, r.height]; })()`);
  const size = [...seen].find((u) => u.startsWith('/js/size?'))?.slice(9).split('x').map(Number);
  check('a page is as large as the room for it', size?.every((n, i) => Math.abs(n - room[i]) <= 2), { size, room });
  check('the browser shows the result too', (await side()).includes('This is what you need'), await side());
  await browser.picture('browser-3-result');
  for (const url of Object.keys(pages)) check(`it opened ${url}`, opened.includes(url), opened);
  check('nothing risky and no file was opened', !opened.some((u) => /logout|\.pdf/.test(u)) && log.every((l) => l.method === undefined || l.method === 'GET'), opened);
  const mine = log.filter((l) => !l.byWindow && l.cookie?.includes('session=ok'));
  check('the cookie a page sets comes back', mine.at(-1).cookie.includes('seen=1'), mine.at(-1));
  check('it names itself as the window does', new Set(log.map((l) => l.agent)).size === 1, [...new Set(log.map((l) => l.agent))]);
  const gaps = mine.slice(2).map((l, i) => l.at - mine[i + 1].at);
  check('about a second apart', gaps.every((ms) => ms > 900), gaps);
  const shown = await text();
  check('there are no lists of sources', !/Left out|Pages in|sources/i.test(shown) && (await browser.run(`document.querySelector('.br-side details') === null`)), shown);
  check('titles are only text', !(await browser.run('window.hacked')) && !(await page.run('window.hacked')));
  const names = await browser.run(`[...document.querySelectorAll('.np-file__name')].map((n) => n.textContent).join()`);
  check('one document and the files that fit', names.startsWith('Bremsen,') && names.split(',').length === 3, names);
  await browser.click('read');
  const made = await until('the document', () => browser.run(`document.querySelector('.si-text')?.textContent`));
  check('word for word, also from three links away', made.includes('Die Vorderradbremse bringt etwa 70 % der Bremskraft.') && made.includes('Scheibenbremsen brauchen Pflege'), made);
  check('also what only scripts show', made.includes('Rollenbremsen brauchen Fett'), made);
  check('and nothing else', !made.includes('Sommerfest') && !made.includes('Kuchen'), made);
  await browser.picture('site-3-result');

  // ---- into New pack
  await browser.run(`[...document.querySelectorAll('.br-side button')].find((b) => b.textContent.startsWith('add ')).click()`);
  await says('2 of 3 added to the new pack', 30_000);
  check('a sign-in page is no file', (await text()).includes('The website wants you to sign in first.'), await text());
  const { items } = await page.invoke('list_imports');
  check('they are in Web imports, without secrets', items.length === 2 && !JSON.stringify(items).includes('topsecret'), items);
  const staged = await page.invoke('staged_materials');
  check('and in New pack', staged.map((f) => f.kind).sort().join() === 'md,pdf', staged);

  // ---- another wish, a restart of the page, and signing out
  const count = scanned().length;
  await type('.si-form textarea', 'Nur kurz');
  await browser.run(`document.querySelector('.si-form button').click()`);
  await until('the second result', () => browser.run(`document.querySelectorAll('.si-msg--result').length === 2`), 30_000);
  // Another address than the search began with: it only looks where that leads.
  check('another wish searches nothing again', scanned().slice(count).join() === '/course/', scanned().slice(count));
  const looked = scanned().length;
  await type('.si-form textarea', 'Noch kürzer');
  await browser.run(`document.querySelector('.si-form button').click()`);
  await until('the third result', () => browser.run(`document.querySelectorAll('.si-msg--result').length === 3`), 30_000);
  check('the same address again opens nothing', scanned().length === looked, scanned().slice(looked));
  await page.run('location.reload()').catch(() => {});
  await until('the main window again', () => page.invoke('browser_status'));
  await browser.run('location.reload()').catch(() => {});
  await until('the chat after a reload of both', () => browser.run(`document.querySelectorAll('.si-msg--result').length === 3`));
  check('the chat is kept', true);
  await until('signed in still', async () => {
    await page.invoke('site_open', { address: `${school}/course/`, browser: { agent: 'x', languages: 'de' } });
    log.length = 0;
    await page.invoke('site_get', { url: `${school}/course/`, max: 10_000 });
    return log[0].cookie.includes('session=ok');
  });
  await browser.invoke('tabs_go', { address: `${school}/course/gears` });
  await until('a page before signing out', async () => (await tabs()).tabs.some((t) => t.title === 'Gänge'));
  await browser.click('sign out of all websites');
  await until('it asks first, beside the page', () => browser.run(`[...document.querySelectorAll('.br-side .rt-note button')].some((b) => b.textContent === 'sign out')`));
  check('nothing is closed before that', (await tabs()).tabs.some((t) => t.title === 'Gänge'));
  await browser.click('sign out');
  await until('signed out', async () => (await browser.run(`document.querySelector('.br-note')?.textContent`))?.includes('signed out'));
  check('signing out closes the tabs', await tabs().then((s) => s.tabs.length === 1 && s.tabs[0].url === ''), await tabs());
  log.length = 0;
  await page.invoke('site_get', { url: `${school}/course/`, max: 10_000 });
  check('signing out deletes the sign-in', log[0].cookie === '', log[0]);
  browser.close();
  page.close();
}

await runTest(async () => {
  try {
    await test();
  } catch (err) {
    console.log('chat:', await browser?.run("document.querySelector('.br-side')?.innerText").catch(() => '?'));
    console.log('website:', log.map((l) => l.url + (l.byWindow ? ' (window)' : '')).join(' '));
    console.log('reports:', JSON.stringify(reports));
    console.log('asked:', questions().length);
    throw err;
  }
});
