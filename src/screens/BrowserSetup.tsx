// The browser extension (docs/EXTENSION.md): three steps on one page, from
// nothing to a connection that was tested. A click on the browser does all
// that Prep can do; the rest is done in the browser. Updates, repair and
// removal are under Manage.

import { listen } from '@tauri-apps/api/event';
import { useCallback, useEffect, useState } from 'react';

import { ask } from '@/components/Dialogs';
import { IconChevronLeft } from '@/components/Icons';
import Link from '@/components/Link';
import {
  BROWSERS,
  checkExtension,
  connectBrowser,
  connectionStatus,
  currentBrowser,
  deleteExtension,
  disconnectBrowser,
  extensionDiagnostics,
  extensionStatus,
  installExtension,
  keepBrowser,
  keptBrowser,
  removeBrowser,
  restoreExtension,
  showExtensionFolder,
  stageOf,
  working,
  type Browser,
  type Connection,
  type Extension,
  type Offer,
} from '@/lib/app/extension';
import { asApiError } from '@/lib/store/errors';

/** What the browser's own names for the permissions mean for the user. */
const PERMISSIONS: Record<string, string> = {
  'http://*/*': 'reading all websites (only when you click or ask)',
  'https://*/*': 'reading all websites (only when you click or ask)',
  tabs: 'titles and addresses of open tabs',
  webRequest: 'seeing where a site redirects its own requests',
};

function Copy({ text, label }: { text: string; label: string }) {
  const [said, setSaid] = useState('');
  return (
    <button
      type="button"
      className="rt-btn rt-btn--sm"
      aria-label={label}
      onClick={() =>
        void navigator.clipboard.writeText(text).then(
          () => setSaid('copied'),
          () => setSaid('not copied: select it instead'),
        )
      }
    >
      <span role="status">{said || 'copy'}</span>
    </button>
  );
}

type Busy = (what: string, work: () => Promise<string | void>) => Promise<void>;

function Update({ ext, run, busy }: { ext: Extension; run: Busy; busy: boolean }) {
  const [offer, setOffer] = useState<Offer | null>(null);
  const { folder } = ext;

  const look = () =>
    run('Looking for the extension on GitHub…', async () => {
      const found = await checkExtension();
      setOffer(found);
      if (found.unreleased) return 'The browser extension hasn’t been released yet.';
      if (found.version === null && found.updatePrep) return 'The extension needs a newer Prep. Update Prep first (Settings → general).';
      if (found.version === null) return 'GitHub has no release of the extension that works with this Prep.';
      if (!found.newer && !folder.broken) return 'You have the newest version that works with this Prep.';
    });

  const install = async (version: string, added: string[]) => {
    if (added.length > 0) {
      const list = [...new Set(added.map((p) => PERMISSIONS[p] ?? p))].join('; ');
      if (!(await ask.confirm(`This version can also ask for or use: ${list}. Update?`, { ok: 'update', safe: true }))) return;
    }
    await run('Downloading and checking…', async () => {
      await installExtension(version);
      setOffer(null);
      return folder.version
        ? 'Updated. Open the extension’s side panel and click “Reload to update” there. If there is no such button, click the round arrow on its card on the extensions page.'
        : 'Downloaded and checked.';
    });
  };

  if (!ext.available) {
    return <p>The extension hasn’t been published yet, so there is nothing to download.</p>;
  }
  const shown = offer?.version && (offer.newer || folder.broken) ? offer : null;
  return (
    <>
      {folder.version && <p>Downloaded: version {folder.version}.</p>}
      {folder.broken && (
        <p className="rt-rust">The extension’s folder is damaged. Download it again: it stays in the same place.</p>
      )}
      {offer?.updatePrep && offer.version && (
        <p>There is an even newer version, but it needs a newer Prep (Settings → general).</p>
      )}
      <div className="rt-btnrow">
        {!shown && (
          <button type="button" className="rt-btn rt-btn--sm" disabled={busy} onClick={() => void look()}>
            {folder.version ? 'check for updates' : 'find the newest version'}
          </button>
        )}
        {shown && (
          <button
            type="button"
            className="rt-btn rt-btn--primary rt-btn--sm"
            disabled={busy}
            onClick={() => void install(shown.version!, shown.newPermissions)}
          >
            {folder.version ? `update extension to ${shown.version}` : `download extension ${shown.version}`}
          </button>
        )}
        {folder.previous && (
          <button
            type="button"
            className="rt-btn rt-btn--sm"
            disabled={busy}
            onClick={() =>
              void run('Going back…', async () => {
                const now = await restoreExtension();
                return `Version ${now.version} is back. Click the round arrow on its card on the browser’s extensions page.`;
              })
            }
          >
            go back to {folder.previous}
          </button>
        )}
      </div>
      {shown?.notes && (
        <details>
          <summary>What is new</summary>
          <pre className="bs-notes">{shown.notes}</pre>
        </details>
      )}
    </>
  );
}

