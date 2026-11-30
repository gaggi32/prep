// Settings, in SPEC.md's sections: overlay, claude, new packs, practice, look,
// data, system.

import { listen } from '@tauri-apps/api/event';
import { isEnabled as autostartEnabled } from '@tauri-apps/plugin-autostart';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router';

import { accountText, ENV_HINT, EnvChoice, mustChoose, useClaudeStatus } from '@/components/ClaudeSetup';
import { Choice, LanguageSelect, TermsSelect } from '@/components/Fields';
import { Presence } from '@/components/motion/Presence';
import { IconChevronLeft } from '@/components/Icons';
import Link from '@/components/Link';
import { UpdateNotes } from '@/components/WhatsNew';
import { latestUpdate, onUpdate } from '@/lib/app/background';
import { parseGroups } from '@/lib/app/changelog';
import { paidBy } from '@/lib/app/claudePays';
import { useDataVersion } from '@/lib/app/events';
import { eventToChord, formatHotkey, isMacPlatform } from '@/lib/app/hotkey';
import {
  appInfo,
  backupNow,
  checkUpdate,
  chooseClaude,
  findClaude,
  installUpdate,
  loadExamplePack,
  movePacksFolder,
  openDataFolder,
  openDownloadPage,
  openPackFile,
  openPacksFolder,
  resumeHotkey,
  savePackFile,
  setAutostart as setLoginItem,
  stampNow,
  suspendHotkey,
  testClaude,
  type AppInfo,
  type Settings,
  type UpdateInfo,
} from '@/lib/app/native';
import { libraryHref } from '@/lib/app/library';
import { useSettings } from '@/lib/app/settings';
import { CHAT_EFFORTS, CHAT_MODELS, RUN_MODELS } from '@/lib/app/models';
import { asApiError } from '@/lib/store/errors';
import { listPacks, type PackRow } from '@/lib/store/packs';

function Section({ id, title, children }: { id?: string; title: string; children: ReactNode }) {
  return (
    <section className="rt-section set-section" id={id}>
      <div className="rt-label">{title}</div>
      <div className="pp-panel set-panel">{children}</div>
    </section>
  );
}

function Row({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="set-row">
      <div className="set-row__text">
        <div className="set-row__label">{label}</div>
        {hint && <div className="rt-small rt-ink-faint">{hint}</div>}
      </div>
      <div className="set-row__control">{children}</div>
    </div>
  );
}

function Switch({ on, label, onChange, disabled }: { on: boolean; label: string; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      className={`rt-switch${on ? ' is-on' : ''}`}
      onClick={() => onChange(!on)}
    >
      <span className="rt-switch__knob" aria-hidden="true" />
      <span className="rt-switch__text">{on ? 'on' : 'off'}</span>
    </button>
  );
}

function NumberField({ value, min, max, label, onChange }: { value: number; min: number; max: number; label: string; onChange: (n: number) => void }) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  return (
    <input
      className="rt-input set-num"
      type="number"
      inputMode="numeric"
      aria-label={label}
      min={min}
      max={max}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => {
        const typed = draft.trim() === '' ? NaN : Math.round(Number(draft));
        const next = Number.isFinite(typed) ? Math.min(max, Math.max(min, typed)) : value;
        setDraft(String(next));
        if (next !== value) onChange(next);
      }}
    />
  );
}

/** `models`: those with a button; any other goes by its full name. */
type ModelProps = { label: string; models: [string, string][]; value: string; onChange: (model: string) => void };

