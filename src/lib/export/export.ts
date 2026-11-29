// Making a pack's exports (docs/SPEC.md, Exports), from its menu and by
// itself when a pack is ready. Rust decides where they go.

import { appInfo, exportCards, exportHtml, exportPdf, getSettings, readPackOutputs } from '@/lib/app/native';
import { settledLanguage, uiWords } from '@/lib/pack/language';
import { exercisesSchema, glossarySchema, requestSchema } from '@/lib/pack/schema';
import { readOutput, type RawPack } from '@/lib/pack/validate';
import { getPack, type PackRow } from '@/lib/store/packs';

import { flashcardsFile } from './cards';
import { exercisesHtml } from './html';

type Pack = Pick<PackRow, 'id' | 'title' | 'subject' | 'language'>;

/** Resolves to its place in the pack; null when the system's print panel took over (macOS). */
export function makePdf(pack: Pack, raw: RawPack): Promise<string | null> {
  const language = settledLanguage(pack.language, readOutput(raw.exercises, exercisesSchema));
  const name = `${pack.title} – ${uiWords(language).guideName}`;
  return exportPdf({ id: pack.id, name, title: pack.title, subject: pack.subject, language });
}

/** Resolves to its place in the pack. */
export async function makeHtml(pack: Pack, raw: RawPack, shuffle: boolean): Promise<string> {
  const file = readOutput(raw.exercises, exercisesSchema);
  if (!file) throw new Error('This pack has no exercises that can be exported.');
  const language = settledLanguage(pack.language, file);
  const html = exercisesHtml({ file, language, shuffle });
  return exportHtml(pack.id, `${pack.title} – ${uiWords(language).exercisesName}`, html);
}

/** Asks where to; false when that was cancelled. */
export async function makeCards(pack: Pack, raw: RawPack): Promise<boolean> {
  const glossary = readOutput(raw.glossary, glossarySchema);
  if (!glossary) throw new Error('This pack has no glossary that can be exported.');
  return exportCards(`${pack.title} – Flashcards`, flashcardsFile(pack.title, pack.subject, glossary));
}

/** Settings → new packs → export when ready. Both are tried, even when one fails. */
export async function autoExport(packId: string): Promise<void> {
  const settings = await getSettings();
  if (!settings.autoExport) return;
  const [pack, raw, info] = await Promise.all([getPack(packId), readPackOutputs(packId), appInfo()]);
  if (!pack) return;
  const wanted = readOutput(raw.request, requestSchema)?.outputs;
  const jobs: Promise<unknown>[] = [];
  // Elsewhere a print panel would open by itself.
  if (wanted?.guide && raw.guide?.trim() && info.platform === 'windows') jobs.push(makePdf(pack, raw));
  if (wanted?.exercises) jobs.push(makeHtml(pack, raw, settings.shuffleOptions));
  for (const job of await Promise.allSettled(jobs)) {
    if (job.status === 'rejected') console.error('Export when ready:', job.reason);
  }
}
