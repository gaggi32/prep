// The whole way from the helper to New pack, with the real Prep (Windows). A
// script stands in for the browser. The app stays hidden, and has its own
// identifier, data, packs folder and registry key, all removed at the end:
//
//   npx tauri build --debug --no-bundle --config '{"identifier":"com.gaggi32.prep.exttest"}'
//   node scripts/browser-e2e.mjs <folder of that prep.exe> [folder for pictures]

import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const IDENTIFIER = 'com.gaggi32.prep.exttest';
const ORIGIN = 'chrome-extension://dbchnhnoknlbhiabfkbbhcbdanmeemaa/';
const PORT = 9341;
const KEY = `Software\\com.gaggi32.prep.test-${randomUUID()}`;
const [bin, pictures] = process.argv.slice(2).map((p) => resolve(p));
const exe = join(bin, 'prep.exe');
const dirs = [process.env.APPDATA, process.env.LOCALAPPDATA].map((d) => join(d, IDENTIFIER));
const temp = mkdtempSync(join(tmpdir(), 'prep-e2e-'));
const env = {
  ...process.env,
  PREP_DEV_BROWSER_ENTRIES: KEY,
  PREP_DEV_HIDDEN: '1',
  WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}`,
};

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
function check(what, ok, found) {
  if (!ok) throw new Error(`${what}: ${JSON.stringify(found)}`);
  console.log(`ok  ${what}`);
}
async function until(what, test, ms = 20_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const found = await Promise.resolve().then(test).catch(() => null);
    if (found) return found;
    await sleep(150);
  }
  throw new Error(`timed out: ${what}`);
}

// ---- the app ------------------------------------------------------------------

/** Only the test app, found by where its program is. */
function pids() {
  const script = `Get-CimInstance Win32_Process -Filter "Name='prep.exe'" | Where-Object { $_.ExecutablePath -eq '${exe.replaceAll("'", "''")}' } | ForEach-Object { $_.ProcessId }`;
  const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8' });
  return out.split(/\s+/).filter(Boolean).map(Number);
}

async function stopApp() {
  for (const pid of pids()) {
    try {
      process.kill(pid);
    } catch {
      // It has just ended.
    }
  }
  await until('the app has ended', () => pids().length === 0);
}

