// What Prep says to Claude. Four kinds of run, all in the pack folder:
//   generate – a new pack from request.json + sources/
//   repair   – the pack check found errors; fix exactly those
//   revise   – the user asked for a change ("more exercises on E", "in English")
//   continue – a run was stopped before it was finished; go on with it
// All but generate resume the pack's session, but Claude Code deletes old ones,
// and then the run starts a new one: no text may count on Claude remembering.
// Rust spawns `claude` with fixed flags (docs/RUNNER.md); the UI only hands it
// the pack id and these two texts. The language lines go into both the prompt
// and the appended system prompt, so they survive compaction. A resumed run only
// gets the new system text with --system-prompt-snapshot off (RUNNER.md §2).

import { languageDirective } from '../pack/language';
import type { PackRequest } from '../pack/schema';

export const SKILL = 'prep:exam-prep-pack';

export type RunTexts = {
  prompt: string;
  /** Instead of `prompt` when the run goes on after the usage limit. */
  continuePrompt: string;
  appendSystemPrompt: string;
};

/** For a session that is new to the pack. */
const READ_FIRST =
  'If you have not worked on this pack in this conversation, read work/formats.md, request.json and the files in out/ first.';

function system(req: Pick<PackRequest, 'language' | 'termsLanguage'>): string {
  return [
    'You are running inside the Prep desktop app, headless, in one pack folder. Write files only in work/ and out/.',
    languageDirective(req.language.code, req.termsLanguage?.code ?? null),
    'Never switch to the language of the sources. If you notice a file or paragraph in another language, rewrite it.',
  ].join('\n');
}

/** `change`: the one that was not finished. */
function continuePrompt(req: PackRequest, change?: Change): string {
  if (change) {
    return [
      languageDirective(req.language.code, req.termsLanguage?.code ?? null),
      '',
      READ_FIRST,
      `Use the ${SKILL} skill. You were interrupted while changing the finished pack in this folder. Some of the change may be done already: look at the files in out/, keep what is good, and do the rest.`,
      ...changeLines(req, change),
    ].join('\n');
  }
  return [
    languageDirective(req.language.code, req.termsLanguage?.code ?? null),
    '',
    `Use the ${SKILL} skill. You were interrupted before this pack was finished. Read request.json and work/formats.md, look at what is already in work/ and out/, keep what is good, and go on from there.`,
    'If the last thing you were asked for in this conversation was a repair or a change, finish that. Otherwise finish the pack that request.json describes, following the wishes in it.',
    'Every file in out/ must be as work/formats.md specifies. Check them as the skill says, then stop.',
  ].join('\n');
}

export function continueTexts(req: PackRequest, change?: Change): RunTexts {
  const prompt = continuePrompt(req, change);
  return { appendSystemPrompt: system(req), continuePrompt: prompt, prompt };
}

export function generateTexts(req: PackRequest): RunTexts {
  const outputs = [req.outputs.guide && 'study guide', req.outputs.exercises && 'exercises'].filter(Boolean).join(' and ');
  return {
    appendSystemPrompt: system(req),
    continuePrompt: continuePrompt(req),
    prompt: [
      languageDirective(req.language.code, req.termsLanguage?.code ?? null),
      '',
      `Use the ${SKILL} skill. Build the exam prep pack that request.json describes: the ${outputs} for "${req.title}" from the files in sources/.`,
      'Read request.json and work/formats.md first. Follow the user\'s wishes in request.json.',
      req.wishes ? `The user's wishes, verbatim: """${req.wishes}"""` : null,
      'Write out/guide.md, out/exercises.json, out/coverage.json, out/glossary.json and out/result.json as work/formats.md specifies, check them as the skill says, then stop.',
    ]
      .filter((l) => l !== null)
      .join('\n'),
  };
}

export function repairTexts(req: PackRequest, errors: string[]): RunTexts {
  return {
    appendSystemPrompt: system(req),
    continuePrompt: continuePrompt(req),
    prompt: [
      languageDirective(req.language.code, req.termsLanguage?.code ?? null),
      '',
      READ_FIRST,
      `The Prep app checked the pack and found ${errors.length} problem${errors.length === 1 ? '' : 's'}. Fix exactly these in place (Edit), keep everything else as it is, re-check the same rules, then stop:`,
      ...errors.slice(0, 60).map((e, i) => `${i + 1}. ${e}`),
      errors.length > 60 ? `(and ${errors.length - 60} more of the same kinds)` : null,
    ]
      .filter((l) => l !== null)
      .join('\n'),
  };
}

/** What the user wants changed: `Change` in history.rs, which keeps it for a run that has to go on. */
export type Change = {
  /** As typed; may be empty with a new language. */
  text: string;
  /** What it is for. */
  guide: boolean;
  exercises: boolean;
  /** The language, or the one for technical terms, is a new one. */
  language: boolean;
  terms: boolean;
};

function changeLines(req: PackRequest, change: Change): string[] {
  const { text, guide, exercises, language, terms } = change;
  const files = [guide && 'out/guide.md', exercises && 'out/exercises.json'].filter(Boolean).join(' and ');
  const into =
    req.language.code === 'auto'
      ? 'the language most of the course materials are written in'
      : `${req.language.name} [${req.language.code}]`;
  const lines = [
    language &&
      `Translate every out/ file into ${into} (request.json was updated), also the language fields of out/exercises.json and out/result.json. Keep the structure, ids, numbers and anchors' meaning; anchors follow the new headings.`,
    terms &&
      (req.termsLanguage
        ? `Technical terms are now also wanted in ${req.termsLanguage.name} [${req.termsLanguage.code}] (request.json was updated): bring every {{term}} in out/guide.md and every alt in out/glossary.json in line, and add missing ones.`
        : 'Technical terms are no longer wanted in a second language (request.json was updated): remove every {{term}} from out/guide.md and every alt from out/glossary.json.'),
    text && `The change the user wants, in ${files || 'the pack'}, verbatim: """${text}"""`,
    // A translation goes through all of them.
    text && !language && !guide && 'Leave out/guide.md as it is.',
    text && !language && !exercises && 'Leave out/exercises.json as it is.',
    'Keep ids of exercises you do not change. Update coverage.json, glossary.json and result.json to match. Check as the skill says, then stop.',
  ];
  return lines.filter((l) => typeof l === 'string' && l !== '') as string[];
}

/** A change to a finished pack. With a new language, `req` already has it. */
export function reviseTexts(req: PackRequest, change: Change): RunTexts {
  return {
    appendSystemPrompt: system(req),
    continuePrompt: continuePrompt(req, change),
    prompt: [
      languageDirective(req.language.code, req.termsLanguage?.code ?? null),
      '',
      READ_FIRST,
      `Use the ${SKILL} skill. The pack in this folder is finished; the user wants it changed.`,
      ...changeLines(req, change),
    ].join('\n'),
  };
}
