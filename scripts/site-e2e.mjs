// Searching a website in the real Prep (Windows): the sign-in window, the
// downloads with its sign-in, the chat, and New pack. The website is invented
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
  '/course/': ['Velokurs', '<p>Wähle ein Thema.</p>' + ['brakes', 'gears', 'party', 'logout', 'one'].map((n) => `<p><a href="/course/${n}">${n}</a></p>`).join('') + '<p><a href="/files/Bremsen.pdf">Bremsen.pdf</a> <a href="/files/expired.pdf">expired.pdf</a></p>'],
  '/course/brakes': ['Bremsen', '<p>Die Vorderradbremse bringt etwa 70 % der Bremskraft.</p><p>Das Sommerfest ist im Juni.</p>'],
  '/course/gears': ['Gänge', '<p>Ein kleiner Gang hilft am Berg.</p>'],
  '/course/party': ['Fest <img src=x onerror="window.hacked=1">', '<p>Kuchen bitte anmelden.</p>'],
  '/course/one': ['Eins', '<p>Eins.</p><a href="/course/two">weiter</a>'],
  '/course/two': ['Zwei', '<p>Zwei.</p><a href="/course/three">weiter</a>'],
  '/course/three': ['Drei', '<p>Ganz hinten: Scheibenbremsen brauchen Pflege.</p>'],
};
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
  ? { keep: data.pages.flatMap((p) => p.passages.filter(([, t]) => /Vorderradbremse|Scheibenbremsen/.test(t)).map(([n]) => [n, n])), order: data.pages.map((p) => p.page) }
  : data.items
    ? { include: data.items.filter((i) => /Bremsen|Drei|expired/.test(i.name)).map((i) => i.n) }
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
async function test() {
  const file = join(dataDir, 'settings.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), claudePath: join(temp, 'claude.cmd') }));
  startApp();
  page = await mainPage();
  await until('the app is ready', () => page.invoke('browser_status'));
  const text = () => page.run(`document.querySelector('main').innerText`);
  const says = (words, ms) => until(`"${words}"`, async () => (await text()).includes(words), ms);
  const type = (selector, value) =>
    page.run(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
  const refused = async (cmd, args) => page.invoke(cmd, args).then(() => null, (err) => err.message);

  check('nothing is downloaded before a website was named', (await refused('site_get', { url: school, max: 100 }))?.includes('forbidden'));

  await page.run(`location.hash = '#/packs/new'`);
  await until('New pack', () => page.run(`!!document.querySelector('a[href="#/packs/site"]')`));
  await page.run(`document.querySelector('a[href="#/packs/site"]').click()`);
  await until('the screen', () => page.run(`!!document.querySelector('.si-form textarea')`));
  await sleep(900);
  await page.picture('site-1-start');

  // ---- named in the message, and one has to sign in
  await type('.si-form textarea', `Scanne ${school}/?key=topsecret und nimm alles über Bremsen`);
  await page.run(`document.querySelector('.si-form button').click()`);
  await says('The website wants you to sign in', 30_000);
  check('the address is put in its field', (await page.run(`document.querySelector('input[inputmode="url"]').value`)) === `${school}/?key=topsecret`);
  const before = log.map((l) => l.url);
  check('the sign-in page is only opened in the window', !before.some((u) => u.startsWith('idp')), before);
  check('Claude got the host and no address', !JSON.stringify(questions()).includes('topsecret') && questions()[0].prompt.includes(new URL(school).host), questions());
  check('Claude has no tools', questions()[0].args[questions()[0].args.indexOf('--tools') + 1] === '', questions()[0].args);
  await page.picture('site-2-sign-in');

  // ---- signing in, on a page that tries everything
  await page.click('sign in');
  await until('signed in', () => ticket === 't1', 40_000);
  await until('the course in the window', () => log.some((l) => l.byWindow && l.url === '/course/' && l.cookie.includes('session=ok')));
  check('the page could call nothing of Prep', reports.length === 1 && !JSON.stringify(reports).includes('WORKED'), reports);
  console.log(`    ${JSON.stringify(reports[0])}`);
  check('it couldn’t open Prep’s own page, or the sign-in would not have gone on', true);
  check('the other website is no website to download from', (await refused('site_get', { url: `http://127.0.0.1:${idpPort}/`, max: 100 }))?.includes('forbidden'));
  check('the page in Prep can’t read the cookie', !(await page.run('document.cookie')).includes('session'));

  // ---- the search, with that sign-in
  await page.click('I’m signed in');
  await says('This is what you need', 60_000);
  await sleep(600);
  const opened = [...new Set(scanned())];
  for (const url of Object.keys(pages)) check(`it opened ${url}`, opened.includes(url), opened);
  check('nothing risky and no file was opened', !opened.some((u) => /logout|\.pdf/.test(u)) && log.every((l) => l.method === undefined || l.method === 'GET'), opened);
  const mine = log.filter((l) => !l.byWindow && l.cookie?.includes('session=ok'));
  check('the cookie a page sets comes back', mine.at(-1).cookie.includes('seen=1'), mine.at(-1));
  check('it names itself as the window does', new Set(log.map((l) => l.agent)).size === 1, [...new Set(log.map((l) => l.agent))]);
  const gaps = mine.slice(2).map((l, i) => l.at - mine[i + 1].at);
  check('about a second apart', gaps.every((ms) => ms > 900), gaps);
  const shown = await text();
  check('there are no lists of sources', !/Left out|Pages in|sources/i.test(shown) && (await page.run(`document.querySelector('main details') === null`)), shown);
  check('titles are only text', !(await page.run('window.hacked')));
  const names = await page.run(`[...document.querySelectorAll('.np-file__name')].map((n) => n.textContent).join()`);
  check('one document and the files that fit', names.startsWith('Bremsen,') && names.split(',').length === 3, names);
  await page.click('read');
  const made = await until('the document', () => page.run(`document.querySelector('.si-text')?.textContent`));
  check('word for word, also from three links away', made.includes('Die Vorderradbremse bringt etwa 70 % der Bremskraft.') && made.includes('Scheibenbremsen brauchen Pflege'), made);
  check('and nothing else', !made.includes('Sommerfest') && !made.includes('Kuchen'), made);
  await page.picture('site-3-result');

  // ---- into New pack
  await page.run(`[...document.querySelectorAll('main button')].find((b) => b.textContent.startsWith('add ')).click()`);
  await says('2 of 3 added to the new pack', 30_000);
  check('a sign-in page is no file', (await text()).includes('The website wants you to sign in first.'), await text());
  const { items } = await page.invoke('list_imports');
  check('they are in Web imports, without secrets', items.length === 2 && !JSON.stringify(items).includes('topsecret'), items);
  const staged = await page.invoke('staged_materials');
  check('and in New pack', staged.map((f) => f.kind).sort().join() === 'md,pdf', staged);

  // ---- another wish, a restart of the page, and signing out
  const count = scanned().length;
  await type('.si-form textarea', 'Nur kurz');
  await page.run(`document.querySelector('.si-form button').click()`);
  await until('the second result', () => page.run(`document.querySelectorAll('.si-msg--result').length === 2`), 30_000);
  check('another wish opens nothing again', scanned().length === count, scanned().slice(count));
  await page.run('location.reload()').catch(() => {});
  await until('the chat after a reload', () => page.run(`document.querySelectorAll('.si-msg--result').length === 2`));
  check('the chat is kept', true);
  await page.run(`location.hash = '#/packs/site'`);
  await until('signed in still', async () => {
    await page.invoke('site_open', { address: `${school}/course/`, browser: { agent: 'x', languages: 'de' } });
    log.length = 0;
    await page.invoke('site_get', { url: `${school}/course/`, max: 10_000 });
    return log[0].cookie.includes('session=ok');
  });
  await page.invoke('site_forget');
  await sleep(1500);
  log.length = 0;
  await page.invoke('site_get', { url: `${school}/course/`, max: 10_000 });
  check('signing out deletes the sign-in', log[0].cookie === '', log[0]);
  page.close();
}

await runTest(async () => {
  try {
    await test();
  } catch (err) {
    console.log('screen:', await page?.run("document.querySelector('main')?.innerText").catch(() => '?'));
    console.log('website:', log.map((l) => l.url + (l.byWindow ? ' (window)' : '')).join(' '));
    console.log('reports:', JSON.stringify(reports));
    console.log('asked:', questions().length);
    throw err;
  }
});
