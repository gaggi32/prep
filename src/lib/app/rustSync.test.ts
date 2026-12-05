// Lists that exist once in Rust and once here: these fail when one changes
// without the other.

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { MAX_SOURCES } from '@/components/FileTree';
import { OPENABLE } from '@/lib/app/files';
import { SORTS } from '@/lib/app/library';
import { CHAT_EFFORTS, CHAT_WIDTHS } from '@/lib/app/models';
import { COLORWAYS, DRAG_KINDS, MAX_FILE_MB, OVERLAY_MODES, RUN_KINDS } from '@/lib/app/native';
import { ZOOMS } from '@/lib/app/zoom';
import { AUTO, LANGUAGES } from '@/lib/pack/language';
import { AMOUNTS, DEPTHS, SOURCE_ROLES, requestSchema } from '@/lib/pack/schema';
import { continueTexts, type Change } from '@/lib/runner/prompts';
import { ACTIVE } from '@/lib/store/runs';

const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
const strings = (code: string) => [...code.matchAll(/"([^"]+)"/g)].map((m) => m[1]);

describe('dragout.rs', () => {
  it('drags packs out as the same things', () => {
    const rust = read('src-tauri/src/dragout.rs');
    const [files, pack] = ['FILES', 'PACK'].map((name) => new RegExp(`pub const ${name}: &str = "(.+)";`).exec(rust)?.[1]);
    expect(rust).toContain('pub const KINDS: &[&str] = &[FILES, PACK];');
    expect([files, pack]).toEqual([...DRAG_KINDS]);
  });
});

describe('packs.rs, for pasted files', () => {
  it('takes files as large', () => {
    const limit = /pub const MAX_READ: u64 = (\d+) \* 1024 \* 1024;/.exec(read('src-tauri/src/packs.rs'));
    expect(Number(limit?.[1])).toBe(MAX_FILE_MB);
  });
});

describe('packs.rs, for dropped folders', () => {
  it('takes as many files', () => {
    const limit = /pub const MAX_SOURCES: usize = (\d+);/.exec(read('src-tauri/src/packs.rs'));
    expect(Number(limit?.[1])).toBe(MAX_SOURCES);
  });
});

describe('settings.rs', () => {
  const rust = read('src-tauri/src/settings.rs');
  const listOf = (pattern: RegExp) => {
    const m = pattern.exec(rust);
    if (!m) throw new Error(`not in settings.rs: ${pattern}`);
    return strings(m[1]);
  };

  it('knows the same languages', () => {
    expect(listOf(/pub const LANGUAGES: &\[&str\] = &\[([^\]]+)\]/)).toEqual(LANGUAGES.map((l) => l.code));
    expect(listOf(/pub const AUTO_LANGUAGE: &str = ([^;]+);/)).toEqual([AUTO.code]);
  });

  it('knows the same tabs of the overlay', () => {
    expect(listOf(/pub const OVERLAY_MODES: &\[&str\] = &\[([^\]]+)\]/)).toEqual([...OVERLAY_MODES]);
  });

  it('knows the same colorways', () => {
    expect(listOf(/pub const COLORWAYS: &\[&str\] = &\[([^\]]+)\]/)).toEqual([...COLORWAYS]);
  });

  it('sorts the library the same ways', () => {
    expect(listOf(/pub const LIBRARY_SORTS: &\[&str\] = &\[([^\]]+)\]/)).toEqual([...SORTS]);
  });

  it('allows the same zoom', () => {
    const limits = /doc_zoom\.clamp\((\d+), (\d+)\)/.exec(rust);
    expect([Number(limits?.[1]), Number(limits?.[2])]).toEqual([ZOOMS[0], ZOOMS.at(-1)]);
  });

  it('allows the same widths of the chat, and starts with the same', () => {
    const limits = /chat_width\.clamp\((\d+), (\d+)\)/.exec(rust);
    // Its first value is the default; the tests' come later.
    const normal = /chat_width: (\d+),/.exec(rust);
    expect({ min: Number(limits?.[1]), normal: Number(normal?.[1]), max: Number(limits?.[2]) }).toEqual(CHAT_WIDTHS);
  });

  it('knows the same efforts for the chat', () => {
    expect(listOf(/one_of\(&self\.chat_effort, &\[([^\]]+)\]/)).toEqual([...CHAT_EFFORTS]);
  });

  it('knows the same depths and exercise amounts', () => {
    expect(listOf(/one_of\(&self\.depth, &\[([^\]]+)\]/)).toEqual([...DEPTHS]);
    expect(listOf(/one_of\(&self\.exercise_amount, &\[([^\]]+)\]/)).toEqual([...AMOUNTS]);
  });
});

