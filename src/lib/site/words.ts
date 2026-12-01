// What went wrong, in words. Both windows show them.

import { FetchError } from './core/fetch';
import { FETCH_MESSAGES, type Problem } from './core/items';
import { isCode, MESSAGES, PrepError } from './core/protocol';
import { Told } from './core/told';

export function problemText(problem: Problem): string {
  return isCode(problem) ? MESSAGES[problem] : FETCH_MESSAGES[problem];
}

/** Only our own texts: others could have an address or a page's words in them. */
export function errorText(err: unknown): string {
  if (err instanceof FetchError) return problemText(err.problem);
  return err instanceof Told || err instanceof PrepError ? err.message : MESSAGES.internal;
}
