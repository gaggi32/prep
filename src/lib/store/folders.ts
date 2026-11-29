// The library's folders. They only arrange the library: a pack's own folder on
// disk stays where it is. A pack says which one it is in (PackRow.folderId).
// Only the main window shows them, so the overlay isn't told of changes.

import { db } from './db';

export type Folder = { id: number; name: string };

export const MAX_FOLDER_NAME = 60;

/** By name. */
export async function listFolders(): Promise<Folder[]> {
  const rows = await db().select<Folder>('SELECT id, name FROM folders');
  return rows.toSorted((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
}

/** A name as it is kept. Throws what is wrong with it. */
function checked(name: string): string {
  const clean = name.replace(/\s+/g, ' ').trim();
  if (!clean) throw new Error('Give the folder a name.');
  if (clean.length > MAX_FOLDER_NAME) throw new Error(`Keep folder names to ${MAX_FOLDER_NAME} characters.`);
  return clean;
}

/** The folder with this name, whatever its case (SQLite only knows that for a to z). */
async function called(name: string): Promise<Folder | undefined> {
  const key = name.toLowerCase();
  return (await listFolders()).find((f) => f.name.toLowerCase() === key);
}

/** Makes an empty folder, or finds the one with that name. Resolves to its id. */
export async function makeFolder(name: string): Promise<number> {
  const clean = checked(name);
  const there = await called(clean);
  if (there) return there.id;
  const [made] = await db().batch([{ sql: 'INSERT INTO folders (name) VALUES (?)', params: [clean] }]);
  return made.lastInsertId;
}

export async function renameFolder(id: number, name: string): Promise<void> {
  const clean = checked(name);
  const there = await called(clean);
  if (there && there.id !== id) throw new Error(`There already is a folder “${there.name}”.`);
  await db().batch([{ sql: 'UPDATE folders SET name = ? WHERE id = ?', params: [clean, id] }]);
}

/** Its packs stay, in no folder. */
export async function removeFolder(id: number): Promise<void> {
  await db().batch([{ sql: 'DELETE FROM folders WHERE id = ?', params: [id] }]);
}

/** Puts a pack in a folder, or with null in none. */
export async function filePack(packId: string, folderId: number | null): Promise<void> {
  await db().batch([
    folderId === null
      ? { sql: 'DELETE FROM filed WHERE pack_id = ?', params: [packId] }
      : {
          sql: `INSERT INTO filed (pack_id, folder_id) VALUES (?, ?)
                ON CONFLICT (pack_id) DO UPDATE SET folder_id = excluded.folder_id`,
          params: [packId, folderId],
        },
  ]);
}
