// Form controls more than one screen uses.

import { COLORWAYS, type Colorway } from '@/lib/app/native';
import { AUTO, LANGUAGES } from '@/lib/pack/language';

type ChoiceProps<T extends string> = {
  value: T;
  options: [T, string][];
  onChange: (v: T) => void;
  label: string;
};

/** One of a few, as a row of buttons. */
export function Choice<T extends string>({ value, options, onChange, label }: ChoiceProps<T>) {
  return (
    <div className="set-choice" role="radiogroup" aria-label={label}>
      {options.map(([v, text]) => (
        <button
          key={v}
          type="button"
          role="radio"
          aria-checked={value === v}
          className={`rt-btn rt-btn--sm${value === v ? ' rt-btn--primary' : ''}`}
          onClick={() => onChange(v)}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

/** The colorways, as a row of dots in their own accent (tokens.css, --cw-*). */
export function ColorwayPicker({ value, onChange }: { value: Colorway; onChange: (v: Colorway) => void }) {
  return (
    <div className="set-colorway">
      <div className="set-colorway__dots" role="radiogroup" aria-label="Colorway">
        {COLORWAYS.map((c) => (
          <button
            key={c}
            type="button"
            role="radio"
            aria-checked={value === c}
            aria-label={c}
            title={c}
            className={`set-colorway__dot${value === c ? ' is-on' : ''}`}
            style={{ background: `var(--cw-${c})` }}
            onClick={() => onChange(c)}
          />
        ))}
      </div>
      <span className="set-colorway__name rt-small rt-ink-faint" aria-hidden="true">
        {value}
      </span>
    </div>
  );
}

type SelectProps<T> = { value: T; onChange: (v: T) => void; label: string; className?: string };

/** What a pack is written in. */
export function LanguageSelect({ value, onChange, label, className = '' }: SelectProps<string>) {
  return (
    <select className={`rt-input ${className}`} aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
      {[...LANGUAGES, AUTO].map((l) => (
        <option key={l.code} value={l.code}>
          {l.name}
        </option>
      ))}
    </select>
  );
}

/** The second language for technical terms; `without` is the pack's own. */
export function TermsSelect({
  value,
  onChange,
  label,
  className = '',
  without,
}: SelectProps<string | null> & { without?: string }) {
  return (
    <select
      className={`rt-input ${className}`}
      aria-label={label}
      value={value ?? ''}
      onChange={(e) => onChange(e.target.value || null)}
    >
      <option value="">None</option>
      {LANGUAGES.filter((l) => l.code !== without).map((l) => (
        <option key={l.code} value={l.code}>
          {l.name}
        </option>
      ))}
    </select>
  );
}
