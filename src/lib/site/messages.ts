// The types the shared files have in the extension's messages.ts.

import type { Scan } from './core/scan';

/** Without `how`, it is Claude's; `problem` and `result` are Prep's own words. */
export type Said = { role: 'user' | 'assistant'; text: string; how?: 'problem' | 'result' };

export type ChatState = {
  said: Said[];
  asking: boolean;
  /** Choosing pages and files, then picking passages. */
  progress: { step: 'choose' | 'pick'; done: number; all: number } | null;
  /** What was found is there, but choosing from it ended early. */
  canGoOn: boolean;
};

/** Without its queue, which can be long. */
export type ScanState = Omit<Scan, 'queue' | 'seen'> & { waiting: number };
