import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { evaluate, CalcError } from './calc';
import { grade, maxPoints, norm, parseNumber, solution, solutionText, total, fieldCorrect } from './grade';
import { detectLanguage, languageDirective, languageProblems, uiWords } from './language';
import { exercisesSchema, requestSchema, type Exercise, type Field } from './schema';
import { slug } from './slug';
import { checkPack, type RawPack } from './validate';

const fx = (p: string) => fileURLToPath(new URL(`../../../fixtures/bicycles/${p}`, import.meta.url));
const read = (p: string) => readFileSync(fx(p), 'utf8');
const fixture = (): RawPack => ({
  request: read('request.json'),
  guide: read('out/guide.md'),
  exercises: read('out/exercises.json'),
  coverage: read('out/coverage.json'),
  glossary: read('out/glossary.json'),
  result: read('out/result.json'),
});
const allExercises = (): Exercise[] =>
  exercisesSchema.parse(JSON.parse(read('out/exercises.json'))).sections.flatMap((s) => s.exercises);

describe('calc', () => {
  it('does arithmetic with precedence, parentheses and functions', () => {
    expect(evaluate('48/16*2*80')).toBe(480);
    expect(evaluate("12'000 * 30'000 / 40'000")).toBe(9000);
    expect(evaluate('800*(0.25+0.5+0.75)')).toBeCloseTo(1200);
    expect(evaluate('min((9000-500)*0.2, 600)')).toBe(600);
    expect(evaluate('-3 + 5')).toBe(2);
    expect(evaluate('round(2/3, 2)')).toBe(0.67);
  });
  it('refuses anything that is not arithmetic', () => {
    expect(() => evaluate('alert(1)')).toThrow(CalcError);
    expect(() => evaluate('1/0')).toThrow(CalcError);
    expect(() => evaluate('2 +')).toThrow(CalcError);
    expect(() => evaluate('process.exit()')).toThrow(CalcError);
  });
});

describe('typed answers', () => {
  it('reads numbers the way students type them', () => {
    for (const s of ["18'000", '18000', '18000.-', 'CHF 18’000', '18 000', 'Fr. 18000', '18.000', '18,000'])
      expect(parseNumber(s), s).toBe(18000);
    expect(parseNumber('62,5 %')).toBe(62.5);
    expect(parseNumber('62.5')).toBe(62.5);
    expect(parseNumber('abc')).toBeNaN();
    expect(parseNumber('')).toBeNaN();
  });
  it('ignores case, spaces, hyphens and umlaut spelling', () => {
    expect(norm('Bonus-Malus-System')).toBe(norm('bonus malus system'));
    expect(norm('Rückgriff')).toBe(norm('Rueckgriff'));
    expect(norm('Prämie')).toBe('praemie');
  });
  it('every solution that is shown is right when it is typed', () => {
    const all = exercisesSchema.parse(JSON.parse(read('out/exercises.json'))).sections.flatMap((s) => s.exercises);
    let typed = 0;
    for (const ex of all)
      if (ex.kind === 'form')
        ex.fields.forEach((f, i) => {
          if (f.type === 'choice') return;
          typed++;
          expect(fieldCorrect(f, solutionText(ex, `f${i}`, 'de-CH')), `${ex.id} field ${i + 1}`).toBe(true);
        });
    expect(typed).toBeGreaterThan(15);
    expect(fieldCorrect({ type: 'text', label: 'x', accept: ['a'], show: '…' }, '')).toBe(false);
  });
  it('takes the unit of the field after a number, and no other', () => {
    const f: Field = { type: 'number', label: 'x', answer: 6, unit: 'm' };
    for (const right of ['6', '6 m', '6m', ' 6 M ', '6,0 m']) expect(fieldCorrect(f, right), right).toBe(true);
    for (const wrong of ['6 km', 'm', '', '7 m', '6 m m']) expect(fieldCorrect(f, wrong), wrong).toBe(false);
    expect(fieldCorrect({ ...f, unit: undefined }, '6 m')).toBe(false);
    expect(fieldCorrect({ ...f, unit: 'km/h' }, '6 km/h')).toBe(true);
  });
  it('keywords need the minimum number of distinct hits', () => {
    const f: Field = { type: 'keywords', label: 'x', keywords: ['feuer', 'brand', 'wasser'], min: 2, show: '' };
    expect(fieldCorrect(f, 'Feuer und Wasser')).toBe(true);
    expect(fieldCorrect(f, 'Feuer, Feuer')).toBe(false);
  });
});

describe('the fixture', () => {
  it('passes the pack check with no errors', () => {
    const r = checkPack(fixture());
    expect(r.errors).toEqual([]);
    expect(r.exercises?.sections).toHaveLength(5);
  });

  it('every exercise scores full points with its own solution, and zero when empty', () => {
    const exs = allExercises();
    expect(exs).toHaveLength(15);
    for (const ex of exs) {
      expect(total(grade(ex, solution(ex))).got, ex.id).toBe(maxPoints(ex));
      expect(total(grade(ex, {})).got, ex.id).toBe(0);
    }
  });

  it('every calc gives its answer', () => {
    for (const ex of allExercises())
      if (ex.kind === 'form')
        for (const f of ex.fields)
          if (f.type === 'number' && f.calc) expect(evaluate(f.calc), `${ex.id} ${f.calc}`).toBeCloseTo(f.answer, 1);
  });

  it('reads as Swiss German', () => {
    expect(detectLanguage(read('out/guide.md')).base).toBe('de');
    expect(languageProblems('guide', read('out/guide.md'), 'de-CH')).toEqual([]);
  });
});

