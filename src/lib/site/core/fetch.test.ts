// Against a real server, whose log proves what was never asked for. Node's
// fetch shows where a redirect leads, which a browser's doesn't: the stand-in
// hides it as a browser does, and tells it as the worker's listener does.

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { FetchError, get, getFile, isSignInPage, retryAfter, type Deps, type Limits } from './fetch';

let server: Server;
let other: Server;
let base: string;
let foreign: string;
let log: string[] = [];
let foreignLog: string[] = [];

const listen = (s: Server) =>
  new Promise<string>((done) => s.listen(0, '127.0.0.1', () => done(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));

beforeAll(async () => {
  other = createServer((q, s) => {
    foreignLog.push(q.url!);
    s.end('foreign');
  });
  foreign = await listen(other);
  server = createServer((q, s) => {
    const path = q.url!;
    log.push(`${q.method} ${path}`);
    const to = (location: string) => s.writeHead(302, { location }).end();
    const send = (type: string, body: string | Buffer, headers = {}) => s.writeHead(200, { 'content-type': type, ...headers }).end(body);
    if (path === '/file') return send('application/pdf', '%PDF-1.7', { etag: '"1"', 'content-disposition': 'attachment; filename="../Gears.pdf"' });
    if (path === '/moved') return to('/file');
    if (path === '/loop') return to('/loop');
    if (path === '/away') return to(`${foreign}/stolen`);
    if (path === '/bye') return to('/user/logout');
    if (path === '/expired') return to('/login/index.php');
    if (path === '/script') return to('javascript:alert(1)');
    if (path === '/page') return send('text/html', '<!doctype html><p>Enter your password here.</p>');
    if (path === '/fake.pdf') return send('application/pdf', '\n<!DOCTYPE html><form><input name=p type="password"></form>');
    if (path === '/error.pdf') return send('application/pdf', '<html>Something went wrong</html>');
    if (path === '/empty.pdf') return send('application/pdf', '');
    if (path === '/run.exe') return send('application/octet-stream', 'MZ');
    if (path === '/vague.pdf') return send('application/octet-stream', '%PDF-1.7');
    if (path === '/big.pdf') return send('application/pdf', Buffer.alloc(3000), { 'content-length': '3000' });
    if (path === '/endless.pdf') {
      // Without a length.
      s.writeHead(200, { 'content-type': 'application/pdf' });
      const more = setInterval(() => s.write(Buffer.alloc(500)), 2);
      return s.on('close', () => clearInterval(more));
    }
    if (path === '/silent') return;
    if (path === '/stuck.pdf') return void s.writeHead(200, { 'content-type': 'application/pdf' }).write('%PDF');
    if (path === '/steady.pdf') {
      s.writeHead(200, { 'content-type': 'application/pdf' });
      let n = 0;
      const more = setInterval(() => (n++ < 8 ? s.write('%PDF') : (clearInterval(more), s.end())), 100);
      return;
    }
    if (path === '/slow') return s.writeHead(429, { 'retry-after': '7' }).end();
    const status = /^\/(\d{3})$/.exec(path);
    return s.writeHead(status ? Number(status[1]) : 404).end();
  });
  base = await listen(server);
});

afterAll(() => {
  for (const s of [server, other]) {
    s.closeAllConnections();
    s.close();
  }
});

beforeEach(() => {
  log = [];
  foreignLog = [];
});

function deps(changes: Partial<Deps> = {}): Deps {
  const seen = new Map<string, string>();
  return {
    async fetch(url, init) {
      const response = await fetch(url, init);
      const location = response.headers.get('location');
      if (!location) return response;
      seen.set(url, location);
      return new Response(null, { status: 302 });
    },
    redirectOf: async (url) => seen.get(url) ?? null,
    hasAccess: async () => true,
    ...changes,
  };
}

const limits = (): Limits => ({ types: ['pdf', 'md', 'txt'], max: 2000, allowed: (url) => url.origin === base });
const problem = (path: string, d = deps(), l = limits()) =>
  getFile(new URL(path, base), d, l).then(
    () => 'ok',
    (err: FetchError) => err.problem,
  );

describe('getting a file', () => {
  it('follows a redirect on the same site, and names the file safely', async () => {
    const got = await getFile(new URL('/moved', base), deps(), limits());
    expect([got.name, got.type, got.etag, got.url.pathname]).toEqual(['Gears.pdf', 'pdf', '"1"', '/file']);
    expect(await got.data.text()).toBe('%PDF-1.7');
    expect(log).toEqual(['GET /moved', 'GET /file']);
    expect((await getFile(new URL('/vague.pdf', base), deps(), limits())).type).toBe('pdf');
  });

  it('never asks for where a redirect must not lead', async () => {
    expect(await problem('/away')).toBe('redirect');
    expect(await problem('/bye')).toBe('risky');
    expect(await problem('/expired')).toBe('sign_in');
    expect(await problem('/script')).toBe('redirect');
    expect(foreignLog).toEqual([]);
    expect(log).toEqual(['GET /away', 'GET /bye', 'GET /expired', 'GET /script']);
  });

  it('stops when a redirect’s target wasn’t seen, or there are too many', async () => {
    expect(await problem('/moved', deps({ redirectOf: async () => null }))).toBe('redirect');
    expect(log).toEqual(['GET /moved']);
    expect(await problem('/loop')).toBe('redirect');
    expect(log).toHaveLength(7);
  });

  it('asks for nothing without access, or behind a risky link', async () => {
    expect(await problem('/file', deps({ hasAccess: async () => false }))).toBe('no_access');
    expect(await problem('/course/delete?id=1')).toBe('risky');
    expect(log).toEqual([]);
  });

  it('takes no page for a file', async () => {
    expect(await problem('/fake.pdf')).toBe('sign_in');
    expect(await problem('/error.pdf')).toBe('web_page');
    expect(await problem('/page')).toBe('web_page');
    expect(await problem('/empty.pdf')).toBe('empty');
    expect(await problem('/run.exe')).toBe('unsupported_type');
    expect((await get(new URL('/page', base), deps(), limits())).type).toBe('html');
  });

  it('stops at the size limit, also when no length is given', async () => {
    expect(await problem('/big.pdf')).toBe('too_large');
    expect(await problem('/endless.pdf')).toBe('too_large');
  });

  it('says what the site answered', async () => {
    const expected = { 401: 'sign_in', 403: 'forbidden_site', 404: 'not_found', 410: 'not_found', 500: 'site_error', 503: 'too_many' };
    for (const [status, code] of Object.entries(expected)) expect(await problem(`/${status}`)).toBe(code);
    await expect(getFile(new URL('/slow', base), deps(), limits())).rejects.toMatchObject({ problem: 'too_many', wait: 7000 });
    expect(await problem('/file', deps({ fetch: () => Promise.reject(new TypeError()) }))).toBe('offline');
    expect(await problem('/file', deps(), { ...limits(), signal: AbortSignal.abort() })).toBe('cancelled');
  });

  it('gives up when nothing comes any more, but not on a slow download', async () => {
    const l = { ...limits(), quiet: 400 };
    expect(await problem('/silent', deps(), l)).toBe('slow');
    expect(await problem('/stuck.pdf', deps(), l)).toBe('slow');
    expect(await problem('/steady.pdf', deps(), l)).toBe('ok');
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 50);
    expect(await problem('/silent', deps(), { ...l, signal: stop.signal })).toBe('cancelled');
  });

  it('reads how long to wait', () => {
    expect(retryAfter('120')).toBe(120_000);
    expect(retryAfter(new Date(50_000).toUTCString(), 20_000)).toBe(30_000);
    expect(retryAfter(new Date(0).toUTCString(), 20_000)).toBe(0);
    expect(retryAfter('999999')).toBe(600_000);
    expect([retryAfter(null), retryAfter('soon')]).toEqual([undefined, undefined]);
  });

  it('knows a sign-in page by its password field only', () => {
    expect(isSignInPage('<INPUT id=x TYPE=password>')).toBe(true);
    expect(isSignInPage('<p>Type your password</p><input type="text" name="password">')).toBe(false);
  });
});
