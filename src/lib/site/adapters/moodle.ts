// Moodle. Written from its usual addresses and tested on invented pages only:
// not "supported" before it has been tried on a real site (README, Untested).

import type { Adapter } from '../core/scan';
import { scopeFor, type Scope } from '../core/urls';

/** These are for reading, or lead to one file. Opening one can still mark it as viewed. */
const READING = new Set(['page', 'book', 'folder', 'resource']);

/** The path after the place Moodle is installed at: "/moodle/course/view.php". */
function place(url: URL): string {
  return /\/(course\/(?:view|section)\.php|mod\/[a-z0-9_]+\/[^/]+\.php|pluginfile\.php\/.*)$/.exec(url.pathname)?.[1] ?? '';
}

export const moodle: Adapter = {
  id: 'moodle',
  matches(url, html) {
    const generator = /<meta\b[^>]*\bname\s*=\s*["']generator["'][^>]*\bcontent\s*=\s*["']moodle/i.test(html);
    const keywords = /<meta\b[^>]*\bname\s*=\s*["']keywords["'][^>]*\bcontent\s*=\s*["']moodle/i.test(html);
    const body = /<body\b[^>]*\bid\s*=\s*["']page-(course|mod|site)-/i.test(html);
    return generator || keywords || (body && place(url) !== '');
  },
  classify(url, from, start, whole) {
    const at = place(url);
    if (at.startsWith('pluginfile.php/')) return 'file';
    const id = start.searchParams.get('id');
    const reading = /^mod\/([a-z0-9_]+)\/view\.php$/.exec(at)?.[1];
    if (whole) {
      // All courses, but still only what is for reading. The lists lead to them.
      const lists = /\/(course\/index\.php|my\/(index\.php|courses\.php)?)$/.test(url.pathname);
      if (lists || at === 'course/view.php' || at === 'course/section.php' || (reading && READING.has(reading))) return 'page';
      return /\.php(\/|$)/.test(url.pathname) ? 'skip' : 'if-file';
    }
    // Begun somewhere else than on a course's page: only what it links to.
    const isCourse = place(start) === 'course/view.php';
    if (at === 'course/view.php') return isCourse && url.searchParams.get('id') === id ? 'page' : 'skip';
    // Other pages don't have the course's id in their address. So they count
    // only when the course itself links to them, not another of its pages.
    const fromCourse = isCourse
      ? (place(from) === 'course/view.php' && from.searchParams.get('id') === id) || place(from) === 'course/section.php'
      : from.href === start.href;
    if (at === 'course/section.php') return isCourse && place(from) === 'course/view.php' && fromCourse ? 'page' : 'skip';
    if (reading && READING.has(reading)) return fromCourse ? 'page' : 'skip';
    // Assignments, quizzes, forums, choices and everything else there is.
    return /\.php(\/|$)/.test(url.pathname) ? 'skip' : 'if-file';
  },
  scope(start): Scope | null {
    if (place(start) !== 'course/view.php' || !start.searchParams.get('id')) return null;
    // A course's pages are all over Moodle's folder. `classify` keeps to the course.
    return { ...scopeFor(start), path: start.pathname.slice(0, -'course/view.php'.length), adapter: 'moodle' };
  },
};
