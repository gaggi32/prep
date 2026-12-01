import { listen } from '@tauri-apps/api/event';
import { useEffect, useState } from 'react';

import { listImports } from './browser';

/** How many files wait in Web imports, kept current. */
export function useImportCount(): number {
  const [n, setN] = useState(0);
  useEffect(() => {
    const count = () => void listImports().then((l) => setN(l.items.length)).catch(() => {});
    const off = listen('imports-changed', count);
    void off.then(count).catch(count);
    return () => void off.then((f) => f()).catch(() => {});
  }, []);
  return n;
}
