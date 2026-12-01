// Web imports (docs/SPEC.md): what the browser extension sent. The user looks
// through it here and adds what they choose to New pack. Page titles and
// addresses come from websites, so they are only ever shown as text.

import { listen } from '@tauri-apps/api/event';
import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router';

import { ask } from '@/components/Dialogs';
import { IconChevronLeft } from '@/components/Icons';
import Link from '@/components/Link';
import { OpenWebsite } from '@/components/OpenWebsite';
import { deleteImports, listImports, roomLeft, siteOf, type WebImport, type WebImports } from '@/lib/app/browser';
import { formatSize } from '@/lib/app/format';
import { refreshFiles, takeImports, useMaterials } from '@/lib/app/materials';
import { asApiError } from '@/lib/store/errors';

const files = (n: number) => (n === 1 ? '1 file' : `${n} files`);

function Row({ item, chosen, onChange }: { item: WebImport; chosen: boolean; onChange: (on: boolean) => void }) {
  return (
    <li className="np-file">
      <label className="wi-row">
        <input type="checkbox" checked={chosen} onChange={(e) => onChange(e.target.checked)} />
        <span className="np-file__text">
          <span className="np-file__name">{item.name}</span>
          <span className="np-file__facts">
            {formatSize(item.size)} · {new Date(item.at).toLocaleDateString('en-GB')}
          </span>
          <span className="np-file__facts wi-source" title={item.sourceUrl}>
            {[item.sourceTitle, siteOf(item.sourceUrl)].filter(Boolean).join(' · ') || 'unknown source'}
          </span>
        </span>
      </label>
    </li>
  );
}

export function ImportsScreen() {
  const navigate = useNavigate();
  const staged = useMaterials().files.length;
  const [list, setList] = useState<WebImports | null>(null);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setList(await listImports());
    } catch (err) {
      setError(asApiError(err).message);
    }
  }, []);

  useEffect(() => {
    const off = listen('imports-changed', () => void load());
    void off.then(load).catch(load);
    // How many files New pack has already.
    refreshFiles().catch(() => {});
    return () => void off.then((f) => f()).catch(() => {});
  }, [load]);

  const items = list?.items ?? [];
  // One that was deleted meanwhile doesn't count.
  const chosen = items.filter((i) => picked.has(i.id));
  const ids = chosen.map((i) => i.id);
  const room = list ? roomLeft(list.sources, staged, chosen.length) : 0;

  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (err) {
      setError(asApiError(err).message);
    } finally {
      setBusy(false);
    }
  }

  const add = () =>
    run(async () => {
      await takeImports(ids);
      void navigate('/packs/new');
    });

  const remove = () =>
    run(async () => {
      const sure = await ask.confirm(
        `Delete ${files(ids.length)} from Web imports? Packs already made from them keep their copies.`,
        { danger: true, ok: 'delete', safe: true },
      );
      if (!sure) return;
      try {
        await deleteImports(ids);
      } finally {
        await load();
      }
    });

  return (
    <main className="rt-boot np">
      <Link href="/packs/new" className="rt-backlink">
        <IconChevronLeft />
        New pack
      </Link>
      <div className="rt-pagehead pp-pagehead">
        <h1>web imports</h1>
      </div>
      {error && (
        <div className="rt-note rt-note--err" role="alert">
          {error}
        </div>
      )}
      {!list && !error && <div className="pp-skel" style={{ height: 200 }} />}
      {list && (
        <section className="pp-panel">
          <p className="rt-small">
            {files(items.length)}, {formatSize(list.used)} of {formatSize(list.max)} used. They are only on this
            computer. Claude reads them only after you make a pack with them.
          </p>
          {items.length === 0 ? (
            <p>
              Nothing here yet. What you <OpenWebsite>get from a website</OpenWebsite> or send with Prep’s browser
              extension appears here.
            </p>
          ) : (
            <>
              <label className="np-check">
                <input
                  type="checkbox"
                  checked={chosen.length === items.length}
                  ref={(box) => {
                    if (box) box.indeterminate = chosen.length > 0 && chosen.length < items.length;
                  }}
                  onChange={(e) => setPicked(new Set(e.target.checked ? items.map((i) => i.id) : []))}
                />
                Select all
              </label>
              <ul className="np-files">
                {items.map((item) => (
                  <Row
                    key={item.id}
                    item={item}
                    chosen={picked.has(item.id)}
                    onChange={(on) => {
                      // From the newest: two clicks can come before the list is drawn again.
                      setPicked((now) => {
                        const next = new Set(now);
                        if (on) next.add(item.id);
                        else next.delete(item.id);
                        return next;
                      });
                    }}
                  />
                ))}
              </ul>
              <p className="rt-small" role="status">
                {chosen.length > 0 &&
                  `${files(chosen.length)} selected, ${formatSize(chosen.reduce((sum, i) => sum + i.size, 0))}.`}
                {room < 0 && (
                  <span className="rt-rust">
                    {` A pack takes ${files(list.sources)}${staged > 0 ? ` and New pack already has ${staged}` : ''}. Deselect ${-room}.`}
                  </span>
                )}
              </p>
              <div className="np-foot">
                <button
                  type="button"
                  className="rt-btn rt-btn--danger"
                  disabled={busy || chosen.length === 0}
                  onClick={() => void remove()}
                >
                  delete…
                </button>
                <button
                  type="button"
                  className="rt-btn rt-btn--primary"
                  disabled={busy || chosen.length === 0 || room < 0}
                  onClick={() => void add()}
                >
                  add to new pack
                </button>
              </div>
            </>
          )}
        </section>
      )}
    </main>
  );
}
