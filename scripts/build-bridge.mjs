// Builds the helper between the browser and Prep (src-tauri/bridge) and puts it
// where Tauri bundles it from, under the name it wants. Tauri runs this before
// its own builds, and says what it builds for in TAURI_ENV_TARGET_TRIPLE.

import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const bridge = join(root, 'src-tauri/bridge');
const host = execFileSync('rustc', ['--print', 'host-tuple'], { encoding: 'utf8' }).trim();
const target = process.env.TAURI_ENV_TARGET_TRIPLE || host;
const exe = target.includes('windows') ? '.exe' : '';
// Its own folder, also when CARGO_TARGET_DIR is set.
const out = join(bridge, 'target');

execFileSync(
  'cargo',
  ['build', '--release', '--locked', '--bin', 'prep-bridge', '--target', target, '--target-dir', out, '--manifest-path', join(bridge, 'Cargo.toml')],
  { stdio: 'inherit' },
);

const built = join(out, target, 'release', `prep-bridge${exe}`);
const bundled = join(root, 'src-tauri/binaries', `prep-bridge-${target}${exe}`);
mkdirSync(join(root, 'src-tauri/binaries'), { recursive: true });
// Only when it changed: a new file makes cargo build Prep again.
let same = false;
try {
  same = readFileSync(bundled).equals(readFileSync(built));
} catch {
  // Not there yet.
}
if (!same) copyFileSync(built, bundled);
