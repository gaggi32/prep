// The chat about a website (docs/SITES.md): what one needs, how far the search
// is, and what came of it. It is beside the page in Prep's browser. No lists of sources: what is missing can be asked for. What
// comes from websites is only shown as text.

import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

import { IconClose, IconSend, IconStop } from '@/components/Icons';
import { Presence } from '@/components/motion/Presence';
import { useFlip } from '@/components/motion/useFlip';
import { useLeaving, type Shown } from '@/components/motion/useLeaving';
import { formatSize } from '@/lib/app/format';
import type { Item } from '@/lib/site/core/items';
import type { SiteActions, SiteState } from '@/lib/site/site';
import { errorText, problemText } from '@/lib/site/words';

const IDEAS = ['Everything for my exam, no solutions', 'Only the learning objectives', 'All exercises, without the answers'];
/** Of a document, so that a long one opens at once. */
const MAX_SHOWN = 60_000;

/** What was typed is kept while the window lives. */
let kept = { address: '', text: '' };

const count = (n: number, what: string) => `${n.toLocaleString('en')} ${what}${n === 1 ? '' : 's'}`;

type Run = (work: () => unknown) => void;

/** `read`: pages so far, before `facts`. */
type Progress = { title: string; read?: number; facts?: string; done?: number; all?: number; state?: string };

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
          ? 'Sign in in Prep’s browser, then click “I’m signed in”. Its address bar shows where you really are. If it isn’t a sign-in page, put that address in the website field instead.'
          : `${scan.opened === 1 ? 'page' : 'pages'} read · ${scan.waiting} to go · ${count(scan.files, 'file')} found`,
      ...(scan.state === 'sign_in' ? {} : { read: scan.opened }),
      // How many there are is only known at the end.
      done: scan.opened,
      all: scan.opened + scan.waiting,
      state: scan.state,
    };
  }
  return chat.canGoOn ? { title: 'What was found is still here, and doesn’t have to be searched again.', state: 'halted' } : null;
}

function Work({ now, actions, run }: { now: Progress; actions: SiteActions; run: Run }) {
  const { state } = now;
  const button = (text: string, work: () => unknown, main = false) => (
    <button type="button" className={`rt-btn rt-btn--sm${main ? ' rt-btn--primary' : ''}`} onClick={() => run(work)}>
      {text}
    </button>
  );
  return (
    <section className="pp-panel si-work" aria-label="Progress">
      <p className="si-work__title" role="status">
        {/* A new one takes its place. */}
        <span key={now.title} className="fx-appear">
          {now.title}
        </span>
      </p>
      {state !== 'halted' && state !== 'sign_in' && (
        <progress aria-label="Progress" {...(now.all ? { value: now.done, max: now.all } : {})} />
      )}
      {now.facts && (
        <p className="rt-small">
          {now.read !== undefined && (
            <>
              Step 1 of 3 ·{' '}
              <span className="fx-roll">
                <span key={now.read}>{now.read.toLocaleString('en')}</span>
              </span>{' '}
            </>
          )}
          {now.facts}
        </p>
      )}
      {state && (
        <div className="si-row">
          {state === 'sign_in' && button('sign in', actions.showSignIn, true)}
          {state === 'running' && button('pause', actions.pause)}
          {['paused', 'interrupted', 'sign_in'].includes(state) && button(state === 'sign_in' ? 'I’m signed in' : 'resume', actions.resume)}
          {state === 'halted' ? button('go on', actions.goOn, true) : button('use what was found', actions.endSearch)}
        </div>
      )}
    </section>
  );
}

function Row({
  shown: { item, key, state },
  disabled,
  actions,
  run,
  onShow,
}: {
  shown: Shown<Item>;
  disabled: boolean;
  actions: SiteActions;
  run: Run;
  onShow: () => void;
}) {
  const name = item.kind === 'page' ? item.title : item.name;
  const kind = item.made ? 'document' : item.type ? item.type.toUpperCase() : item.kind === 'image' ? 'picture' : 'file';
  return (
    <li className="np-file si-item" data-flip={key} data-state={state} inert={state === 'out'}>
      <label className="wi-row">
        <input
          type="checkbox"
          checked={item.selected}
          disabled={disabled}
          onChange={(e) => {
            const { checked } = e.target;
            run(() => actions.select(item.id, checked));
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
        onClick={() => run(() => actions.remove(item.id))}
      >
        <IconClose />
      </button>
    </li>
  );
}

const idOf = (item: Item) => item.id;

export const isSiteWorking = ({ busy, chat, scan }: SiteState) =>
  busy !== null || chat.asking || scan?.state === 'running';

/**
 * `extra`: more under the website's field, which it can fill in.
 */
export function SiteChat({
  site,
  actions,
  extra,
}: {
  site: SiteState;
  actions: SiteActions;
  extra?: (fill: (address: string) => void) => ReactNode;
}) {
  const [draft, setDraft] = useState(kept);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [shown, setShown] = useState<{ id: string; text: string } | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const end = useRef<HTMLDivElement>(null);
  const sending = useRef(false);

  const { items, chat, busy } = site;
  const rows = useLeaving(items, idOf);
  const list = useRef<HTMLUListElement>(null);
  useFlip(list);
  const now = progressOf(site);
  const isWorking = isSiteWorking(site);
  const chosen = items.filter((i) => i.selected).length;
  // A document that was made anew is another one.
  const document = shown && items.some((i) => i.id === shown.id) ? shown : null;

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
        const done = await actions.say(text, address);
        // Not what was typed meanwhile.
        change({ ...(kept.address === address ? { address: done.address } : {}), ...(kept.text === text ? { text: '' } : {}) });
        if (done.isOnlyAddress) setNote('And what do you need from there?');
      } finally {
        sending.current = false;
      }
    });

  const add = () =>
    run(async () => {
      const { added, failed } = await actions.add();
      if (failed > 0) {
        return setNote(`${added} of ${added + failed} added to the new pack. The others say why not. You can try again.`);
      }
    });

  function key(e: KeyboardEvent) {
    // Not while a character is being put together, and never to stop.
    if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
    e.preventDefault();
    if (!chat.asking) send();
  }

  return (
    <>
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
        {extra?.((address) => {
          change({ address });
          box.current?.focus();
        })}
        <Presence when={chat.said.length === 0} motion="fold">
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
        </Presence>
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
        {(shownNow) => <Work now={shownNow} actions={actions} run={run} />}
      </Presence>

      <Presence when={items.length > 0} motion="fold">
        <section className="pp-panel" aria-label="For the pack">
          <div className="pp-panel__title">for the pack</div>
          <ul ref={list} className="np-files">
            {rows.map((row) => (
              <Row
                key={row.key}
                shown={row}
                disabled={busy !== null}
                actions={actions}
                run={run}
                onShow={() =>
                  run(async () => {
                    if (document?.id === row.key) return setShown(null);
                    setShown({ id: row.key, text: await actions.textOf(row.key) });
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
      </Presence>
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
          if (chat.asking) run(actions.stopAsking);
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
    </>
  );
}
