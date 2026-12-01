// Which addresses may be opened, what a scan covers, and what of an address
// is kept. Nothing here makes a request.

/** An http(s) address, or null. Relative ones need `base`. */
export function webUrl(text: string, base?: string): URL | null {
  try {
    const url = new URL(text, base);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url : null;
  } catch {
    return null;
  }
}

const SECRET_PARTS = [
  'token', 'session', 'sesskey', 'secret', 'password', 'passwd', 'signature', 'credential', 'ticket', 'apikey', 'jwt',
];
const SECRET_NAMES = new Set(['sid', 'key', 'auth', 'code', 'sig', 'state', 'pwd', 'pass', 'authorization']);

/** Whether a parameter's name looks like it holds a secret (as in Prep's imports.rs). */
function isSecret(name: string): boolean {
  const plain = name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  return SECRET_PARTS.some((p) => plain.includes(p)) || SECRET_NAMES.has(plain) || plain.endsWith('sid');
}

/** An address as it is saved and sent, without what could be a secret; "" when it isn't one. */
export function cleanUrl(text: string): string {
  const url = webUrl(text);
  if (!url) return '';
  url.username = '';
  url.password = '';
  url.hash = '';
  // Such as ";jsessionid=…".
  url.pathname = url.pathname.split(';')[0]!;
  for (const name of [...url.searchParams.keys()]) if (isSecret(name)) url.searchParams.delete(name);
  return url.href.length > 2000 ? '' : url.href;
}

/** The same for addresses that mean the same page, so that one is opened once. */
export function pageKey(url: URL): string {
  const key = new URL(url.href);
  key.hash = '';
  key.username = '';
  key.password = '';
  for (const name of [...key.searchParams.keys()]) {
    if (/^(utm_|fbclid$|gclid$)/i.test(name)) key.searchParams.delete(name);
  }
  key.searchParams.sort();
  return key.href;
}

// Whole words of an address or a link's text. English, German, French and
// Italian, because only the label may say what a link does.
const RISKY_WORDS = new Set([
  // signing in and out
  'logout', 'logoff', 'signout', 'signoff', 'loggedout', 'abmelden', 'ausloggen', 'deconnexion', 'disconnessione', 'esci',
  // changing or removing
  'delete', 'remove', 'destroy', 'trash', 'edit', 'update', 'modify', 'rename', 'move', 'duplicate', 'restore', 'reset',
  'hide', 'unhide', 'toggle', 'loschen', 'entfernen', 'bearbeiten', 'andern', 'supprimer', 'modifier', 'elimina',
  'modifica', 'add', 'create', 'upload', 'hinzufugen', 'erstellen', 'hochladen', 'ajouter', 'aggiungi',
  // joining and leaving
  'enrol', 'enroll', 'unenrol', 'unenroll', 'enrolment', 'enrollment', 'subscribe', 'unsubscribe', 'register', 'join',
  'leave', 'einschreiben', 'ausschreiben', 'anmelden', 'beitreten', 'inscrire', 'desinscrire', 'iscriviti',
  // handing in, tests, votes
  'submit', 'submission', 'submissions', 'attempt', 'startattempt', 'vote', 'choose', 'confirm', 'approve', 'accept',
  'abgeben', 'abgabe', 'absenden', 'versuch', 'starten', 'abstimmen', 'bestatigen', 'soumettre', 'tentative', 'invia',
  'tentativo', 'markasdone', 'markcomplete', 'togglecompletion', 'markread',
  // other people's and personal data
  'grade', 'grades', 'grading', 'gradebook', 'message', 'messages', 'messaging', 'participants', 'participant',
  'noten', 'bewertung', 'bewertungen', 'nachricht', 'nachrichten', 'mitteilungen', 'teilnehmer', 'teilnehmende',
  'participantes', 'notes-finales', 'messagerie', 'voti', 'messaggi', 'partecipanti',
  // buying
  'checkout', 'purchase', 'pay', 'payment', 'cart',
]);

