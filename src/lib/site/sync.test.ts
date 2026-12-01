// The shared files have to be the same as the extension's. Its repo is only
// beside this one on some computers; elsewhere there is nothing to compare.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const here = fileURLToPath(new URL('.', import.meta.url));
const extension = fileURLToPath(new URL('../../../../prep-extension/src/', import.meta.url));
const read = (file: string) => readFileSync(file, 'utf8').replaceAll('\r\n', '\n');

describe.skipIf(!existsSync(extension))('the files shared with the extension', () => {
  const files = ['core', 'adapters', 'worker'].flatMap((dir) => readdirSync(`${here}${dir}`).map((name) => `${dir}/${name}`));
  it.each(files.filter((f) => f !== 'core/protocol.ts'))('%s is the same', (file) => {
    expect(read(`${here}${file}`)).toBe(read(`${extension}${file}`));
  });
});
