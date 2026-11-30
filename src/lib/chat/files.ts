// Files Claude writes in an answer. The chat can only read, so a file is a
// block of the answer (the system text says how). Prep shows it as a card, and
// it is only saved when the student clicks.

/** FILE_TYPES in export.rs. */
export const FILE_TYPES = ['md', 'txt', 'csv'] as const;

export type AnswerPart =
  | { kind: 'text'; text: string }
  /** `done`: its end is there. Otherwise it is being written, or was cut off. */
  | { kind: 'file'; name: string; type: string; text: string; done: boolean };

/** Four backticks or more, so a file can have code in it. */
const START = /^(`{4,})\s*file:\s*(\S.*?)\s*$/;

/** An answer in its texts and files, in their order. */
export function splitAnswer(answer: string): AnswerPart[] {
  const parts: AnswerPart[] = [];
  let text: string[] = [];
  const flush = () => {
    if (text.some((line) => line.trim())) parts.push({ kind: 'text', text: text.join('\n') });
    text = [];
  };
  const lines = answer.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const [, fence, name = ''] = START.exec(lines[i]) ?? [];
    const type = /\.([a-z]+)$/i.exec(name)?.[1].toLowerCase() ?? '';
    if (!fence || !(FILE_TYPES as readonly string[]).includes(type)) {
      text.push(lines[i]);
      continue;
    }
    flush();
    const from = i + 1;
    while (++i < lines.length) {
      const end = lines[i].trimEnd();
      if (end.length >= fence.length && /^`+$/.test(end)) break;
    }
    parts.push({ kind: 'file', name, type, text: lines.slice(from, i).join('\n'), done: i < lines.length });
  }
  flush();
  return parts;
}
