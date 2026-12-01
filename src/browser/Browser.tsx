// Prep's browser, all but the pages: the tabs, the address bar and the chat.
// Rust puts each page on top, in the room left for it (tabs.rs). So nothing
// drawn here may reach into that room, or it would be behind the page.

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';

import { IconChat, IconChevronLeft, IconChevronRight, IconClose, IconPack, IconPlus, IconReload } from '@/components/Icons';
import { Presence } from '@/components/motion/Presence';
import { useLeaving } from '@/components/motion/useLeaving';
import { isSiteWorking, SiteChat } from '@/components/SiteChat';
import { motionLevel } from '@/lib/app/theme';
import { readAddress } from '@/lib/site/address';
import { remoteActions, useRemoteSite } from '@/lib/site/remote';
import type { SiteState } from '@/lib/site/site';
import {
  addressParts,
  closeTab,
  go,
  move,
  newTab,
  onDownload,
  ready,
  selectTab,
  showPanel,
  tabsState,
  useTabs,
  type Tab,
  type Tabs,
} from '@/lib/site/tabs';
import { errorText } from '@/lib/site/words';

const NOT_AN_ADDRESS = 'That isn’t a website’s address. It should look like school.example/course.';
const NO_DOWNLOADS = 'Files can’t be downloaded here. Ask for them in the chat instead.';

function nameOf(tab: Tab): string {
  if (tab.title) return tab.title;
  return addressParts(tab.url)?.host ?? (tab.search ? 'Search' : 'New tab');
}

/**
 * The address of the page that is there. Only what was really typed takes its
 * place: the field can have the focus when a page comes, such as a sign-in.
 */
