// M0 spike: one real Claude Code run on the bicycle fixture's sources, outside the
// app, with exactly the flags of docs/RUNNER.md §2. Prints the stream as one
// line per event, keeps the raw stream, runs checkPack on the result and (with
// --repair) one repair round on the same session.
//
//   npx tsx scripts/spike-runner.ts [--lang de-CH|en-GB|fr-CH|auto] [--terms en-GB|none]
//                                   [--model opus|sonnet] [--repair] [--claude <path>]
//
// Spends real Claude usage (a full pack is a long run). The temp pack folder is
// printed at the start and kept for inspection.

import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { langByCode } from '../src/lib/pack/language';
import { requestSchema, type PackRequest } from '../src/lib/pack/schema';
import { checkPack } from '../src/lib/pack/validate';
import { generateTexts, repairTexts, type RunTexts } from '../src/lib/runner/prompts';

const root = resolve(import.meta.dirname, '..');
const arg = (name: string, fallback?: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const flag = (name: string) => process.argv.includes(`--${name}`);

// ------------------------------------------------------------------ find claude
function findClaude(): string {
  const given = arg('claude');
  if (given) return given;
  const candidates =
    process.platform === 'win32'
      ? [join(homedir(), '.local', 'bin', 'claude.exe'), join(process.env.APPDATA ?? '', 'npm', 'claude.cmd')]
      : [join(homedir(), '.local', 'bin', 'claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude'];
  for (const c of candidates) if (existsSync(c)) return c;
  const which = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['claude'], { encoding: 'utf8' });
  const first = which.stdout?.split(/\r?\n/).find((l) => l.trim());
  if (first) return first.trim();
  throw new Error('claude not found. Install Claude Code and run `claude` once to sign in.');
}

function invocation(claude: string, args: string[]): [string, string[]] {
  if (process.platform === 'win32' && /\.cmd$/i.test(claude)) {
    if (args.some((a) => /[\r\n"]/.test(a))) throw new Error('an argument with a newline or quote would go through cmd.exe');
    // With /s, cmd strips one outer pair of quotes; the inner ones keep paths with spaces whole.
    return ['cmd.exe', ['/d', '/s', '/c', `"${[claude, ...args].map((a) => `"${a}"`).join(' ')}"`]];
  }
  return [claude, args];
}

// ----------------------------------------------------------------- the pack dir
const lang = arg('lang', 'de-CH')!;
const terms = arg('terms', 'en-GB')!;
// A typo must not cost a whole run.
for (const c of [lang, terms]) if (!['auto', 'none'].includes(c) && langByCode(c)?.code !== c) throw new Error(`unknown language "${c}"`);
const fixture = join(root, 'fixtures', 'bicycles');
const materials = existsSync(join(fixture, 'sources')) ? readdirSync(join(fixture, 'sources')).filter((f) => !f.startsWith('.')) : [];
if (materials.length === 0)
  throw new Error('fixtures/bicycles/sources/ is empty.');

const pack = join(tmpdir(), `prep-spike-${Date.now()}`);
const runDir = join(pack + '-run');
mkdirSync(join(pack, 'out'), { recursive: true });
mkdirSync(join(pack, 'work'), { recursive: true });
mkdirSync(runDir, { recursive: true });
mkdirSync(join(pack, 'sources'));
for (const f of materials) cpSync(join(fixture, 'sources', f), join(pack, 'sources', f));

const req: PackRequest = requestSchema.parse(JSON.parse(readFileSync(join(fixture, 'request.json'), 'utf8')));
req.language = lang === 'auto' ? { code: 'auto', name: 'Same as the materials' } : { code: lang, name: langByCode(lang)?.name ?? lang };
req.termsLanguage = terms === 'none' ? null : { code: terms, name: langByCode(terms)?.name ?? terms };
req.sources = materials.map((f) => ({
  file: `sources/${f}`,
  role: /lernziel|objective/i.test(f) ? 'objectives' : /l(ö|oe|_)sung|solution/i.test(f) ? 'solutions' : 'handout',
}));
writeFileSync(join(pack, 'request.json'), JSON.stringify(req, null, 2));
// --restricted keeps Claude out of the plugin folder, so the format rules go into the pack.
cpSync(join(root, 'resources', 'prep-plugin', 'skills', 'exam-prep-pack', 'formats.md'), join(pack, 'work', 'formats.md'));
console.log(`language: ${req.language.code}, terms: ${req.termsLanguage?.code ?? 'none'}`);
console.log(`pack folder: ${pack}\nrun logs:    ${runDir}\n`);

// --------------------------------------------------------------------- one run
type Outcome = { sessionId: string | null; ok: boolean; result: any };

function run(texts: RunTexts, session: { id: string; resume: boolean }, label: string): Promise<Outcome> {
  const claude = findClaude();
  const sys = join(runDir, `${label}-system.txt`);
  writeFileSync(sys, texts.appendSystemPrompt);
  const args = [
    '-p',
    '--output-format', 'stream-json', '--verbose',
    '--model', arg('model', 'opus')!,
    '--fallback-model', 'sonnet',
    '--effort', 'high',
    ...(session.resume ? ['--resume', session.id] : ['--session-id', session.id]),
    '--name', 'Prep spike', // never the title: no user text in arguments (RUNNER.md §1)
    '--permission-mode', 'acceptEdits',
    '--permission-prompts', 'none',
    '--restricted',
    '--tools', 'Read,Write,Edit,Glob,Grep,Skill,TaskCreate,TaskUpdate',
    '--strict-mcp-config',
    '--plugin-dir', join(root, 'resources', 'prep-plugin'),
    '--append-system-prompt-file', sys,
    '--system-prompt-snapshot', 'off', // else --resume replays the first run's system text
  ];
  const env: NodeJS.ProcessEnv = { ...process.env, DISABLE_AUTOUPDATER: '1' };
  if (!flag('use-api-key')) for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL']) delete env[k];

  const [cmd, argv] = invocation(claude, args);
  console.log(`> ${claude} ${args.join(' ')}\n`);
  const child = spawn(cmd, argv, { cwd: pack, env, windowsHide: true, windowsVerbatimArguments: cmd === 'cmd.exe' });
  child.stdin.end(texts.prompt, 'utf8');

  const log = join(runDir, `${label}-stream.jsonl`);
  const started = Date.now();
  let buf = '';
  let out: Outcome = { sessionId: null, ok: false, result: null };
  const t = () => `${String(Math.round((Date.now() - started) / 1000)).padStart(4)}s`;

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      appendFileSync(log, line + '\n');
      let ev: any;
      try {
        ev = JSON.parse(line);
      } catch {
        console.log(t(), 'non-JSON:', line.slice(0, 160));
        continue;
      }
      if (ev.type === 'system' && ev.subtype === 'init') {
        out.sessionId = ev.session_id;
        const keys = Object.keys(ev).join(', ');
        console.log(t(), `init session=${ev.session_id} model=${ev.model} apiKeySource=${ev.apiKeySource}`);
        console.log('      init fields:', keys);
        console.log('      tools:', JSON.stringify(ev.tools));
        for (const k of ['skills', 'slash_commands', 'plugins']) if (ev[k]) console.log(`      ${k}:`, JSON.stringify(ev[k]).slice(0, 600));
      } else if (ev.type === 'assistant') {
        for (const c of ev.message?.content ?? []) {
          if (c.type === 'tool_use') {
            const i = c.input ?? {};
            const what = c.name === 'TaskCreate' ? i.subject : c.name === 'TaskUpdate' ? `#${i.taskId} ${i.status ?? ''}` : i.file_path ?? i.pattern ?? i.skill ?? i.command ?? '';
            console.log(t(), `${c.name}`, String(what).slice(0, 200), i.pages ? `pages ${i.pages}` : '');
          } else if (c.type === 'text' && c.text?.trim()) console.log(t(), 'claude:', c.text.trim().slice(0, 200).replace(/\s+/g, ' '));
        }
      } else if (ev.type === 'user') {
        for (const c of ev.message?.content ?? []) if (c.type === 'tool_result' && c.is_error) console.log(t(), 'TOOL ERROR:', JSON.stringify(c.content).slice(0, 300));
      } else if (ev.type === 'rate_limit_event') {
        console.log(t(), 'rate limit:', JSON.stringify(ev.rate_limit_info?.unifiedWindows ?? ev.rate_limit_info));
      } else if (ev.type === 'system' && ev.subtype === 'permission_denied') {
        console.log(t(), 'DENIED', ev.tool_name, ev.decision_reason);
      } else if (ev.type === 'system' && ev.subtype === 'thinking_tokens') {
        // many per run, nothing to show
      } else if (ev.type === 'result') {
        out = { ...out, ok: !ev.is_error && ev.subtype === 'success', result: ev };
        console.log(t(), `result ${ev.subtype} error=${ev.is_error} turns=${ev.num_turns} ${Math.round(ev.duration_ms / 1000)}s cost≈$${ev.total_cost_usd}`);
        if (ev.is_error) console.log('      ', String(ev.result).slice(0, 500));
      } else console.log(t(), `(${ev.type}${ev.subtype ? '/' + ev.subtype : ''})`);
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d: string) => appendFileSync(join(runDir, `${label}-stderr.txt`), d));
  return new Promise((done) => child.on('close', (code) => {
    console.log(t(), `exit ${code}\n`);
    done(out);
  }));
}

function check() {
  const r = (p: string) => (existsSync(join(pack, p)) ? readFileSync(join(pack, p), 'utf8') : null);
  const res = checkPack({
    request: r('request.json')!, guide: r('out/guide.md'), exercises: r('out/exercises.json'),
    coverage: r('out/coverage.json'), glossary: r('out/glossary.json'), result: r('out/result.json'),
  });
  console.log(`checkPack: ${res.errors.length} errors, ${res.warnings.length} warnings`);
  for (const e of res.errors) console.log('  ✗', e);
  for (const w of res.warnings) console.log('  !', w);
  const n = res.exercises?.sections.reduce((a, s) => a + s.exercises.length, 0);
  if (n) console.log(`  ${n} exercises in ${res.exercises!.sections.length} sections, language ${res.exercises!.language}`);
  return res;
}

const sessionId = randomUUID();
const first = await run(generateTexts(req), { id: sessionId, resume: false }, 'generate');
let res = check();
if (flag('repair') && res.errors.length && first.sessionId) {
  await run(repairTexts(req, res.errors), { id: first.sessionId, resume: true }, 'repair');
  res = check();
}
process.exit(res.errors.length ? 1 : 0);
