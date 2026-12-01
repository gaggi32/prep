import { describe, expect, it, vi } from 'vitest';

const emitTo = vi.hoisted(() => vi.fn());
const listeners = vi.hoisted(() => new Map<string, (e: { payload: unknown }) => void>());
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ emitTo }));
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({
    listen: (name: string, cb: (e: { payload: unknown }) => void) => {
      listeners.set(name, cb);
      return Promise.resolve(() => {});
    },
  }),
}));

const { CALL, DONE, remoteActions } = await import('./remote');
const { addressParts } = await import('./tabs');

describe('the address bar', () => {
  it('sets apart the website, and only that', () => {
    expect(addressParts('https://school.example:8080/a?next=bank.example#b')).toEqual({
      before: 'https://',
      host: 'school.example:8080',
      after: '/a?next=bank.example#b',
    });
    expect(addressParts('https://bank.example.evil.example/')?.host).toBe('bank.example.evil.example');
    expect(addressParts('')).toBeNull();
  });
});

describe('the chat in the browser', () => {
  it('asks the main window, and each answer goes to its own question', async () => {
    const first = remoteActions.textOf('a');
    const second = remoteActions.textOf('b');
    await vi.waitFor(() => expect(emitTo).toHaveBeenCalledTimes(2));
    const calls = emitTo.mock.calls.map((c) => c[2] as { id: string; name: string; args: unknown[] });
    expect(emitTo.mock.calls.map((c) => c.slice(0, 2))).toEqual([['main', CALL], ['main', CALL]]);
    expect(calls.map((c) => [c.name, c.args])).toEqual([['textOf', ['a']], ['textOf', ['b']]]);
    const answer = listeners.get(DONE)!;
    answer({ payload: { id: calls[1].id, error: 'Not there any more.' } });
    answer({ payload: { id: calls[0].id, value: 'text' } });
    await expect(first).resolves.toBe('text');
    await expect(second).rejects.toThrow('Not there any more.');
  });
});
