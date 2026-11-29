import { readFileSync } from 'node:fs';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { languageDirective } from '@/lib/pack/language';
import { requestSchema } from '@/lib/pack/schema';
import type { RawPack } from '@/lib/pack/validate';
import { useDb } from '@/lib/store/db';
import { testDb } from '@/lib/store/testDb';

import { checkFinishedRuns, reportOn } from './check';
import { continueTexts, generateTexts, repairTexts, reviseTexts } from './prompts';
import { continuePack, fixPack, makePack, remakePack, revisePack } from './start';

const native = vi.hoisted(() => ({
  readPackOutputs: vi.fn(),
  finishCheck: vi.fn(),
  failCheck: vi.fn(),
  startRun: vi.fn(),
  changePack: vi.fn(),
  lastChange: vi.fn(),
}));
vi.mock('@/lib/app/native', () => native);

const read = (file: string) =>
  readFileSync(new URL(`../../../fixtures/bicycles/${file}`, import.meta.url), 'utf8');
const fixture = (): RawPack => ({
  request: read('request.json'),
  guide: read('out/guide.md'),
  exercises: read('out/exercises.json'),
  coverage: read('out/coverage.json'),
  glossary: read('out/glossary.json'),
  result: read('out/result.json'),
});
const request = requestSchema.parse(JSON.parse(read('request.json')));

let raw: ReturnType<typeof testDb>['raw'];

beforeEach(() => {
  for (const fn of Object.values(native)) fn.mockReset();
  native.finishCheck.mockResolvedValue(undefined);
  native.failCheck.mockResolvedValue(undefined);
  const t = testDb();
  raw = t.raw;
  useDb(t);
});

function addRun(id: string, status: string) {
  raw
    .prepare(
      `INSERT INTO packs (id, slug, dir_name, title, language, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'de-CH', 'new', 'n', 'n')`,
    )
    .run(`pack-${id}`, id, id, id);
  raw.prepare(`INSERT INTO runs (id, pack_id, kind, status) VALUES (?, ?, 'generate', ?)`).run(id, `pack-${id}`, status);
}

const change = { text: 'kürzer', guide: true, exercises: false, language: false, terms: false };

describe('what Prep says to Claude', () => {
  const all = {
    generate: generateTexts(request),
    repair: repairTexts(request, ['x is missing']),
    revise: reviseTexts(request, change),
    continue: continueTexts(request),
    'continue with a change': continueTexts(request, change),
  };
  const directive = languageDirective(request.language.code, request.termsLanguage?.code ?? null);

  it.each(Object.entries(all))('%s names the language in every text', (_, texts) => {
    expect(texts.prompt.startsWith(directive)).toBe(true);
    expect(texts.continuePrompt.startsWith(directive)).toBe(true);
    expect(texts.appendSystemPrompt).toContain(directive);
  });

  it.each(Object.entries(all))('%s also makes sense to a new session', (_, texts) => {
    expect(texts.prompt).toContain('work/formats.md');
    expect(texts.prompt).toContain('request.json');
    expect(texts.continuePrompt).toContain('work/formats.md');
  });
});

describe('the check after a run', () => {
  it('has nothing to repair in a good pack', () => {
    expect(reportOn(fixture())).toMatchObject({ errors: [], repair: null });
  });

  it('sends every error back to Claude', () => {
    const report = reportOn({ ...fixture(), glossary: null });
    expect(report.errors.length).toBeGreaterThan(0);
    for (const e of report.errors) expect(report.repair?.prompt).toContain(e);
  });

  it('cannot repair without a readable request', () => {
    const report = reportOn({ ...fixture(), request: '{' });
    expect(report.errors.length).toBeGreaterThan(0);
    expect(report.repair).toBeNull();
  });

  it('checks finished runs only, and goes on after one it cannot read', async () => {
    addRun('gone', 'checking');
    addRun('good', 'checking');
    addRun('running', 'running');
    native.readPackOutputs.mockImplementation((id: string) =>
      id === 'pack-gone' ? Promise.reject('This pack’s folder is missing.') : Promise.resolve(fixture()),
    );
    await checkFinishedRuns();
    expect(native.failCheck.mock.calls).toEqual([['gone', 'This pack’s folder is missing.']]);
    expect(native.finishCheck.mock.calls).toEqual([['good', expect.objectContaining({ errors: [] })]]);
  });

  it('never checks the same run twice at once, and looks again when asked meanwhile', async () => {
    addRun('a', 'checking');
    native.readPackOutputs.mockResolvedValue(fixture());
    native.finishCheck.mockImplementation(async (id: string) => {
      raw.prepare(`UPDATE runs SET status = 'done' WHERE id = ?`).run(id);
      if (id === 'a') {
        addRun('b', 'checking');
        void checkFinishedRuns();
      }
    });
    await Promise.all([checkFinishedRuns(), checkFinishedRuns()]);
    expect(native.finishCheck.mock.calls.map((c) => c[0])).toEqual(['a', 'b']);
  });
});

