import { describe, expect, it } from 'vitest';

import { score, wanted } from './find';

/** At least half of it. */
const MATCH = 0.5;

const of = (description: string, texts: string[], type = '') => score(wanted(description), texts, type);

describe('what the user describes', () => {
  it('is only the words that count', () => {
    expect(wanted('Bitte suche alle Lernziele für die Woche 3 als PDF')).toEqual(['lernziele', 'woche', '3', 'pdf']);
    expect(wanted('Find all the slides about gears')).toEqual(['slides', 'gears']);
    expect([wanted(''), wanted('finde alles für mich bitte').length < 2]).toEqual([[], true]);
  });

  it('fits other forms of a word, and German compounds', () => {
    expect(of('gears', ['Gear overview'])).toBeGreaterThanOrEqual(MATCH);
    expect(of('Übungen', ['Uebungen', 'Übung 1'])).toBeGreaterThanOrEqual(MATCH);
    expect(of('Lernziele', ['VeloLernziele_2026.pdf'])).toBeGreaterThanOrEqual(MATCH);
    expect(of('Lernziele', ['Velolernziele'])).toBeGreaterThanOrEqual(MATCH);
    expect(of('art', ['Start'])).toBe(0);
    expect(of('Woche 1', ['Woche 10'])).toBe(0.5);
  });

  it('can be a kind of file', () => {
    expect(of('Folien', ['x'], 'pptx')).toBe(1);
    expect(of('pictures of wheels', ['Wheel'], 'png')).toBeGreaterThan(0.8);
    expect(of('videos', ['x'], 'mp4')).toBe(1);
    expect(of('pdf', ['x'], 'docx')).toBe(0);
  });

  it('ranks by how much fits, and is nothing without a description', () => {
    const description = 'learning objectives week 3';
    const [best, some, none] = [['Learning objectives', 'Week 3'], ['Week 3'], ['Imprint']].map((t) => of(description, t));
    expect(best).toBe(1);
    expect(best! > some! && some! > none!).toBe(true);
    expect(of('', ['anything'])).toBe(0);
  });
});