describe('request.json', () => {
  const request = JSON.parse(fixture().request ?? '');
  const withContext = { ...request, version: 2, sources: [...request.sources, { file: 'sources/Old exam.pdf', role: 'context' }] };

  it('can have files that are only context, and the old version still works', () => {
    expect(requestSchema.parse(withContext).sources.at(-1)?.role).toBe('context');
    expect(requestSchema.parse(request).version).toBe(1);
    expect(requestSchema.safeParse({ ...request, version: 3 }).success).toBe(false);
  });
});

describe('the pack check catches what Claude gets wrong', () => {
  const broken = (edit: (p: RawPack) => RawPack) => checkPack(edit(fixture())).errors.join('\n');
  const editJson = (raw: string | null, f: (o: any) => void) => {
    const o = JSON.parse(raw!);
    f(o);
    return JSON.stringify(o);
  };

  it('an mc answer outside its options', () => {
    const e = broken((p) => ({ ...p, exercises: editJson(p.exercises, (o) => (o.sections[0].exercises[0].questions[0].answer = 9)) }));
    expect(e).toMatch(/A1 question 1: answer index 9/);
  });
  it('a calc that does not give the answer', () => {
    const e = broken((p) => ({ ...p, exercises: editJson(p.exercises, (o) => {
      const d1 = o.sections[3].exercises[0];
      d1.fields[2].answer = 600;
    }) }));
    expect(e).toMatch(/D1 field 3: calc "48\/16\*2\*80" gives 480, but answer is 600/);
  });
  it('a table answer that is not an option', () => {
    const e = broken((p) => ({ ...p, exercises: editJson(p.exercises, (o) => (o.sections[1].exercises[0].rows[0].answers[0] = 'Schotter')) }));
    expect(e).toMatch(/B1 row 1: "Schotter" is not one of column 1's options/);
  });
  it('a cloze gap missing from the bank', () => {
    const e = broken((p) => ({ ...p, exercises: editJson(p.exercises, (o) => (o.sections[0].exercises[3].text += ' [[Klingel]]')) }));
    expect(e).toMatch(/A4: gap "Klingel" is not in the bank/);
  });
  it('the wrong language', () => {
    const e = broken((p) => ({ ...p, result: editJson(p.result, (o) => (o.language = 'en-GB')) }));
    expect(e).toMatch(/result.json → language is "en-GB" but request.json asks for "de-CH"/);
    const en = broken((p) => ({ ...p, guide: p.guide + '\n\n' + 'The bicycle is in the shop and the chain is ready for it. This is what you need to know for the exam and it is not difficult if you read the tables. '.repeat(80) }));
    expect(en).toMatch(/guide.md reads as "en"/);
  });
  it('an ß in a de-CH pack', () => {
    const e = broken((p) => ({ ...p, guide: p.guide!.replace('Grösse', 'Größe').replace('grössere', 'größere') }));
    expect(e).toMatch(/contains "ß"/);
  });
  it('a coverage anchor that matches no heading, and an unknown exercise', () => {
    const e = broken((p) => ({ ...p, coverage: editJson(p.coverage, (o) => {
      o.objectives[0].guide = ['#99-gibts-nicht'];
      o.objectives[0].exercises = ['Z9'];
    }) }));
    expect(e).toMatch(/LZ1: anchor "#99-gibts-nicht" matches no heading/);
    expect(e).toMatch(/LZ1: exercise "Z9" does not exist/);
  });
  it('an unclosed or nested block and invalid JSON', () => {
    expect(broken((p) => ({ ...p, guide: p.guide + '\n::: tip\nOffen\n' }))).toMatch(/never closed/);
    expect(broken((p) => ({ ...p, exercises: p.exercises!.replace(/\}\s*$/, ',}') }))).toMatch(/not valid JSON/);
  });
});

describe('language plumbing', () => {
  it('slugs headings the same way for the renderer and coverage', () => {
    expect(slug('1 Aufbau und Teile des Velos')).toBe('1-aufbau-und-teile-des-velos');
    expect(slug('Risiko {{risk}}')).toBe('risiko');
    expect(slug('9 Checkliste Lernziele – kann ich …')).toBe('9-checkliste-lernziele-kann-ich');
  });
  it('says the language in English and in the language itself', () => {
    const d = languageDirective('de-CH', 'en-GB');
    expect(d).toMatch(/OUTPUT LANGUAGE: Deutsch \(Schweiz\) \[de-CH\]/);
    expect(d).toMatch(/nie «ß»/);
    expect(d).toMatch(/English \(UK\)/);
    expect(languageDirective('fr-CH', null)).toMatch(/Rédige tous les fichiers en français/);
    expect(languageDirective('auto', null)).toMatch(/Detect it first/);
  });
  it('words the exercise view in the pack language', () => {
    expect(uiWords('de-CH').check).toBe('Prüfen');
    expect(uiWords('fr-CH').showSolution).toBe('Afficher la solution');
    expect(uiWords('xx').check).toBe('Check');
  });
});
