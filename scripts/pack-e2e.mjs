// Editing a pack's details, and files from the chat, in the real Prep
// (Windows) with the example pack. Run it as browser-e2e.mjs. Claude isn't
// used: an invented answer is put into the test app's database.

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { check, dataDir, mainPage, runTest, sleep, startApp, stopApp, until } from './test-app.mjs';

const ANSWER = `Hier ist deine Übersicht.

\`\`\`\`file: Velo Übersicht.md
# Velo

- **zwei** Räder <img src=x onerror="window.hacked=1">
\`\`\`\`

Und eine Datei, die Prep nicht speichert:

\`\`\`\`file: run.exe
MZ
\`\`\`\``;

await runTest(async () => {
  startApp();
  let page = await mainPage();
  await until('the app is ready', () => page.invoke('get_settings'));
  const id = await page.invoke('load_example_pack');
  const before = await page.invoke('read_pack_outputs', { id });
  page.close();
  await stopApp();

  const db = new DatabaseSync(join(dataDir, 'prep.db'));
  const chat = randomUUID();
  db.prepare('INSERT INTO chats (id, pack_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(chat, id, 'Test', '2026-01-01', '2026-01-01');
  const columns = db.prepare('PRAGMA table_info(chat_messages)').all().map((c) => c.name);
  const add = (role, text) => {
    const row = { chat_id: chat, role, text, context: null, status: 'done', error: null, wait_until: null, model: null, at: '2026-01-01' };
    const used = columns.filter((c) => c in row);
    db.prepare(`INSERT INTO chat_messages (${used.join()}) VALUES (${used.map(() => '?').join()})`).run(...used.map((c) => row[c]));
  };
  add('user', 'Mach mir eine Übersicht als Datei.');
  add('assistant', ANSWER);
  db.close();

  startApp();
  page = await mainPage();
  await until('the app is ready again', () => page.invoke('get_settings'));
  await page.run(`location.hash = '#/packs/${id}/files'`);
  await until('the pack', () => page.run(`!!document.querySelector('.dv--files')`));
  await sleep(800);

  // Details, through the menu and the form.
  const type = (n, value) =>
    page.run(`(() => {
      const input = document.querySelectorAll('.dlg--form input')[${n}];
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
  await page.run(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '⋯' || /more/i.test(b.getAttribute('aria-label') ?? '')).click()`);
  await until('Edit details in the menu', () =>
    page.run(`(() => { const b = [...document.querySelectorAll('button, [role="menuitem"]')].find((b) => b.textContent.startsWith('Edit details')); b?.click(); return !!b; })()`),
  );
  await until('the form', () => page.run(`document.querySelectorAll('.dlg--form input').length === 3`));
  await type(0, 'Mein Velo');
  await type(1, 'Technik');
  await type(2, '2027-01-20');
  await page.picture('8-edit');
  await page.click('save');
  await until('the form has closed', () => page.run(`!document.querySelector('.dlg--form')`));
  await until('the new title', () => page.run(`document.querySelector('h1').textContent.includes('Mein Velo')`));
  const [row] = await page.invoke('db_select', { sql: 'SELECT title, subject, exam_date FROM packs WHERE id = ?', params: [id] });
  check('the details are saved', row.title === 'Mein Velo' && row.subject === 'Technik' && row.exam_date === '2027-01-20', row);
  const after = await page.invoke('read_pack_outputs', { id });
  check('the content is as before', after.guide === before.guide && after.exercises === before.exercises);
  const refused = await page.invoke('edit_pack', { id, details: { title: ' ', subject: '', examDate: null } }).then(
    () => false,
    () => true,
  );
  check('an empty title is refused', refused);

  // The file in the answer.
  await page.run(`[...document.querySelectorAll('button')].find((b) => /ask claude/i.test(b.textContent + (b.getAttribute('aria-label') ?? ''))).click()`);
  await until('the file’s card', () => page.run(`!!document.querySelector('.ct-file')`));
  check('only a type Prep saves is a card', (await page.run(`document.querySelectorAll('.ct-file').length`)) === 1);
  await page.run(`document.querySelector('.ct-file summary').click()`);
  await sleep(600);
  await page.picture('9-file');
  const safe = await page.run(`!window.hacked && !document.querySelector('.ct-file img') && !!document.querySelector('.ct-file strong')`);
  check('its preview is formatted, and nothing in it runs', safe);
  const files = async () => (await page.invoke('pack_files', { id })).map((f) => f.path).filter((p) => p.startsWith('files/'));
  check('nothing is saved before a click', (await files()).length === 0, await files());
  await page.click('save to pack');
  await until('the file', async () => (await files()).includes('files/Velo Übersicht.md'));
  await page.click('save to pack');
  await until('a second one, not over the first', async () => (await files()).includes('files/Velo Übersicht (2).md'));
  await page.click('save as PDF');
  await until('the PDF', async () => (await files()).includes('files/Velo Übersicht.pdf'), 40_000);
  const start = await page.run(`window.__TAURI_INTERNALS__.invoke('read_pack_file', { id: '${id}', rel: 'files/Velo Übersicht.pdf' }).then((b) => String.fromCharCode(...new Uint8Array(b).slice(0, 5)))`);
  check('saved to the pack twice and as a real PDF', start === '%PDF-', start);
  const listed = await page.run(`document.querySelector('.dv--files').textContent.includes('your files')`);
  check('the Files tab shows them', listed);
  const exe = await page.invoke('save_chat_file', { id, name: '../run.exe', text: 'x', inPack: true }).then(
    () => 'saved',
    () => 'refused',
  );
  check('Rust refuses other types too', exe === 'refused', exe);
  page.close();
});