function Guide({ ext, connection, run, busy }: { ext: Extension; connection: Connection; run: Busy; busy: boolean }) {
  const [kept, setKept] = useState(keptBrowser);
  const browser = currentBrowser(kept, connection);
  const stage = stageOf(browser, ext, connection);
  const { name, page } = BROWSERS[browser ?? 'chrome'];
  const found = (Object.keys(BROWSERS) as Browser[]).filter((b) => ext[b].installed);
  const hasFolder = ext.folder.version !== null && !ext.folder.broken;

  /** All that Prep can do by itself. The click on the browser is the OK for it. */
  const setUp = (chosen: Browser) => {
    keepBrowser(chosen);
    setKept(chosen);
    return run(`Setting up ${BROWSERS[chosen].name}…`, async () => {
      await connectBrowser(chosen);
      if (!hasFolder) {
        // Prep is ready for it either way: the folder can also come from elsewhere.
        const offer = ext.available ? await checkExtension() : null;
        if (!offer || offer.unreleased) return 'The extension isn’t released yet. If you already have its folder, go on with step 2.';
        if (!offer.version) return offer.updatePrep ? 'Update Prep first (Settings → general), then click your browser again.' : 'No version of the extension fits this Prep.';
        await installExtension(offer.version);
      }
      await showExtensionFolder();
      return 'Ready. Keep the folder window open for step 2.';
    });
  };

  if (stage === 'connected') {
    return (
      <section className="pp-panel bs-done">
        <h2>✓ {name} is connected</h2>
        <p>
          Open a course page and click the Prep icon. Say what you need, such as “all about brakes, no solutions”. Then
          click <strong>Add to Prep</strong>. You find it in <Link href="/packs/imports">Web imports</Link>.
        </p>
        {found.length > 1 && (
          <div className="rt-btnrow">
            <button
              type="button"
              className="rt-btn rt-btn--sm"
              onClick={() => {
                // Nothing is disconnected: this only goes back to the choice.
                setKept(found.find((b) => connection[b] !== 'ours') ?? null);
              }}
              hidden={!found.some((b) => connection[b] !== 'ours')}
            >
              set up another browser
            </button>
          </div>
        )}
      </section>
    );
  }

  const isOpen = stage === 'add';
  return (
    <section className="pp-panel">
      <p>
        Say what you need from a website, also one where you are signed in. The extension goes through its pages and
        makes one short document, with only the files you need. It can read all websites, but only does when you ask.
        After a search, Claude gets the list of what was found and the text of the pages that may fit. Files only go to
        Prep, when you add them.
      </p>
      <ol className="bs-guide">
        <li data-done={isOpen}>
          <h2>Click your browser</h2>
          <div className="rt-btnrow">
            {found.map((b) => (
              <button
                key={b}
                type="button"
                className={isOpen ? 'rt-btn' : 'rt-btn rt-btn--primary'}
                aria-pressed={isOpen && b === browser}
                disabled={busy}
                onClick={() => void setUp(b)}
              >
                {BROWSERS[b].name}
                {isOpen && b === browser && ' ✓'}
              </button>
            ))}
          </div>
          {found.length === 0 && <p>None was found. Install Chrome or Edge, then come back. Firefox and Safari don’t work.</p>}
          {!isOpen && found.length > 0 && <p className="rt-small">Prep downloads the extension, opens its folder and gets ready to connect.</p>}
          {browser && BROWSERS[browser].untried && <p className="rt-small">{name} should work, but hasn’t been tested yet.</p>}
          {browser && ext[browser].managed && (
            <p className="rt-note rt-note--warn">
              A school or company manages this browser and may block the extension. If so, save files yourself and drop
              them on New pack.
            </p>
          )}
        </li>
        <li data-off={!isOpen}>
          <h2>Add it to {browser ? name : 'the browser'}</h2>
          {isOpen && (
            <ol className="bs-steps">
              <li>
                Open a new tab, paste <code>{page}</code> and press Enter. <Copy text={page} label={`Copy ${page}`} />
              </li>
              <li>
                Turn on <strong>Developer mode</strong> and leave it on: the extension needs it. Only add extensions you
                trust.
              </li>
              <li>
                Click <strong>Load unpacked</strong> and choose the folder <code>extension</code>.{' '}
                {hasFolder && (
                  <button type="button" className="rt-btn rt-btn--sm" onClick={() => void run('', showExtensionFolder)}>
                    show folder
                  </button>
                )}
              </li>
            </ol>
          )}
        </li>
        <li data-off={!isOpen}>
          <h2>Connect</h2>
          {isOpen && (
            <>
              <p>
                Click the puzzle piece next to the address bar, then <strong>Collect for Prep</strong>. Click{' '}
                <strong>Connect</strong> there, and <strong>Allow</strong> here in Prep.
              </p>
              <p role="status" className="bs-wait">
                {connection.pairings.some((p) => p.testedAt === null)
                  ? 'Almost there: in the extension, click More, then Test connection.'
                  : 'Waiting for the extension…'}
              </p>
            </>
          )}
        </li>
      </ol>
      {isOpen && (
        <details className="bs-help">
          <summary>Something doesn’t work</summary>
          <ul>
            <li>
              <strong>The browser can’t find Prep:</strong> click {name} in step 1 again, close {name} completely and
              open it again.
            </li>
            <li>
              <strong>Manifest file is missing:</strong> choose the folder <code>extension</code> itself, not one around
              it or in it.
            </li>
            <li>
              <strong>The browser doesn’t let it reach Prep:</strong> remove it on <code>{page}</code>, then do step 2
              again.
            </li>
            <li>
              <strong>Developer mode is locked:</strong> a school or company manages the browser. Ask them.
            </li>
            <li>
              <strong>Prep doesn’t ask:</strong> click Connect again. The question waits two minutes.
            </li>
          </ul>
        </details>
      )}
    </section>
  );
}

