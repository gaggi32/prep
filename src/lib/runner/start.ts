// Starting runs: each reads the pack's job and says the matching texts.

import { changePack, lastChange, readPackOutputs, startRun } from '@/lib/app/native';
import { languageRefOf } from '@/lib/pack/language';
import { requestSchema, type PackRequest } from '@/lib/pack/schema';
import type { RawPack } from '@/lib/pack/validate';
import { ApiError } from '@/lib/store/errors';
import { finishedSince } from '@/lib/store/runs';

import { reportOn } from './check';
import { continueTexts, generateTexts, reviseTexts, type Change } from './prompts';

function requestOf(raw: RawPack): PackRequest {
  try {
    return requestSchema.parse(JSON.parse(raw.request.replace(/^﻿/, '')));
  } catch {
    throw new ApiError('This pack’s request.json can’t be read.', 422);
  }
}

/** A new pack from its materials. */
export async function makePack(id: string): Promise<void> {
  await startRun(id, 'generate', generateTexts(requestOf(await readPackOutputs(id))));
}

/** Go on with a run that stopped early. A change is said again: Claude may not remember it. */
export async function continuePack(id: string): Promise<void> {
  const req = requestOf(await readPackOutputs(id));
  const last = await lastChange(id);
  const unfinished = last?.kind === 'revise' && !(await finishedSince(id, last.at));
  await startRun(id, 'continue', continueTexts(req, unfinished ? last.change : undefined));
}

export type Wanted = Pick<Change, 'text' | 'guide' | 'exercises'> & { language: string; terms: string | null };

/** Change a pack that has been made. */
export async function revisePack(id: string, wanted: Wanted): Promise<void> {
  const req = requestOf(await readPackOutputs(id));
  const language = wanted.language !== req.language.code;
  const terms = wanted.terms !== (req.termsLanguage?.code ?? null);
  const languages = {
    language: language ? languageRefOf(wanted.language) : req.language,
    termsLanguage: terms ? (wanted.terms ? languageRefOf(wanted.terms) : null) : req.termsLanguage,
  };
  const { guide, exercises } = wanted;
  const change = { text: wanted.text.trim(), guide, exercises, language, terms };
  const texts = reviseTexts({ ...req, ...languages }, change);
  await changePack(id, 'revise', change, language || terms ? languages : null, texts);
}

/** Make a pack that has been made once more, from nothing but its materials. */
export async function remakePack(id: string): Promise<void> {
  const req = requestOf(await readPackOutputs(id));
  const change = { text: '', guide: true, exercises: true, language: false, terms: false };
  await changePack(id, 'generate', change, null, generateTexts(req));
}

/** One more repair run, for the errors the pack has now. */
export async function fixPack(id: string): Promise<void> {
  const raw = await readPackOutputs(id);
  requestOf(raw);
  // Fixed by hand meanwhile: a run that looks it over and changes nothing
  // would be a waste, but only a run's check can make the pack ready.
  const { repair } = reportOn(raw);
  await startRun(id, 'repair', repair ?? continueTexts(requestOf(raw)));
}
