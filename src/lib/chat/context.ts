// What a question is about: a part of the pack, and perhaps a passage the
// student marked. The chat shows it and saves it with the question; prompts.ts
// says it to Claude.

import { z } from 'zod';

import type { GuideSection } from '@/lib/pack/markdown';
import type { CoverageFile, Exercise, ExercisesFile } from '@/lib/pack/schema';

const focusSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('pack') }),
  /** A `##` section of the guide; its anchor without "#". */
  z.object({ kind: z.literal('section'), id: z.string(), title: z.string() }),
  z.object({ kind: z.literal('exercise'), id: z.string(), title: z.string() }),
  z.object({ kind: z.literal('objective'), id: z.string(), title: z.string() }),
  /** A file by its place in the pack; `page` of a PDF. */
  z.object({ kind: z.literal('file'), path: z.string(), page: z.number().nullable() }),
]);
export type Focus = z.infer<typeof focusSchema>;

const contextSchema = z.object({ v: z.literal(1), focus: focusSchema, quote: z.string(), picked: z.boolean() });
export type ChatContext = {
  focus: Focus;
  /** The passage the student marked, or "". */
  quote: string;
  /**
   * The student chose it for the question. Otherwise it is just what was on
   * the screen, and a follow-up ("where is that?") can be about something else.
   */
  picked: boolean;
};

export const WHOLE_PACK: Focus = { kind: 'pack' };

/** A longer passage is better asked about as its section. */
export const MAX_QUOTE = 2000;

export const writeContext = ({ focus, quote, picked }: ChatContext): string =>
  JSON.stringify({ v: 1, focus, quote, picked });

/** A saved one; one that can't be read is about the whole pack. */
export function readContext(json: string | null): ChatContext {
  try {
    const found = contextSchema.safeParse(JSON.parse(json ?? ''));
    if (found.success) {
      const { focus, quote, picked } = found.data;
      return { focus, quote, picked };
    }
  } catch {
    /* not JSON */
  }
  return { focus: WHOLE_PACK, quote: '', picked: false };
}

const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1);

export function focusLabel(focus: Focus): string {
  switch (focus.kind) {
    case 'pack':
      return 'Whole pack';
    case 'section':
      return focus.title;
    case 'exercise':
    case 'objective':
      return `${focus.id} · ${focus.title}`;
    case 'file':
      return focus.page === null ? fileName(focus.path) : `${fileName(focus.path)}, page ${focus.page}`;
  }
}

/** The same thing, perhaps on another page. */
export const focusKey = (focus: Focus): string =>
  focus.kind === 'pack' ? 'pack' : `${focus.kind}:${focus.kind === 'file' ? focus.path : focus.id}`;

export const findExercise = (file: ExercisesFile | null, id: string): Exercise | undefined =>
  file?.sections.flatMap((s) => s.exercises).find((ex) => ex.id === id);

/** What a pack has to ask about. */
export type Parts = {
  sections: GuideSection[];
  exercises: ExercisesFile | null;
  coverage: CoverageFile | null;
  /** Their places in the pack. */
  files: string[];
};

export type FocusGroup = { title: string; items: Focus[] };

/** Everything that can be picked whose label has all words of `search`. */
export function focusGroups({ sections, exercises, coverage, files }: Parts, search: string): FocusGroup[] {
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const groups: FocusGroup[] = [
    {
      title: 'study guide',
      items: sections.filter((s) => s.id).map((s) => ({ kind: 'section', id: s.id, title: s.title })),
    },
    {
      title: 'exercises',
      items: (exercises?.sections ?? []).flatMap((s) =>
        s.exercises.map((ex): Focus => ({ kind: 'exercise', id: ex.id, title: ex.title })),
      ),
    },
    {
      title: 'objectives',
      items: (coverage?.objectives ?? []).map((o) => ({ kind: 'objective', id: o.id, title: o.text })),
    },
    {
      title: 'materials',
      items: files
        .filter((path) => path.startsWith('sources/'))
        .map((path) => ({ kind: 'file', path, page: null })),
    },
  ];
  return groups
    .map((g) => ({
      ...g,
      items: g.items.filter((f) => words.every((w) => focusLabel(f).toLowerCase().includes(w))),
    }))
    .filter((g) => g.items.length > 0);
}

