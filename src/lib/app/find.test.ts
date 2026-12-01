import { expect, it } from 'vitest';

import { fits, wordsOf } from './find';

it('finds every word, whatever its place, case and accents', () => {
  const found = (query: string) => fits(wordsOf(query), 'Übungen Versicherung', 'W&G', '2. Semester');
  for (const query of ['', '  ', 'ubung', 'ÜBUNG', 'w&g versich', 'semester übungen', 'U\u0308bung']) {
    expect(found(query), query).toBe(true);
  }
  for (const query of ['Recht', 'versicherung recht']) expect(found(query), query).toBe(false);
  expect(fits(wordsOf('strasse'), 'Straße') && fits(wordsOf('Straße'), 'strasse')).toBe(true);
});
