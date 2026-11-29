// PDFs, read with pdf.js in its worker: page count and first text for New
// pack, pages to draw for the Files tab. Loaded only when there is a PDF to
// look at.

import type { PDFDocumentProxy } from 'pdfjs-dist';

/** Where the worker finds its decoders for scans: vite.config.ts puts them there. */
const PDF_DECODERS = '/pdfjs/';

/** Pages whose text is read to guess the language. */
const SAMPLE_PAGES = 3;
const SAMPLE_CHARS = 4000;

export type PdfInfo = {
  pages: number;
  /** The start of its text; empty for a scan. */
  sample: string;
};

/** Thrown for a PDF that needs a password: Claude can't read it either. */
export class LockedPdf extends Error {}

/** The "legacy" build also runs in the older web views of macOS. */
async function load() {
  const [pdfjs, worker] = await Promise.all([
    import('pdfjs-dist/legacy/build/pdf.mjs'),
    import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'),
  ]);
  pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
  return pdfjs;
}

/** Starts reading; `destroy` on the result ends it and its worker. */
async function open(data: ArrayBuffer) {
  const pdfjs = await load();
  return pdfjs.getDocument({
    data: new Uint8Array(data),
    wasmUrl: new URL(PDF_DECODERS, window.location.href).href,
    // The page may not fetch anything (CSP), its worker may.
    useWorkerFetch: true,
  });
}

export type OpenPdf = { doc: PDFDocumentProxy; close: () => void };

/** A PDF to draw pages of. Close it when done. */
export async function openPdf(data: ArrayBuffer): Promise<OpenPdf> {
  const task = await open(data);
  const close = () => void task.destroy().catch(() => {});
  try {
    return { doc: await task.promise, close };
  } catch (err) {
    close();
    throw err instanceof Error && err.name === 'PasswordException' ? new LockedPdf() : err;
  }
}

async function textOf(doc: PDFDocumentProxy, page: number): Promise<string> {
  let out = '';
  const text = await (await doc.getPage(page)).getTextContent();
  for (const item of text.items) if ('str' in item) out += item.hasEOL ? `${item.str}\n` : `${item.str} `;
  return out;
}

/** The text of one page; empty for a scan, or when there is no such page. */
export async function readPdfPage(data: ArrayBuffer, page: number): Promise<string> {
  const { doc, close } = await openPdf(data);
  try {
    return page >= 1 && page <= doc.numPages ? await textOf(doc, page) : '';
  } finally {
    close();
  }
}

export async function readPdf(data: ArrayBuffer): Promise<PdfInfo> {
  const task = await open(data);
  try {
    const doc = await task.promise;
    let sample = '';
    for (let n = 1; n <= Math.min(doc.numPages, SAMPLE_PAGES) && sample.length < SAMPLE_CHARS; n++) {
      sample += await textOf(doc, n);
    }
    return { pages: doc.numPages, sample: sample.slice(0, SAMPLE_CHARS) };
  } catch (err) {
    if (err instanceof Error && err.name === 'PasswordException') throw new LockedPdf();
    throw err;
  } finally {
    // Ends the worker too.
    await task.destroy();
  }
}