describe('starting a run', () => {
  it('says what its kind is for', async () => {
    native.readPackOutputs.mockResolvedValue({ ...fixture(), result: null });
    await makePack('p');
    await continuePack('p');
    await fixPack('p');
    expect(native.startRun.mock.calls.map((c) => c[1])).toEqual(['generate', 'continue', 'repair']);
    expect(native.startRun.mock.calls[2][2].prompt).toContain('out/result.json is missing');
  });

  it('does not start on a request it cannot read', async () => {
    native.readPackOutputs.mockResolvedValue({ ...fixture(), request: '{"title":1}' });
    for (const start of [makePack, continuePack, fixPack]) await expect(start('p')).rejects.toThrow('request.json');
    expect(native.startRun).not.toHaveBeenCalled();
  });
});

describe('changing a pack', () => {
  const now = { language: request.language.code, terms: request.termsLanguage?.code ?? null };

  beforeEach(() => {
    native.readPackOutputs.mockResolvedValue(fixture());
    native.lastChange.mockResolvedValue(null);
  });

  it('says what to change, where, and what to leave', async () => {
    await revisePack('p', { ...now, text: ' kürzer ', guide: true, exercises: false });
    const [id, kind, saved, languages, texts] = native.changePack.mock.calls[0];
    expect([id, kind, saved, languages]).toEqual(['p', 'revise', change, null]);
    expect(texts.prompt).toContain('in out/guide.md, verbatim: """kürzer"""');
    expect(texts.prompt).toContain('Leave out/exercises.json as it is.');
    expect(texts.prompt).not.toContain('Translate');
    // After the usage limit too.
    expect(texts.continuePrompt).toContain('"""kürzer"""');
  });

  it('a new language is a translation of everything, in every text', async () => {
    await revisePack('p', { language: 'en-GB', terms: null, text: '', guide: true, exercises: true });
    const [, , saved, languages, texts] = native.changePack.mock.calls[0];
    expect(saved).toMatchObject({ text: '', language: true, terms: request.termsLanguage !== null });
    expect(languages).toEqual({ language: { code: 'en-GB', name: 'English (UK)' }, termsLanguage: null });
    for (const text of [texts.prompt, texts.continuePrompt]) {
      expect(text.startsWith(languageDirective('en-GB', null))).toBe(true);
      expect(text).toContain('Translate every out/ file into English (UK) [en-GB]');
      expect(text).not.toContain('verbatim');
      expect(text).not.toContain('as it is.');
    }
    expect(texts.appendSystemPrompt).toContain('[en-GB]');
  });

  it('only other terms are no translation', async () => {
    await revisePack('p', { ...now, terms: 'fr-CH', text: '', guide: true, exercises: true });
    const { prompt } = native.changePack.mock.calls[0][4];
    expect(prompt).toContain('Français (Suisse) [fr-CH]');
    expect(prompt).not.toContain('Translate');
  });

  it('a new start makes the pack as the first time', async () => {
    await remakePack('p');
    expect(native.changePack.mock.calls[0][1]).toBe('generate');
    expect(native.changePack.mock.calls[0][4]).toEqual(generateTexts(request));
  });

  it('going on says an unfinished change again, and not a finished one', async () => {
    const at = '2026-11-29T10:00:00Z';
    native.lastChange.mockResolvedValue({ at, kind: 'revise', change });
    addRun('r', 'cancelled');
    raw.prepare(`UPDATE runs SET kind = 'revise', queued_at = ?`).run(at);
    await continuePack('pack-r');
    expect(native.startRun.mock.calls[0].slice(0, 2)).toEqual(['pack-r', 'continue']);
    expect(native.startRun.mock.calls[0][2].prompt).toContain('"""kürzer"""');

    raw.prepare(`UPDATE runs SET status = 'done'`).run();
    await continuePack('pack-r');
    expect(native.startRun.mock.calls[1][2]).toEqual(continueTexts(request));

    // A new start that was stopped goes on as a first one does.
    raw.prepare(`UPDATE runs SET status = 'failed'`).run();
    native.lastChange.mockResolvedValue({ at, kind: 'generate', change });
    await continuePack('pack-r');
    expect(native.startRun.mock.calls[2][2]).toEqual(continueTexts(request));
  });
});
