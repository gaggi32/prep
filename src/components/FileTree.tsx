// What is in dropped folders and ZIP files: the user chooses which files to
// add. Names come from those files, so they are only ever shown as text.

import { useState } from 'react';

import type { TreeEntry } from '@/lib/app/imports';
import { roomLeft } from '@/lib/app/imports';
import { formatSize } from '@/lib/app/format';
import { closeTree, takeFromTree } from '@/lib/app/materials';

/** How many files a pack takes: MAX_SOURCES in packs.rs, which checks it too. */
export const MAX_SOURCES = 40;

export function FileTree({ entries, staged, disabled }: { entries: TreeEntry[]; staged: number; disabled: boolean }) {
  const [picked, setPicked] = useState<ReadonlySet<number>>(new Set());
  const folders = [...new Set(entries.map((e) => e.folder))].sort();
  const usable = entries.filter((e) => e.problem === null);
  const chosen = usable.filter((e) => picked.has(e.id));
  const room = roomLeft(MAX_SOURCES, staged, chosen.length);

  function pick(some: TreeEntry[], on: boolean) {
    // From the newest: two clicks can come before the list is drawn again.
    setPicked((now) => {
      const next = new Set(now);
      for (const e of some) {
        if (on) next.add(e.id);
        else next.delete(e.id);
      }
      return next;
    });
  }

  return (
    <div className="np-tree" role="group" aria-label="Choose files">
      <p>
        <strong>Choose files.</strong> {usable.length} of {entries.length} can be used.
      </p>
      <div className="np-tree__list">
        {folders.map((folder) => {
          const all = entries.filter((e) => e.folder === folder);
          const good = all.filter((e) => e.problem === null);
          const on = good.filter((e) => picked.has(e.id)).length;
          return (
            <details key={folder} open={folders.length < 20}>
              <summary>
                {folder} <span className="rt-small">{`${on}/${good.length}`}</span>
              </summary>
              {good.length > 0 && (
                <label className="np-check">
                  <input
                    type="checkbox"
                    checked={on === good.length}
                    disabled={disabled}
                    ref={(box) => {
                      if (box) box.indeterminate = on > 0 && on < good.length;
                    }}
                    onChange={(e) => pick(good, e.target.checked)}
                  />
                  All in this folder
                </label>
              )}
              <ul>
                {all.map((e) => (
                  <li key={e.id}>
                    <label className="np-check">
                      <input
                        type="checkbox"
                        checked={picked.has(e.id)}
                        disabled={disabled || e.problem !== null}
                        onChange={(event) => pick([e], event.target.checked)}
                      />
                      <span>
                        {e.name} <span className="rt-small">{formatSize(e.size)}</span>
                        {e.problem !== null && <span className="rt-small rt-rust"> {e.problem}</span>}
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
            </details>
          );
        })}
      </div>
      <p className="rt-small" role="status">
        {`${chosen.length} selected, ${formatSize(chosen.reduce((sum, e) => sum + e.size, 0))}.`}
        {room < 0 && <span className="rt-rust">{` That is too many: a pack takes ${MAX_SOURCES} files. Deselect ${-room}.`}</span>}
      </p>
      <div className="rt-btnrow">
        <button type="button" className="rt-btn rt-btn--sm" disabled={disabled} onClick={closeTree}>
          cancel
        </button>
        <button
          type="button"
          className="rt-btn rt-btn--primary rt-btn--sm"
          disabled={disabled || chosen.length === 0 || room < 0}
          onClick={() => void takeFromTree(chosen.map((e) => e.id))}
        >
          add selected
        </button>
      </div>
    </div>
  );
}
