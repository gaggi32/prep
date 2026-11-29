// The library: every pack as a little stack of paper, by subject, with how
// well its exercises went. Files dropped anywhere on it start a new pack.

import { addTransitionType, startTransition, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';

import { ClaudeSetup, claudeReady, useClaudeStatus } from '@/components/ClaudeSetup';
import { ExamDate } from '@/components/ExamDate';
import { IconChevronRight, IconPlus } from '@/components/Icons';
import { LanguageStamp } from '@/components/LanguageStamp';
import Link from '@/components/Link';
import { Presence } from '@/components/motion/Presence';
import { useFlip } from '@/components/motion/useFlip';
import { useCurrentRun, useDataVersion } from '@/lib/app/events';
import { groupPacks, SORTS, sortPacks, type Group, type Sort } from '@/lib/app/library';
import { takeDropped, useFileDrop } from '@/lib/app/materials';
import { movePacksFolder, readPackOutputs, type CurrentRun, type Settings } from '@/lib/app/native';
import { useSettings } from '@/lib/app/settings';
import { coverageRows } from '@/lib/pack/coverage';
import { glance, type Glance } from '@/lib/pack/glance';
import { fileScore, type Tone } from '@/lib/pack/results';
import { coverageSchema, exercisesSchema } from '@/lib/pack/schema';
import { readOutput, type RawPack } from '@/lib/pack/validate';
import { asApiError } from '@/lib/store/errors';
import { listPacks, type PackRow } from '@/lib/store/packs';
import { loadPractice } from '@/lib/store/practice';
import { latestRuns, packState, type PackState, type RunRow } from '@/lib/store/runs';

/** The colour of what is said about a pack, where it means something. */
const COLOURS: Partial<Record<PackState['kind'], string>> = {
  missing: 'rt-rust',
  failed: 'rt-rust',
  review: 'rt-gold',
  waiting: 'rt-gold',
};

/** "2/4": the task Claude is at. */
function position(live: CurrentRun | null): string {
  if (!live || live.tasks.length === 0) return '';
  const done = live.tasks.filter((t) => t.status === 'completed').length;
  return ` ${Math.min(done + 1, live.tasks.length)}/${live.tasks.length}`;
}

/** What a tile shows of a pack's files and of how its exercises went. */
type Look = {
  top: Glance | null;
  /** null without exercises. */
  score: { got: number; all: number } | null;
  /** How each objective went. */
  objectives: Tone[];
};

async function lookAt(packId: string, raw: RawPack): Promise<Look> {
  const exercises = readOutput(raw.exercises, exercisesSchema);
  const coverage = readOutput(raw.coverage, coverageSchema);
  // Without it, as if nothing was checked.
  const saved = exercises ? await loadPractice(packId, exercises).catch(() => new Map()) : new Map();
  return {
    top: raw.guide?.trim() ? glance(raw.guide) : null,
    score: exercises && fileScore(exercises, saved),
    objectives:
      exercises && coverage ? coverageRows(coverage, new Set(), exercises, saved).objectives.map((o) => o.tone) : [],
  };
}

/** The score as a bar, and a dot for each objective. Nothing is shown before anything was made. */
function Progress({ score, objectives }: Pick<Look, 'score' | 'objectives'>) {
  if (!score || score.all === 0) return null;
  const right = objectives.filter((tone) => tone === 'right').length;
  return (
    <>
      <span className="pk-score" role="img" aria-label={`${score.got} of ${score.all} points`}>
        <span className="pk-score__bar">
          <span style={{ width: `${(score.got / score.all) * 100}%` }} />
        </span>
        {score.got}/{score.all}
      </span>
      {objectives.length > 0 && (
        <span
          className="pk-dots"
          role="img"
          aria-label={`${right} of ${objectives.length} objectives all right`}
          title={`${right} of ${objectives.length} objectives all right`}
        >
          {objectives.map((tone, i) => (
            <span key={i} className={`cv-dot is-${tone}`} />
          ))}
        </span>
      )}
    </>
  );
}

type StackProps = {
  pack: PackRow;
  run: RunRow | undefined;
  live: CurrentRun | null;
  version: number;
  /** It wasn't there when the library was last shown. */
  isNew: boolean;
};

function PackStack({ pack, run, live, version, isNew }: StackProps) {
  const [look, setLook] = useState<Look | null>(null);
  const ready = pack.status === 'ready' || pack.status === 'review';
  const state = packState(pack.status, run);

  useEffect(() => {
    if (!ready) return setLook(null);
    let current = true;
    readPackOutputs(pack.id)
      .then((raw) => lookAt(pack.id, raw))
      .then((found) => current && setLook(found))
      // Its title is on the sheet.
      .catch(() => current && setLook(null));
    return () => {
      current = false;
    };
  }, [pack.id, ready, version]);

  const top = look?.top;
  const looks = [!ready && 'is-empty', state.kind === 'making' && 'is-making', isNew && 'is-new', COLOURS[state.kind] && `is-${state.kind}`];
  return (
    <Link href={`/packs/${pack.id}`} className={['pk-tile', ...looks].filter(Boolean).join(' ')}>
      <span className="pk-stack" aria-hidden="true">
        {ready && <span className="pk-stack__under" />}
        {ready && <span className="pk-stack__under" />}
        <span className="pk-stack__top">
          <span className="pk-stack__title">{top?.title ?? pack.title}</span>
          {top?.sections.map((s, i) => (
            <span key={i} className="pk-stack__line">
              {s}
            </span>
          ))}
        </span>
      </span>
      <span className="pk-tile__stamp">
        <LanguageStamp language={pack.language} terms={pack.termsLanguage} />
      </span>
      <span className="pk-tile__info">
        <span className="pk-tile__name">{pack.title}</span>
        <span className="pk-tile__facts">
          <ExamDate date={pack.examDate} />
          {state.kind !== 'ready' && (
            <span className={COLOURS[state.kind]}>
              {state.text}
              {position(live)}
            </span>
          )}
        </span>
        {look && <Progress {...look} />}
      </span>
    </Link>
  );
}

type GroupProps = {
  group: Group<PackRow>;
  /** The only group there is, without a subject: it needs no heading. */
  plain: boolean;
  folded: boolean;
  onFold: () => void;
  tile: (pack: PackRow) => React.ReactNode;
};

function PackGroup({ group, plain, folded, onFold, tile }: GroupProps) {
  const list = useRef<HTMLDivElement>(null);
  const body = useId();
  useFlip(list);
  return (
    <section className="pk-group" data-flip={group.key} aria-label={group.subject || 'No subject'}>
      {!plain && (
        <button type="button" className="pk-group__head" aria-expanded={!folded} aria-controls={body} onClick={onFold}>
          <IconChevronRight size={14} />
          <span className="pk-group__name">{group.subject || 'No subject'}</span>
          <span className="pk-group__count">{group.packs.length}</span>
        </button>
      )}
      <div id={body}>
        <Presence when={plain || !folded} motion="fold">
          <div ref={list} className="pk-list">
            {group.packs.map(tile)}
          </div>
        </Presence>
      </div>
    </section>
  );
}

/** The packs when the library was last shown, so a new one can be told. */
let seen: Set<string> | null = null;

export function Library() {
  const { settings, save } = useSettings();
  /** Chosen here: shown at once, also when it can't be kept. */
  const [chosen, setChosen] = useState<Partial<Pick<Settings, 'librarySort' | 'libraryFolded'>>>({});
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
  const navigate = useNavigate();
  const [packs, setPacks] = useState<PackRow[] | null>(null);
  const [runs, setRuns] = useState(new Map<string, RunRow>());
  const [error, setError] = useState<string | null>(null);
  const version = useDataVersion();
  const live = useCurrentRun();
  const claude = useClaudeStatus();
  const needsSetup = claude.status !== null && !claudeReady(claude.status);
  const { recheck } = claude;
  const list = useRef<HTMLDivElement>(null);
  useFlip(list);

  // Back from installing or signing in.
  useEffect(() => {
    if (!needsSetup) return;
    window.addEventListener('focus', recheck);
    return () => window.removeEventListener('focus', recheck);
  }, [needsSetup, recheck]);

  const dragging = useFileDrop(() => {
    void takeDropped();
    startTransition(() => {
      addTransitionType('nav-forward');
      void navigate('/packs/new');
    });
  });

  useEffect(() => {
    let current = true;
    Promise.all([listPacks(), latestRuns()])
      .then(([rows, latest]) => {
        if (!current) return;
        const before = seen;
        seen = new Set(rows.map((p) => p.id));
        // Kept while it is shown: without its class a tile would stop midway.
        if (before) setFresh((old) => new Set([...old, ...rows.map((p) => p.id).filter((id) => !before.has(id))]));
        setPacks(rows);
        setRuns(latest);
        setError(null);
      })
      .catch((err) => current && setError(asApiError(err, 'Could not read your packs.').message));
    return () => {
      current = false;
    };
  }, [version]);

  const sort: Sort = chosen.librarySort ?? settings?.librarySort ?? 'exam';
  const folded = chosen.libraryFolded ?? settings?.libraryFolded ?? [];
  const groups = useMemo(() => groupPacks(sortPacks(packs ?? [], sort), sort), [packs, sort]);

  function choose(changes: typeof chosen) {
    const all = { ...chosen, ...changes };
    setChosen(all);
    if (settings) void save({ ...settings, ...all }).catch(() => {});
  }

  function fold(key: string) {
    const closing = !folded.includes(key);
    // Only subjects there still are, so the list doesn't grow for good.
    const rest = folded.filter((f) => f !== key && groups.some((g) => g.key === f));
    choose({ libraryFolded: closing ? [...rest, key] : rest });
  }

  return (
    <main className="rt-boot">
      <div className="rt-pagehead pp-pagehead">
        <h1>packs</h1>
        <span className="pp-bar__spacer" />
        {packs && packs.length > 1 && (
          // Quieter than "New pack" beside it.
          <div className="pp-tabs" role="group" aria-label="Sort by">
            {SORTS.map((s) => (
              <button
                key={s}
                type="button"
                className={`pp-tab${s === sort ? ' is-active' : ''}`}
                aria-pressed={s === sort}
                onClick={() => choose({ librarySort: s })}
              >
                {s}
              </button>
            ))}
          </div>
        )}
        <Link href="/packs/new" className="rt-btn rt-btn--sm rt-btn--primary">
          <IconPlus />
          New pack
        </Link>
      </div>
      {/* Packs that are there can be opened without Claude. */}
      {needsSetup && claude.status && (
        <ClaudeSetup
          key={settings?.packsDir}
          status={claude.status}
          checking={claude.checking}
          onTest={recheck}
          onMoveFolder={() =>
            void movePacksFolder().catch((err) => setError(asApiError(err, 'Could not move the packs.').message))
          }
        />
      )}
      <Presence when={error} motion="fold">
        {(text) => <div className="rt-note rt-note--err">{text}</div>}
      </Presence>
      {packs === null ? (
        !error &&
        <div className="pp-loading">
          <div className="pp-skel" style={{ height: 160 }} />
        </div>
      ) : packs.length === 0 && needsSetup ? null : packs.length === 0 ? (
        <div className="pp-emptylib">
          <div className="pp-emptylib__sheets">
            <div className="pp-emptylib__sheet" aria-hidden="true" />
            <div className="pp-emptylib__sheet">
              {settings && <LanguageStamp language={settings.packLanguage} terms={settings.termsLanguage} />}
            </div>
          </div>
          <p className="pp-emptylib__title">No packs yet</p>
          <p className="pp-emptylib__text">
            A pack is a study guide and exercises that correct themselves, made from your learning objectives, textbook
            solutions and handouts. Drop the files here to start one.
          </p>
        </div>
      ) : (
        <div ref={list} className="pk-groups">
          {groups.map((group) => (
            <PackGroup
              key={group.key}
              group={group}
              plain={groups.length === 1 && !group.key}
              folded={folded.includes(group.key)}
              onFold={() => fold(group.key)}
              tile={(p) => (
                <PackStack
                  key={p.id}
                  pack={p}
                  run={runs.get(p.id)}
                  live={live?.packId === p.id ? live : null}
                  version={version}
                  isNew={fresh.has(p.id)}
                />
              )}
            />
          ))}
        </div>
      )}
      <Presence when={dragging} motion="own" className="pk-dropveil" aria-hidden="true">
        <span>Drop the files to start a new pack</span>
      </Presence>
    </main>
  );
}