function Address({ tab, onGo }: { tab: Tab | undefined; onGo: (text: string) => void }) {
  const [typed, setTyped] = useState<string | null>(null);
  const [focused, setFocused] = useState(false);
  const box = useRef<HTMLInputElement>(null);
  const url = tab?.url ?? '';
  const parts = addressParts(url);
  const isCovered = !focused && parts !== null;
  const isEmpty = !tab || (!tab.search && !url);
  useEffect(() => {
    if (isEmpty) box.current?.focus();
  }, [isEmpty, tab?.id]);
  return (
    <form
      className="br-address"
      onSubmit={(e) => {
        e.preventDefault();
        if (typed?.trim()) onGo(typed);
        box.current?.blur();
      }}
    >
      {url.startsWith('http://') && <span className="br-address__warn">not secure</span>}
      <span className="br-address__field">
        <input
          ref={box}
          aria-label="Address"
          inputMode="url"
          spellCheck={false}
          autoComplete="off"
          maxLength={8000}
          placeholder="school.example/course"
          className={isCovered ? 'is-covered' : undefined}
          value={typed ?? url}
          onFocus={(e) => {
            setFocused(true);
            const { target } = e;
            requestAnimationFrame(() => target.select());
          }}
          onChange={(e) => setTyped(e.target.value)}
          onBlur={() => {
            setFocused(false);
            setTyped(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') box.current?.blur();
          }}
        />
        {isCovered && (
          // A new address rises into its place: in a search, that is each page.
          <span key={url} className="br-address__parts fx-appear" aria-hidden="true">
            {parts.before}
            <strong>{parts.host}</strong>
            {parts.after}
          </span>
        )}
      </span>
    </form>
  );
}

type Run = (work: () => Promise<unknown>) => void;

const tabKey = (tab: Tab) => String(tab.id);

/** Tabs grow and shrink, and what marks the one in front slides to the next. */
function TabList({
  tabs,
  active,
  isSearching,
  run,
}: Pick<Tabs, 'tabs' | 'active'> & { isSearching: boolean; run: Run }) {
  const shown = useLeaving(tabs, tabKey);
  const list = useRef<HTMLDivElement>(null);
  const last = useRef<{ id: number | null; left: number; width: number } | null>(null);

  useLayoutEffect(() => {
    const mark = list.current?.querySelector<HTMLElement>('.br-tab__mark');
    if (!mark) return;
    // Not where it is on its way, but where it goes.
    for (const a of mark.getAnimations()) if (last.current?.id !== active) a.cancel();
    const { left, width } = mark.parentElement!.getBoundingClientRect();
    const before = last.current;
    last.current = { id: active, left, width };
    // A new tab grows with its own.
    if (!before || before.id === active || width === 0 || mark.parentElement?.dataset.state === 'in') return;
    if (motionLevel() !== 'full') return;
    mark.animate(
      [{ transform: `translateX(${before.left - left}px) scaleX(${before.width / width})` }, { transform: 'none' }],
      { duration: 280, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' },
    );
  });

  return (
    <div ref={list} className="br-tabs__list" role="tablist" aria-label="Tabs">
      {shown.map(({ key, item: t, state }) => {
        const isActive = t.id === active && state !== 'out';
        return (
          <div
            key={key}
            className={`br-tab${isActive ? ' is-active' : ''}`}
            data-state={state}
            inert={state === 'out'}
          >
            {isActive && <span className="br-tab__mark" aria-hidden="true" />}
            <button
              type="button"
              role="tab"
              aria-selected={isActive}
              className="br-tab__name"
              title={nameOf(t)}
              onClick={() => run(() => selectTab(t.id))}
            >
              {t.search && <span className={`br-tab__search${isSearching ? ' is-busy' : ''}`}>search</span>}
              <span key={nameOf(t)} className="br-tab__text fx-appear">
                {nameOf(t)}
              </span>
            </button>
            {!t.search && (
              <button
                type="button"
                className="br-icon br-tab__close"
                aria-label={`Close ${nameOf(t)}`}
                title="Close"
                onClick={() => run(() => closeTab(t.id))}
              >
                <IconClose size={12} />
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** What is seen until there is a page, which then covers it. */
function NoPage({ tab }: { tab: Tab | undefined }) {
  if (tab?.starting) {
    return (
      <div className="br-ghost" role="status" aria-label="Opening the page">
        {[42, 94, 88, 63, 0, 91, 78, 85].map((length, i) => (
          <span key={i} style={{ width: `${length}%` }} />
        ))}
      </div>
    );
  }
  if (tab?.url) return null;
  return (
    <div key={tab?.id ?? 0} className="br-start">
      <span className="br-start__icon">{tab?.search ? <IconChat size={30} /> : <IconPack size={30} />}</span>
      <h1>{tab?.search ? 'Nothing is being searched' : 'Where is your material?'}</h1>
      <p>
        {tab?.search
          ? 'While Prep searches a website, you can watch its pages here.'
          : 'Type your website’s address above and sign in if you have to. Then click “Use the page I’m on” and say what you need.'}
      </p>
    </div>
  );
}

/** What one should know, and signing out. Asked here: a dialog would be behind the page. */
function About({ site, onDone }: { site: SiteState; onDone: (text: string) => void }) {
  const [asking, setAsking] = useState(false);
  const isWorking = isSiteWorking(site);

  function signOut() {
    setAsking(false);
    remoteActions.signOut().then(
      () => onDone('Prep is signed out of all websites.'),
      (err: unknown) => onDone(errorText(err)),
    );
  }

  return (
    <div className="si-foot rt-small">
      <p>
        Prep opens up to 500 pages and skips links that look like they change something. It can’t recognise all of
        them. Only search websites you’re allowed to. While you watch, each page is loaded once more and its scripts
        run with your sign-in. If you close this window, that only happens for pages that show nothing without them.
      </p>
      <p>
        After the search, the names of what was found and the text of the pages that may fit go to Claude. Your
        sign-in doesn’t.
      </p>
      <p>
        Can’t sign in here?{' '}
        <button type="button" className="si-link" onClick={() => void remoteActions.showExtension().catch(() => {})}>
          Use the browser extension
        </button>{' '}
        ·{' '}
        <button
          type="button"
          className="si-link"
          aria-expanded={asking}
          disabled={isWorking}
          onClick={() => setAsking(!asking)}
        >
          sign out of all websites
        </button>
      </p>
      <Presence when={asking} motion="fold">
        <div className="rt-note">
          All tabs are closed. Your own browser stays as it is.
          <div className="si-row">
            <button type="button" className="rt-btn rt-btn--sm rt-btn--primary" disabled={isWorking} onClick={signOut}>
              sign out
            </button>
            <button type="button" className="rt-btn rt-btn--sm" onClick={() => setAsking(false)}>
              cancel
            </button>
          </div>
        </div>
      </Presence>
    </div>
  );
}

/**
 * The chat leaves before the page takes its room, and comes once there is
 * room for it: the page would cover it.
 */
function usePanel(isThere: boolean, run: Run) {
  const side = useRef<HTMLElement>(null);
  const [leaving, setLeaving] = useState(false);
  if (leaving && !isThere) setLeaving(false);
  const latest = useRef(run);
  useEffect(() => {
    latest.current = run;
  });
  useEffect(() => {
    if (!leaving) return;
    let current = true;
    const done = () => {
      if (!current) return;
      current = false;
      latest.current(() => showPanel(false).catch((err: unknown) => {
        setLeaving(false);
        throw err;
      }));
    };
    const playing = side.current?.getAnimations() ?? [];
    void Promise.allSettled(playing.map((a) => a.finished)).then(done);
    // A window that isn't drawn plays none.
    const timer = window.setTimeout(done, 500);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [leaving]);
  const toggle = () => {
    if (isThere) setLeaving(!leaving);
    else run(() => showPanel(true));
  };
  return { side, leaving, toggle };
}

export function Browser() {
  const state = useTabs();
  const site = useRemoteSite();
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => onDownload(() => setNote(NO_DOWNLOADS)), []);
  useEffect(() => {
    if (!note) return;
    const timer = window.setTimeout(() => setNote(null), 6000);
    return () => window.clearTimeout(timer);
  }, [note]);

  function run(work: () => Promise<unknown>) {
    setNote(null);
    work().catch((err: unknown) => setNote(typeof err === 'string' && err !== 'internal' ? err : 'That didn’t work.'));
  }
  const { side, leaving, toggle } = usePanel(state?.panel ?? true, run);
  const isDrawn = state !== null;
  useLayoutEffect(() => {
    // It is shown only now, and comes in with `open`.
    if (isDrawn) ready().catch(() => {});
  }, [isDrawn]);

  if (!state) return null;
  const { tabs, active, panel, bar, width } = state;
  const tab = tabs.find((t) => t.id === active);
  const isWorking = !site || isSiteWorking(site);

  function open(text: string) {
    const url = readAddress(text);
    if (url) run(() => go(url.href));
    else setNote(NOT_AN_ADDRESS);
  }

  return (
    <div
      className={`br${panel ? '' : ' is-wide'}`}
      data-open={state.open}
      style={{ '--br-bar': `${bar}px`, '--br-panel': `${width}px` } as CSSProperties}
    >
      <header className="br-bar">
        <div className="br-tabs">
          <TabList tabs={tabs} active={active} isSearching={site?.scan?.state === 'running'} run={run} />
          <button type="button" className="br-icon" aria-label="New tab" title="New tab" onClick={() => run(newTab)}>
            <IconPlus />
          </button>
        </div>
        <div className="br-tools">
          <button
            type="button"
            className="br-icon"
            aria-label="Back"
            title="Back"
            disabled={!tab?.back}
            onClick={() => run(() => move('back'))}
          >
            <IconChevronLeft />
          </button>
          <button
            type="button"
            className="br-icon"
            aria-label="Forward"
            title="Forward"
            disabled={!tab?.forward}
            onClick={() => run(() => move('forward'))}
          >
            <IconChevronRight />
          </button>
          <button
            type="button"
            className="br-icon"
            aria-label="Reload"
            title="Reload"
            disabled={!tab?.url}
            onClick={() => run(() => move('reload'))}
          >
            <IconReload />
          </button>
          <Address key={tab?.id ?? 0} tab={tab} onGo={open} />
          {/* Above the page: below, it would be behind it. */}
          <Presence when={note} motion="own" className="br-note" role="status" title={note ?? undefined}>
            {(text) => text}
          </Presence>
          <button
            type="button"
            className="br-icon"
            aria-label="Chat"
            title={panel && !leaving ? 'Hide the chat' : 'Show the chat'}
            aria-pressed={panel && !leaving}
            onClick={toggle}
          >
            <IconChat />
          </button>
        </div>
        <Presence when={tab?.loading || tab?.starting} motion="own" className="br-loading" aria-hidden="true">
          <span />
        </Presence>
      </header>

      {/* Behind the page, when there is one. */}
      <main className="br-page">
        <NoPage tab={tab} />
      </main>

      {/* It stays when it is hidden, with what was typed. */}
      <aside
        ref={side}
        className="rt-page pp-page br-side"
        aria-label="Chat"
        hidden={!panel}
        inert={leaving}
        data-state={leaving ? 'out' : 'in'}
      >
        <div className="br-side__head">
          <h2>Find your material</h2>
          <Presence when={site && site.chat.said.length > 0} motion="pop">
            <button
              type="button"
              className="rt-btn rt-btn--sm"
              disabled={isWorking}
              onClick={() => remoteActions.clear().catch((err: unknown) => setNote(errorText(err)))}
            >
              new chat
            </button>
          </Presence>
        </div>
        {site ? (
          <SiteChat
            site={site}
            actions={remoteActions}
            extra={(fill) => (
              <button
                type="button"
                className="rt-btn rt-btn--sm br-use"
                disabled={!tab?.url}
                onClick={() =>
                  run(async () => {
                    // As it is now: a page can change its address without loading.
                    const now = await tabsState();
                    const url = now.tabs.find((t) => t.id === now.active)?.url;
                    if (url) fill(url);
                  })
                }
              >
                use the page I’m on
              </button>
            )}
          />
        ) : (
          <p className="rt-small pp-loading">The chat is opening…</p>
        )}
        {site && <About site={site} onDone={setNote} />}
      </aside>
    </div>
  );
}