function Manage({ ext, connection, run, busy }: { ext: Extension; connection: Connection; run: Busy; busy: boolean }) {
  const [info, setInfo] = useState('');
  const registered = (Object.keys(BROWSERS) as Browser[]).filter((b) => connection[b] === 'ours');
  const date = (at: number | null) => (at === null ? 'never' : new Date(at).toLocaleString('en-GB'));

  const removeAll = async () => {
    const sure = await ask.confirm(
      'Remove the connection and the downloaded extension? Web imports stay. First remove Collect for Prep on the browser’s extensions page: Prep can’t do that for you. If you don’t use other extensions that need it, turn Developer mode off there too.',
      { danger: true, ok: 'remove', safe: true },
    );
    if (!sure) return;
    await run('Removing…', async () => {
      for (const browser of registered) await removeBrowser(browser);
      await deleteExtension();
      keepBrowser(null);
      return 'Removed from Prep. If Collect for Prep is still on the browser’s extensions page, click Remove there.';
    });
  };

  return (
    <details className="pp-panel bs-manage">
      <summary>Manage: updates, repair, remove</summary>
      <Update ext={ext} run={run} busy={busy} />
      {connection.pairings.length === 0 && <p>No browser is connected.</p>}
      <ul className="np-files">
        {connection.pairings.map((p) => (
          <li key={p.id} className="np-file">
            <span className="np-file__text">
              <span className="np-file__name">{p.testedAt === null ? 'Allowed, not tested yet' : 'Connected'}</span>
              <span className="np-file__facts">
                Extension {p.version ?? '?'} · last seen {date(p.seenAt)} · tested {date(p.testedAt)}
              </span>
            </span>
            <button
              type="button"
              className="rt-btn rt-btn--sm"
              disabled={busy}
              onClick={() =>
                void run('Disconnecting…', async () => {
                  await disconnectBrowser(p.id);
                  return 'Disconnected. It can only connect again if you allow it.';
                })
              }
            >
              disconnect
            </button>
          </li>
        ))}
      </ul>
      <div className="rt-btnrow">
        <button
          type="button"
          className="rt-btn rt-btn--sm"
          disabled={busy}
          onClick={() =>
            void run('Checking…', async () => {
              const now = await connectionStatus();
              const browser = keptBrowser();
              if (registered.length === 0 && browser) {
                await connectBrowser(browser);
                return `The connection wasn’t set up, so Prep did that now. Close ${BROWSERS[browser].name} completely, open it again, and click Try again in the side panel.`;
              }
              if (registered.length === 0) return 'Choose your browser above first.';
              if (!now.helper || !now.listening) return 'Prep’s part of the connection is damaged. Click repair.';
              if (working(now).length === 0) return 'Prep is ready, but no test file has arrived. In the side panel, click More, then Test connection.';
              return 'Prep’s part is fine. To test the browser’s part too, click More, then Test connection in the side panel.';
            })
          }
        >
          check connection
        </button>
        <button
          type="button"
          className="rt-btn rt-btn--sm"
          disabled={busy || registered.length === 0}
          onClick={() =>
            void run('Repairing…', async () => {
              for (const browser of registered) await connectBrowser(browser);
              return 'Repaired. Close the browser completely, open it again, and click More, then Test connection in the side panel.';
            })
          }
        >
          repair
        </button>
        <button
          type="button"
          className="rt-btn rt-btn--sm"
          disabled={busy}
          onClick={() => void run('', async () => setInfo(await extensionDiagnostics()))}
        >
          show diagnostics
        </button>
        <button
          type="button"
          className="rt-btn rt-btn--danger rt-btn--sm"
          disabled={busy || (registered.length === 0 && !ext.folder.version && !ext.folder.broken)}
          onClick={() => void removeAll()}
        >
          remove…
        </button>
      </div>
      {info && (
        <>
          <p className="rt-small">
            Only versions, states and counts: no names, folders, addresses or content. <Copy text={info} label="Copy diagnostics" />
          </p>
          <pre className="bs-notes">{info}</pre>
        </>
      )}
      <p className="rt-small">
        On a Mac, click remove here before you delete Prep. If you later install the extension from a store, remove this
        one on the browser’s extensions page first, so that only one is active.
      </p>
    </details>
  );
}

