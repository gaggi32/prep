// The browser extension (docs/EXTENSION.md): a guide from nothing to a
// connection that was tested, then updates, repair and removal. It can be left
// at any time and goes on where it was. A step counts as done only when Prep
// can see that it is.

import { listen } from '@tauri-apps/api/event';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

import { ask } from '@/components/Dialogs';
import { IconChevronLeft } from '@/components/Icons';
import Link from '@/components/Link';
import {
  BROWSERS,
  checkExtension,
  connectBrowser,
  connectionStatus,
  deleteExtension,
  disconnectBrowser,
  extensionDiagnostics,
  extensionStatus,
  installExtension,
  keepGuide,
  keptGuide,
  nextStep,
  progress,
  removeBrowser,
  restoreExtension,
  showExtensionFolder,
  STEPS,
  working,
  type Browser,
  type Connection,
  type Extension,
  type Offer,
  type Step,
} from '@/lib/app/extension';
import { asApiError } from '@/lib/store/errors';

const TITLES: Record<Step, string> = {
  browser: 'Choose your browser',
  install: 'Add the extension',
  connect: 'Connect and test',
  finish: 'Your first import',
};

/** What the browser's own names for the permissions mean for the user. */
const PERMISSIONS: Record<string, string> = {
  tabs: 'titles and addresses of open tabs (only after you allow it)',
  downloads: 'saving files to Downloads (only after you allow it)',
  webRequest: 'seeing where a site redirects its own requests (only after you allow it)',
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

/** A small drawing of what to look for, with the same in words for everyone. */
function Picture({ browser, part }: { browser: Browser; part: 'mode' | 'load' | 'pin' }) {
  const left = browser === 'edge';
  const words = {
    mode: `Developer mode is a switch at the ${left ? 'bottom or side on the left' : 'top right'} of the page.`,
    load: 'Load unpacked is a button near the top of the page.',
    pin: 'The puzzle piece is to the right of the address bar.',
  }[part];
  return (
    <figure className="bs-picture">
      <svg viewBox="0 0 240 70" width="240" height="70" aria-hidden="true">
        <rect x="1" y="1" width="238" height="68" rx="8" className="bs-window" />
        <line x1="1" y1="18" x2="239" y2="18" className="bs-line" />
        {part === 'mode' && <rect x={left ? 14 : 190} y={left ? 48 : 26} width="34" height="14" rx="7" className="bs-mark" />}
        {part === 'load' && <rect x="14" y="26" width="76" height="16" rx="4" className="bs-mark" />}
        {part === 'pin' && <circle cx="216" cy="10" r="6" className="bs-mark" />}
      </svg>
      <figcaption className="rt-small">{words} Where it is can change with browser versions.</figcaption>
    </figure>
  );
}

function Help({ children }: { children: ReactNode }) {
  return (
    <details className="bs-help">
      <summary>Help</summary>
      {children}
    </details>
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
      if (found.version === null && found.updatePrep) return 'The extension needs a newer Prep. Update Prep first (Settings → system).';
      if (found.version === null) return 'GitHub has no release of the extension that works with this Prep.';
      if (!found.newer && !folder.broken) return 'You have the newest version that works with this Prep.';
    });

  const install = async (version: string, added: string[]) => {
    if (added.length > 0) {
      const list = added.map((p) => PERMISSIONS[p] ?? p).join('; ');
      if (!(await ask.confirm(`This version can also ask for or use: ${list}. Update?`, { ok: 'update', safe: true }))) return;
    }
    await run('Downloading and checking…', async () => {
      await installExtension(version);
      setOffer(null);
      return folder.version
        ? 'Updated. Open the extension’s side panel and click “Reload to update” there. It waits for scans and transfers to end. If there is no such button, click the round arrow on its card on the extensions page.'
        : 'Downloaded and checked. Go on with the steps below.';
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
        <p>There is an even newer version, but it needs a newer Prep (Settings → system).</p>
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
  const [kept, setKept] = useState(keptGuide);
  const done = progress(kept.browser, ext, connection, kept.loaded);
  const [step, setStep] = useState<Step>(() => nextStep(done));
  const at = STEPS.indexOf(step);
  const browser = kept.browser ?? 'chrome';
  const { name, page } = BROWSERS[browser];

  // Without this, the browser can't find Prep, and a button for it was easy
  // to miss. Choosing the browser was the user's OK. Once for each visit: if
  // it fails, the reason is shown, and the button tries again.
  const tried = useRef(false);
  const needsSetup = step === 'connect' && kept.browser !== null && connection[kept.browser] === 'missing';
  useEffect(() => {
    if (step !== 'connect') tried.current = false;
    if (!needsSetup || busy || tried.current) return;
    tried.current = true;
    void run('Setting up the connection…', async () => {
      await connectBrowser(browser);
      return `Ready. If ${name} was open, close it completely and open it again. Then connect from the extension.`;
    });
  }, [step, needsSetup, busy, run, browser, name]);

  function keep(changes: Partial<typeof kept>) {
    const next = { ...kept, ...changes };
    keepGuide(next);
    setKept(next);
  }

  const parts: Record<Step, ReactNode> = {
    browser: (
      <>
        <p>
          The extension lets you pick pages and files on sites where you are signed in, and send them to Prep. It reads
          a page only when you ask it to. Before it downloads files or scans a course, it asks for access to that one
          site. It can’t read passwords or cookies, and sends only to Prep on this computer.
        </p>
        <div className="bs-choices" role="radiogroup" aria-label="Browser">
          {(Object.keys(BROWSERS) as Browser[]).map((b) => (
            <label key={b} className="np-check">
              <input
                type="radio"
                name="browser"
                checked={kept.browser === b}
                disabled={!ext[b].installed}
                onChange={() => keep({ browser: b, loaded: false })}
              />
              {BROWSERS[b].name}
              {!ext[b].installed ? (
                <span className="rt-small"> not found</span>
              ) : (
                BROWSERS[b].untried && <span className="rt-small"> not tested yet</span>
              )}
            </label>
          ))}
        </div>
        {kept.browser && ext[kept.browser].managed && (
          <p className="rt-note rt-note--warn">
            This browser has rules from a school or company. They may block the extension or its connection to Prep.
            Prep doesn’t get around them: ask whoever manages this computer, or save files and drop them on New pack.
          </p>
        )}
        <p>
          <strong>It worked when</strong> your browser is chosen.
        </p>
        <Help>
          <p>
            Not found? Install one of them (with Chromium 116 or newer), then click Try again. Firefox and Safari
            don’t work. In a browser that isn’t tested yet, something may not work: please report it. To see whether a browser is managed, open {page.replace('extensions', 'policy')} in it.
          </p>
        </Help>
      </>
    ),
    install: (
      <>
        <Update ext={ext} run={run} busy={busy} />
        {ext.folder.version && (
          <ol className="bs-steps">
            <li>
              Click{' '}
              <button type="button" className="rt-btn rt-btn--sm" onClick={() => void run('', showExtensionFolder)}>
                show folder
              </button>{' '}
              to see the folder called <code>extension</code>. Leave it there: the browser loads it from this place.
            </li>
            <li>
              In {name}, put <code>{page}</code> in the address bar and press Enter.{' '}
              <Copy text={page} label={`Copy ${page}`} /> Prep can’t open this page for you.
            </li>
            <li>
              Turn on <strong>Developer mode</strong>.
              <Picture browser={browser} part="mode" />
            </li>
            <li>
              Click <strong>Load unpacked</strong> and choose the folder <code>extension</code>. Choose the folder
              itself, and don’t open it first.
              <Picture browser={browser} part="load" />
            </li>
            <li>
              Click the puzzle piece next to the address bar, then pin <strong>Collect for Prep</strong>.
              <Picture browser={browser} part="pin" />
            </li>
          </ol>
        )}
        <p className="rt-note rt-note--warn">
          Developer mode lets the browser use extensions that aren’t from its store, so add only ones you trust. The
          browser may remind you of it. <strong>It has to stay on:</strong> without it, the browser turns this
          extension off. If you stop using the extension, remove it and turn Developer mode off again.
        </p>
        <p>
          <strong>It worked when</strong> the page shows a card called Collect for Prep that is switched on.
        </p>
        {!ext.folder.version && <p>Already added it another way? Then tick this and go on.</p>}
        {!ext.folder.broken && (
          <label className="np-check">
            <input type="checkbox" checked={kept.loaded} onChange={(e) => keep({ loaded: e.target.checked })} />I see
            the Collect for Prep card, and it is switched on
          </label>
        )}
        <Help>
          <ul>
            <li>No internet or a failed download: check the connection, then try again. Nothing is half installed.</li>
            <li>
              “Manifest file is missing”: you chose another folder. Choose <code>extension</code> itself.
            </li>
            <li>Developer mode is locked or missing: the browser is managed. Ask whoever manages this computer.</li>
            <li>The card is off: turn on Developer mode, then switch the card on.</li>
            <li>The folder was moved or deleted: download it here again, then click the round arrow on the card.</li>
          </ul>
        </Help>
      </>
    ),
    connect: (
      <>
        <ol className="bs-steps">
          <li>
            Prep lets {name} find it. This happens by itself; click this only if something doesn’t work:{' '}
            <button
              type="button"
              className="rt-btn rt-btn--sm"
              disabled={busy}
              onClick={() =>
                void run('Setting up the connection…', async () => {
                  await connectBrowser(browser);
                  return 'Ready. Now connect from the extension.';
                })
              }
            >
              {connection[browser] === 'ours' ? 'repair connection' : 'set up connection'}
            </button>
            {connection[browser] === 'ours' && connection.helper && ' ✓'}
          </li>
          <li>
            In {name}, open any web page and click the Prep icon. A side panel opens. Click{' '}
            <strong>Check connection</strong>, then <strong>Connect</strong>.
          </li>
          <li>
            Prep asks whether to allow it. Click <strong>Allow</strong>. This question is there so that nothing can
            connect without you noticing. It doesn’t protect against harmful programs on your computer: those could
            read your files anyway.
          </li>
          <li>The extension then sends a small test file, which Prep checks and deletes.</li>
        </ol>
        <p role="status">
          {done.connect === 'done' ? (
            <strong>Connected: the test file arrived.</strong>
          ) : connection.pairings.length > 0 ? (
            'Allowed, but no test file has arrived yet. In the side panel, click Test connection.'
          ) : (
            'Waiting for the extension…'
          )}
        </p>
        <p>
          <strong>It worked when</strong> it says “Connected” here.
        </p>
        <Help>
          <ul>
            <li>
              “The browser can’t find Prep”: click {connection[browser] === 'ours' ? 'repair' : 'set up'} connection
              above, close the browser completely and open it again.
            </li>
            <li>
              “The browser doesn’t let this extension reach Prep”: its id is wrong, so it isn’t from this folder.
              Remove it on {page} and add the folder again.
            </li>
            <li>“Too old”: update what the message names, Prep or the extension.</li>
            <li>No question in Prep: it waits two minutes. Click Connect again.</li>
            <li>Another program has Prep’s entry: Prep leaves it alone. Copy the diagnostics below and report it.</li>
            <li>It still doesn’t work: the browser may be managed. Look at {page.replace('extensions', 'policy')}.</li>
          </ul>
        </Help>
      </>
    ),
    finish: (
      <>
        <ol className="bs-steps">
          <li>Open a page with course material and click the Prep icon.</li>
          <li>
            Click <strong>This page</strong> or <strong>Linked files</strong>. If the browser asks for access to the
            site, it is for downloading the files you chose. If you say no, nothing is sent, and you can try again.
          </li>
          <li>
            Look through the list, then click <strong>Send to Prep</strong>.
          </li>
          <li>
            In Prep, open <Link href="/packs/imports">Web imports</Link>, choose the files and add them to New pack.
            Claude only reads them once you make the pack.
          </li>
        </ol>
        <p>
          <strong>It worked when</strong> your file is in Web imports.
        </p>
        <Help>
          <p>Each failed file says why. “Sign in” means that the site’s login has expired: sign in there, then click Retry failed.</p>
        </Help>
      </>
    ),
  };

  const ready = done[step] !== 'todo';
  return (
    <section className="pp-panel" aria-labelledby="bs-step">
      <ol className="bs-progress">
        {STEPS.map((s, i) => (
          <li key={s} aria-current={s === step ? 'step' : undefined} data-done={done[s]}>
            {i + 1}. {TITLES[s]}
            <span className="rt-small">
              {/* Whether the first import was made can't be seen here. */}
              {s === 'finish' || done[s] === 'todo' ? '' : done[s] === 'done' ? ' ✓ done' : ' (not checked yet)'}
            </span>
          </li>
        ))}
      </ol>
      <h2 id="bs-step">{TITLES[step]}</h2>
      {parts[step]}
      <div className="np-foot">
        {at > 0 && (
          <button type="button" className="rt-btn" onClick={() => setStep(STEPS[at - 1])}>
            back
          </button>
        )}
        <button type="button" className="rt-btn" disabled={busy} onClick={() => void run('Looking again…', async () => {})}>
          try again
        </button>
        {at < STEPS.length - 1 && (
          <button type="button" className="rt-btn rt-btn--primary" disabled={!ready} onClick={() => setStep(STEPS[at + 1])}>
            next
          </button>
        )}
      </div>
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
      keepGuide({ browser: null, loaded: false });
      return 'Removed from Prep. If Collect for Prep is still on the browser’s extensions page, click Remove there.';
    });
  };

  return (
    <section className="pp-panel">
      <div className="pp-panel__title">connection</div>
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
              const { browser } = keptGuide();
              if (registered.length === 0 && browser) {
                await connectBrowser(browser);
                return `The connection wasn’t set up, so Prep did that now. Close ${BROWSERS[browser].name} completely, open it again, and click Check connection in the side panel.`;
              }
              if (registered.length === 0) return 'Choose your browser above first.';
              if (!now.helper || !now.listening) return 'Prep’s part of the connection is damaged. Click repair.';
              if (working(now).length === 0) return 'Prep is ready, but no test file has arrived. Click Test connection in the side panel.';
              return 'Prep’s part is fine. To test the browser’s part too, click Test connection in the side panel.';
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
              return 'Repaired. Close the browser completely, open it again, and click Test connection in the side panel.';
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
    </section>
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
    <main className="rt-boot np">
      <Link href="/settings" className="rt-backlink">
        <IconChevronLeft />
        Settings
      </Link>
      <div className="rt-pagehead pp-pagehead">
        <h1>browser extension</h1>
      </div>
      <div className={message?.bad ? 'rt-note rt-note--err' : 'rt-note'} role="status" hidden={!message}>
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
