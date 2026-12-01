// From a website (docs/SITES.md): the user names a website and says what they
// need. A chat, how far it is, and what came of it. No lists of sources: what
// is missing can be asked for. What comes from websites is only shown as text.

import { addTransitionType, startTransition, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useNavigate } from 'react-router';

import { ask } from '@/components/Dialogs';
import { IconChevronLeft, IconClose, IconSend, IconStop } from '@/components/Icons';
import Link from '@/components/Link';
import { Presence } from '@/components/motion/Presence';
import { formatSize } from '@/lib/app/format';
import type { Item } from '@/lib/site/core/items';
import {
  addChosen,
  clear,
  endSearch,
  errorText,
  goOn,
  pause,
  problemText,
  remove,
  resume,
  say,
  select,
  showSignIn,
  signOut,
  startSite,
  stopAsking,
  textOf,
  useSite,
  type SiteState,
} from '@/lib/site/site';

const IDEAS = ['Everything for my exam, no solutions', 'Only the learning objectives', 'All exercises, without the answers'];
/** Of a document, so that a long one opens at once. */
const MAX_SHOWN = 60_000;

/** What was typed is kept while the window lives. */
let kept = { address: '', text: '' };

const count = (n: number, what: string) => `${n.toLocaleString('en')} ${what}${n === 1 ? '' : 's'}`;

type Progress = { title: string; facts?: string; done?: number; all?: number; state?: string };

/** How far it is; null when nothing is going on. */
function progressOf({ busy, chat, scan }: SiteState): Progress | null {
  if (busy === 'opening') return { title: 'Opening the website…' };
  if (busy === 'adding') return { title: 'Adding to the new pack…' };
  if (chat.asking) {
    const p = chat.progress;
    if (!p) return { title: 'Thinking…' };
    const isChoosing = p.step === 'choose';
    return {
      title: isChoosing ? 'Choosing pages and files…' : 'Picking the parts that fit…',
      facts: isChoosing ? 'Step 2 of 3' : 'Step 3 of 3',
      done: p.done,
      all: p.all,
    };
  }
  if (scan && ['running', 'paused', 'interrupted', 'sign_in'].includes(scan.state)) {
    const time = scan.until && new Date(scan.until).toLocaleTimeString('en-GB');
    const titles: Record<string, string> = {
      running: time
        ? `The website asked for a pause. The search goes on at ${time}.`
        : `Searching ${new URL(scan.start).host}…`,
      paused: `Search paused${scan.problem ? `: ${problemText(scan.problem)}` : ''}`,
      interrupted: 'The search was interrupted.',
      sign_in: 'The website wants you to sign in, or leads to another website.',
    };
    return {
      title: titles[scan.state],
      facts:
        scan.state === 'sign_in'
          ? 'Sign in in the window that opens, then close it: the search goes on. Its title shows the real address. If it isn’t a sign-in page, put that address in the field above instead.'
          : `Step 1 of 3 · ${count(scan.opened, 'page')} read · ${scan.waiting} to go · ${count(scan.files, 'file')} found`,
      // How many there are is only known at the end.
      done: scan.opened,
      all: scan.opened + scan.waiting,
      state: scan.state,
    };
  }
  return chat.canGoOn ? { title: 'What was found is still here, and doesn’t have to be searched again.', state: 'halted' } : null;
}

function Work({ now, run }: { now: Progress; run: (work: () => unknown) => void }) {
  const { state } = now;
  const button = (text: string, work: () => unknown, main = false) => (
    <button type="button" className={`rt-btn rt-btn--sm${main ? ' rt-btn--primary' : ''}`} onClick={() => run(work)}>
      {text}
    </button>
  );
  return (
    <section className="pp-panel si-work" aria-label="Progress">
      <p className="si-work__title" role="status">
        {now.title}
      </p>
      {state !== 'halted' && state !== 'sign_in' && (
        <progress aria-label="Progress" {...(now.all ? { value: now.done, max: now.all } : {})} />
      )}
      {now.facts && <p className="rt-small">{now.facts}</p>}
      {state && (
        <div className="si-row">
          {state === 'sign_in' && button('sign in', showSignIn, true)}
          {state === 'running' && button('pause', pause)}
          {['paused', 'interrupted', 'sign_in'].includes(state) && button(state === 'sign_in' ? 'I’m signed in' : 'resume', resume)}
          {state === 'halted' ? button('go on', goOn, true) : button('use what was found', endSearch)}
        </div>
      )}
    </section>
  );
}

