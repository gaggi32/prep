import { beforeEach, describe, expect, it } from 'vitest';

import { useDb } from './db';
import { getPack, listPacks, listSubjects, overlayPackFrom } from './packs';
import { testDb } from './testDb';

let raw: ReturnType<typeof testDb>['raw'];

beforeEach(() => {
  const t = testDb();
  raw = t.raw;
  useDb(t);
});

function addPack(id: string, examDate: string | null, updated: string) {
  raw
    .prepare(
      `INSERT INTO packs (id, slug, dir_name, title, subject, language, terms_language, exam_date, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'W&G', 'de-CH', 'en-GB', ?, 'ready', ?, ?)`,
    )
    .run(id, id, id, id, examDate, updated, updated);
}

describe('listPacks', () => {
  it('is empty on a first start', async () => {
    expect(await listPacks()).toEqual([]);
  });

  it('puts the next exam first and packs without one last, newest first', async () => {
    addPack('old', null, '2026-11-01T10:00:00Z');
    addPack('new', null, '2026-11-20T10:00:00Z');
    addPack('later', '2026-12-20', '2026-11-25T10:00:00Z');
    addPack('soon', '2026-12-01', '2026-11-02T10:00:00Z');
    const packs = await listPacks('2026-11-28');
    expect(packs.map((p) => p.id)).toEqual(['soon', 'later', 'new', 'old']);
    expect(packs[0]).toMatchObject({ language: 'de-CH', termsLanguage: 'en-GB', examDate: '2026-12-01', status: 'ready' });
  });

  it('does not keep a pack on top once its exam is over', async () => {
    addPack('over', '2026-11-27', '2026-11-01T10:00:00Z');
    addPack('none', null, '2026-11-20T10:00:00Z');
    addPack('today', '2026-11-28', '2026-11-02T10:00:00Z');
    expect((await listPacks('2026-11-28')).map((p) => p.id)).toEqual(['today', 'none', 'over']);
  });
});

describe('when a pack was last used', () => {
  it('is when it was changed or practised, whichever is later', async () => {
    addPack('p', null, '2026-11-01T10:00:00Z');
    const used = async () => (await getPack('p'))?.usedAt;
    expect(await used()).toBe('2026-11-01T10:00:00Z');
    const practise = raw.prepare(
      "INSERT INTO attempts (pack_id, exercise_id, slot, correct, answer, at) VALUES ('p', 'A1', 'q0', 1, 'x', ?)",
    );
    practise.run('2026-10-01T10:00:00.000Z');
    expect(await used()).toBe('2026-11-01T10:00:00Z');
    practise.run('2026-11-02T10:00:00.000Z');
    expect(await used()).toBe('2026-11-02T10:00:00.000Z');
  });
});

describe('getPack', () => {
  it('finds a pack by its id', async () => {
    addPack('p', null, 'n');
    expect(await getPack('p')).toMatchObject({ id: 'p', subject: 'W&G' });
    expect(await getPack("x' OR '1'='1")).toBeNull();
  });
});

describe('listSubjects', () => {
  it('names each subject once', async () => {
    addPack('a', null, 'n');
    addPack('b', null, 'n');
    addPack('c', null, 'n');
    raw.exec("UPDATE packs SET subject = 'recht' WHERE id = 'b'; UPDATE packs SET subject = '' WHERE id = 'c'");
    expect(await listSubjects()).toEqual(['recht', 'W&G']);
  });
});

describe('the schema', () => {
  it('drops a pack\'s attempts, practice and runs with it', () => {
    addPack('p', null, 'n');
    raw.exec(`
      INSERT INTO runs (id, pack_id, kind, status) VALUES ('r', 'p', 'generate', 'queued');
      INSERT INTO attempts (pack_id, exercise_id, slot, correct, answer, at) VALUES ('p', 'A1', '0', 1, 'x', 'n');
      INSERT INTO practice (pack_id, exercise_id, state_json) VALUES ('p', 'A1', '{}');
      DELETE FROM packs WHERE id = 'p';
    `);
    for (const table of ['runs', 'attempts', 'practice']) {
      expect(raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toMatchObject({ n: 0 });
    }
  });
});

describe('the pack the overlay practises', () => {
  const packs = [{ id: 'a' }, { id: 'b' }];
  it('is the one picked while it exists, else the first', () => {
    expect(overlayPackFrom('b', packs)).toEqual({ id: 'b' });
    expect(overlayPackFrom('gone', packs)).toEqual({ id: 'a' });
    expect(overlayPackFrom(null, packs)).toEqual({ id: 'a' });
    expect(overlayPackFrom(null, [])).toBeNull();
  });
});
