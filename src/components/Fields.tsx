// Form controls more than one screen uses.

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
