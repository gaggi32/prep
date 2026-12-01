// What went wrong, in words. Both windows show them.

import { FetchError } from './core/fetch';
import { FETCH_MESSAGES, type Problem } from './core/items';
import { isCode, MESSAGES, PrepError } from './core/protocol';
import { Told } from './core/told';

/** Where the extension's words don't fit. */
const OWN_WORDS: Partial<Record<Problem, string>> = {
  no_access: 'This is on another website than the one that was searched.',
  sign_in: 'The website wants you to sign in first.',
  redirect: 'This link leads to another website, which wasn’t opened.',
  web_page: 'This link is a page, not a file.',
  needs_browser: 'This page only shows its content in a browser.',
  lost: 'This isn’t here any more. Search again.',
};

export function problemText(problem: Problem): string {
  return OWN_WORDS[problem] ?? (isCode(problem) ? MESSAGES[problem] : FETCH_MESSAGES[problem]);
}

/** Only our own texts: others could have an address or a page's words in them. */
export function errorText(err: unknown): string {
  if (err instanceof FetchError) return problemText(err.problem);
  return err instanceof Told || err instanceof PrepError ? err.message : MESSAGES.internal;
}