/** Its main window, over the debugging port. */
async function mainPage() {
  const target = await until('the main window', async () => {
    const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
    return list.find((t) => t.type === 'page' && /\/(index\.html)?(#|$)/.test(new URL(t.url).pathname + new URL(t.url).hash));
  });
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((done, failed) => {
    socket.onopen = done;
    socket.onerror = failed;
  });
  const waiting = new Map();
  let last = 0;
  socket.onmessage = (e) => {
    const message = JSON.parse(e.data);
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  };
  const send = (method, params = {}) =>
    new Promise((done) => {
      waiting.set(++last, done);
      socket.send(JSON.stringify({ id: last, method, params }));
    });
  const run = async (expression) => {
    const { result } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails.exception ?? result.exceptionDetails));
    return result.result.value;
  };
  return {
    run,
    close: () => socket.close(),
    invoke: (cmd, args = {}) => run(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args)})`),
    click: (text) =>
      until(`the button "${text}"`, () =>
        run(`(() => { const b = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(text)} && !b.disabled); b?.click(); return !!b; })()`),
      ),
    async picture(name) {
      if (!pictures) return;
      mkdirSync(pictures, { recursive: true });
      // A hidden window may draw nothing: then there is no picture.
      const shot = await Promise.race([send('Page.captureScreenshot', { format: 'png' }), sleep(5000)]);
      if (shot?.result?.data) writeFileSync(join(pictures, `${name}.png`), Buffer.from(shot.result.data, 'base64'));
      else console.log(`--  no picture of ${name}`);
    },
  };
}

// ---- the browser's side ----------------------------------------------------------

function connect(helper) {
  const child = spawn(helper, [ORIGIN, '--parent-window=0'], { env, stdio: ['pipe', 'pipe', 'ignore'] });
  const waiting = new Map();
  let got = Buffer.alloc(0);
  let greeted = null;
  child.stdout.on('data', (data) => {
    got = Buffer.concat([got, data]);
    while (got.length >= 4 && got.length >= 4 + got.readUInt32LE(0)) {
      const end = 4 + got.readUInt32LE(0);
      const message = JSON.parse(got.subarray(4, end).toString('utf8'));
      got = got.subarray(end);
      if (message.bridge) greeted = message;
      waiting.get(message.id)?.(message);
      waiting.delete(message.id);
    }
  });
  const ask = (type, fields = {}, ms = 30_000) =>
    new Promise((done, failed) => {
      const id = randomUUID();
      const timer = setTimeout(() => failed(new Error(`no answer to ${type}`)), ms);
      waiting.set(id, (answer) => {
        clearTimeout(timer);
        done(answer);
      });
      const frame = Buffer.from(JSON.stringify({ v: 1, id, type, ...fields }));
      const length = Buffer.alloc(4);
      length.writeUInt32LE(frame.length);
      child.stdin.write(Buffer.concat([length, frame]));
    });
  return {
    ask,
    greeted: () => greeted,
    hello: (fields) => ask('hello', { ext: '0.1.0', protocols: [1, 1], features: [], ...fields }),
    async sendFile(name, kind, data, fields = {}) {
      const transfer = randomUUID();
      const source = { title: 'Bicycles', url: 'https://school.example/course?id=1&sesskey=secret' };
      const sha256 = createHash('sha256').update(data).digest('hex');
      const begun = await ask('begin', { transfer, name, kind, size: data.length, sha256, source, ...fields });
      if (!begun.ok) return begun;
      for (let offset = 0; offset < data.length; offset += 256 * 1024) {
        const piece = await ask('chunk', { transfer, offset, data: data.subarray(offset, offset + 256 * 1024).toString('base64') });
        if (!piece.ok) return piece;
      }
      return ask('commit', { transfer });
    },
    end: () =>
      new Promise((done) => {
        child.once('exit', done);
        child.stdin.end();
      }),
  };
}

// ---- the test ------------------------------------------------------------------------

let failed = null;
let safeToClean = false;
try {
  if (!existsSync(exe) || dirs.some((d) => existsSync(d)) || pids().length > 0) {
    throw new Error('prep.exe is missing, or an earlier test left its app or data behind. Nothing was touched.');
  }
  safeToClean = true;
  // Before its first start: else it would look through the owner's dev packs.
  mkdirSync(dirs[0]);
  mkdirSync(join(temp, 'packs'));
  const { version } = JSON.parse(readFileSync(join(import.meta.dirname, '../package.json'), 'utf8'));
  const settings = { packsDir: join(temp, 'packs'), lastRunVersion: version, lastSeenVersion: version, checkUpdates: false };
  writeFileSync(join(dirs[0], 'settings.json'), JSON.stringify(settings));

  spawn(exe, ['--hidden'], { env, stdio: 'ignore' }).unref();
  let page = await mainPage();
  await until('the app is ready', () => page.invoke('browser_status'));
  const before = await page.invoke('browser_status');
  check('nothing is registered or listens before setup', before.chrome === 'missing' && !before.helper && !before.listening, before);
  await page.invoke('connect_browser', { browser: 'chrome' });
  const after = await until('listening', async () => {
    const s = await page.invoke('browser_status');
    return s.listening && s;
  });
  check('setup registers Chrome only', after.chrome === 'ours' && after.edge === 'missing' && after.helper, after);
  page.close();
  await stopApp();

  const manifest = JSON.parse(readFileSync(join(dirs[0], `browser/${IDENTIFIER}.json`), 'utf8'));
  check('the manifest lets in one exact extension', manifest.allowed_origins.join() === ORIGIN, manifest.allowed_origins);
  check('the browser starts the copy', manifest.path.startsWith(join(dirs[0], 'browser')), 'another place');

  let browser = connect(manifest.path);
  check('a closed Prep stays closed', (await browser.hello({ start: false })).code === 'prep_unavailable');
  await browser.end();
  check('it was not started', pids().length === 0);

  browser = connect(manifest.path);
  const started = Date.now();
  const hello = await browser.hello({ start: true });
  check(`the helper starts the real Prep (${Date.now() - started} ms)`, hello.ok && !hello.paired && pids().length === 1, hello);
  console.log('    limits:', JSON.stringify(hello.limits), hello.types.join(' '));
  check('nothing can be sent yet', (await browser.sendFile('a.md', 'md', Buffer.from('x'))).code === 'not_paired');

  // Asked at once, maybe before the page listens.
  const asked = browser.ask('pair', {}, 60_000);
  page = await mainPage();
  await until('the question', () => page.run(`document.body.textContent.includes('extension wants to connect')`));
  await sleep(500);
  const focused = await page.run('document.activeElement.textContent.trim()');
  check('Enter would say no', focused === 'don’t allow', focused);
  await page.picture('1-question');
  await page.click('allow');
  const paired = await asked;
  check('allowed in Prep, it is connected', paired.ok && paired.pairing.length === 64, paired.code);

  const text = Buffer.from('# Das Velo\n\nEs hat zwei Räder.\n'.repeat(20_000));
  const page1 = await browser.sendFile('Das Velo.md', 'md', text);
  check(`a page of ${text.length} bytes arrives`, page1.ok && !page1.duplicate, page1);
  const pdf = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF');
  check('a PDF arrives', (await browser.sendFile('../../Gears.pdf', 'pdf', pdf)).ok);
  check('the same again is kept once', (await browser.sendFile('Copy.pdf', 'pdf', pdf)).duplicate === true);
  const login = await browser.sendFile('Handout.pdf', 'pdf', Buffer.from('<!doctype html><title>Sign in</title>'));
  check('a sign-in page is no PDF', login.code === 'type_mismatch', login);
  check('the test file is accepted', (await browser.sendFile('test.txt', 'txt', Buffer.from('test'), { test: true })).ok);
  const listed = await page.invoke('list_imports');
  check('two files are listed', listed.items.map((i) => i.name).sort().join() === 'Das Velo.md,Gears.pdf', listed.items);
  check('without secrets in their links', listed.items.every((i) => i.sourceUrl === 'https://school.example/course?id=1'), listed.items);

  // Prep ends while the browser is connected, and is started again.
  page.close();
  await stopApp();
  await browser.end();
  browser = connect(manifest.path);
  check('after a restart it is still connected', (await browser.hello({ start: true, pairing: paired.pairing })).paired === true);
  check('it can ask for the list', (await browser.ask('show')).ok);
  page = await mainPage();
  await until('web imports on the screen', () => page.run(`location.hash === '#/packs/imports' && document.querySelectorAll('.wi-row').length === 2`));
  check('a Prep that was just started shows the list, with both files', true);
  await sleep(500);
  await page.picture('2-imports');

  await page.run(`document.querySelector('.np-check input').click()`);
  await page.click('add to new pack');
  await until('New pack with both files', () => page.run(`location.hash === '#/packs/new' && document.querySelectorAll('.np-files .np-role').length === 2`));
  const materials = await page.invoke('staged_materials');
  check('New pack has them under their names', materials.map((m) => m.name).sort().join() === 'Das Velo.md,Gears.pdf', materials);
  await sleep(500);
  await page.picture('3-new-pack');
  check('they also stay in the list', (await page.invoke('list_imports')).items.length === 2);

  const { pairings } = await page.invoke('browser_status');
  await page.invoke('disconnect_browser', { id: pairings[0].id });
  check('disconnected, it can do nothing', (await browser.ask('show')).code === 'not_paired');
  await browser.end();
  await page.invoke('remove_browser', { browser: 'chrome' });
  const removed = await page.invoke('browser_status');
  check('removing takes everything out again', removed.chrome === 'missing' && !removed.helper, removed);
  page.close();
} catch (err) {
  failed = err;
} finally {
  if (safeToClean) {
    await stopApp().catch((err) => (failed ??= err));
    try {
      execFileSync('reg', ['delete', `HKCU\\${KEY}`, '/f'], { stdio: 'ignore' });
    } catch {
      // It was never made.
    }
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
  rmSync(temp, { recursive: true, force: true });
}
console.log(failed ? `FAILED: ${failed.message}` : 'PASS');
process.exit(failed ? 1 : 0);
