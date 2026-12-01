import { describe, expect, it } from 'vitest';

import { cleanUrl, inScope, isRisky, isTooWide, pageKey, scopeFor, webUrl, type Scope } from './urls';

const site = (path: string) => new URL(path, 'https://school.example');

describe('links that might change something', () => {
  it.each([
    '/login/logout.php',
    '/user/logOut',
    '/sign-out',
    '/log_out',
    '/%6Cogout',
    '/%256Cogout',
    '/course/delete.php?id=1',
    '/course/edit.php?id=1',
    '/enrol/index.php?id=2',
    '/mod/assign/view.php?id=3&action=editsubmission',
    '/mod/quiz/startattempt.php',
    '/mod/quiz/attempt.php?attempt=3',
    '/grade/report/index.php',
    '/message/index.php',
    '/user/index.php?participants=1',
    '/page?do=anything',
    '/view?id=1&sesskey=abc',
    '/go?redirect=/logout',
    '/go?next=%2Faccount%2Fdelete',
    '/kurs/löschen',
    '/kurs/teilnehmer',
  ])('skips %s', (path) => {
    expect(isRisky(site(path))).toBe(true);
  });

  it.each(['Log out', 'Abmelden', 'Löschen', 'Versuch starten', 'Submit', 'Enrol me', 'Se déconnexion', 'Noten'])(
    'skips a link that says "%s"',
    (label) => {
      expect(isRisky(site('/x?id=1'), label)).toBe(true);
    },
  );

  it.each([
    ['/course/view.php?id=2', 'Bicycles'],
    ['/mod/resource/view.php?id=3', 'Gears (PDF)'],
    ['/pluginfile.php/12/mod_folder/content/0/gears.pdf?forcedownload=1', 'gears.pdf'],
    ['/page?action=view&id=3', 'Chapter 1'],
    ['/credits/editorial', 'Editorial'],
    ['/search?q=how+to+delete', 'Results'],
    ['/text/5', 'How to edit and submit a text'],
  ])('opens %s', (path, label) => {
    expect(isRisky(site(path), label)).toBe(false);
  });
});

describe('the scope of a scan', () => {
  const scope: Scope = { ...scopeFor(site('/course/bikes/index.html')), exclude: ['/old/', ' '] };

  it('is the folder of the start page', () => {
    expect(scope.path).toBe('/course/bikes/');
    expect(inScope(site('/course/bikes/gears?x=1#a'), scope)).toBe(true);
  });

  it.each([
    '/course/',
    '/course/bikes-2/x',
    '/course/bikes/../cars/x',
    '/course/bikes/..%2fcars',
    '/course/bikes/%2e%2e%5ccars',
    '/course/bikes/OLD/x',
    'http://school.example/course/bikes/x',
    'https://school.example:8443/course/bikes/x',
    'https://school.example.evil.example/course/bikes/x',
    'https://other.example/course/bikes/x',
  ])('leaves out %s', (path) => {
    expect(inScope(site(path), scope)).toBe(false);
  });

  it('never covers a site just because it is the same one', () => {
    const wide = scopeFor(site('/view.php?id=2'));
    expect(isTooWide(wide)).toBe(true);
    expect(inScope(site('/view.php?id=2'), wide)).toBe(false);
    const course = { ...wide, params: { id: '2' } };
    expect(inScope(site('/view.php?id=2&page=1'), course)).toBe(true);
    expect(inScope(site('/view.php?id=3'), course)).toBe(false);
    expect(inScope(site('/view.php'), course)).toBe(false);
    expect(inScope(site('/anything'), { ...wide, wholeSite: true })).toBe(true);
    const part = { ...wide, links: [pageKey(site('/a'))] };
    expect([inScope(site('/a#b'), part), inScope(site('/b'), part)]).toEqual([true, false]);
  });
});

describe('addresses', () => {
  // The same cases as in Prep's imports.rs.
  it.each([
    ['https://me:pw@school.example/a?id=1&token=x#part', 'https://school.example/a?id=1'],
    ['https://school.example/a;jsessionid=12?sesskey=x', 'https://school.example/a'],
    ['https://school.example/?X-Amz-Signature=x&access_token=y&MoodleSession=z&PHPSESSID=1', 'https://school.example/'],
    ['https://school.example/?q=r%C3%A4der&page=2', 'https://school.example/?q=r%C3%A4der&page=2'],
    ['javascript:alert(1)', ''],
    ['file:///C:/x', ''],
    ['not a link', ''],
    [`https://school.example/${'x'.repeat(3000)}`, ''],
  ])('keeps no secrets of %.60s', (url, clean) => {
    expect(cleanUrl(url)).toBe(clean);
  });

  it('counts the same page once', () => {
    expect(pageKey(site('/a?b=1&a=2&utm_source=x#c'))).toBe(pageKey(site('/a?a=2&b=1')));
    expect(pageKey(site('/a?id=1'))).not.toBe(pageKey(site('/a?id=2')));
  });

  it('takes only web addresses', () => {
    expect(webUrl('../b', 'https://school.example/a/c')?.href).toBe('https://school.example/b');
    for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'blob:https://x/1', 'mailto:a@b.example', 'x']) {
      expect(webUrl(bad)).toBeNull();
    }
  });
});
