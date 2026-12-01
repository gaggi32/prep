import { beforeEach, describe, expect, it, vi } from 'vitest';

import { addressIn, isSameSite, readAddress } from './address';
import { FetchError } from './core/fetch';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

const { askClaude, foundHeader, net, readAnswer, settle, until } = await import('./net');

describe('the address', () => {
  it('can be typed without https://', () => {
    expect(readAddress(' school.example/course?id=1 ')?.href).toBe('https://school.example/course?id=1');
    expect(readAddress('http://localhost:8080/x')?.href).toBe('http://localhost:8080/x');
    for (const bad of ['', 'brakes', 'two words.example', 'ftp://school.example', 'javascript://x.y', 'https://me:secret@school.example']) {
      expect(readAddress(bad), bad).toBeNull();
    }
  });

  it('can be in what one says, and then only its host is left', () => {
    const said = addressIn('Scan https://school.example/course?key=secret, for brakes.');
    expect(said.url?.href).toBe('https://school.example/course?key=secret');
    expect(said.text).toBe('Scan school.example, for brakes.');
    expect(addressIn('www.school.example!')).toMatchObject({ text: 'www.school.example!', rest: '' });
    expect(addressIn('Only notes.pdf, e.g. week 3')).toMatchObject({ url: null, text: 'Only notes.pdf, e.g. week 3' });
  });

  it('is the same site with www. and with https, but not without it', () => {
    const same = (a: string, b: string) => isSameSite(new URL(a), new URL(b));
    expect(same('http://school.example/', 'https://www.school.example/home')).toBe(true);
    expect(same('https://school.example/', 'http://school.example/')).toBe(false);
    expect(same('https://school.example/', 'https://login.school.example/')).toBe(false);
  });
});

type Page = { status?: number; location?: string; html?: string };
let pages: Record<string, Page> = {};
let asked: string[] = [];

function framed({ status = 200, location, html = '<p>x</p>' }: Page): ArrayBuffer {
  const headers = { 'content-type': 'text/html', ...(location ? { location } : {}) };
  const head = new TextEncoder().encode(JSON.stringify({ status, headers }));
  const body = new TextEncoder().encode(html);
  const all = new Uint8Array(4 + head.length + body.length);
  new DataView(all.buffer).setUint32(0, head.length, true);
  all.set(head, 4);
  all.set(body, 4 + head.length);
  return all.buffer;
}

describe('getting pages', () => {
  beforeEach(() => {
    asked = [];
    vi.stubGlobal('navigator', { userAgent: 'Browser/1', languages: ['de-CH', 'en'] });
    invoke.mockReset();
    invoke.mockImplementation((cmd: string, args: { url: string }) => {
      if (cmd !== 'site_get') return Promise.resolve();
      asked.push(args.url);
      const page = pages[args.url];
      return page ? Promise.resolve(framed(page)) : Promise.reject('offline');
    });
  });

  it('reads what Rust answers', async () => {
    const { status, headers, body } = readAnswer(framed({ status: 404, html: 'hé' }));
    expect([status, headers['content-type'], new TextDecoder().decode(body)]).toEqual([404, 'text/html', 'hé']);
    expect(foundHeader({ name: 'Über.pdf', kind: 'pdf', source: { title: '€', url: '' } })).toMatch(/^[ -~]+$/);
    expect(JSON.parse(foundHeader({ name: 'Über😀', kind: 'md', source: { title: '', url: '' } }))).toMatchObject({ name: 'Über😀' });
  });

  it('starts where the address leads on the same site', async () => {
    pages = {
      'http://school.example/': { status: 301, location: 'https://school.example/' },
      'https://school.example/': { status: 302, location: 'https://www.school.example/home/' },
      'https://www.school.example/home/': {},
    };
    expect((await settle(new URL('http://school.example/'))).href).toBe('https://www.school.example/home/');
    expect(await net.hasAccess(new URL('https://www.school.example/x'))).toBe(true);
    expect(await net.hasAccess(new URL('https://school.example/x'))).toBe(false);
  });

  it('keeps the address and opens nothing more when one has to sign in', async () => {
    const start = 'https://school.example/course';
    for (const page of [
      { status: 302, location: '/login/index.php' },
      { status: 302, location: 'https://wayf.example/start' },
      { status: 302, location: '/user/logout' },
      { html: '<form><input type="password"></form>' },
      { status: 401 },
    ]) {
      pages = { [start]: page };
      asked = [];
      expect((await settle(new URL(start))).href).toBe(start);
      expect(asked, JSON.stringify(page)).toEqual([start]);
    }
    pages = {};
    await expect(settle(new URL(start))).rejects.toMatchObject({ problem: 'offline' });
  });

  it('takes another website at the start for a sign-in, also after a step on the same site', async () => {
    const at = (path: string) => `https://college.example${path}`;
    pages = {
      [at('/')]: { status: 302, location: '/course/' },
      [at('/course/')]: { status: 302, location: 'https://wayf.example/start' },
      [at('/link')]: { status: 302, location: 'https://elsewhere.example/' },
      [at('/late')]: { status: 302, location: 'https://wayf.example/again' },
    };
    expect((await settle(new URL(at('/')))).href).toBe(at('/'));
    expect((await net.fetch(at('/'), {})).status).toBe(302);
    await expect(net.fetch(at('/course/'), {})).rejects.toMatchObject({ problem: 'sign_in' });
    // Other links to other websites are none.
    expect((await net.fetch(at('/link'), {})).status).toBe(302);
    expect(await net.redirectOf(at('/link'))).toBe('https://elsewhere.example/');
    expect(await net.redirectOf(at('/link'))).toBeNull();
    // It has expired.
    await expect(net.fetch(at('/late'), {})).rejects.toMatchObject({ problem: 'sign_in' });
  });

  it('stops at once, and stops Claude too', async () => {
    const stop = new AbortController();
    const waiting = until(new Promise(() => {}), stop.signal, () => new FetchError('cancelled'));
    stop.abort();
    await expect(waiting).rejects.toMatchObject({ problem: 'cancelled' });

    let end: (err: string) => void = () => {};
    const calls: string[] = [];
    invoke.mockImplementation((cmd: string) => {
      calls.push(cmd);
      if (cmd === 'site_ask') return Promise.resolve('1');
      if (cmd === 'site_answer') return new Promise((_, reject) => (end = reject));
      end('cancelled');
      return Promise.resolve();
    });
    const halt = new AbortController();
    const answer = askClaude({ kind: 'choose', wants: 'x', items: [] }, halt.signal);
    await vi.waitFor(() => expect(calls).toContain('site_answer'));
    halt.abort();
    await expect(answer).rejects.toMatchObject({ code: 'cancelled' });
    expect(calls).toEqual(['site_ask', 'site_answer', 'site_stop_ask']);
  });
});
