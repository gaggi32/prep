// A file Claude wrote in an answer. Nothing is saved before a click.

import { useState } from 'react';

import { renderAnswer } from '@/lib/pack/markdown';
import type { AnswerPart } from '@/lib/chat/files';
import { saveChatFile, saveChatPdf } from '@/lib/app/native';
import { asApiError } from '@/lib/store/errors';

type Props = {
  file: Extract<AnswerPart, { kind: 'file' }>;
  packId: string;
  language: string;
  /** The answer is whole, so this is too. */
  ready: boolean;
};

export function FileCard({ file, packId, language, ready }: Props) {
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ text: string; bad?: boolean } | null>(null);
  const off = !ready || !file.done || busy;

  async function run(work: () => Promise<string | null>) {
    setBusy(true);
    setSaid(null);
    try {
      const text = await work();
      if (text) setSaid({ text });
    } catch (err) {
      setSaid({ text: asApiError(err, 'It could not be saved.').message, bad: true });
    }
    setBusy(false);
  }

  const button = (label: string, main: boolean, work: () => Promise<string | null>) => (
    <button
      type="button"
      className={`rt-btn rt-btn--sm${main ? ' rt-btn--primary' : ''}`}
      disabled={off}
      onClick={() => void run(work)}
    >
      {label}
    </button>
  );

  return (
    <section className="ct-file" aria-label={`File: ${file.name}`}>
      <p className="ct-file__name">{file.name}</p>
      <details>
        <summary>Preview</summary>
        {file.type === 'md' ? (
          <div className="guide ct-file__text" dangerouslySetInnerHTML={{ __html: renderAnswer(file.text, language, () => false) }} />
        ) : (
          <pre className="ct-file__text">{file.text}</pre>
        )}
      </details>
      {!file.done && <p className="ct-note">{ready ? 'This file was cut off. Ask for it again.' : 'Writing…'}</p>}
      <div className="rt-btnrow">
        {button('save to pack', true, async () => `Saved as ${await saveChatFile(packId, file.name, file.text, true)}. It is in the Files tab.`)}
        {button('save as…', false, async () => ((await saveChatFile(packId, file.name, file.text, false)) === null ? null : 'Saved.'))}
        {file.type === 'md' &&
          button('save as PDF', false, async () => {
            const saved = await saveChatPdf(packId, file.name, file.text, language);
            return saved ? `Saved as ${saved}. It is in the Files tab.` : 'Choose PDF in the print window.';
          })}
      </div>
      {said && (
        <p className={said.bad ? 'ct-note rt-rust' : 'ct-note'} role="status">
          {said.text}
        </p>
      )}
    </section>
  );
}
