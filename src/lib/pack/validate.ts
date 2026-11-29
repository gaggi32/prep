// The pack check after every run. It reads what Claude wrote and returns
// `errors` (sent back to Claude for a repair round, so they are written for
// Claude: English, precise, with the place) and `warnings` (shown to the user).
// A pack with no errors is "ready"; one that still has errors after the
// repair rounds is "needs review" and opens anyway.

import { z } from 'zod';

import { evaluate, CalcError } from './calc';
import { clozeGaps, grade, maxPoints, solution, total } from './grade';
import { languageProblems } from './language';
import {
  coverageSchema, exercisesSchema, glossarySchema, requestSchema, resultSchema,
  type CoverageFile, type ExercisesFile, type GlossaryFile, type PackRequest, type ResultFile,
} from './schema';
import { slug } from './slug';

export type RawPack = {
  request: string;
  guide: string | null;
  exercises: string | null;
  coverage: string | null;
  glossary: string | null;
  result: string | null;
};

export type CheckedPack = {
  errors: string[];
  warnings: string[];
  request?: PackRequest;
  exercises?: ExercisesFile;
  coverage?: CoverageFile;
  glossary?: GlossaryFile;
  result?: ResultFile;
  anchors: string[];
};

export const BLOCKS = ['formula', 'tip', 'box', 'columns', 'checklist'] as const;

/** One file to show; null when it is missing or not as it should be (checkPack says why). */
export function readOutput<T>(raw: string | null, schema: z.ZodType<T>): T | null {
  return parseJson('', raw, schema, []) ?? null;
}

function parseJson<T>(file: string, raw: string | null, schema: z.ZodType<T>, errors: string[]): T | undefined {
  if (raw == null) {
    errors.push(`${file} is missing. Write it (see formats.md).`);
    return undefined;
  }
  let data: unknown;
  try {
    data = JSON.parse(raw.replace(/^﻿/, ''));
  } catch (e) {
    errors.push(`${file} is not valid JSON: ${(e as Error).message}. No comments, no trailing commas.`);
    return undefined;
  }
  const r = schema.safeParse(data);
  if (!r.success) {
    for (const issue of r.error.issues.slice(0, 25))
      errors.push(`${file} → ${issue.path.join('.') || '(root)'}: ${issue.message}`);
    return undefined;
  }
  return r.data;
}

