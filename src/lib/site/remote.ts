// The website chat in the browser's window. The main window does the work and
// has the database (site.ts). Here are only its state and calls, as events.
// Only types may come from site.ts: a second one would search a second time.

import { emitTo } from '@tauri-apps/api/event';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import { useEffect, useState } from 'react';

import { Told } from './core/told';
import type { SiteActions, SiteState } from './site';

export const CALL = 'site-call';
export const DONE = 'site-done';
export const STATE = 'site-state';

/** "watch" asks for the state, now and whenever it changes. */
export type Call = { id: string; name: keyof SiteActions | 'watch'; args: unknown[] };
export type Answer = { id: string; value?: unknown; error?: string };

const waiting = new Map<string, (answer: Answer) => void>();
let listening: Promise<unknown> | null = null;

async function call(name: Call['name'], args: unknown[]): Promise<unknown> {
  listening ??= getCurrentWebviewWindow().listen<Answer>(DONE, ({ payload }) => {
    waiting.get(payload.id)?.(payload);
    waiting.delete(payload.id);
  });
  await listening;
  const id = crypto.randomUUID();
  const answered = new Promise<Answer>((done) => waiting.set(id, done));
  await emitTo('main', CALL, { id, name, args } satisfies Call);
  const { value, error } = await answered;
  if (error !== undefined) throw new Told(error);
  return value;
}

const remote = <K extends keyof SiteActions>(name: K) =>
  ((...args: unknown[]) => call(name, args)) as unknown as SiteActions[K];

export const remoteActions: SiteActions = {
  say: remote('say'),
  resume: remote('resume'),
  showSignIn: remote('showSignIn'),
  pause: remote('pause'),
  endSearch: remote('endSearch'),
  stopAsking: remote('stopAsking'),
  goOn: remote('goOn'),
  select: remote('select'),
  remove: remote('remove'),
  textOf: remote('textOf'),
  clear: remote('clear'),
  signOut: remote('signOut'),
  showExtension: remote('showExtension'),
  add: remote('add'),
};

/** Null until the main window has answered. */
export function useRemoteSite(): SiteState | null {
  const [state, setState] = useState<SiteState | null>(null);
  useEffect(() => {
    const off = getCurrentWebviewWindow().listen<SiteState>(STATE, (e) => setState(e.payload));
    void off.then(() => call('watch', [])).catch(() => {});
    return () => void off.then((f) => f()).catch(() => {});
  }, []);
  return state;
}