export function BrowserSetupScreen() {
  const [found, setFound] = useState<{ ext: Extension; connection: Connection } | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; bad?: boolean } | null>(null);

  const load = useCallback(async () => {
    const [ext, connection] = await Promise.all([extensionStatus(), connectionStatus()]);
    setFound({ ext, connection });
  }, []);

  useEffect(() => {
    const look = () => void load().catch((err) => setMessage({ text: asApiError(err).message, bad: true }));
    const events = ['browser-connected', 'browser-tested'].map((name) => listen(name, look));
    void Promise.all(events).then(look, look);
    // Back from the browser, something may have changed.
    window.addEventListener('focus', look);
    return () => {
      window.removeEventListener('focus', look);
      for (const off of events) void off.then((f) => f()).catch(() => {});
    };
  }, [load]);

  const run: Busy = async (what, work) => {
    setBusy(true);
    setMessage(what ? { text: what } : null);
    let result: { text: string; bad?: boolean } | null = null;
    try {
      const text = await work();
      if (text) result = { text };
    } catch (err) {
      result = { text: asApiError(err).message, bad: true };
    }
    // Also after an error: part of it may have been done.
    await load().catch(() => {});
    setMessage(result);
    setBusy(false);
  };

  return (
    <main className="rt-boot np bs">
      <Link href="/settings#data" className="rt-backlink">
        <IconChevronLeft />
        Settings
      </Link>
      <div className="rt-pagehead pp-pagehead">
        <h1>browser extension</h1>
      </div>
      <div className={message?.bad ? 'rt-note rt-note--err bs-message' : 'rt-note bs-message'} role="status" hidden={!message}>
        {message?.text}
      </div>
      {found ? (
        <>
          <Guide {...found} run={run} busy={busy} />
          <Manage {...found} run={run} busy={busy} />
        </>
      ) : (
        <div className="pp-skel" style={{ height: 200 }} />
      )}
    </main>
  );
}