function checkGuide(guide: string, req: PackRequest, errors: string[], warnings: string[]): string[] {
  const lines = guide.split(/\r?\n/);
  const h1 = lines.filter((l) => /^# /.test(l));
  const h2 = lines.filter((l) => /^## /.test(l));
  if (h1.length !== 1) errors.push(`out/guide.md must have exactly one "# Title" line (found ${h1.length}).`);
  if (h2.length < 3) errors.push(`out/guide.md needs at least 3 "## " sections (found ${h2.length}).`);
  const anchors = lines.filter((l) => /^#{2,3} /.test(l)).map((l) => '#' + slug(l.replace(/^#+ /, '')));

  let open: string | null = null;
  lines.forEach((l, i) => {
    const m = /^:::\s*(\w+)?/.exec(l);
    if (!m) return;
    if (m[1]) {
      if (open) errors.push(`out/guide.md line ${i + 1}: "::: ${m[1]}" opens inside "::: ${open}". Blocks do not nest; close the first with ":::".`);
      if (!(BLOCKS as readonly string[]).includes(m[1])) errors.push(`out/guide.md line ${i + 1}: unknown block "${m[1]}". Use ${BLOCKS.join(', ')}.`);
      open = m[1];
    } else {
      if (!open) errors.push(`out/guide.md line ${i + 1}: ":::" closes nothing.`);
      open = null;
    }
  });
  if (open) errors.push(`out/guide.md: a "::: ${open}" block is never closed with ":::".`);
  if (!req.termsLanguage && /\{\{.+?\}\}/.test(guide))
    errors.push('out/guide.md uses {{…}} terms but request.json has no termsLanguage. Remove them.');
  if (/<\/?(div|span|table|br|b|i|p|style|script)\b/i.test(guide))
    warnings.push('The guide contains HTML tags; the app does not render them.');
  return anchors;
}

function checkExercises(ex: ExercisesFile, errors: string[]) {
  const ids = new Set<string>();
  const sectionIds = new Set<string>();
  for (const sec of ex.sections) {
    if (sectionIds.has(sec.id)) errors.push(`out/exercises.json: section id "${sec.id}" is used twice.`);
    sectionIds.add(sec.id);
    for (const e of sec.exercises) {
      const at = `out/exercises.json → ${e.id}`;
      if (ids.has(e.id)) errors.push(`${at}: id is used twice.`);
      ids.add(e.id);
      if (!e.id.startsWith(sec.id)) errors.push(`${at}: id must start with its section's letter "${sec.id}".`);

      switch (e.kind) {
        case 'mc':
          e.questions.forEach((q, i) => {
            if (q.answer >= q.options.length) errors.push(`${at} question ${i + 1}: answer index ${q.answer} but only ${q.options.length} options (0-based).`);
            if (new Set(q.options).size !== q.options.length) errors.push(`${at} question ${i + 1}: two options are the same.`);
          });
          break;
        case 'tf':
          e.items.forEach((t, i) => {
            if (!t.answer && !t.fix) errors.push(`${at} statement ${i + 1}: false statements need a "fix".`);
          });
          break;
        case 'table':
          e.rows.forEach((row, r) => {
            if (row.answers.length !== e.columns.length)
              errors.push(`${at} row ${r + 1}: ${row.answers.length} answers for ${e.columns.length} columns.`);
            row.answers.forEach((a, c) => {
              const opts = e.columns[c]?.options ?? [];
              for (const v of Array.isArray(a) ? a : [a])
                if (!opts.includes(v)) errors.push(`${at} row ${r + 1}: "${v}" is not one of column ${c + 1}'s options (exact spelling).`);
            });
          });
          break;
        case 'form':
          e.fields.forEach((f, i) => {
            const fat = `${at} field ${i + 1}`;
            if (f.type === 'choice')
              for (const v of Array.isArray(f.answer) ? f.answer : [f.answer])
                if (!f.options.includes(v)) errors.push(`${fat}: answer "${v}" is not one of its options.`);
            if (f.type === 'keywords' && f.min > f.keywords.length) errors.push(`${fat}: min ${f.min} but only ${f.keywords.length} keywords.`);
            if (f.type === 'number' && f.calc) {
              try {
                const v = evaluate(f.calc);
                const tol = f.tolerance ?? 0.5;
                if (Math.abs(v - f.answer) > tol + 1e-9)
                  errors.push(`${fat}: calc "${f.calc}" gives ${v}, but answer is ${f.answer}. Fix whichever is wrong.`);
              } catch (err) {
                errors.push(`${fat}: calc cannot be evaluated (${err instanceof CalcError ? err.message : String(err)}).`);
              }
            }
          });
          break;
        case 'cloze': {
          const gaps = clozeGaps(e.text);
          if (gaps.length < 1) errors.push(`${at}: the text has no [[gap]].`);
          gaps.forEach((g) => {
            if (!e.bank.includes(g)) errors.push(`${at}: gap "${g}" is not in the bank (exact spelling).`);
          });
          break;
        }
        case 'open':
          break;
      }
      // The solution must score full points: catches anything the checks above missed.
      const t = total(grade(e, solution(e)));
      if (t.got !== maxPoints(e)) errors.push(`${at}: its own solution scores ${t.got}/${t.max}. An answer does not match its options.`);
    }
  }
  return ids;
}

function exerciseText(ex: ExercisesFile): string {
  const parts: string[] = [];
  for (const s of ex.sections)
    for (const e of s.exercises) {
      parts.push(e.title, e.lead ?? '', e.explain ?? '');
      if (e.kind === 'mc') e.questions.forEach((q) => parts.push(q.q, ...q.options));
      if (e.kind === 'tf') e.items.forEach((t) => parts.push(t.statement, t.fix ?? ''));
      if (e.kind === 'cloze') parts.push(e.text);
      if (e.kind === 'open') parts.push(e.question, e.model);
      if (e.kind === 'form') e.fields.forEach((f) => parts.push(f.label));
      if (e.kind === 'table') e.rows.forEach((r) => parts.push(r.label));
    }
  return parts.join('\n');
}

export function checkPack(raw: RawPack): CheckedPack {
  const errors: string[] = [];
  const warnings: string[] = [];
  const out: CheckedPack = { errors, warnings, anchors: [] };

  const req = parseJson('request.json', raw.request, requestSchema, errors);
  if (!req) return out; // the app wrote it; nothing else can be judged without it
  out.request = req;

  const result = parseJson('out/result.json', raw.result, resultSchema, errors);
  out.result = result;
  const lang = req.language.code === 'auto' ? result?.language ?? 'auto' : req.language.code;
  if (result && req.language.code !== 'auto' && result.language !== req.language.code)
    errors.push(`out/result.json → language is "${result.language}" but request.json asks for "${req.language.code}". Every file must be in ${req.language.name}.`);

  if (req.outputs.guide) {
    if (raw.guide == null || raw.guide.trim().length < 200) errors.push('out/guide.md is missing or almost empty.');
    else {
      out.anchors = checkGuide(raw.guide, req, errors, warnings);
      errors.push(...languageProblems('out/guide.md', raw.guide, lang));
    }
  }

  let exerciseIds = new Set<string>();
  if (req.outputs.exercises) {
    const ex = parseJson('out/exercises.json', raw.exercises, exercisesSchema, errors);
    if (ex) {
      out.exercises = ex;
      exerciseIds = checkExercises(ex, errors);
      if (ex.language !== lang && lang !== 'auto')
        errors.push(`out/exercises.json → language is "${ex.language}" but must be "${lang}".`);
      errors.push(...languageProblems('out/exercises.json (texts)', exerciseText(ex), lang));
    }
  }

  const cov = parseJson('out/coverage.json', raw.coverage, coverageSchema, errors);
  if (cov) {
    out.coverage = cov;
    const anchors = new Set(out.anchors);
    for (const o of cov.objectives) {
      if (req.outputs.guide && o.guide.length === 0) errors.push(`out/coverage.json → ${o.id}: no guide section covers this objective.`);
      if (req.outputs.exercises && o.exercises.length === 0) errors.push(`out/coverage.json → ${o.id}: no exercise practises this objective.`);
      for (const a of o.guide) if (req.outputs.guide && !anchors.has(a)) errors.push(`out/coverage.json → ${o.id}: anchor "${a}" matches no heading in out/guide.md (anchors: ${[...anchors].slice(0, 12).join(' ')}).`);
      for (const id of o.exercises) if (req.outputs.exercises && !exerciseIds.has(id)) errors.push(`out/coverage.json → ${o.id}: exercise "${id}" does not exist.`);
    }
  }

  const glo = parseJson('out/glossary.json', raw.glossary, glossarySchema, errors);
  if (glo) {
    out.glossary = glo;
    if (!req.termsLanguage && glo.terms.some((t) => t.alt)) warnings.push('The glossary has second-language terms although none was asked for.');
  }

  if (result) {
    warnings.push(...result.warnings);
  }
  return out;
}
