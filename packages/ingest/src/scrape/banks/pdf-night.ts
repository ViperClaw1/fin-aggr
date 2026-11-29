import { sha256Hex } from '../../pipeline';
import { pdfText } from '../pdf';
import { assertPublicPage } from '../rules';
import type { ScrapeClient, Validators } from '../session';

export interface StoredPdf {
  sha256: string;
  bucketPath: string;
  etag: string | null;
  modified: string | null;
}

export interface PdfNightPorts {
  latest(): Promise<StoredPdf | null>;
  download(bucketPath: string): Promise<Uint8Array>;
  /** A new hash only: a snapshot in `raw` with the response validators. */
  save(bytes: Uint8Array, validators: Validators): Promise<void>;
}

export type PdfNight = { text: string } | { hold: string };

/**
 * ADR-028, nightly: the config's Truth in Savings PDF through the same scrape session as the
 * page (robots, 10 s per domain, window). The last snapshot's validators go with the request;
 * `304` reads the stored text. A failure holds the bank (`pdf_<code>`); the prior version stays.
 */
export async function readNightlyPdf(input: {
  client: ScrapeClient;
  sourceId: string;
  url: string;
  pageUrl: string;
  timeZone: string;
  ports: PdfNightPorts;
}): Promise<PdfNight> {
  if (assertPublicPage(input.url).domain !== assertPublicPage(input.pageUrl).domain) {
    return { hold: 'pdf_off_domain' };
  }
  const last = await input.ports.latest();
  const result = await input.client.get({
    sourceId: input.sourceId,
    url: input.url,
    timeZone: input.timeZone,
    excluded: false,
    document: 'pdf',
    ...(last === null ? {} : { validators: { etag: last.etag, modified: last.modified } }),
  });
  if (result.kind === 'not_modified') {
    if (last === null) return { hold: 'pdf_not_modified_unstored' };
    return textOf(await input.ports.download(last.bucketPath));
  }
  if (result.kind === 'manual') return { hold: `pdf_${result.reason}` };
  if (result.kind !== 'ok') return { hold: `pdf_${result.kind}` };
  return fromBody(input, result, last);
}

async function fromBody(
  input: { url: string; ports: PdfNightPorts },
  result: { url: string; body: Uint8Array; contentType?: string; validators?: Validators },
  last: StoredPdf | null,
): Promise<PdfNight> {
  if (result.contentType !== 'application/pdf') return { hold: 'pdf_not_pdf' };
  if (assertPublicPage(result.url).domain !== assertPublicPage(input.url).domain) {
    return { hold: 'pdf_off_domain' };
  }
  const read = await textOf(result.body);
  if ('text' in read && sha256Hex(result.body) !== last?.sha256) {
    await input.ports.save(result.body, result.validators ?? { etag: null, modified: null });
  }
  return read;
}

async function textOf(bytes: Uint8Array): Promise<PdfNight> {
  try {
    return { text: await pdfText(bytes) };
  } catch {
    return { hold: 'pdf_unreadable' };
  }
}
