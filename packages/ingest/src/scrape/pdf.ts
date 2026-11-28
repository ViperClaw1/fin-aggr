import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist/legacy/build/pdf.mjs';

/**
 * ADR-028: the text of a Truth in Savings PDF, whitespace collapsed, pages joined by one space.
 * Text only: no rendering, no canvas. In Node pdf.js runs its worker code in this thread.
 */

const require = createRequire(import.meta.url);
GlobalWorkerOptions.workerSrc = pathToFileURL(
  require.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs'),
).href;

/** A disclosure is a few pages; a longer file is not one, and is not read. */
const MAX_PAGES = 40;

export async function pdfText(bytes: Uint8Array): Promise<string> {
  // pdf.js takes ownership of the buffer it is given: pass a copy.
  const pdf = await getDocument({ data: bytes.slice(), useWasm: false, verbosity: 0 }).promise;
  try {
    if (pdf.numPages > MAX_PAGES) throw new Error('pdf_too_long');
    const pages: string[] = [];
    for (let n = 1; n <= pdf.numPages; n += 1) {
      const content = await (await pdf.getPage(n)).getTextContent();
      pages.push(content.items.map((item) => ('str' in item ? item.str : '')).join(' '));
    }
    return pages.join(' ').replaceAll(' ', ' ').replace(/\s+/g, ' ').trim();
  } finally {
    await pdf.cleanup();
  }
}
