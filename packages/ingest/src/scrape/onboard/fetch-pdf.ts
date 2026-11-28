import { pdfText } from '../pdf';
import { assertPublicPage } from '../rules';
import type { ScrapeClient } from '../session';
import type { Bank, PdfFetch } from './propose';

/**
 * ADR-028: the linked Truth in Savings PDF, through the scrape session only (robots, gap,
 * window). It must be on the rate page's registrable domain and be served as a PDF.
 */
export function sessionPdfFetch(client: ScrapeClient, bank: Bank, sourceId: string): PdfFetch {
  return async (url) => {
    let domain: string;
    try {
      domain = assertPublicPage(url).domain;
    } catch {
      return { failure: 'pdf_url_invalid' };
    }
    if (domain !== assertPublicPage(bank.url).domain) return { failure: 'pdf_off_domain' };
    const result = await client.get({
      sourceId,
      url,
      timeZone: bank.timeZone,
      excluded: false,
      document: 'pdf',
    });
    if (result.kind !== 'ok') {
      return {
        failure: `pdf_unavailable:${result.kind === 'manual' ? result.reason : result.kind}`,
      };
    }
    if (result.contentType !== 'application/pdf') return { failure: 'pdf_not_pdf' };
    if (assertPublicPage(result.url).domain !== domain) return { failure: 'pdf_off_domain' };
    try {
      return { url: result.url, bytes: result.body, text: await pdfText(result.body) };
    } catch {
      return { failure: 'pdf_unreadable' };
    }
  };
}