// ------------------------------------------------------- links in an answer

/** Where a link in an answer leads. */
export type Target =
  | { kind: 'section'; id: string }
  | { kind: 'exercise'; id: string }
  | { kind: 'file'; path: string; page: number | null };

/** "#3-haftpflicht", "#ex:D1" and "#file:sources/Notes.pdf?page=4"; null for anything else. */
export function targetOf(href: string): Target | null {
  if (!href.startsWith('#')) return null;
  let to: string;
  try {
    to = decodeURIComponent(href.slice(1));
  } catch {
    return null;
  }
  if (to.startsWith('ex:')) return { kind: 'exercise', id: to.slice(3) };
  if (to.startsWith('file:')) {
    const [, path, page] = /^file:(.*?)(?:\?page=(\d{1,5}))?$/.exec(to) ?? [];
    return path ? { kind: 'file', path, page: Number(page) || null } : null;
  }
  return to ? { kind: 'section', id: to } : null;
}

/** Whether the pack has it: Claude can get a link wrong. */
export function hasTarget(target: Target | null, { sections, exercises, files }: Parts): boolean {
  switch (target?.kind) {
    case 'section':
      return sections.some((s) => s.anchors.includes(`#${target.id}`));
    case 'exercise':
      return findExercise(exercises, target.id) !== undefined;
    case 'file':
      return files.includes(target.path);
    default:
      return false;
  }
}

// ------------------------------------------------------------ ready questions

export type Ready = { label: string; text: string };

const ready = (label: string, text = label): Ready => ({ label, text });

/** Questions to start with. `checked`: how the exercise went, if it was checked. */
export function readyQuestions({ focus, quote }: ChatContext, checked: 'none' | 'mistakes' | 'right'): Ready[] {
  if (quote) {
    return [
      ready('Explain this'),
      ready('In simple words', 'Explain this in simple words.'),
      ready('Give an example', 'Give me an example of this.'),
      ready('Why does it matter?', 'Why does this matter, and how could the exam ask about it?'),
    ];
  }
  switch (focus.kind) {
    case 'section':
      return [
        ready('In simple words', 'Explain this section in simple words.'),
        ready('Give an example', 'Give me a concrete example for this section.'),
        ready('Common mistakes', 'What do people often get wrong here in the exam?'),
        ready('Quiz me', 'Quiz me on this section: one question at a time, and wait for my answer.'),
      ];
    case 'exercise':
      return [
        ...(checked === 'mistakes' ? [ready('Why was I wrong?', 'Where did I go wrong, and why?')] : []),
        ...(checked === 'none' ? [ready('Give me a hint', 'Give me a hint, but not the answer.')] : []),
        ready('How do I approach it?', 'How do I approach this kind of exercise, step by step?'),
        ready('Another one like it', 'Give me a similar exercise, and wait for my answer.'),
      ];
    case 'objective':
      return [
        ready('Teach me this', 'Teach me what I need to know for this objective.'),
        ready('Am I ready for it?', 'Looking at my results, how ready am I for this objective?'),
        ready('Quiz me', 'Quiz me on this objective: one question at a time, and wait for my answer.'),
      ];
    case 'file':
      return focus.page === null
        ? [
            ready('Summarise it', 'Summarise this file.'),
            ready('What matters for the exam?', 'What in this file matters for the exam?'),
            ready('Where is it in the guide?', 'Where in the study guide is what this file covers?'),
          ]
        : [
            ready('Explain this page'),
            ready('Summarise it', 'Summarise this page.'),
            ready('What matters for the exam?', 'What on this page matters for the exam?'),
          ];
    case 'pack':
      return [
        ready('What should I study next?', 'Looking at my results and the exam date, what should I study next?'),
        ready('Quiz me', 'Quiz me across the whole pack: one question at a time, and wait for my answer.'),
        ready('The most important points', 'What are the most important points of this pack?'),
      ];
  }
}
