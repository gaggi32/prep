import { describe, expect, it } from 'vitest';

import { guessRole, guessTitle, languageHint, type SourceRole } from './materials';

describe('guessRole', () => {
  it.each<[string, SourceRole]>([
    // With a class code and a chapter.
    ['Biology_Lernziele_XY12b.pdf', 'objectives'],
    ['BIO_Kap_4_Loesungen.pdf', 'solutions'],
    ['Biology_XY12b_solution.pdf', 'solutions'],
    ['Learning objectives.docx', 'objectives'],
    ['LernzieleRecht.pdf', 'objectives'],
    ['LZ Recht.pdf', 'objectives'],
    ['objectifs.pdf', 'objectives'],
    ['Lösungen Kapitel 3.pdf', 'solutions'],
    // As macOS writes umlauts.
    ['Lösungen.pdf'.normalize('NFD'), 'solutions'],
    ['LÖSUNG.PDF', 'solutions'],
    ['Corrigé.pdf', 'solutions'],
    ['answers.txt', 'solutions'],
    ['Lösungen Lernziele.pdf', 'objectives'],
    ['Notizen 12.11.md', 'notes'],
    ['my notes.txt', 'notes'],
    ['Zusammenfassung.docx', 'notes'],
    ['Handout Marketing.pdf', 'handout'],
    ['AB_3.pdf', 'handout'],
    ['Woche 4.pptx', 'handout'],
    ['Notizen.pptx', 'notes'],
    ['scan001.jpg', 'other'],
    // Parts of other words.
    ['Banknotes.pdf', 'other'],
    ['Abo.pdf', 'other'],
    ['Auslöser.pdf', 'other'],
    ['Description.pdf', 'other'],
  ])('%s is %s', (name, role) => {
    expect(guessRole(name)).toBe(role);
  });
});

describe('guessTitle', () => {
  const title = (...names: string[]) => guessTitle(names.map((name) => ({ name, role: guessRole(name) })));

  it('takes what the objectives are about', () => {
    expect(title('BIO_Kap_4_Loesungen.pdf', 'Biology_Lernziele_XY12b.pdf')).toBe('Biology');
    expect(title('Lernziele Übungen zum Obligationenrecht.pdf')).toBe('Übungen zum Obligationenrecht');
    expect(title('Learning objectives - marketing mix (final).docx')).toBe('Marketing mix');
    expect(title('LernzieleVersicherungen.pdf')).toBe('Versicherungen');
  });

  it('goes on to the next file when a name says nothing', () => {
    expect(title('Lernziele_XY12b.pdf', 'Kapitel 3.pdf', 'Recht Handout.pdf')).toBe('Recht');
    expect(title('Lernziele.pdf', 'scan 2026.jpg')).toBe('');
    expect(title('Pasted 09.05.07.png')).toBe('');
    expect(title()).toBe('');
  });

  it('fits a request', () => {
    expect(title(`${'wort '.repeat(100)}.pdf`).length).toBeLessThanOrEqual(200);
  });
});

describe('languageHint', () => {
  const english = 'The insurance company pays for the damage that is caused by the insured person, and it is not liable if the person acted on purpose.';
  const german = 'Die Versicherung bezahlt den Schaden, wenn der Versicherte nicht mit Absicht gehandelt hat, und die Prämie wird auf das neue Jahr angepasst.';

  it('says when the materials are in another language than the pack', () => {
    expect(languageHint([english], 'de-CH')).toBe('Your materials look English. The pack will be in Deutsch (Schweiz).');
    expect(languageHint(['', german], 'en-GB')).toBe('Your materials look German. The pack will be in English (UK).');
  });

  it('says nothing when they match, the pack follows them, or it is not clear', () => {
    expect(languageHint([german], 'de-DE')).toBeNull();
    expect(languageHint([english], 'auto')).toBeNull();
    expect(languageHint(['Insurance the'], 'de-CH')).toBeNull();
    expect(languageHint([], 'de-CH')).toBeNull();
  });
});
