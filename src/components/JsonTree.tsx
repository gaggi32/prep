// JSON to look through: lists and objects open and close.

import { useState } from 'react';

type NodeProps = { name: string | null; value: unknown; depth: number };

function Node({ name, value, depth }: NodeProps) {
  // Made when first opened, and kept: it has to be there while it closes.
  const [made, setMade] = useState(depth < 2);
  const label = name !== null && <span className="js-name">{name}: </span>;
  if (typeof value !== 'object' || value === null) {
    return (
      <div className="js-leaf">
        {label}
        <span className={typeof value === 'string' ? undefined : 'js-value'}>{JSON.stringify(value)}</span>
      </div>
    );
  }
  const entries = Object.entries(value);
  const size = Array.isArray(value) ? `[${entries.length}]` : `{${entries.length}}`;
  return (
    <details className="js-node" open={depth < 2} onToggle={(e) => e.currentTarget.open && setMade(true)}>
      <summary>
        {label}
        <span className="js-size">{size}</span>
      </summary>
      {made && entries.map(([key, child]) => <Node key={key} name={key} value={child} depth={depth + 1} />)}
    </details>
  );
}

export function JsonTree({ value }: { value: unknown }) {
  return (
    <div className="js">
      <Node name={null} value={value} depth={0} />
    </div>
  );
}