function ModelChoice({ label, models, value, onChange }: ModelProps) {
  const known = models.some(([m]) => m === value);
  const [custom, setCustom] = useState(!known);
  const [name, setName] = useState(known ? '' : value);
  useEffect(() => {
    setCustom(!known);
    if (!known) setName(value);
  }, [value, known]);
  return (
    <div className="set-hotkey">
      <Choice
        label={label}
        value={custom ? 'custom' : value}
        onChange={(v) => {
          if (v === 'custom') return setCustom(true);
          setCustom(false);
          onChange(v);
        }}
        options={[...models, ['custom', 'other']]}
      />
      {custom && (
        <form
          className="set-model"
          onSubmit={(e) => {
            e.preventDefault();
            onChange(name.trim());
          }}
        >
          <input
            className="rt-input"
            aria-label={`${label}: name`}
            placeholder="full model name"
            maxLength={100}
            // As settings.rs valid_model.
            pattern="\s*[A-Za-z0-9][A-Za-z0-9._\[\]\-]*\s*"
            title="Letters, digits and - . _ [ ]"
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            spellCheck={false}
          />
          <button type="submit" className="rt-btn rt-btn--sm" disabled={!name.trim() || name.trim() === value}>
            save
          </button>
        </form>
      )}
    </div>
  );
}

function HotkeyRecorder({ value, onSave }: { value: string; onSave: (accelerator: string) => Promise<void> }) {
  const isMac = isMacPlatform();
  const [recording, setRecording] = useState(false);
  const [preview, setPreview] = useState('');
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLButtonElement>(null);

  async function start() {
    setError(null);
    setPreview('');
    // Release the current hotkey, or the OS swallows it before we see it.
    await suspendHotkey().catch(() => {});
    setRecording(true);
    ref.current?.focus();
  }

  async function stop(next?: string) {
    setRecording(false);
    try {
      if (next) await onSave(next);
    } catch (err) {
      setError(asApiError(err).message);
    }
    // Always: saving the keys it already had registers nothing.
    await resumeHotkey().catch((err) => setError(asApiError(err).message));
  }

  return (
    <div className="set-hotkey">
      <button
        ref={ref}
        type="button"
        className={`rt-btn rt-btn--sm set-hotkey__btn${recording ? ' is-recording' : ''}`}
        onClick={() => (recording ? void stop() : void start())}
        onBlur={() => recording && void stop()}
        onKeyDown={(e) => {
          if (!recording) return;
          e.preventDefault();
          e.stopPropagation();
          if (e.key === 'Escape') return void stop();
          const chord = eventToChord(e.nativeEvent, isMac);
          setPreview(chord.accelerator);
          if (chord.complete) {
            if (!chord.hasModifier) {
              setError('Add Ctrl, Alt, Shift or ⌘ — a single key would fire while you type.');
              return;
            }
            void stop(chord.accelerator);
          }
        }}
      >
        {recording ? (preview ? formatHotkey(preview, isMac) : 'press keys…') : formatHotkey(value, isMac)}
      </button>
      {recording && <span className="rt-small rt-ink-faint">Esc cancels</span>}
      {error && <div className="rt-small rt-rust">{error}</div>}
    </div>
  );
}