function Row({ item, disabled, run, onShow }: { item: Item; disabled: boolean; run: (work: () => unknown) => void; onShow: () => void }) {
  const name = item.kind === 'page' ? item.title : item.name;
  const kind = item.made ? 'document' : item.type ? item.type.toUpperCase() : item.kind === 'image' ? 'picture' : 'file';
  return (
    <li className="np-file">
      <label className="wi-row">
        <input
          type="checkbox"
          checked={item.selected}
          disabled={disabled}
          onChange={(e) => {
            const { checked } = e.target;
            run(() => select(item.id, checked));
          }}
        />
        <span className="np-file__text">
          <span className="np-file__name">{name}</span>
          <span className="np-file__facts">
            {item.size === null ? kind : `${kind} · ${formatSize(item.size)}`}
            {item.problem && item.status === 'failed' && <span className="rt-rust"> · {problemText(item.problem)}</span>}
          </span>
        </span>
      </label>
      {item.made && (
        <button type="button" className="rt-btn rt-btn--sm" onClick={onShow}>
          read
        </button>
      )}
      <button
        type="button"
        className="np-remove"
        aria-label={`Remove ${name}`}
        title="Remove"
        disabled={disabled}
        onClick={() => run(() => remove(item.id))}
      >
        <IconClose />
      </button>
    </li>
  );
}

