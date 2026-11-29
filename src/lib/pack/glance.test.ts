import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { glance } from './glance';

describe('glance', () => {
  it('shows the title and the first sections', () => {
    const guide = readFileSync(new URL('../../../fixtures/bicycles/out/guide.md', import.meta.url), 'utf8');
    const g = glance(guide);
    expect(g.title).toMatch(/^Velo/);
    expect(g.sections).toHaveLength(4);
    expect(g.sections[0]).toMatch(/^1 /);
  });

  it('is plain text', () => {
    expect(glance('#  **Recht** `x` {{law}}\r\n## 1 _Regress_ {{recourse}}\n### Sub\n##\n')).toEqual({
      title: 'Recht x',
      sections: ['1 Regress'],
    });
    expect(glance('')).toEqual({ title: null, sections: [] });
  });
});
