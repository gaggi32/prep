import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { coverageRows } from './coverage';
import { formatNumber, parseNumber } from './grade';
import { LANGUAGES } from './language';
import { renderGuide, renderText } from './markdown';
import { resultOf, toneOf, type SavedExercise } from './results';
import { coverageSchema, exercisesSchema, type Exercise } from './schema';

const read = (p: string) => readFileSync(fileURLToPath(new URL(`../../../fixtures/bicycles/out/${p}`, import.meta.url)), 'utf8');
const html = (text: string, lang = 'de-CH') => renderGuide(text, lang).map((s) => s.html).join('');

describe('the guide', () => {
  const sections = renderGuide(read('guide.md'), 'de-CH');
  const coverage = coverageSchema.parse(JSON.parse(read('coverage.json')));
  const exercises = exercisesSchema.parse(JSON.parse(read('exercises.json')));

  it('has a piece per section, with the anchors coverage.json uses', () => {
    expect(sections).toHaveLength(7);
    expect(sections[0]).toMatchObject({ id: '', anchors: [] });
    expect(sections[0].html).toContain('<h1>Velo – Lerndoku</h1>');
    expect(sections[1]).toMatchObject({
      id: '1-aufbau-des-velos',
      title: '1 Aufbau des Velos',
    });
    const anchors = new Set(sections.flatMap((s) => s.anchors));
    const used = [...coverage.objectives.flatMap((o) => o.guide), ...coverage.terms.flatMap((t) => t.guide ?? [])];
    expect(used.filter((a) => !anchors.has(a))).toEqual([]);
    for (const a of anchors) expect(sections.some((s) => s.html.includes(`id="${a.slice(1)}"`)), a).toBe(true);
  });

  it('leaves no block, column or term marks, and every piece is whole', () => {
    for (const s of sections) {
      expect(s.html).not.toMatch(/:::|\+\+\+|\{\{|\}\}/);
      for (const tag of ['div', 'table', 'ul', 'span'])
        expect(s.html.split(`<${tag}`).length, `${s.title} <${tag}>`).toBe(s.html.split(`</${tag}>`).length);
    }
  });

  it('draws the blocks', () => {
    expect(html('::: formula **A** = B {{area}}\nx\n:::')).toContain(
      '<div class="g-formula"><div class="g-title"><strong>A</strong> = B <span class="g-term">(area)</span></div>',
    );
    expect(html('::: tip\nx\n:::')).toContain('Prüfungstipp: </span>');
    expect(html('::: tip\nx\n:::', 'fr-CH')).toContain('Conseil pour l’examen: </span>');
    expect(html('::: checklist\n- a\n:::')).toContain('<div class="g-checklist">\n<ul>');
    expect(html('::: nothing\nx\n:::')).toContain('::: nothing');
  });

  it('splits columns at "+++", also after a list, and only there', () => {
    const two = html('::: columns\n- a\n- b\n+++\nc\n+++\nd\n:::\n\nx\n+++\ny');
    expect(two.match(/class="g-box"/g)).toHaveLength(3);
    expect(two).toContain('</ul>\n</div><div class="g-box">');
    expect(two).toContain('x<br>\n+++<br>\ny');
  });

  it('gives equal headings their own anchors', () => {
    expect(renderGuide('## A\n### B\n## C\n### B', 'en-GB').flatMap((s) => s.anchors)).toEqual(['#a', '#b', '#c', '#b-2']);
  });

  it('lets nothing through but text and links inside the guide', () => {
    const out = html(
      '<img src=x onerror=alert(1)>\n\n[a](https://evil.example) [b](#b) <https://evil.example/c> ![p](https://evil.example/p.png)\n\n' +
        '{{<b>x</b>}}\n\n::: box <i>t</i>\nx\n:::\n\n[j](javascript:alert(1))',
    );
    expect(out).not.toMatch(/<img|<b>|<i>|href="(?!#)/);
    expect(out).toContain('<span>a</span> <a href="#b">b</a>');
    expect(out).toContain('(&lt;b&gt;x&lt;/b&gt;)');
  });

  it('says what covers each objective, and how that went', () => {
    const anchors = new Set(sections.flatMap((s) => s.anchors));
    const all = exercises.sections.flatMap((s) => s.exercises);
    const checked = (id: string, got: number): [string, SavedExercise] => {
      const ex = all.find((e) => e.id === id)!;
      const keys = ex.kind === 'open' ? ['self'] : ['r0c0'];
      return [id, { answers: {}, checked: Object.fromEntries(keys.map((k) => [k, { got, answer: 'x' }])) }];
    };
    const rows = coverageRows(coverage, anchors, exercises, new Map([checked('E3', 1)]));
    expect(rows.objectives).toHaveLength(6);
    expect(rows.terms).toHaveLength(12);
    expect([...rows.objectives, ...rows.terms].filter((r) => !r.guide.length || !r.exercises.length)).toEqual([]);
    expect(rows.objectives[0]).toMatchObject({ id: 'LZ1', guide: ['#5-das-passende-velo'], tone: 'partly' });
    expect(rows.objectives[0].exercises.map((e) => [e.id, e.tone])).toEqual([['E2', 'none'], ['E3', 'partly']]);
    // What isn't there is a gap, not a dead link.
    const bare = coverageRows(coverage, new Set(), null, new Map());
    expect(bare.objectives.every((r) => r.guide.length === 0 && r.exercises.length === 0 && r.tone === 'none')).toBe(true);
  });
});

describe('text in exercises', () => {
  it('knows bold, italic, line breaks and "- " lines, and nothing else', () => {
    expect(renderText('**a** *b*\nc')).toBe('<span><strong>a</strong> <em>b</em><br>\nc</span>');
    expect(renderText('x:\n- a\n- **b**\ny')).toBe('<span>x:</span><ul><li>a</li><li><strong>b</strong></li></ul><span>y</span>');
    expect(renderText('3. Säule')).toBe('<span>3. Säule</span>');
    expect(renderText('# a `b` [c](https://x.example) <i>d</i>')).toBe(
      '<span># a `b` [c](https://x.example) &lt;i&gt;d&lt;/i&gt;</span>',
    );
    expect(renderText('2 * 3 * 4')).toBe('<span>2 * 3 * 4</span>');
  });
});

describe('numbers as a language writes them', () => {
  it('shows them its way', () => {
    expect(formatNumber(18000, 'de-CH')).toBe("18'000");
    expect(formatNumber(62.5, 'fr-CH')).toBe('62,5');
    expect(formatNumber(-1234567.25, 'en-GB')).toBe('-1,234,567.25');
    expect(formatNumber(1234.5, 'de-DE')).toBe('1.234,5');
  });
  it('and takes the shown number as an answer', () => {
    for (const { code } of [...LANGUAGES, { code: 'fr' }])
      for (const n of [0, 0.125, 0.5, 62.5, 999, 1000, -250, 18000, 1234.5, 1234567, 1234567.25])
        expect(parseNumber(formatNumber(n, code)), `${code} ${n}`).toBe(n);
  });
});

describe('results', () => {
  const ex: Exercise = {
    id: 'A1', kind: 'tf', title: 't', objectives: [],
    items: [{ statement: 'a', answer: true }, { statement: 'b', answer: true }],
  };
  it('count what was checked, and only slots that exist', () => {
    const one = { got: 1, answer: 'true' };
    expect(resultOf(ex)).toEqual({ got: 0, max: 0, done: false });
    expect(resultOf(ex, { t1: one, t7: one })).toEqual({ got: 1, max: 1, done: false });
    expect(resultOf(ex, { t0: { got: 5, answer: '' }, t1: one })).toEqual({ got: 2, max: 2, done: true });
  });
  it('have a colour', () => {
    expect([[0, 0], [2, 2], [1, 2], [1, 3]].map(([got, max]) => toneOf({ got, max }))).toEqual(['none', 'right', 'partly', 'wrong']);
  });
});
