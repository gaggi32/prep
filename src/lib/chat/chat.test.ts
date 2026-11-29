import { readFileSync } from 'node:fs';

import { beforeEach, describe, expect, it } from 'vitest';

import { renderAnswer, renderGuide } from '@/lib/pack/markdown';
import type { SavedExercise } from '@/lib/pack/results';
import { coverageSchema, exercisesSchema } from '@/lib/pack/schema';
import { chatMessages, listChats, type ChatMessage } from '@/lib/store/chats';
import { useDb } from '@/lib/store/db';
import { testDb } from '@/lib/store/testDb';

import {
  focusGroups,
  focusKey,
  focusLabel,
  hasTarget,
  readContext,
  readyQuestions,
  targetOf,
  WHOLE_PACK,
  writeContext,
  type Focus,
  type Parts,
} from './context';
import { historyText, questionTexts, systemText, type Study } from './prompts';

const read = (file: string) =>
  readFileSync(new URL(`../../../fixtures/bicycles/out/${file}`, import.meta.url), 'utf8');
const guide = read('guide.md');
const parts: Parts = {
  sections: renderGuide(guide, 'de-CH'),
  exercises: exercisesSchema.parse(JSON.parse(read('exercises.json'))),
  coverage: coverageSchema.parse(JSON.parse(read('coverage.json'))),
  files: ['out/guide.md', 'sources/Lösungen (neu).pdf'],
};
const study: Study = { ...parts, saved: new Map(), examDate: '2026-12-04', examMode: false, pageText: '' };
const all = parts.exercises!.sections.flatMap((s) => s.exercises);
const section = parts.sections.filter((s) => s.id)[2];
const about = (focus: Focus, quote = '', picked = false) => ({ focus, quote, picked });
const ask = (focus: Focus, more: Partial<Study> = {}, quote = '') =>
  questionTexts('Warum?', about(focus, quote), { ...study, ...more }, [], '2026-11-29').prompt;

const message = (role: ChatMessage['role'], text: string, more: Partial<ChatMessage> = {}): ChatMessage => ({
  id: 1, role, text, context: null, status: 'done', error: null, waitUntil: null, model: null, ...more,
});

describe('what a question is about', () => {
  it('is saved and read again', () => {
    const context = about({ kind: 'file', path: 'sources/a.pdf', page: 3 }, 'ein "Zitat"', true);
    expect(readContext(writeContext(context))).toEqual(context);
    for (const odd of [null, '', '{', '{"v":2}', '{"v":1,"focus":{"kind":"x"},"quote":""}'])
      expect(readContext(odd)).toEqual(about(WHOLE_PACK));
  });

  it('has a name, and the pages of a file are one thing', () => {
    const page = (n: number | null): Focus => ({ kind: 'file', path: 'sources/a.pdf', page: n });
    expect([focusLabel(page(3)), focusLabel(page(null))]).toEqual(['a.pdf, page 3', 'a.pdf']);
    expect(focusKey(page(3))).toBe(focusKey(page(4)));
    expect(focusKey({ kind: 'exercise', id: 'A1', title: 'x' })).not.toBe(focusKey({ kind: 'section', id: 'A1', title: 'x' }));
  });

  it('can be found by its words', () => {
    const groups = focusGroups(parts, '');
    expect(groups.map((g) => g.title)).toEqual(['study guide', 'exercises', 'objectives', 'materials']);
    expect(groups[1].items).toHaveLength(all.length);
    expect(focusGroups(parts, 'neu lösungen').map((g) => g.items)).toEqual([
      [{ kind: 'file', path: 'sources/Lösungen (neu).pdf', page: null }],
    ]);
    expect(focusGroups(parts, 'zzzz')).toEqual([]);
    expect(focusGroups({ sections: [], exercises: null, coverage: null, files: [] }, '')).toEqual([]);
  });

  it('offers questions that fit', () => {
    const labels = (focus: Focus, checked: 'none' | 'mistakes' | 'right', quote = '') =>
      readyQuestions(about(focus, quote), checked).map((r) => r.label);
    const ex: Focus = { kind: 'exercise', id: 'A1', title: 'x' };
    expect(labels(ex, 'none')).toContain('Give me a hint');
    expect(labels(ex, 'mistakes')).toContain('Why was I wrong?');
    expect(labels(ex, 'right')).not.toContain('Why was I wrong?');
    expect(labels(ex, 'none', 'x')).toContain('Explain this');
    for (const focus of [WHOLE_PACK, { kind: 'file', path: 'a', page: null }, { kind: 'file', path: 'a', page: 1 }] as Focus[])
      expect(labels(focus, 'none').length).toBeGreaterThan(1);
  });
});