export function SettingsScreen() {
  const { settings, save } = useSettings();
  const location = useLocation();
  const navigate = useNavigate();
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [autostart, setAutostart] = useState<boolean | null>(null);
  const [update, setUpdate] = useState<UpdateInfo | null>(latestUpdate());
  const [checking, setChecking] = useState(false);
  /** While an update downloads: percent, or -1 while the size is unknown. */
  const [installing, setInstalling] = useState<number | null>(null);
  const [note, setNote] = useState<{ kind: 'ok' | 'err'; text: string; at: string } | null>(null);
  const [backingUp, setBackingUp] = useState(false);
  const [moving, setMoving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [packs, setPacks] = useState<PackRow[]>([]);
  /** The pack to save as a file; the first until one is picked. */
  const [picked, setPicked] = useState<string | null>(null);
  /** One is being saved or opened. */
  const [sharing, setSharing] = useState(false);
  const version = useDataVersion();
  const claude = useClaudeStatus();
  const loaded = settings !== null;

  useEffect(() => {
    autostartEnabled().then(setAutostart).catch(() => setAutostart(null));
    // A check that got through (the 12-hourly one too) ends "could not reach GitHub".
    return onUpdate((u) => {
      setUpdate(u);
      setNote((n) => (n?.at === 'update' ? null : n));
    });
  }, []);

  useEffect(() => {
    let current = true;
    listPacks()
      .then((found) => current && setPacks(found.filter((p) => p.status !== 'missing')))
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [version]);

  // Again when the packs folder moved.
  const packsDir = settings?.packsDir;
  useEffect(() => {
    appInfo().then(setInfo).catch(() => {});
  }, [packsDir]);

  // /settings#updates from the app bar. Not again after each save.
  useEffect(() => {
    const id = location.hash.replace('#', '');
    if (id && loaded) document.getElementById(id)?.scrollIntoView({ block: 'start' });
  }, [location.hash, loaded]);

  if (!settings) return <main className="rt-boot settings"><div className="pp-skel" style={{ height: 200 }} /></main>;
  const s = settings;
  const shared = packs.find((p) => p.id === picked) ?? packs[0];

  function say(at: string, kind: 'ok' | 'err', text: string) {
    setNote({ at, kind, text });
  }
  /** A new try starts clean: an old error under that section goes. */
  function clearNote(at: string) {
    setNote((n) => (n?.at === at ? null : n));
  }
  const noteFor = (at: string) => (
    <Presence when={note?.at === at && note} motion="fold">
      {(shown) => <div className={`rt-note rt-note--${shown.kind} set-note`}>{shown.text}</div>}
    </Presence>
  );

  async function patch(changes: Partial<Settings>) {
    clearNote('general');
    try {
      await save({ ...s, ...changes });
    } catch (err) {
      say('general', 'err', asApiError(err).message);
    }
  }

  async function doBackup() {
    setBackingUp(true);
    try {
      say('data', 'ok', `Backup written: ${await backupNow(stampNow())}`);
    } catch (err) {
      say('data', 'err', asApiError(err, 'Could not write a backup.').message);
    } finally {
      setBackingUp(false);
    }
  }

  async function doTest() {
    setTesting(true);
    clearNote('claude');
    claude.recheck();
    try {
      const t = await testClaude();
      say('claude', 'ok', `Claude answered in ${(t.durationMs / 1000).toFixed(1)} s: ${t.model}, using ${paidBy(t)}.`);
    } catch (err) {
      say('claude', 'err', asApiError(err, 'Claude did not answer.').message);
    } finally {
      setTesting(false);
    }
  }

  async function changeClaude(change: () => Promise<unknown>) {
    clearNote('claude');
    try {
      await change();
      claude.recheck();
    } catch (err) {
      say('claude', 'err', asApiError(err).message);
    }
  }

  async function doMove() {
    setMoving(true);
    clearNote('data');
    try {
      const moved = await movePacksFolder();
      if (!moved) return;
      const what = moved.packs === 1 ? 'Your pack is' : moved.packs > 1 ? `All ${moved.packs} packs are` : 'New packs go';
      const rest = moved.left.length ? ` You can delete the old copies yourself: ${moved.left.join(', ')}` : '';
      say('data', 'ok', `${what} in the new folder now.${rest}`);
    } catch (err) {
      say('data', 'err', asApiError(err, 'Could not move the packs.').message);
    } finally {
      setMoving(false);
    }
  }

  async function doSavePack(pack: PackRow) {
    setSharing(true);
    clearNote('data');
    try {
      if (await savePackFile(pack.id)) say('data', 'ok', `“${pack.title}” is saved.`);
    } catch (err) {
      say('data', 'err', asApiError(err, 'Could not save the pack.').message);
    } finally {
      setSharing(false);
    }
  }

  async function doOpenPack() {
    setSharing(true);
    clearNote('data');
    try {
      const id = await openPackFile();
      if (id) void navigate(`/packs/${id}`);
    } catch (err) {
      say('data', 'err', asApiError(err, 'Could not open the pack.').message);
    } finally {
      setSharing(false);
    }
  }

  async function doExample() {
    clearNote('data');
    try {
      void navigate(`/packs/${await loadExamplePack()}`);
    } catch (err) {
      say('data', 'err', asApiError(err, 'Could not load the example.').message);
    }
  }

  async function doInstall() {
    setInstalling(-1);
    clearNote('update');
    const off = await listen<number>('update-progress', (e) => setInstalling(e.payload));
    try {
      // Restarts the app when it is done, so this only returns on a failure.
      await installUpdate();
    } catch (err) {
      say('update', 'err', `${asApiError(err).message} You can still get it from the download page.`);
      setInstalling(null);
    } finally {
      off();
    }
  }

  async function doCheck() {
    setChecking(true);
    clearNote('update');
    try {
      setUpdate(await checkUpdate());
    } catch (err) {
      say('update', 'err', asApiError(err).message);
    } finally {
      setChecking(false);
    }
  }

  // Rust remembers the choice too, so it can put the login item back after
  // installing a new version removes it.
  async function toggleAutostart(on: boolean) {
    clearNote('system');
    try {
      setAutostart(await setLoginItem(on));
    } catch (err) {
      say('system', 'err', asApiError(err, 'Could not change the login item.').message);
    }
  }

  return (
    <main className="rt-boot settings">
      <Link href={libraryHref()} className="rt-backlink">
        <IconChevronLeft />
        Packs
      </Link>
      <div className="rt-pagehead pp-pagehead">
        <h1>settings</h1>
      </div>
      {noteFor('general')}

      <Section id="overlay" title="overlay">
        <Row label="Hotkey" hint="Opens the overlay from any app. Pressing it again hides it.">
          <HotkeyRecorder value={s.hotkey} onSave={async (hotkey) => void (await save({ ...s, hotkey }))} />
        </Row>
        <Row label="Size" hint="On top of the size it takes by itself, which follows the screen it opens on.">
          <Choice
            label="Overlay size"
            value={s.overlaySize}
            onChange={(v) => void patch({ overlaySize: v })}
            options={[
              ['small', 'small'],
              ['normal', 'normal'],
              ['large', 'large'],
            ]}
          />
        </Row>
        <Row label="Hide when I click away">
          <Switch label="Hide when I click away" on={s.overlayHideOnBlur} onChange={(v) => void patch({ overlayHideOnBlur: v })} />
        </Row>
        <Row label="Stay on top of fullscreen apps" hint="For games and videos that pull themselves back in front.">
          <Switch
            label="Stay on top of fullscreen apps"
            on={s.overlayTopmostWatch}
            onChange={(v) => void patch({ overlayTopmostWatch: v })}
          />
        </Row>
      </Section>

      <Section id="claude" title="claude">
        <Row
          label="Claude Code"
          hint={
            <>
              {claude.error ??
                (claude.status === null
                  ? 'Looking for it…'
                  : claude.status.usable
                    ? `Version ${claude.status.version} · ${accountText(claude.status)}`
                    : claude.status.problem)}
              {claude.status?.path && <span className="rt-mono set-path set-path--below">{claude.status.path}</span>}
            </>
          }
        >
          <button type="button" className="rt-btn rt-btn--sm" disabled={testing} onClick={() => void doTest()}>
            {testing ? 'testing…' : 'test'}
          </button>
        </Row>
        {noteFor('claude')}
        <Row label="Where it is" hint={s.claudePath ? 'The one you chose.' : 'Found by itself.'}>
          <div className="rt-btnrow">
            <button
              type="button"
              className={`rt-btn rt-btn--sm${s.claudePath ? '' : ' rt-btn--primary'}`}
              onClick={() => void changeClaude(findClaude)}
            >
              auto
            </button>
            <button type="button" className="rt-btn rt-btn--sm" onClick={() => void changeClaude(chooseClaude)}>
              choose…
            </button>
          </div>
        </Row>
        <Row label="Model" hint="Opus makes the best packs. Sonnet uses less of your limit.">
          <ModelChoice label="Model" models={RUN_MODELS} value={s.model} onChange={(model) => void patch({ model })} />
        </Row>
        <Row label="Effort" hint="How long Claude thinks. High checks its own work more.">
          <Choice
            label="Effort"
            value={s.effort}
            onChange={(v) => void patch({ effort: v })}
            options={[
              ['medium', 'medium'],
              ['high', 'high'],
            ]}
          />
        </Row>
        <Row label="Repair rounds" hint="How often Claude may fix problems the check finds (0 to 3).">
          <NumberField label="Repair rounds" value={s.repairRounds} min={0} max={3} onChange={(n) => void patch({ repairRounds: n })} />
        </Row>
        <Row label="Time limit" hint="Minutes before a run is stopped.">
          <NumberField
            label="Time limit in minutes"
            value={s.timeoutMinutes}
            min={5}
            max={240}
            onChange={(n) => void patch({ timeoutMinutes: n })}
          />
        </Row>
        <Row
          label="API settings on this computer"
          hint={
            <>
              {claude.status?.envNames.length
                ? `Found ${claude.status.envNames.join(', ')}. `
                : 'Such as ANTHROPIC_API_KEY. '}
              {ENV_HINT}
              {claude.status && mustChoose(claude.status, s.useEnvSignIn) && ' Choose one before Claude can start.'}
            </>
          }
        >
          <EnvChoice onError={(text) => say('general', 'err', text)} />
        </Row>
        <Row label="Keep run logs" hint="What Claude did in each run, for finding out what went wrong.">
          <Switch label="Keep run logs" on={s.keepRunLogs} onChange={(v) => void patch({ keepRunLogs: v })} />
        </Row>
      </Section>

      <Section id="chat" title="chat">
        <Row label="Model" hint="Who answers in a pack's chat. You can change it there too. Sonnet and Haiku use less of your limit.">
          <ModelChoice
            label="Chat model"
            models={CHAT_MODELS}
            value={s.chatModel}
            onChange={(chatModel) => void patch({ chatModel })}
          />
        </Row>
        <Row label="Effort" hint="How long Claude thinks before it answers. You can change it there too. Low is the fastest.">
          <Choice
            label="Chat effort"
            value={s.chatEffort}
            onChange={(v) => void patch({ chatEffort: v })}
            options={CHAT_EFFORTS.map((e) => [e, e])}
          />
        </Row>
      </Section>

      <Section id="new-packs" title="new packs">
        <Row label="Write packs in" hint="Each pack can still choose its own.">
          <LanguageSelect
            className="set-select"
            label="Write packs in"
            value={s.packLanguage}
            onChange={(packLanguage) => void patch({ packLanguage })}
          />
        </Row>
        <Row label="Technical terms also in" hint="Adds the term in a second language, where it helps.">
          <TermsSelect
            className="set-select"
            label="Technical terms also in"
            value={s.termsLanguage}
            onChange={(termsLanguage) => void patch({ termsLanguage })}
          />
        </Row>
        <Row label="Depth">
          <Choice
            label="Depth"
            value={s.depth}
            onChange={(v) => void patch({ depth: v })}
            options={[
              ['compact', 'compact'],
              ['normal', 'normal'],
              ['thorough', 'thorough'],
            ]}
          />
        </Row>
        <Row label="Exercises">
          <Choice
            label="Exercises"
            value={s.exerciseAmount}
            onChange={(v) => void patch({ exerciseAmount: v })}
            options={[
              ['fewer', 'fewer'],
              ['normal', 'normal'],
              ['more', 'more'],
            ]}
          />
        </Row>
        <Row label="Export when ready" hint="Makes the PDF and the HTML file as soon as a pack is done.">
          <Switch label="Export when ready" on={s.autoExport} onChange={(v) => void patch({ autoExport: v })} />
        </Row>
      </Section>

      <Section id="practice" title="practice">
        <Row label="Shuffle answers" hint="Multiple-choice options in a new order each time.">
          <Switch label="Shuffle answers" on={s.shuffleOptions} onChange={(v) => void patch({ shuffleOptions: v })} />
        </Row>
        <Row label="Start in exam mode" hint="Shows a timer, and solutions only after you check your answer.">
          <Switch label="Start in exam mode" on={s.examMode} onChange={(v) => void patch({ examMode: v })} />
        </Row>
        <Row label="Questions per overlay round">
          <NumberField
            label="Questions per overlay round"
            value={s.overlayRound}
            min={1}
            max={100}
            onChange={(n) => void patch({ overlayRound: n })}
          />
        </Row>
      </Section>

      <Section id="look" title="look">
        <Row label="Theme">
          <Choice
            label="Theme"
            value={s.theme}
            onChange={(v) => void patch({ theme: v })}
            options={[
              ['system', 'system'],
              ['light', 'light'],
              ['dark', 'dark'],
            ]}
          />
        </Row>
        <Row label="Eye comfort" hint="Warmer colours, less blue light and softer contrast.">
          <Switch label="Eye comfort" on={s.eyeComfort} onChange={(v) => void patch({ eyeComfort: v })} />
        </Row>
        <Row label="Motion" hint="Calm keeps the feedback, without celebrations or screens sliding.">
          <Choice
            label="Motion"
            value={s.motion}
            onChange={(v) => void patch({ motion: v })}
            options={[
              ['full', 'full'],
              ['calm', 'calm'],
              ['off', 'off'],
            ]}
          />
        </Row>
      </Section>

      <Section id="data" title="data">
        <Row
          label="Drag packs out as"
          hint={
            info?.platform === 'macos'
              ? 'From the library, onto the desktop or into another app. HTML is the exercises, for anyone. A pack file opens in Prep.'
              : 'From the library, onto the desktop or into another app. The study guide as a PDF and the exercises as HTML are for anyone. A pack file opens in Prep.'
          }
        >
          <Choice
            label="Drag packs out as"
            value={s.dragOut}
            onChange={(v) => void patch({ dragOut: v })}
            options={[
              ['files', info?.platform === 'macos' ? 'HTML' : 'PDF + HTML'],
              ['pack', 'pack file'],
            ]}
          />
        </Row>
        <Row label="Packs folder" hint={<span className="rt-mono set-path">{info?.packsDir}</span>}>
          <div className="rt-btnrow">
            <button
              type="button"
              className="rt-btn rt-btn--sm"
              onClick={() => void openPacksFolder().catch((err) => say('data', 'err', asApiError(err).message))}
            >
              open
            </button>
            <button type="button" className="rt-btn rt-btn--sm" disabled={moving} onClick={() => void doMove()}>
              {moving ? 'moving…' : 'move…'}
            </button>
          </div>
        </Row>
        <Row
          label="Save a pack as a file"
          hint="To keep or to pass on: the materials, guide and exercises. Not your scores, highlights, chats or exports."
        >
          <div className="rt-btnrow set-share">
            <select
              className="rt-input set-select"
              aria-label="Pack to save"
              disabled={packs.length === 0}
              value={shared?.id ?? ''}
              onChange={(e) => setPicked(e.target.value)}
            >
              {packs.length === 0 && <option value="">No packs</option>}
              {packs.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.title}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="rt-btn rt-btn--sm"
              disabled={!shared || sharing}
              onClick={() => shared && void doSavePack(shared)}
            >
              save…
            </button>
          </div>
        </Row>
        <Row label="Open a pack file" hint="Adds the pack in a .preppack file as a new one.">
          <button type="button" className="rt-btn rt-btn--sm" disabled={sharing} onClick={() => void doOpenPack()}>
            open…
          </button>
        </Row>
        {info?.dev && (
          <Row label="Example pack" hint="A finished pack about bicycles. Only in development builds.">
            <button type="button" className="rt-btn rt-btn--sm" onClick={() => void doExample()}>
              load
            </button>
          </Row>
        )}
        <Row label="Backups" hint="Your scores, chats, highlights and the list of packs are backed up every day. Before each new version, so are your settings (the last 5 are kept). The packs and web imports are not in it.">
          <span>always on</span>
        </Row>
        <Row label="Daily backups to keep">
          <NumberField label="Backups to keep" value={s.backupsKept} min={1} max={90} onChange={(n) => void patch({ backupsKept: n })} />
        </Row>
        <Row label="Back up now">
          <button type="button" className="rt-btn rt-btn--sm" disabled={backingUp} onClick={() => void doBackup()}>
            {backingUp ? 'saving…' : 'back up'}
          </button>
        </Row>
        <Row label="Data folder" hint={<span className="rt-mono set-path">{info?.dataDir}</span>}>
          <button
            type="button"
            className="rt-btn rt-btn--sm"
            onClick={() => void openDataFolder().catch((err) => say('data', 'err', asApiError(err).message))}
          >
            open
          </button>
        </Row>
        {noteFor('data')}
      </Section>

      <Section id="browser" title="browser extension">
        <Row label="Collect from websites" hint="Send pages and files from Chrome or Edge to Prep.">
          <Link href="/settings/browser" className="rt-btn rt-btn--sm">
            set up extension
          </Link>
        </Row>
      </Section>

      <Section id="updates" title="system">
        <Row label="Start with the computer" hint="Starts quietly in the tray, so the hotkey always works.">
          <Switch
            label="Start with the computer"
            on={autostart === true}
            disabled={autostart === null}
            onChange={(v) => void toggleAutostart(v)}
          />
        </Row>
        <Row label="Check for updates" hint="Asks GitHub for the newest version twice a day. Nothing is downloaded until you press install.">
          <Switch label="Check for updates" on={s.checkUpdates} onChange={(v) => void patch({ checkUpdates: v })} />
        </Row>
        <Row
          label={`Version ${info?.version ?? ''}`}
          hint={
            update
              ? update.newer
                ? `Version ${update.latest} is available.`
                : 'You have the newest version.'
              : 'Not checked yet.'
          }
        >
          <div className="rt-btnrow">
            <button type="button" className="rt-btn rt-btn--sm" disabled={checking} onClick={() => void doCheck()}>
              {checking ? 'checking…' : 'check now'}
            </button>
            {update?.newer && (
              <>
                <button
                  type="button"
                  className="rt-btn rt-btn--sm rt-btn--primary"
                  disabled={installing !== null}
                  onClick={() => void doInstall()}
                >
                  {installing === null
                    ? `install ${update.latest}`
                    : installing < 0
                      ? 'downloading…'
                      : installing >= 100
                        ? 'installing…'
                        : `downloading ${installing}%`}
                </button>
                <button
                  type="button"
                  className="rt-linkbtn"
                  title="The release page on GitHub, to download the installer yourself"
                  onClick={() => void openDownloadPage()}
                >
                  download page
                </button>
              </>
            )}
          </div>
        </Row>
        {update?.newer && update.missed.some((m) => parseGroups(m.notes).length > 0) && (
          <div className="pp-news pp-news--update">
            <UpdateNotes missed={update.missed} current={update.current} />
            <p className="rt-small rt-ink-faint pp-news__foot">
              Installing downloads it from GitHub, checks it is signed by Prep, installs it and restarts the app. Your
              packs and scores stay.
            </p>
          </div>
        )}
        {noteFor('update')}
        {noteFor('system')}
      </Section>
    </main>
  );
}
