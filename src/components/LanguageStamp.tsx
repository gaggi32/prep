// The language a pack is in, as a rubber stamp: "DE", "AUTO", or "DE·en" with
// a second language for the technical terms. The same one everywhere.

import { AUTO, langByCode } from '@/lib/pack/language';

const short = (code: string) => (code === AUTO.code ? AUTO.code : code.slice(0, 2));

export function LanguageStamp({ language, terms = null }: { language: string; terms?: string | null }) {
  const name = language === AUTO.code ? AUTO.name : (langByCode(language)?.name ?? language);
  const label = terms ? `${name}, terms also in ${langByCode(terms)?.name ?? terms}` : name;
  return (
    <span className="pp-stamp" role="img" aria-label={label} title={label}>
      {short(language).toUpperCase()}
      {terms && <span className="pp-stamp__terms">·{short(terms).toLowerCase()}</span>}
    </span>
  );
}
