import { beforeEach, describe, expect, it } from 'vitest';

import { useDb } from './db';
import { filePack, listFolders, makeFolder, removeFolder, renameFolder } from './folders';
import { getPack, listPacks } from './packs';
import { testDb } from './testDb';

beforeEach(() => {
  const t = testDb();
  useDb(t);
  for (const id of ['a', 'b']) {
    t.raw
      .prepare(
        `INSERT INTO packs (id, slug, dir_name, title, language, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'en-GB', 'ready', 'n', 'n')`,
      )
      .run(id, id, id, id);
  }
});

const names = async () => (await listFolders()).map((f) => f.name);
const folderOf = async (id: string) => (await getPack(id))?.folderId;

describe('folders', () => {
  it('can be empty, are sorted by name, and are there once whatever the case', async () => {
    const id = await makeFolder('  Übungen \n 10 ');
    await makeFolder('Übungen 9');
    expect(await names()).toEqual(['Übungen 9', 'Übungen 10']);
    expect(await makeFolder('übungen 10')).toBe(id);
    expect(await names()).toHaveLength(2);
  });

  it('need a name that is not too long', async () => {
    await expect(makeFolder('  ')).rejects.toThrow('Give the folder a name');
    await expect(makeFolder('x'.repeat(61))).rejects.toThrow('60 characters');
  });

  it('can be renamed, but not to the name of another', async () => {
    const id = await makeFolder('Term 1');
    await makeFolder('Term 2');
    await renameFolder(id, 'TERM 1');
    await expect(renameFolder(id, 'term 2')).rejects.toThrow('already is a folder “Term 2”');
    expect(await names()).toEqual(['TERM 1', 'Term 2']);
  });

  it('hold packs, which can move and come out, and stay when the folder goes', async () => {
    const one = await makeFolder('1');
    const two = await makeFolder('2');
    expect(await folderOf('a')).toBeNull();
    await filePack('a', one);
    await filePack('b', one);
    await filePack('a', two);
    expect((await listPacks()).map((p) => [p.id, p.folderId]).toSorted()).toEqual([
      ['a', two],
      ['b', one],
    ]);
    await filePack('b', null);
    expect(await folderOf('b')).toBeNull();
    await removeFolder(two);
    expect(await folderOf('a')).toBeNull();
    // Its id is in links, so it isn't used again.
    expect(await makeFolder('new')).toBeGreaterThan(two);
  });
});
