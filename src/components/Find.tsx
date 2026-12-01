// A field to find something by what is typed. Escape empties it.

import { IconClose, IconSearch } from './Icons';
import { Presence } from './motion/Presence';

export function Find({ label, value, onChange }: { label: string; value: string; onChange: (text: string) => void }) {
  return (
    <div className="fi" role="search">
      <IconSearch />
      <input
        className="rt-input fi__input"
        aria-label={label}
        placeholder={label}
        autoComplete="off"
        spellCheck={false}
        maxLength={100}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onChange('');
        }}
      />
      <Presence when={value !== ''} motion="pop" className="fi__clear">
        <button type="button" className="np-remove" aria-label="Clear" title="Clear (Esc)" onClick={() => onChange('')}>
          <IconClose />
        </button>
      </Presence>
    </div>
  );
}