/** These are parameters that say what a page does. */
const ACTION_PARAMS = /^(action|do|cmd|command|op|operation|task|method|mode|func|function)$/i;
const SAFE_ACTIONS = new Set(['view', 'show', 'read', 'download', 'display', 'list', 'index', 'open', 'browse']);

function words(text: string): string[] {
  return text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/ß/g, 'ss')
    // logOut, enrolMe
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

function hasRisk(text: string): boolean {
  const all = words(text);
  // Two words too: "log out", "sign_out", "unenrol me".
  return all.some((w, i) => RISKY_WORDS.has(w) || (i > 0 && RISKY_WORDS.has(all[i - 1]! + w)));
}

/** decodeURIComponent, until nothing changes: "%256Cogout" hides a word twice. */
function decoded(text: string): string {
  let now = text;
  for (let i = 0; i < 3; i++) {
    try {
      const next = decodeURIComponent(now);
      if (next === now) break;
      now = next;
    } catch {
      break;
    }
  }
  return now;
}

/**
 * Whether opening a link might change something, or is about marks, messages
 * or people. It can't know for certain: any GET request can change something.
 * When in doubt it says yes, and the link is listed as skipped.
 */
export function isRisky(url: URL, label = ''): boolean {
  if (hasRisk(decoded(url.pathname))) return true;
  for (const [name, value] of url.searchParams) {
    if (hasRisk(decoded(name))) return true;
    // A key for changes (CSRF): a link that only shows something needs none.
    if (/^(sesskey|csrf|csrf_?token|_token|authenticity_?token|nonce|_wpnonce)$/i.test(name)) return true;
    if (ACTION_PARAMS.test(name) && !SAFE_ACTIONS.has(value.toLowerCase())) return true;
    // A value can be a page ("?redirect=/logout"), but also a search or a title.
    if (/[/=]|%2f/i.test(value) && hasRisk(decoded(value))) return true;
  }
  // A long label is a title ("How to edit a text"). Short ones are buttons.
  return words(label).length <= 3 && hasRisk(label);
}

/** What a scan covers. Being on the same site is never enough. */
export type Scope = {
  origin: string;
  /** The path pages have to be at or under. "/" only with `params`, `links` or `wholeSite`. */
  path: string;
  /** Parameters pages have to have, such as a course's id. */
  params: Record<string, string>;
  /** With this, only these pages (pageKey): the links of a part of the start page. */
  links?: string[];
  /** The user said so. */
  wholeSite?: boolean;
  /** The adapter that made this scope. Its rules always hold then: they are what keeps it tight. */
  adapter?: string;
  /** Parts of addresses to leave out. */
  exclude: string[];
};

/** The folder of the start page: "/course/bikes/index.html" gives "/course/bikes/". */
export function scopeFor(start: URL): Scope {
  const path = start.pathname.endsWith('/') ? start.pathname : start.pathname.replace(/[^/]*$/, '');
  return { origin: start.origin, path, params: {}, exclude: [] };
}

/** A scope that would cover a whole site without the user having said so. */
export function isTooWide(scope: Scope): boolean {
  return scope.path === '/' && !scope.wholeSite && !scope.adapter && !scope.links && Object.keys(scope.params).length === 0;
}

export function inScope(url: URL, scope: Scope): boolean {
  if (url.origin !== scope.origin || isTooWide(scope)) return false;
  const path = decoded(url.pathname);
  // "/course/..%2fadmin" would be somewhere else for the server.
  if (path.split(/[\\/]/).includes('..')) return false;
  const base = decoded(scope.path);
  if (path !== base && !path.startsWith(base.endsWith('/') ? base : `${base}/`)) return false;
  if (!Object.entries(scope.params).every(([name, value]) => url.searchParams.get(name) === value)) return false;
  const href = decoded(url.href).toLowerCase();
  if (scope.exclude.some((part) => part.trim() && href.includes(part.trim().toLowerCase()))) return false;
  return !scope.links || scope.links.includes(pageKey(url));
}
