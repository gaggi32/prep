// Folders and ZIP files dropped on New pack and on the overlay, in the real
// Prep (Windows). Run it as browser-e2e.mjs. The drop itself is simulated:
// PREP_DEV_DROP says what counts as dropped.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { check, env, mainPage, runTest, sleep, startApp, until } from './test-app.mjs';

const dir = mkdtempSync(join(tmpdir(), 'prep-drop-'));
const course = join(dir, 'Velokurs');
for (const [name, text] of [
  ['Woche 1/Räder.txt', 'Das Velo hat zwei Räder.'],
  ['Woche 1/programm.exe', 'x'],
  ['Woche 2/Bremsen.md', '# Bremsen'],
  ['.git/geheim.txt', 'x'],
]) {
  mkdirSync(join(course, name, '..'), { recursive: true });
  writeFileSync(join(course, name), text);
}
mkdirSync(join(dir, 'zip'));
writeFileSync(join(dir, 'zip', 'Gänge.txt'), 'Sieben Gänge.');
const zip = join(dir, 'Mehr.zip');
// Windows' own tar writes ZIP files.
execFileSync(join(process.env.SystemRoot, 'System32/tar.exe'), ['-a', '-c', '-f', zip, '-C', join(dir, 'zip'), '.']);
const single = join(dir, 'Ziele.txt');
writeFileSync(single, 'Ziel 1');
env.PREP_DEV_DROP = [course, zip, single].join(delimiter);

await runTest(async () => {
  try {
    startApp();
    const page = await mainPage();
    await until('the app is ready', () => page.invoke('browser_status'));
    await page.run(`location.hash = '#/packs/new'`);
    await until('New pack', () => page.run(`!!document.querySelector('.np-drop')`));
    const dropped = (label) =>
      page.invoke('plugin:event|emit_to', { target: { kind: 'WebviewWindow', label }, event: 'materials-dropped', payload: null });
    const rows = () => page.run(`[...document.querySelectorAll('.np-tree li')].map((li) => li.textContent.trim())`);
    const names = () => page.invoke('staged_materials').then((all) => all.map((m) => m.name).sort().join());

    await sleep(500);
    await dropped('main');
    await until('the tree', async () => (await rows()).length === 4);
    check('a file beside them is added at once', (await names()) === 'Ziele.txt', await names());
    const shown = await rows();
    check('hidden files are left out', !shown.join().includes('geheim'), shown);
    check('what can’t be used says why', shown.some((r) => r.startsWith('programm.exe') && r.includes('not a kind of file')), shown);
    const folders = await page.run(`[...document.querySelectorAll('.np-tree summary')].map((s) => s.firstChild.textContent.trim()).sort().join('|')`);
    check('grouped by folder and ZIP', folders.includes('Velokurs/Woche 1') && folders.includes('Velokurs/Woche 2') && folders.includes('Mehr.zip'), folders);
    await page.picture('6-tree');

    await page.run(`for (const box of document.querySelectorAll('.np-tree li input:enabled')) if (!box.closest('li').textContent.includes('Bremsen')) box.click()`);
    await page.click('add selected');
    await until('the chosen files', async () => (await names()) === 'Gänge.txt,Räder.txt,Ziele.txt');
    check('only the chosen files are added, also from the ZIP', true);
    check('the tree is gone', (await rows()).length === 0);
    const again = await page.invoke('stage_from_tree', { ids: [999] }).then(
      () => 'added',
      () => 'refused',
    );
    check('an id that isn’t in it is refused', again === 'refused', again);
    page.close();

    // The overlay has a list of its own, and the same drop waiting.
    const overlay = await mainPage(/\/overlay\.html$/);
    const staged = await overlay.invoke('stage_dropped');
    check('the overlay still takes files', staged.files.map((f) => f.name).join() === 'Ziele.txt', staged.files);
    check('and says where folders and ZIPs go', staged.tree.length === 0 && staged.problems.join().includes('New pack'), staged);
    const refused = await overlay.invoke('stage_from_tree', { ids: [1] }).then(
      () => false,
      () => true,
    );
    check('it can’t choose from New pack’s', refused);
    overlay.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