describe('packs.rs', () => {
  const rust = read('src-tauri/src/packs.rs');
  const list = (name: string) => strings(new RegExp(`pub const ${name}: &\\[&str\\] = &\\[([^\\]]+)\\]`).exec(rust)?.[1] ?? '');

  it('checks a request against the same lists', () => {
    expect(list('DEPTHS')).toEqual([...DEPTHS]);
    expect(list('AMOUNTS')).toEqual([...AMOUNTS]);
    expect(list('SOURCE_ROLES')).toEqual([...SOURCE_ROLES]);
  });

  it('opens the same kinds of files', () => {
    expect(strings(/const OPENABLE: &\[&str\] = &\[([^\]]+)\]/.exec(rust)?.[1] ?? '')).toEqual(OPENABLE);
  });

  it('checks the same fields, and takes as many files', () => {
    const struct = /pub struct Request \{([^}]+)\}/.exec(rust)?.[1] ?? '';
    const fields = [...struct.matchAll(/pub (\w+):/g)].map((m) => m[1].replace(/_(\w)/g, (_, c: string) => c.toUpperCase()));
    expect(fields).toEqual(Object.keys(requestSchema.shape));

    const max = Number(/pub const MAX_SOURCES: usize = (\d+);/.exec(rust)?.[1]);
    const sources = (n: number) => Array.from({ length: n }, () => ({ file: 'sources/a.pdf', role: 'notes' }));
    expect(requestSchema.shape.sources.safeParse(sources(max)).success).toBe(true);
    expect(requestSchema.shape.sources.safeParse(sources(max + 1)).success).toBe(false);
  });
});

describe('runs.rs', () => {
  const rust = read('src-tauri/src/runs.rs');

  it('knows the same kinds and the same unfinished states', () => {
    expect(strings(/pub const KINDS: &\[&str\] = &\[([^\]]+)\]/.exec(rust)?.[1] ?? '')).toEqual([...RUN_KINDS]);
    const active = /const ACTIVE: &str = "\(([^)]+)\)"/.exec(rust)?.[1] ?? '';
    expect([...active.matchAll(/'(\w+)'/g)].map((m) => m[1])).toEqual([...ACTIVE]);
  });

  it('takes the same texts', () => {
    const struct = /pub struct Texts \{([^}]+)\}/.exec(rust)?.[1] ?? '';
    const fields = [...struct.matchAll(/pub (\w+):/g)].map((m) => m[1].replace(/_(\w)/g, (_, c: string) => c.toUpperCase()));
    const req = requestSchema.parse(JSON.parse(read('fixtures/bicycles/request.json')));
    expect(Object.keys(continueTexts(req)).sort()).toEqual(fields.sort());
  });
});

describe('history.rs', () => {
  it('keeps the same of a change', () => {
    const struct = /pub struct Change \{([^}]+)\}/.exec(read('src-tauri/src/history.rs'))?.[1] ?? '';
    const change: Change = { text: '', guide: true, exercises: true, language: true, terms: true };
    expect([...struct.matchAll(/pub (\w+):/g)].map((m) => m[1])).toEqual(Object.keys(change));
  });
});

describe('the dev server port and the version', () => {
  it('are the same everywhere', () => {
    const conf = JSON.parse(read('src-tauri/tauri.conf.json'));
    const port = /port: (\d+)/.exec(read('vite.config.ts'))?.[1];
    expect(conf.build.devUrl).toBe(`http://localhost:${port}`);
    expect(conf.app.security.devCsp['connect-src']).toContain(`ws://localhost:${port}`);
    expect(read('src-tauri/src/lib.rs')).toContain(`const DEV_PORT: u16 = ${port};`);

    const version = JSON.parse(read('package.json')).version;
    expect(conf.version).toBe(version);
    expect(/^version = "([^"]+)"/m.exec(read('src-tauri/Cargo.toml'))?.[1]).toBe(version);
  });
});

describe('the database steps', () => {
  it('are the same in db.rs and the test database', () => {
    const inRust = [...read('src-tauri/src/db.rs').matchAll(/include_str!\("\.\.\/schema\/([^"]+)"\)/g)].map((m) => m[1]);
    const inTests = [...read('src/lib/store/testDb.ts').matchAll(/'(\d{3}_\w+\.sql)'/g)].map((m) => m[1]);
    expect(inRust.length).toBeGreaterThan(0);
    expect(inTests).toEqual(inRust);
  });
});