export function SiteScreen() {
  const navigate = useNavigate();
  const site = useSite();
  const [draft, setDraft] = useState(kept);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [shown, setShown] = useState<{ id: string; text: string } | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const end = useRef<HTMLDivElement>(null);
  const sending = useRef(false);

  const { items, chat, busy, scan } = site;
  const now = progressOf(site);
  const isWorking = busy !== null || chat.asking || scan?.state === 'running';
  const chosen = items.filter((i) => i.selected).length;
  // A document that was made anew is another one.
  const document = shown && items.some((i) => i.id === shown.id) ? shown : null;

  useEffect(() => {
    startSite().catch((err: unknown) => setError(errorText(err)));
  }, []);
  const isBusy = now !== null;
  useEffect(() => {
    // Not at every step: the user may read further up.
    if (chat.said.length > 0) end.current?.scrollIntoView({ block: 'nearest' });
  }, [chat.said.length, isBusy]);

  function change(changes: Partial<typeof kept>) {
    kept = { ...kept, ...changes };
    setDraft(kept);
  }

  function run(work: () => unknown) {
    setError(null);
    setNote(null);
    void Promise.resolve()
      .then(work)
      .catch((err: unknown) => setError(errorText(err)));
  }

  const send = () =>
    run(async () => {
      const { text, address } = kept;
      if (!text.trim() || sending.current) return box.current?.focus();
      // Two quick clicks are one message.
      sending.current = true;
      try {
        const done = await say(text, address);
        // Not what was typed meanwhile.
        change({ ...(kept.address === address ? { address: done.address } : {}), ...(kept.text === text ? { text: '' } : {}) });
        if (done.isOnlyAddress) setNote('And what do you need from there?');
      } finally {
        sending.current = false;
      }
    });

  const add = () =>
    run(async () => {
      const { added, failed } = await addChosen();
      if (failed > 0) {
        return setNote(`${added} of ${added + failed} added to the new pack. The others say why not. You can try again.`);
      }
      startTransition(() => {
        addTransitionType('nav-back');
        void navigate('/packs/new');
      });
    });

  function key(e: KeyboardEvent) {
    // Not while a character is being put together, and never to stop.
    if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
    e.preventDefault();
    if (!chat.asking) send();
  }

  return (
    <main className="rt-boot np">
      <Link href="/packs/new" className="rt-backlink">
        <IconChevronLeft />
        New pack
      </Link>
      <div className="rt-pagehead pp-pagehead">
        <h1>from a website</h1>
        {chat.said.length > 0 && (
          <button type="button" className="rt-btn rt-btn--sm" disabled={isWorking} onClick={() => run(clear)}>
            new chat
          </button>
        )}
      </div>

      <section className="pp-panel">
        <label className="rt-field">
          <span className="rt-field__label">website</span>
          <input
            className="rt-input"
            inputMode="url"
            spellCheck={false}
            autoComplete="off"
            maxLength={2000}
            placeholder="school.example/course"
            value={draft.address}
            onChange={(e) => change({ address: e.target.value })}
            onKeyDown={(e) => {
              if (e.key !== 'Enter') return;
              e.preventDefault();
              box.current?.focus();
            }}
          />
        </label>
        {chat.said.length === 0 && (
          <div className="si-welcome">
            <p>
              Say what you need and what to leave out. Prep goes through the website and makes one short document, word
              for word, with only the files you need.
            </p>
            <div className="si-row">
              {IDEAS.map((idea) => (
                <button
                  key={idea}
                  type="button"
                  className="rt-btn rt-btn--sm"
                  onClick={() => {
                    change({ text: idea });
                    box.current?.focus();
                  }}
                >
                  {idea}
                </button>
              ))}
            </div>
          </div>
        )}
      </section>

      <div className="si-said" role="log" aria-live="polite" aria-label="Chat">
        {chat.said.map((s, i) => (
          // Only added at the end; at the limit, the oldest go.
          <p key={i} className={`si-msg si-msg--${s.role === 'user' ? 'user' : (s.how ?? 'claude')}`}>
            {s.text}
          </p>
        ))}
      </div>

      <Presence when={now} motion="fold">
        {(shownNow) => <Work now={shownNow} run={run} />}
      </Presence>

      {items.length > 0 && (
        <section className="pp-panel fx-appear" aria-label="For the pack">
          <div className="pp-panel__title">for the pack</div>
          <ul className="np-files">
            {items.map((item) => (
              <Row
                key={item.id}
                item={item}
                disabled={busy !== null}
                run={run}
                onShow={() =>
                  run(async () => {
                    if (document?.id === item.id) return setShown(null);
                    setShown({ id: item.id, text: await textOf(item.id) });
                  })
                }
              />
            ))}
          </ul>
          <Presence when={document} motion="fold">
            {(d) => (
              <pre className="si-text" tabIndex={0} aria-label="The document">
                {d.text.slice(0, MAX_SHOWN)}
                {d.text.length > MAX_SHOWN && '\n\n… This is only the start.'}
              </pre>
            )}
          </Presence>
          <div className="np-foot">
            <button type="button" className="rt-btn rt-btn--primary" disabled={isWorking || chosen === 0} onClick={add}>
              add {chosen} to the new pack
            </button>
          </div>
        </section>
      )}
      <div ref={end} />

      <Presence when={error} motion="fold">
        {(text) => (
          <div className="rt-note rt-note--err" role="alert">
            {text}
          </div>
        )}
      </Presence>
      <Presence when={note} motion="fold">
        {(text) => (
          <div className="rt-note" role="status">
            {text}
          </div>
        )}
      </Presence>

      <form
        className="si-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (chat.asking) run(stopAsking);
          else send();
        }}
      >
        <textarea
          ref={box}
          className="rt-input"
          rows={2}
          maxLength={1000}
          aria-label="What you need"
          placeholder="All about brakes, no solutions"
          value={draft.text}
          onChange={(e) => change({ text: e.target.value })}
          onKeyDown={key}
        />
        <button
          type="submit"
          className="rt-btn rt-btn--primary"
          aria-label={chat.asking ? 'Stop' : 'Send'}
          title={chat.asking ? 'Stop' : 'Send'}
          disabled={busy !== null}
        >
          {chat.asking ? <IconStop /> : <IconSend />}
        </button>
      </form>

      <div className="si-foot rt-small">
        <p>
          Prep opens up to 500 pages, about one a second, and skips links that look like they change something. It can’t
          recognise all of them. Only search websites you’re allowed to. After the search, the names of what was found
          and the text of the pages that may fit go to Claude. Your sign-in doesn’t.
        </p>
        <p>
          Can’t sign in here? <Link href="/settings/browser">Use the browser extension</Link> ·{' '}
          <button
            type="button"
            className="si-link"
            disabled={isWorking}
            onClick={() =>
              run(async () => {
                const sure = await ask.confirm('Sign out of all websites in Prep? Your own browser stays as it is.', {
                  ok: 'sign out',
                  safe: true,
                });
                if (!sure) return;
                await signOut();
                setNote('Prep is signed out of all websites.');
              })
            }
          >
            sign out of all websites
          </button>
        </p>
      </div>
    </main>
  );
}
