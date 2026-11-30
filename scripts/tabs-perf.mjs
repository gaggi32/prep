// How long each tab of a pack takes from the click until it is there and laid
// out, in the real Prep with the example pack. Run it as browser-e2e.mjs.
// The window is hidden, so painting isn't in it: compare the numbers with each
// other, not with a stopwatch.

import { mainPage, runTest, sleep, startApp, until } from './test-app.mjs';

const ROUNDS = 10;

await runTest(async () => {
  startApp();
  const page = await mainPage();
  await until('the app is ready', () => page.invoke('get_settings'));
  const id = await page.invoke('load_example_pack');
  await page.run(`location.hash = '#/packs/${id}/guide'`);
  await until('the guide', () => page.run(`!!document.querySelector('.dv--guide h2')`));
  await sleep(1500);

  const open = (tab) =>
    page.run(`new Promise((done, failed) => {
      const link = [...document.querySelectorAll('a.pk-tab')].find((a) => a.getAttribute('href').includes('/${tab}'));
      const there = () => {
        const el = document.querySelector('.dv--${tab}');
        return el && (${JSON.stringify(tab)} !== 'exercises' || el.querySelector('[data-ex]'));
      };
      const timer = setTimeout(() => failed(new Error('${tab} did not open')), 5000);
      const start = performance.now();
      const seen = new MutationObserver(() => {
        if (!there()) return;
        seen.disconnect();
        clearTimeout(timer);
        const shown = performance.now();
        document.body.getBoundingClientRect();
        document.documentElement.scrollHeight;
        done([shown - start, performance.now() - shown]);
      });
      seen.observe(document.body, { subtree: true, childList: true, attributes: true });
      link.click();
    })`);
  const middle = (all) => [...all].sort((a, b) => a - b)[Math.floor(all.length / 2)];

  const times = {};
  for (let round = 0; round < ROUNDS; round++) {
    for (const tab of ['exercises', 'coverage', 'files', 'check', 'guide']) {
      (times[tab] ??= []).push(await open(tab));
      await sleep(400);
    }
  }
  for (const [tab, all] of Object.entries(times)) {
    const ms = (n) => `${n.toFixed(1).padStart(6)} ms`;
    const total = all.map(([shown, layout]) => shown + layout);
    console.log(
      `${tab.padEnd(10)} there ${ms(middle(all.map((t) => t[0])))}  layout ${ms(middle(all.map((t) => t[1])))}  together ${ms(middle(total))}  slowest ${ms(Math.max(...total))}  first ${ms(total[0])}`,
    );
  }
  // Right after opening, a jump to the last section has to end at its place.
  await open('exercises');
  const jump = await page.run(`new Promise((done) => {
    const height = document.documentElement.scrollHeight;
    document.documentElement.dataset.motion = 'off';
    [...document.querySelectorAll('.ex-chip')].at(-1).click();
    const last = [...document.querySelectorAll('.ex-section')].at(-1);
    const at = () => Math.round(last.getBoundingClientRect().top);
    const first = [at(), document.documentElement.scrollHeight];
    setTimeout(() => done({ first, settled: [at(), document.documentElement.scrollHeight], height, later: document.querySelectorAll('.is-later').length }), 2500);
  })`);
  console.log(`jump to the last section: ${JSON.stringify(jump)}`);
  await page.run(`location.hash = '#/packs/${id}/guide'`);
  await sleep(500);
  const query = await page.run(`(async () => {
    const times = [];
    for (let i = 0; i < 10; i++) {
      const start = performance.now();
      await window.__TAURI_INTERNALS__.invoke('db_select', { sql: 'SELECT exercise_id FROM practice WHERE pack_id = ?', params: ['${id}'] });
      times.push(performance.now() - start);
    }
    return times.sort((a, b) => a - b)[5];
  })()`);
  console.log(`one read from the database: ${query.toFixed(1)} ms`);
  page.close();
});
