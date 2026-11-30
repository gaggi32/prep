// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';

import { asciiJson, pastedFiles, pastedName } from './paste';

const file = new File(['x'], 'a.pdf');
const data = (types: string[], files = [file]) => ({ types, files }) as unknown as DataTransfer;

describe('pastedFiles', () => {
  it('takes files anywhere, also in a text field', () => {
    expect(pastedFiles(data(['Files']), document.body)).toEqual([file]);
    expect(pastedFiles(data(['Files']), document.createElement('input'))).toEqual([file]);
  });

  it('leaves text to a text field', () => {
    const cells = data(['text/plain', 'text/html', 'Files']);
    expect(pastedFiles(cells, document.createElement('textarea'))).toEqual([]);
    expect(pastedFiles(cells, document.body)).toEqual([file]);
    expect(pastedFiles(data(['text/plain'], []), document.body)).toEqual([]);
    expect(pastedFiles(null, document.body)).toEqual([]);
  });
});

describe('pastedName', () => {
  it('gives a nameless picture the time', () => {
    const at = new Date(2026, 10, 30, 9, 5, 7);
    expect(pastedName('image.png', at)).toBe('Pasted 09.05.07.png');
    expect(pastedName('Image 2.png', at)).toBe('Image 2.png');
    expect(pastedName('Lösungen.pdf'.normalize('NFD'), at)).toBe('Lösungen.pdf'.normalize('NFC'));
  });
});

describe('asciiJson', () => {
  it('is ASCII and means the same', () => {
    for (const name of ['a.pdf', 'Lösungen «1» "x"\n.pdf', '📚 日本.txt']) {
      expect(asciiJson(name)).toMatch(/^[ -~]+$/);
      expect(JSON.parse(asciiJson(name))).toBe(name);
    }
  });
});
