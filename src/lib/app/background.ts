// Jobs the main window runs while the app sits in the tray: starting the runs
// of packs made in the overlay, checking what finished runs made, the daily backup, the update check and looking for
// changed pack folders. The main window is created at start-up and only ever
// hidden, so its timers keep running.

import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';

import { checkFinishedRuns } from '@/lib/runner/check';
import { makePack } from '@/lib/runner/start';
import { getPack } from '@/lib/store/packs';
import { latestRun } from '@/lib/store/runs';

import { onDataChanged } from './events';
import { backupNow, checkUpdate, getSettings, openMain, rescanPacks, stampNow, type UpdateInfo } from './native';

/** Bookkeeping only: losing it costs one extra backup. */
const BACKED_UP = 'prep:backed-up-on';
const UPDATE_EVERY_MS = 12 * 60 * 60 * 1000;

function stored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function store(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* worst case: one extra backup */
  }
}

let update: UpdateInfo | null = null;
const updateListeners = new Set<(u: UpdateInfo) => void>();

export function latestUpdate(): UpdateInfo | null {
  return update;
}
export function onUpdate(cb: (u: UpdateInfo) => void): () => void {
  updateListeners.add(cb);
  return () => void updateListeners.delete(cb);
}

async function maybeBackup() {
  const s = await getSettings();
  const stamp = stampNow();
  const today = stamp.slice(0, 8);
  if (!s.autoBackup || stored(BACKED_UP) === today) return;
  await backupNow(stamp);
  store(BACKED_UP, today);
}

async function maybeCheckUpdate() {
  const s = await getSettings();
  if (!s.checkUpdates) return;
  try {
    update = await checkUpdate();
    for (const cb of updateListeners) cb(update);
  } catch {
    /* offline: try again next round */
  }
}

/** The first run of a pack the overlay made. Never another run: anything can send the event. */
async function makeDropped(id: string) {
  const [pack, run] = await Promise.all([getPack(id), latestRun(id)]);
  if (pack?.status !== 'new' || run) return;
  // The pack is there even when this fails; its screen can start it too.
  await makePack(id).catch(() => openMain(`/packs/${id}`));
}

export function startBackgroundJobs(): void {
  const safe = (f: () => Promise<void>) => () => void f().catch(() => {});
  void listen<string>('make-pack', (e) => safe(() => makeDropped(e.payload))());
  safe(rescanPacks)();
  // Also the checks that were left when Prep ended.
  safe(checkFinishedRuns)();
  onDataChanged(safe(checkFinishedRuns));
  // Back from Explorer or Finder, perhaps with packs moved or deleted.
  void getCurrentWindow().onFocusChanged((e) => e.payload && safe(rescanPacks)());
  safe(maybeBackup)();
  setTimeout(safe(maybeCheckUpdate), 5_000);
  setInterval(safe(maybeBackup), 60_000);
  setInterval(safe(maybeCheckUpdate), UPDATE_EVERY_MS);
}
