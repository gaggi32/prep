// What the shared files need of the extension's protocol.ts, in Prep's own
// words. The only file in here that isn't a copy of the extension's.

/** The codes of ask.rs, imports.rs and site.rs. */
export const MESSAGES = {
  bad_message: 'Prep could not make sense of this. Try again.',
  too_large: 'This is too large for Prep.',
  busy: 'Claude is answering something else. Try again in a moment.',
  unsupported_type: 'Prep can’t use this type of file.',
  type_mismatch: 'What was downloaded is not this type of file. It may be a sign-in or error page.',
  bad_offset: 'This could not be saved. Try again.',
  bad_hash: 'This could not be saved. Try again.',
  store_full: 'Web imports is full. Delete some files there, then try again.',
  disk_full: 'The disk is full.',
  cancelled: 'Cancelled.',
  internal: 'Something went wrong. Try again.',
  claude_setup: 'Claude isn’t ready. Look at Settings → Claude.',
  claude_limit: 'Your Claude limit is used up for now. Go on when it is back.',
  claude_failed: 'Claude gave no answer that could be used. Ask again, or in other words.',
} as const;

export type Code = keyof typeof MESSAGES;

export class PrepError extends Error {
  constructor(readonly code: Code) {
    super(MESSAGES[code]);
  }
}

export const isCode = (code: unknown): code is Code => typeof code === 'string' && Object.hasOwn(MESSAGES, code);

export async function sha256(data: Blob): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', await data.arrayBuffer());
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