describe('the sections of a guide', () => {
  it('have their own text, and together all of it', () => {
    expect(parts.sections.map((s) => s.text).join('\n')).toBe(guide);
    expect(section.text.startsWith('## ')).toBe(true);
    expect(section.text.match(/^## /gm)).toHaveLength(1);
    // Not cut at a heading inside a block, and the same with Windows' lines.
    const texts = (text: string) => renderGuide(text, 'de-CH').map((s) => s.text);
    expect(texts('## A\n::: box x\n## in\n:::\n## B\nb')).toEqual(['## A\n::: box x\n## in\n:::', '## B\nb']);
    expect(texts('# T\r\n\r\n## A\r\na\r\n## B')).toEqual(['# T\n', '## A\na', '## B']);
    expect(texts('')).toEqual([]);
  });
});

describe('what Claude is told', () => {
  it('names the language, whatever the question is in', () => {
    const pack = { title: 'Versicherungen', subject: 'W&G', termsLanguage: 'en-GB' };
    const text = systemText(pack, 'de-CH');
    expect(text).toContain('Always answer in Deutsch (Schweiz) [de-CH]');
    expect(text).toContain('never "ß"');
    expect(text).toContain('{{term}}');
    expect(systemText({ ...pack, termsLanguage: null }, 'en-GB')).not.toMatch(/\{\{term|Swiss/);
    expect(systemText(pack, 'auto')).toContain("the study guide's language");
    expect(systemText(pack, 'fr-CH')).toContain("1'000");
  });

  it('has the whole section the student reads, and the dates', () => {
    const text = ask({ kind: 'section', id: section.id, title: section.title });
    expect(text).toContain(section.text.trim());
    expect(text).toContain(`link: #${section.id}`);
    expect(text).toContain('Today is 2026-11-29. The exam is on 2026-12-04.');
    expect(text.endsWith('</context>\n\nWarum?')).toBe(true);
    expect(text).not.toMatch(/false|undefined|marked this passage|Exam mode/);
    expect(ask({ kind: 'section', id: 'gone', title: 'Alt' })).toContain("isn't in the guide any more");
  });

  it('has the marked passage and exam mode only when they are there', () => {
    expect(ask(WHOLE_PACK, {}, 'Regress')).toContain('the question is about it:\n"""\nRegress\n"""');
    expect(ask(WHOLE_PACK, { examMode: true })).toContain("Don't give away the solution");
  });

  it('has an exercise with the answers as the student sees them', () => {
    const mc = all.find((ex) => ex.kind === 'mc')!;
    if (mc.kind !== 'mc') throw new Error('no mc');
    const focus: Focus = { kind: 'exercise', id: mc.id, title: mc.title };
    expect(ask(focus)).toContain('has not answered it yet');
    const wrong = mc.questions[0].answer === 0 ? 1 : 0;
    const right = mc.questions[0].answer;
    const saved = (now: number): Map<string, SavedExercise> =>
      new Map([[mc.id, { answers: { q0: String(now) }, checked: { q0: { got: 0, answer: String(wrong) } } }]]);
    const option = (n: number) => JSON.stringify(mc.questions[0].options[n]);
    expect(ask(focus, { saved: saved(wrong) })).toContain(`- q0: ${option(wrong)}, checked: 0 of 1 point\n`);
    expect(ask(focus, { saved: saved(right) })).toContain(`changed since to ${option(right)}, not checked`);
    const typed = new Map([[mc.id, { answers: { q0: String(right) }, checked: {} }]]);
    expect(ask(focus, { saved: typed })).toContain(`- q0: ${option(right)}, not checked yet`);
    expect(ask({ ...focus, id: 'Z9' } as Focus)).toContain("isn't in the pack any more");
  });

  it('has what was written for an open question', () => {
    const open = all.find((ex) => ex.kind === 'open')!;
    const saved = new Map([
      [open.id, { answers: { text: 'Weil …', self: '1' }, checked: { self: { got: 1, answer: '1' } } }],
    ]);
    const text = ask({ kind: 'exercise', id: open.id, title: open.title }, { saved });
    expect(text).toContain('- written answer: "Weil …"');
    expect(text).toContain('- graded by the student: 1 of 2 points');
  });

  it('has the results for the pack and for an objective', () => {
    const objective = parts.coverage!.objectives.find((o) => o.exercises.length > 0)!;
    const id = objective.exercises[0];
    const ex = all.find((e) => e.id === id)!;
    const key = ex.kind === 'mc' ? 'q0' : ex.kind === 'tf' ? 't0' : ex.kind === 'table' ? 'r0c0' : ex.kind === 'form' ? 'f0' : ex.kind === 'cloze' ? 'g0' : 'self';
    const saved = new Map([[id, { answers: {}, checked: { [key]: { got: 0, answer: 'x' } } }]]);
    for (const focus of [WHOLE_PACK, { kind: 'objective', id: objective.id, title: objective.text }] as Focus[])
      expect(ask(focus, { saved })).toContain(`- ${id} ${ex.title}: 0 of `);
    expect(ask(WHOLE_PACK)).toContain('has not checked any');
    expect(ask(WHOLE_PACK, { exercises: null })).toContain('open or chosen.\n</context>');
  });

  it('has the text of a PDF page, or says to read the file', () => {
    const file: Focus = { kind: 'file', path: 'sources/a.pdf', page: 4 };
    expect(ask(file, { pageText: 'Seite vier' })).toContain('"""\nSeite vier\n"""');
    expect(ask(file)).toContain("page 4 of the file sources/a.pdf. Read it if you haven't.");
    // Not another page's.
    expect(ask({ ...file, page: null } as Focus, { pageText: 'Seite vier' })).not.toContain('Seite vier');
  });

  it('gives a new session the conversation, the old one only the question', () => {
    const before = [
      message('user', 'Was ist Regress?', { context: writeContext(about(WHOLE_PACK, 'Regress')) }),
      message('assistant', 'Ein Rückgr', { status: 'stopped' }),
      message('assistant', '', { status: 'failed' }),
    ];
    const { prompt, freshPrompt } = questionTexts('Weiter', about(WHOLE_PACK), study, before);
    expect(prompt).not.toContain('Was ist Regress?');
    expect(freshPrompt).toContain('[Student, about: Whole pack, and the passage "Regress"]\nWas ist Regress?\n\n[You (cut off)]\nEin Rückgr\n</conversation>');
    expect(freshPrompt.endsWith(prompt)).toBe(true);
    const first = questionTexts('Hallo', about(WHOLE_PACK), study, []);
    expect(first.freshPrompt).toBe(first.prompt);
  });

  it('does not let what is on the screen take over a follow-up', () => {
    const focus: Focus = { kind: 'section', id: section.id, title: section.title };
    const before = [message('user', 'Was ist Regress?'), message('assistant', 'Rückgriff.')];
    const follow = (picked: boolean, history: ChatMessage[]) =>
      questionTexts('Wo steht das?', about(focus, '', picked), study, history).prompt;
    expect(follow(false, before)).toContain('what you two were discussing');
    // It was chosen, or there is nothing to follow up on.
    expect(follow(true, before)).not.toContain('did not choose');
    expect(follow(false, [])).not.toContain('did not choose');
  });

  it('keeps the newest part of a long conversation', () => {
    const text = historyText([message('user', 'alt'), message('assistant', 'x'.repeat(59_990)), message('user', 'neu')]);
    expect(text).toBe('[Earlier messages are left out.]\n\n[Student, about: Whole pack]\nneu');
  });
});

describe('links in an answer', () => {
  const links = (href: string) => hasTarget(targetOf(href), parts);

  it('lead to parts of the pack', () => {
    expect(targetOf('#ex:D1')).toEqual({ kind: 'exercise', id: 'D1' });
    expect(targetOf('#3-haftpflicht')).toEqual({ kind: 'section', id: '3-haftpflicht' });
    expect(targetOf('#file:sources/a%20b.pdf?page=12')).toEqual({ kind: 'file', path: 'sources/a b.pdf', page: 12 });
    expect(targetOf('#file:sources/a.pdf')).toEqual({ kind: 'file', path: 'sources/a.pdf', page: null });
    for (const odd of ['https://x.example', '#', '#%E0%A4', '#file:', 'javascript:alert(1)']) expect(targetOf(odd), odd).toBeNull();
  });

  it('stay links only when the pack has what they name', () => {
    const html = renderAnswer(
      `[a](#${section.id}) [b](#ex:${all[0].id}) [c](<#file:sources/Lösungen (neu).pdf?page=4>) ` +
        '[d](#weg) [e](#ex:Z9) [f](<#file:../../secret>) [g](https://evil.example)',
      'de-CH',
      links,
    );
    const hrefs = [...html.matchAll(/<a href="([^"]+)">/g)].map((m) => m[1]);
    expect(hrefs).toHaveLength(3);
    expect(hrefs.map(targetOf)).toEqual([
      { kind: 'section', id: section.id },
      { kind: 'exercise', id: all[0].id },
      { kind: 'file', path: 'sources/Lösungen (neu).pdf', page: 4 },
    ]);
    for (const word of ['d', 'e', 'f', 'g']) expect(html).toContain(`<span>${word}</span>`);
  });

  it('never bring HTML or pictures, and headings take no anchors', () => {
    const html = renderAnswer('## Titel\n<img src=x onerror=alert(1)>\n\n![x](#ex:A1) {{term}}', 'de-CH', () => true);
    expect(html).toContain('<h2>Titel</h2>');
    expect(html).not.toContain('<img');
    expect(html).toContain('g-term');
    // Half written, as while it streams.
    for (const half of ['**fett', '| a | b |\n|--', '```\nx', '[x](#ex', '::: box Tit'])
      expect(() => renderAnswer(half, 'de-CH', () => true)).not.toThrow();
  });
});

describe('the saved chats', () => {
  let raw: ReturnType<typeof testDb>['raw'];
  beforeEach(() => {
    const t = testDb();
    raw = t.raw;
    useDb(t);
    raw.exec(`INSERT INTO packs (id, slug, dir_name, title, language, status, created_at, updated_at)
              VALUES ('p', 'p', 'p', 'P', 'de-CH', 'ready', 'n', 'n')`);
    raw.exec(`INSERT INTO chats (id, pack_id, title, created_at, updated_at)
              VALUES ('old', 'p', 'Alt', '1', '1'), ('new', 'p', 'Neu', '1', '2')`);
    raw.exec(`INSERT INTO chat_messages (chat_id, role, text, context, status, wait_until, at)
              VALUES ('new', 'user', 'Frage', '{}', 'done', NULL, 'n'), ('new', 'assistant', '', NULL, 'failed', 99, 'n')`);
  });

  it('come newest first, their messages in order', async () => {
    expect((await listChats('p')).map((c) => c.id)).toEqual(['new', 'old']);
    expect(await listChats('q')).toEqual([]);
    expect((await chatMessages('new')).map((m) => [m.role, m.status, m.waitUntil])).toEqual([
      ['user', 'done', null],
      ['assistant', 'failed', 99],
    ]);
  });
});
