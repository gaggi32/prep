// Finding things in the real Prep (Windows): packs, settings, menus and what
// New pack offers. Run it as test-app.mjs says.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { check, dataDir, IDENTIFIER, KEY, mainPage, runTest, sleep, startApp, until } from './test-app.mjs';

/** What a browser has for Prep, or for another program. */
const entry = (browser) => `HKCU\\${KEY}\\${browser}\\NativeMessagingHosts\\${IDENTIFIER}`;
const reg = (...args) => execFileSync('reg', args, { stdio: 'ignore' });
const hasEntry = (browser) => {
  try {
    reg('query', entry(browser));
    return true;
  } catch {
    return false;
  }
};

await runTest(async () => {
  // ---- as after an update from a Prep with the browser extension
  const old = join(dataDir, 'browser');
  mkdirSync(join(old, 'host/1'), { recursive: true });
  writeFileSync(join(old, 'browsers.json'), '["chrome"]');
  writeFileSync(join(old, 'host/1/prep-bridge.exe'), 'x');
  reg('add', entry('Google\\Chrome'), '/ve', '/d', join(old, `${IDENTIFIER}.json`), '/f');
  reg('add', entry('Microsoft\\Edge'), '/ve', '/d', 'C:\\other\\program.json', '/f');
  startApp();
  const page = await mainPage();
  await until('the app is ready', () => page.invoke('list_imports'));
  const text = (selector) => page.run(`[...document.querySelectorAll(${JSON.stringify(selector)})].map((e) => e.innerText.trim())`);
  const type = (label, value) =>
    page.run(`(() => {
      const el = document.querySelector('[aria-label="${label}"]');
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
  const menu = async (label) => {
    await page.run(`document.querySelector('main .xm > button${label === 'More' ? '[aria-label="More"]' : ':not([aria-label])'}').click()`);
    await until('the menu', () => page.run(`!!document.querySelector('.xm-menu')`));
    await sleep(350);
    return page.run(`[...document.querySelector('.xm-menu').children].map((e) => (e.role === 'separator' || e.getAttribute('role') === 'separator' ? '|' : e.firstChild.textContent))`);
  };
  const go = async (hash, ready) => {
    await page.run(`location.hash = ${JSON.stringify(hash)}`);
    await until(hash, () => page.run(`!!document.querySelector(${JSON.stringify(ready)})`));
    await sleep(700);
  };

  await until('the old extension is gone', () => !existsSync(old));
  check('its entry is gone too, and another program’s stays', !hasEntry('Google\\Chrome') && hasEntry('Microsoft\\Edge'));

  // ---- a pack: everything about it is there
  const id = await page.invoke('load_example_pack');
  await page.invoke('load_example_pack');
  await go(`#/packs/${id}`, '.pk-tabs');
  const exports = await menu('Export');
  check('a pack is saved as a file where it is exported', exports.includes('Pack file…') && exports.at(-2) === '|', exports);
  await page.picture('overview-1-export');
  await page.run(`document.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`);
  await until('it is closed', () => page.run(`!document.querySelector('.xm-menu')`));
  const more = await menu('More');
  check('its menu is in groups, with deleting last', more.filter((m) => m === '|').length === 3 && more.at(-1) === 'Delete pack…' && more.at(-2) === '|', more);
  await page.picture('overview-2-more');

  // ---- the library
  await go('#/packs', '.pk-find');
  check('without web imports, the bar has no button for them', !(await text('.pp-bar')).join().includes('Web imports'));
  const library = await menu('More');
  check('a pack file is opened from the library', library[0] === 'Open a pack file…', library);
  const inside = await page.run(`(() => { const r = document.querySelector('.xm-menu').getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth; })()`);
  check('its menu is all in the window', inside);
  await page.picture('overview-3-library');
  await page.run(`document.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`);
  const all = (await text('.pk-tile__name')).length;
  check('both packs are there', all === 2, all);
  await type('Find a pack', 'BEISPIEL vélo');
  await until('found by subject and title', async () => (await text('main .rt-label')).join().toLowerCase().includes('2 packs found'));
  await type('Find a pack', 'zzz');
  await until('nothing found', async () => (await text('main .rt-label')).join().toLowerCase().includes('nothing found'));
  check('then no pack is shown', (await text('.pk-tile__name')).length === 0);
  await page.run(`document.querySelector('[aria-label="Find a pack"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await until('Escape shows all again', async () => (await text('.pk-tile__name')).length === 2);
  check('packs are found by their words, and Escape shows all', true);

  // ---- New pack
  await go('#/packs/new', '.np-drop');
  const buttons = await text('.np-drop .rt-btn');
  check('the three ways to add material are beside each other', buttons.join() === 'Add files,Add folder,From a website', buttons);
  await page.picture('overview-4-new-pack');

  // ---- Settings: every row is in exactly one tab, and can be found
  const rows = () => text('.set-row__label');
  const seen = [];
  for (const tab of ['general', 'packs', 'claude', 'overlay', 'data']) {
    await go(`#/settings#${tab}`, '.set-row');
    await until(tab, async () => (await text('.pk-tab.is-active')).join().toLowerCase() === tab);
    const here = await rows();
    console.log(`    ${tab}: ${here.join(', ')}`);
    seen.push(...here.map((label) => [tab, label]));
    await page.picture(`overview-5-${tab}`);
  }
  check('there are all settings', seen.length >= 30, seen.length);
  const height = await page.run(`document.documentElement.scrollHeight`);
  console.log(`    the last tab is ${height} px high`);
  const lost = [];
  for (const [, label] of seen) {
    await type('Find a setting', label);
    await sleep(60);
    if (!(await rows()).includes(label)) lost.push(label);
  }
  check('each is found by its name', lost.length === 0, lost);
  for (const [words, label] of [['dark', 'Theme'], ['animations', 'Motion'], ['shortcut', 'Hotkey'], ['api key', 'API settings on this computer']]) {
    await type('Find a setting', words);
    await until(`"${words}" finds ${label}`, async () => (await rows()).includes(label));
  }
  check('and by other words for it', true);
  await type('Find a setting', 'dark');
  await sleep(400);
  check('only what fits is shown, without empty sections', (await page.run(`[...document.querySelectorAll('.set-section')].filter((s) => getComputedStyle(s).display !== 'none').length`)) === 1);
  await page.picture('overview-6-found');
  await type('Find a setting', 'zzz');
  await until('it says so when there is none', () => page.run(`getComputedStyle(document.querySelector('.set-none')).display === 'block'`));
  await page.run(`[...document.querySelectorAll('.pk-tab')].find((t) => t.textContent === 'claude').click()`);
  await until('a tab ends the search', async () => (await text('.pk-tab.is-active')).join().toLowerCase() === 'claude' && (await rows()).length > 5);
  await go('#/settings#updates', '#updates');
  check('the link to updates still works', (await text('.pk-tab.is-active')).join().toLowerCase() === 'general');

  // ---- the smallest window
  await page.send('Emulation.setDeviceMetricsOverride', { width: 720, height: 520, deviceScaleFactor: 1, mobile: false });
  for (const [hash, ready] of [['#/packs', '.pk-find'], ['#/packs/new', '.np-drop'], ['#/settings#general', '.set-row']]) {
    await go(hash, ready);
    check(`${hash} fits the smallest window`, await page.run('document.documentElement.scrollWidth <= innerWidth'));
  }
  await page.picture('overview-7-small');
  page.close();
});
