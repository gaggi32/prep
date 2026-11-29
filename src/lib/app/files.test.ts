import { describe, expect, it } from 'vitest';

import { decodeText, groupFiles, isOpenable, previewOf } from './files';

describe('isOpenable', () => {
  it('is for documents and pictures only', () => {
    for (const ok of ['sources/a.pdf', 'sources/A.PDF', 'out/guide.md', 'sources/v1.2 notes.docx']) {
      expect(isOpenable(ok), ok).toBe(true);
    }
    for (const no of ['out/a.html', 'out/a.pdf.exe', 'out/a', 'a.pdf/b', '.pdf', 'work/x.bat']) {
      expect(isOpenable(no), no).toBe(false);
    }
  });
});

describe('previews', () => {
  it('go by the extension', () => {
    const paths = ['sources/a.PDF', 'b.jpeg', 'work/notes.md', 'pack.json', 'export/x.html', 'sources/a.docx', 'README', 'x.svg'];
    expect(paths.map(previewOf)).toEqual(['pdf', 'image', 'markdown', 'json', 'text', null, null, null]);
  });
  it('read text however it was saved', () => {
    const bytes = (...b: number[]) => new Uint8Array(b).buffer;
    expect(decodeText(new TextEncoder().encode('Prämie').buffer)).toBe('Prämie');
    expect(decodeText(bytes(0xef, 0xbb, 0xbf, 0x61))).toBe('a');
    expect(decodeText(bytes(0xff, 0xfe, 0xe4, 0x00))).toBe('ä');
    expect(decodeText(bytes(0xfe, 0xff, 0x00, 0xe4))).toBe('ä');
    expect(decodeText(bytes(0x50, 0xe4))).toBe('Pä');
    expect(decodeText(bytes())).toBe('');
  });
});

describe('groupFiles', () => {
  it('puts what the user is after first and the rest last', () => {
    const paths = ['export/x.pdf', 'outline.txt', 'out/guide.md', 'pack.json', 'sources/a.pdf', 'sources/sub/b.pdf', 'work/objectives.md'];
    const groups = groupFiles(paths.map((path) => ({ path, size: 1, modified: 0 })));
    expect(groups.map((g) => [g.title, g.files.map((f) => f.name)])).toEqual([
      ['study guide and exercises', ['guide.md']],
      ['exports', ['x.pdf']],
      ['materials', ['a.pdf', 'sub/b.pdf']],
      ["Claude's notes", ['objectives.md']],
      ['other files', ['outline.txt', 'pack.json']],
    ]);
    expect(groups[2].files[1].path).toBe('sources/sub/b.pdf');
    expect(groupFiles([])).toEqual([]);
  });
});
