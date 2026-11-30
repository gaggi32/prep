import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { FILE_TYPES, splitAnswer } from './files';
import { systemText } from './prompts';

const block = (name: string, text: string, fence = '````') => `${fence}file: ${name}\n${text}\n${fence}`;

describe('files in an answer', () => {
  it('are found between the texts, with code in them', () => {
    const inside = '# Velo\n\n```js\nx\n```';
    expect(splitAnswer(`Hier:\n\n${block('Velo Übersicht.md', inside)}\n\nUnd:\n${block('w.CSV', 'a,b')}`)).toEqual([
      { kind: 'text', text: 'Hier:\n' },
      { kind: 'file', name: 'Velo Übersicht.md', type: 'md', text: inside, done: true },
      { kind: 'text', text: '\nUnd:' },
      { kind: 'file', name: 'w.CSV', type: 'csv', text: 'a,b', done: true },
    ]);
    expect(splitAnswer(block('a.md', '````\nx\n````', '`````'))[0]).toMatchObject({ text: '````\nx\n````', done: true });
  });

  it('are not done while they are written, or when they were cut off', () => {
    expect(splitAnswer('````file: a.txt\nhalf')).toEqual([{ kind: 'file', name: 'a.txt', type: 'txt', text: 'half', done: false }]);
    expect(splitAnswer('````file: a.txt')).toMatchObject([{ text: '', done: false }]);
  });

  it('are only those of a type Prep saves; everything else stays text', () => {
    for (const text of [block('run.exe', 'x'), block('page.html', 'x'), block('noext', 'x'), '```file: a.md\nx\n```', 'plain', '```js\nx\n```']) {
      expect(splitAnswer(text)).toEqual([{ kind: 'text', text }]);
    }
    expect(splitAnswer('')).toEqual([]);
  });

  it('have the same types in Rust, and Claude is told how to write them', () => {
    const rust = readFileSync(new URL('../../../src-tauri/src/export.rs', import.meta.url), 'utf8');
    const types = /pub const FILE_TYPES: &\[&str\] = &\[([^\]]+)\]/.exec(rust)![1];
    expect([...types.matchAll(/"(\w+)"/g)].map((m) => m[1])).toEqual([...FILE_TYPES]);
    const example = /(````file: [\s\S]*?\n````)/.exec(systemText({ title: 'T', subject: '', termsLanguage: null }, 'de-CH'))![1];
    expect(splitAnswer(example)).toMatchObject([{ kind: 'file', type: 'md', done: true }]);
  });
});
