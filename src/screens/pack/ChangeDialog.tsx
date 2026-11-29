// "Change…": what to change, where, and the languages (a new one translates
// the pack). What was typed stays when it is closed without starting.

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';

import { LanguageSelect, TermsSelect } from '@/components/Fields';
import { Presence } from '@/components/motion/Presence';
import { tabStops } from '@/lib/app/focus';
import type { Wanted } from '@/lib/runner/start';
import { asApiError } from '@/lib/store/errors';
import type { PackRow } from '@/lib/store/packs';

/** Which field it opens at. */
export type ChangeAt = 'text' | 'language';

type Props = {
  pack: PackRow;
  /** What the pack has. */
  has: { guide: boolean; exercises: boolean };
  open: ChangeAt | null;
  onClose: () => void;
  onStart: (wanted: Wanted) => Promise<void>;
};

/** Mounted once per pack (its key). */
export function ChangeDialog({ pack, has, open, onClose, onStart }: Props) {
  const [text, setText] = useState('');
  /** Taken out of the change. */
  const [without, setWithout] = useState({ guide: false, exercises: false });
  const [language, setLanguage] = useState(pack.language);
  const [picked, setPicked] = useState(pack.termsLanguage);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const form = useRef<HTMLFormElement>(null);

  // As the pack is now: it may have been changed, or that undone.
  useEffect(() => {
    if (!open) return;
    setLanguage(pack.language);
    setPicked(pack.termsLanguage);
    setError(null);
  }, [open, pack.language, pack.termsLanguage]);

  useEffect(() => {
    if (!open) return;
    const before = document.activeElement;
    form.current?.querySelector<HTMLElement>(open === 'text' ? 'textarea' : 'select')?.focus();
    return () => {
      if (before instanceof HTMLElement) before.focus();
    };
  }, [open]);

  const terms = picked === language ? null : picked;
  const guide = has.guide && !without.guide;
  const exercises = has.exercises && !without.exercises;
  const translate = language !== pack.language;
  const newTerms = terms !== pack.termsLanguage;
  const typed = text.trim() !== '';
  const ready = (translate || newTerms || typed) && (!typed || guide || exercises);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!ready || starting) return;
    setStarting(true);
    setError(null);
    try {
      await onStart({ text, guide, exercises, language, terms });
      setText('');
      onClose();
    } catch (err) {
      setError(asApiError(err, 'The change could not be started.').message);
    }
    setStarting(false);
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === 'Escape') {
      e.stopPropagation();
      onClose();
    } else if (e.key === 'Tab' && form.current) {
      const stops = tabStops(form.current);
      const last = e.shiftKey ? stops[0] : stops.at(-1);
      if (document.activeElement !== last) return;
      e.preventDefault();
      (e.shiftKey ? stops.at(-1) : stops[0])?.focus();
    }
  }

  const scope = (name: 'guide' | 'exercises', label: string) => (
    <label className="np-check">
      <input
        type="checkbox"
        checked={!without[name]}
        onChange={(e) => setWithout({ ...without, [name]: !e.target.checked })}
      />
      {label}
    </label>
  );

  const side = document.getElementById('side');
  if (!side) return null;
  return createPortal(
    <Presence when={open} motion="own" className="dlg-backdrop" role="presentation" onKeyDown={onKeyDown}>
      <form
        ref={form}
        className="dlg dlg--form rt-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="change-title"
        onSubmit={(e) => void submit(e)}
      >
        <h2 id="change-title" className="dlg__title">
          Change this pack
        </h2>
        <label className="rt-field">
          <span className="rt-field__label">
            what should change? <span className="rt-small">in any language</span>
          </span>
          <textarea
            className="rt-input np-wishes"
            rows={4}
            maxLength={4000}
            placeholder="e.g. more calculations in section D, a shorter guide"
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </label>
        {has.guide && has.exercises && (
          <div className="np-checks" role="group" aria-label="Change it in">
            {scope('guide', 'Study guide')}
            {scope('exercises', 'Exercises')}
          </div>
        )}
        <div className="np-two">
          <label className="rt-field">
            <span className="rt-field__label">language</span>
            <LanguageSelect label="Language" value={language} onChange={setLanguage} />
          </label>
          <label className="rt-field">
            <span className="rt-field__label">technical terms also in</span>
            <TermsSelect label="Technical terms also in" value={terms} without={language} onChange={setPicked} />
          </label>
        </div>
        <Presence when={translate} motion="fold">
          <p className="np-hint">Claude translates the whole pack. Your scores start over.</p>
        </Presence>
        <p className="rt-small dlg__info">
          {translate
            ? 'You can undo this.'
            : 'You can undo this. Scores only start over for exercises that change.'}
        </p>
        <Presence when={error} motion="fold">
          {(why) => (
            <div className="rt-note rt-note--err" role="alert">
              {why}
            </div>
          )}
        </Presence>
        <div className="rt-btnrow dlg__actions">
          <button type="button" className="rt-btn rt-btn--sm" onClick={onClose}>
            cancel
          </button>
          <button type="submit" className="rt-btn rt-btn--sm rt-btn--primary" disabled={!ready || starting}>
            {starting ? 'starting…' : translate && !typed ? 'translate' : 'change'}
          </button>
        </div>
      </form>
    </Presence>,
    side,
  );
}
