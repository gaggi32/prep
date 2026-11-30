// The overlay's Drop tab: New pack in three fields. Everything else is as
// Settings has it. The overlay has its own list of files (Rust keeps it apart
// from New pack's) and stays open in this mode when another window is
// clicked, or nothing could be dragged here.

import { useEffect, useState } from 'react';

import { Choice, LanguageSelect } from '@/components/Fields';
import { Presence } from '@/components/motion/Presence';
import { IconClose, IconPlus } from '@/components/Icons';
import { pickFiles, refreshFiles, removeFile, takeDropped, useFileDrop, useFilePaste, useMaterials } from '@/lib/app/materials';
import { createPack, type Settings } from '@/lib/app/native';
import { languageRefOf } from '@/lib/pack/language';
import { guessRole, guessTitle, languageHint } from '@/lib/pack/materials';
import { asApiError } from '@/lib/store/errors';

/** What the user chose. Anything not in here follows Settings or a guess. */
type Draft = { title?: string; language?: string; depth?: Settings['depth'] };

/** Kept while another mode is looked at. */
let kept: Draft = {};

export function Drop({ settings, onMade }: { settings: Settings; onMade: () => void }) {
  const { files, pdfs, problems, adding } = useMaterials();
  const [draft, setDraft] = useState(kept);
  const [making, setMaking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const over = useFileDrop(() => !making && void takeDropped());
  useFilePaste(!making);

  useEffect(() => {
    refreshFiles().catch(() => {});
  }, []);

  function change(changes: Draft) {
    kept = { ...kept, ...changes };
    setDraft(kept);
    setError(null);
  }

  const sources = files.map((f) => ({ id: f.id, name: f.name, role: guessRole(f.name) }));
  const title = draft.title ?? guessTitle(sources);
  const language = draft.language ?? settings.packLanguage;
  const samples = files.map((f) => {
    const pdf = pdfs[f.id];
    return typeof pdf === 'object' ? pdf.sample : f.sample;
  });
  const hint = languageHint(samples, language);
  const ready = files.length > 0 && title.trim() !== '' && !adding && !making;

  async function make() {
    setMaking(true);
    setError(null);
    try {
      const terms = settings.termsLanguage === language ? null : settings.termsLanguage;
      // The main window then starts its run (background.ts).
      await createPack({
        title,
        subject: '',
        language: languageRefOf(language),
        termsLanguage: terms ? languageRefOf(terms) : null,
        depth: draft.depth ?? settings.depth,
        exerciseAmount: settings.exerciseAmount,
        outputs: { guide: true, exercises: true },
        wishes: '',
        examDate: null,
        sources: sources.map(({ id, role }) => ({ id, role })),
      });
      kept = {};
      await refreshFiles().catch(() => {});
      onMade();
    } catch (err) {
      setError(asApiError(err, 'Could not make the pack.').message);
      setMaking(false);
    }
  }

  return (
    <form
      className="ov__body ov-drop"
      role="tabpanel"
      aria-label="Drop"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) void make();
      }}
    >
      <div className={`np-drop${over ? ' is-over' : ''}${files.length ? ' is-small' : ''}`}>
        <p>{over ? 'Drop them here' : files.length ? 'Drop or paste more files here' : 'Drop or paste course materials here'}</p>
        <button type="button" className="rt-btn rt-btn--sm" disabled={adding || making} onClick={() => void pickFiles()}>
          <IconPlus />
          {adding ? 'Adding…' : 'Add files'}
        </button>
        {files.length === 0 && <p className="rt-small">PDF, pictures, text, Word and PowerPoint</p>}
      </div>
      {files.length > 0 && (
        <ul className="np-files">
          {files.map((f) => (
            <li key={f.id} className="np-file">
              <span className="np-file__text">
                <span className="np-file__name">{f.name}</span>
                {pdfs[f.id] === 'locked' && (
                  <span className="np-file__facts rt-rust">needs a password, so Claude can&apos;t read it</span>
                )}
                {pdfs[f.id] === 'unreadable' && <span className="np-file__facts rt-rust">may be damaged</span>}
              </span>
              <button
                type="button"
                className="np-remove"
                aria-label={`Remove ${f.name}`}
                title="Remove"
                disabled={making}
                onClick={() => void removeFile(f.id)}
              >
                <IconClose />
              </button>
            </li>
          ))}
        </ul>
      )}
      <Presence when={problems.length > 0 && problems} motion="fold">
        {(shown) => (
          <div className="rt-note rt-note--warn np-problems" role="status">
            {shown.map((p) => (
              <p key={p}>{p}</p>
            ))}
          </div>
        )}
      </Presence>
      {files.length > 0 && (
        <>
          <label className="rt-field">
            <span className="rt-field__label">title</span>
            <input
              className="rt-input"
              maxLength={200}
              placeholder="e.g. Insurance"
              value={title}
              onChange={(e) => change({ title: e.target.value })}
            />
          </label>
          <label className="rt-field">
            <span className="rt-field__label">write the pack in</span>
            <LanguageSelect label="Write the pack in" value={language} onChange={(v) => change({ language: v })} />
          </label>
          {hint && (
            <p className="np-hint" role="status">
              {hint}
            </p>
          )}
          <div className="rt-field">
            <span className="rt-field__label">depth</span>
            <Choice
              label="Depth"
              value={draft.depth ?? settings.depth}
              onChange={(depth) => change({ depth })}
              options={[
                ['compact', 'compact'],
                ['normal', 'normal'],
                ['thorough', 'thorough'],
              ]}
            />
          </div>
          {error && (
            <div className="rt-note rt-note--err" role="alert">
              {error}
            </div>
          )}
          <div className="np-foot">
            <button type="submit" className="rt-btn rt-btn--primary" disabled={!ready}>
              {making ? 'making…' : 'make pack'}
            </button>
          </div>
        </>
      )}
    </form>
  );
}
