// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { leaveCopy, Presence } from './Presence';

const level = vi.hoisted(() => ({ now: 'full' }));
vi.mock('@/lib/app/theme', () => ({ motionLevel: () => level.now }));

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;
/** Ends the animation being played. */
let finish: () => void;

beforeEach(() => {
  level.now = 'full';
  host = document.createElement('div');
  document.body.replaceChildren(host);
  root = createRoot(host);
  HTMLElement.prototype.getAnimations = () => {
    const finished = new Promise<Animation>((resolve) => {
      finish = () => resolve(null as unknown as Animation);
    });
    return [{ finished } as unknown as Animation];
  };
});
afterEach(() => act(() => root.unmount()));

const show = (when: string | null, appear = false) =>
  act(async () =>
    root.render(
      createElement(Presence<string>, { when, motion: 'own', appear, className: 'box', children: (text) => text }),
    ),
  );
const box = () => host.querySelector<HTMLElement>('.box');
const end = () => act(async () => finish());

describe('what comes and goes', () => {
  it('stays until its exit is over, with what it showed, and can’t be used', async () => {
    await show(null);
    expect(box()).toBeNull();
    await show('Fehler');
    expect([box()?.dataset.state, box()?.textContent]).toEqual(['in', 'Fehler']);
    await end();
    expect(box()?.dataset.state).toBe('still');
    await show(null);
    expect([box()?.dataset.state, box()?.textContent, box()?.hasAttribute('inert')]).toEqual(['out', 'Fehler', true]);
    await end();
    expect(box()).toBeNull();
  });

  it('turns round when it is wanted again on its way out', async () => {
    await show('eins');
    await end();
    await show(null);
    const endOfExit = finish;
    const same = box();
    await show('zwei');
    expect([box()?.dataset.state, box()?.textContent, box()?.hasAttribute('inert')]).toEqual(['in', 'zwei', false]);
    expect(box()).toBe(same);
    // The exit that was cut short takes nothing away.
    await act(async () => endOfExit());
    expect(box()?.dataset.state).toBe('in');
  });

  it('is just there from the start, unless it should appear', async () => {
    await show('da');
    expect(box()?.dataset.state).toBe('still');
    await act(() => root.unmount());
    root = createRoot(host);
    await show('da', true);
    expect(box()?.dataset.state).toBe('in');
  });

  it('goes at once without motion, and in the end without frames', async () => {
    await show('a');
    level.now = 'off';
    await show(null);
    expect(box()).toBeNull();

    level.now = 'full';
    vi.useFakeTimers();
    await show('b');
    await show(null);
    expect(box()?.dataset.state).toBe('out');
    await act(async () => vi.advanceTimersByTime(1000));
    expect(box()).toBeNull();
    vi.useRealTimers();
  });

  it('leaves a copy that can’t be used and takes itself away', async () => {
    const panel = document.createElement('aside');
    panel.textContent = 'Chat';
    host.append(panel);
    leaveCopy(panel);
    panel.remove();
    const copy = host.querySelector('aside')!;
    expect([copy.dataset.state, copy.hasAttribute('inert') || copy.inert]).toEqual(['out', true]);
    await end();
    expect(host.querySelector('aside')).toBeNull();
    level.now = 'off';
    host.append(panel);
    leaveCopy(panel);
    expect(host.querySelectorAll('aside')).toHaveLength(1);
    leaveCopy(null);
  });
});
