// The pack files as zod schemas: the contract between Claude (who writes
// out/*) and the app (which reads, checks, renders and exports them).
// resources/prep-plugin/skills/exam-prep-pack/formats.md describes the same
// shapes in words for Claude; change both together and bump `version`.

import { z } from 'zod';

const str = (max: number) => z.string().trim().min(1).max(max);
/** Inline Markdown (bold, italic, line breaks, "- " lines). */
const md = (max = 4000) => str(max);

export const LANGUAGE_CODE = /^(auto|[a-z]{2,3}(-[A-Z]{2})?)$/;
export const languageRef = z.object({
  code: z.string().regex(LANGUAGE_CODE),
  name: str(60),
});
export type LanguageRef = z.infer<typeof languageRef>;

// ---------------------------------------------------------------- request.json

export const DEPTHS = ['compact', 'normal', 'thorough'] as const;
export const AMOUNTS = ['fewer', 'normal', 'more'] as const;
/** What each amount means, counted in answers to give (SKILL.md section 3 says the same). */
export const AMOUNT_ANSWERS: Record<(typeof AMOUNTS)[number], string> = { fewer: '40–60', normal: '80–120', more: '150–200' };
export const SOURCE_ROLES = ['objectives', 'solutions', 'handout', 'notes', 'other', 'context'] as const;

export const requestSchema = z.object({
  format: z.literal('prep-request'),
  // 2: with files that are only context. Others stay 1, for older versions of Prep.
  version: z.union([z.literal(1), z.literal(2)]),
  title: str(200),
  subject: z.string().trim().max(100),
  language: languageRef,
  termsLanguage: languageRef.nullable(),
  depth: z.enum(DEPTHS),
  exerciseAmount: z.enum(AMOUNTS),
  outputs: z.object({ guide: z.boolean(), exercises: z.boolean() }),
  wishes: z.string().trim().max(4000),
  examDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  sources: z.array(z.object({ file: str(300), role: z.enum(SOURCE_ROLES) })).min(1).max(40),
});
export type PackRequest = z.infer<typeof requestSchema>;

// ------------------------------------------------------------ out/exercises.json

const common = {
  id: z.string().regex(/^[A-Z][0-9]{1,2}[a-z]?$/, 'id like "A1"'),
  title: str(160),
  objectives: z.array(z.string().regex(/^LZ\d{1,3}$/)).max(12).default([]),
  lead: md().optional(),
  hint: md(600).optional(),
  explain: md().optional(),
};

/** One accepted string, or several. */
const accepted = z.union([str(200), z.array(str(200)).min(1).max(6)]);

const mc = z.object({
  ...common,
  kind: z.literal('mc'),
  questions: z
    .array(
      z.object({
        q: md(800),
        options: z.array(str(400)).min(2).max(6),
        answer: z.number().int().min(0),
        explain: md(1200).optional(),
      }),
    )
    .min(1)
    .max(12),
});

const tf = z.object({
  ...common,
  kind: z.literal('tf'),
  items: z
    .array(z.object({ statement: md(600), answer: z.boolean(), fix: md(600).optional() }))
    .min(2)
    .max(14),
});

const table = z.object({
  ...common,
  kind: z.literal('table'),
  rowHead: z.string().trim().max(80).default(''),
  columns: z.array(z.object({ head: str(80), options: z.array(str(120)).min(2).max(14) })).min(1).max(4),
  rows: z.array(z.object({ label: md(400), answers: z.array(accepted).min(1).max(4) })).min(2).max(15),
});

export const numberField = z.object({
  type: z.literal('number'),
  label: md(400),
  answer: z.number().finite(),
  unit: z.string().trim().max(12).optional(),
  tolerance: z.number().min(0).max(1_000_000).optional(),
  calc: z.string().trim().max(300).optional(),
});
const choiceField = z.object({
  type: z.literal('choice'),
  label: md(400),
  options: z.array(str(200)).min(2).max(10),
  answer: accepted,
});
const textField = z.object({
  type: z.literal('text'),
  label: md(400),
  accept: z.array(str(120)).min(1).max(12),
  show: str(200),
});
const keywordsField = z.object({
  type: z.literal('keywords'),
  label: md(400),
  keywords: z.array(str(60)).min(2).max(30),
  min: z.number().int().min(1).max(10),
  show: str(300),
});
export const field = z.discriminatedUnion('type', [numberField, choiceField, textField, keywordsField]);
export type Field = z.infer<typeof field>;

const form = z.object({ ...common, kind: z.literal('form'), fields: z.array(field).min(1).max(10) });

const cloze = z.object({
  ...common,
  kind: z.literal('cloze'),
  bank: z.array(str(80)).min(3).max(24),
  text: md(4000),
});

const open = z.object({
  ...common,
  kind: z.literal('open'),
  question: md(2000),
  model: md(4000),
  rubric: z.array(str(200)).min(2).max(5).optional(),
});

export const exercise = z.discriminatedUnion('kind', [mc, tf, table, form, cloze, open]);
export type Exercise = z.infer<typeof exercise>;
export type ExerciseKind = Exercise['kind'];

export const exercisesSchema = z.object({
  format: z.literal('prep-exercises'),
  version: z.literal(1),
  language: z.string().regex(LANGUAGE_CODE),
  title: str(200),
  sections: z
    .array(z.object({ id: z.string().regex(/^[A-Z]$/), title: str(120), exercises: z.array(exercise).min(1).max(15) }))
    .min(1)
    .max(12),
});
export type ExercisesFile = z.infer<typeof exercisesSchema>;

// ------------------------------------------------------------ out/coverage.json

const anchor = z.string().regex(/^#[\p{L}\p{N}-]+$/u, 'anchor like "#1-risiko"');
export const coverageSchema = z.object({
  format: z.literal('prep-coverage'),
  version: z.literal(1),
  objectives: z
    .array(z.object({ id: z.string().regex(/^LZ\d{1,3}$/), text: str(400), guide: z.array(anchor).max(10), exercises: z.array(str(4)).max(30) }))
    .min(1)
    .max(60),
  terms: z.array(z.object({ term: str(120), guide: anchor.optional(), exercises: z.array(str(4)).max(30).default([]) })).max(200).default([]),
});
export type CoverageFile = z.infer<typeof coverageSchema>;

// ------------------------------------------------------------ out/glossary.json

export const glossarySchema = z.object({
  format: z.literal('prep-glossary'),
  version: z.literal(1),
  terms: z.array(z.object({ term: str(120), alt: str(120).optional(), definition: str(400) })).min(1).max(200),
});
export type GlossaryFile = z.infer<typeof glossarySchema>;

// -------------------------------------------------------------- out/result.json

export const resultSchema = z.object({
  format: z.literal('prep-result'),
  version: z.literal(1),
  language: z.string().regex(/^[a-z]{2,3}(-[A-Z]{2})?$/),
  summary: str(1200),
  supplemented: z.array(str(600)).max(30).default([]),
  teacherQuestions: z.array(str(600)).max(30).default([]),
  warnings: z.array(str(600)).max(30).default([]),
});
export type ResultFile = z.infer<typeof resultSchema>;
