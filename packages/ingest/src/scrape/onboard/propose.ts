import { rateFromPercent } from '@fa/contracts';
import * as cheerio from 'cheerio';
import { pdfMismatches, readTableConfig, type HtmlTableConfig } from '../banks/config';
import { apyRateFailures } from './checks';
import { answerOf, askModel, flatText, int, obj, str, usageOf, type Create } from './model';
import { proposePdf, type PdfAnswer } from './pdf-propose';

export { ONBOARD_MODEL } from './model';

/**
 * Plan 8.6 (ADR-026, ADR-027, ADR-028): the model reads one stored snapshot and proposes an
 * `html_table` config plus the products it sees, each value with a verbatim quote. Facts the page
 * lacks may come from the bank's Truth in Savings PDF, linked from the page. Nothing here
 * publishes: the result is a proposal with the outcome of the checks, for the review queue.
 */

/** Bump when a prompt or a schema changes; it is stored on every proposal. */
const PROMPT_VERSION = 'onboard-html-table-3+recheck-3+pdf-1';

export interface ProposedProduct {
  termMonths: number;
  apyPercent: string;
  apyQuote: string;
  /** Interest rate as written, or empty when the page states none for the term (check 5). */
  ratePercent: string;
  rateQuote: string;
  /** 0 with an empty quote when the page states no penalty (then it comes from the PDF). */
  penaltyDays: number;
  penaltyQuote: string;
  /** Empty with an empty quote when the page states no minimum. */
  minDollars: string;
  minQuote: string;
}

interface PagePatterns {
  asOf: string;
  minDollars: string;
  compounding: { pattern: string; value: 'daily' | 'monthly' } | null;
  penalties: { maxTermMonths: number | null; pattern: string }[];
}

interface ModelAnswer {
  supported: boolean;
  reason: string;
  pdfUrl: string;
  config: Omit<
    HtmlTableConfig,
    'kind' | 'institutionId' | 'bankName' | 'url' | 'timeZone' | 'page' | 'pdf'
  > & {
    page: PagePatterns;
  };
  products: ProposedProduct[];
}

/** The PDF the onboarding read, for its snapshot in `raw` (ADR-028). */
export interface FetchedPdf {
  url: string;
  bytes: Uint8Array;
  text: string;
}

export type PdfFetch = (url: string) => Promise<FetchedPdf | { failure: string }>;

export interface Proposal {
  model: string;
  promptVersion: string;
  config: HtmlTableConfig | null;
  products: ProposedProduct[];
  /** Empty when every check passes. Otherwise the review reasons. */
  failures: string[];
  usage: { inputTokens: number; outputTokens: number };
  pdf: FetchedPdf | null;
}

export interface Bank {
  institutionId: string;
  bankName: string;
  url: string;
  timeZone: string;
}

const PRODUCT = obj({
  termMonths: int,
  apyPercent: str,
  apyQuote: str,
  ratePercent: str,
  rateQuote: str,
  penaltyDays: int,
  penaltyQuote: str,
  minDollars: str,
  minQuote: str,
});

const SCHEMA = obj({
  supported: { type: 'boolean' },
  reason: str,
  pdfUrl: str,
  config: obj({
    category: { type: 'string', enum: ['cd', 'savings'] },
    name: str,
    caption: str,
    columns: obj({ term: int, apy: int }),
    apy: str,
    page: obj({
      asOf: str,
      minDollars: str,
      compounding: {
        anyOf: [
          obj({ pattern: str, value: { type: 'string', enum: ['daily', 'monthly'] } }),
          { type: 'null' },
        ],
      },
      penalties: {
        type: 'array',
        items: obj({ maxTermMonths: { anyOf: [int, { type: 'null' }] }, pattern: str }),
      },
    }),
  }),
  products: { type: 'array', items: PRODUCT },
});

const SYSTEM = `You onboard a US bank's public CD rate page for a rate comparison site.
You receive the page as cleaned HTML, links kept. Propose a configuration that a deterministic reader will run every night, and list the CD products you read yourself.

The reader works like this:
- It takes every <table> whose <caption> text contains config.caption, and every <tr> in it.
- In each row, cell config.columns.term (0-based, th and td alike) holds the term ("12 months"), and cell config.columns.apy holds the APY; config.apy is a JavaScript regular expression source whose group 1 is the APY percent ("4.60").
- Page facts are regular expressions run, case-insensitive, on the page text with whitespace collapsed to single spaces: page.asOf (groups 1-3: month, day, year of the rate date), page.minDollars (group 1: whole dollars, commas allowed), page.compounding.pattern (must match; value is daily or monthly), page.penalties (each pattern's group 1 is the day count; the first band whose maxTermMonths is null or >= the term applies).
- config.name is the product name; {term} is replaced by the term in months.

Rules:
- Every value must come from the page. Each quote must be copied exactly, character for character, from the page text with whitespace collapsed. Never estimate, round or infer a number.
- ratePercent is the interest rate (not the APY) the page states for that term, as written ("4.50"), with its quote in rateQuote. If the page states no interest rate for the term, both are empty strings.
- If the page states no minimum deposit, page.minDollars and every product's minDollars and minQuote are empty strings. If it states no compounding sentence, page.compounding is null. If it states no day-count penalty, page.penalties is empty and every product's penaltyDays is 0 with an empty penaltyQuote.
- pdfUrl is the href of the page's link to the bank's Truth in Savings or account disclosure PDF for CDs, as written on the page, or an empty string if there is none. Never build or guess a URL.
- If the page has no rate table with a caption or no stated rate date, set supported to false and say which in reason. Still fill the other fields with empty strings, zeros, nulls and empty arrays.
- List products in table order.`;

/** ADR-026 check 4 asks for a different prompt: products only, no reader to configure. */
const RECHECK_SYSTEM = `You read a US bank's public CD rate page for a rate comparison site.
List every CD product the page states, in the order the page lists them: term in months, APY percent as written ("4.60"), the interest rate (not the APY) as written ("4.50") or an empty string with an empty quote when the page states none for the term, early withdrawal penalty in days of interest for that term (0 with an empty quote when the page states none), minimum opening deposit in whole dollars as written ("2,500", or an empty string with an empty quote when the page states none). Each quote is copied exactly, character for character, from the page text with whitespace collapsed. Never estimate, round or infer a number.
If the page states no CD rates with a rate date, set supported to false, say why in reason, and return no products.`;

const RECHECK_SCHEMA = obj({
  supported: { type: 'boolean' },
  reason: str,
  products: { type: 'array', items: PRODUCT },
});

/** Scripts, styles and attributes other than links removed: what a reader of the page sees. */
export function cleanHtml(html: string): string {
  const page = cheerio.load(html);
  page('script, style, noscript, svg, template, iframe, link, meta').remove();
  page('*').each((_, element) => {
    if (!('attribs' in element)) return;
    const href = element.name === 'a' ? element.attribs['href'] : undefined;
    element.attribs = href === undefined ? {} : { href };
  });
  return (page('body').html() ?? '').replace(/\s+/g, ' ');
}

/** term|rate|penalty days|cents, from the model's strings through the contract parsers. */
function modelKey(p: ProposedProduct): string {
  const dollars = p.minDollars.replaceAll(',', '');
  if (!/^\d+$/.test(dollars)) return `invalid:${p.minDollars}`;
  try {
    const cents = BigInt(`${dollars}00`).toString();
    return `${String(p.termMonths)}|${rateFromPercent(p.apyPercent)}|${String(p.penaltyDays)}|${cents}`;
  } catch {
    return `invalid:${p.apyPercent}`;
  }
}

/** ADR-026 check 2: each value is written in its own quote; a fact left to the PDF has none. */
function valueInQuote(p: ProposedProduct): boolean {
  const days = new RegExp(`(?<!\\d)${String(p.penaltyDays)}(?!\\d)`);
  return (
    p.apyQuote.includes(p.apyPercent) &&
    (p.penaltyQuote === '' || days.test(p.penaltyQuote)) &&
    (p.minQuote === '' || p.minQuote.includes(p.minDollars)) &&
    (p.ratePercent === '' || p.rateQuote.includes(p.ratePercent))
  );
}

function quotesOf(p: ProposedProduct): string[] {
  const optional = [p.penaltyQuote, p.minQuote, p.ratePercent === '' ? '' : p.rateQuote];
  return [p.apyQuote, ...optional.filter((quote) => quote !== '')];
}

/** Page products with the facts the PDF supplied, for check 3 against the whole config. */
function withPdfFacts(
  products: readonly ProposedProduct[],
  pdf: PdfAnswer | null,
): ProposedProduct[] {
  if (pdf === null) return [...products];
  return products.map((p) => {
    const band = pdf.penalties.find(
      (b) => b.maxTermMonths === null || p.termMonths <= b.maxTermMonths,
    );
    return {
      ...p,
      ...(p.penaltyQuote === '' && band !== undefined ? { penaltyDays: band.days } : {}),
      ...(p.minQuote === '' && pdf.minDollars !== null ? { minDollars: pdf.minDollars.value } : {}),
    };
  });
}

/** ADR-026 checks 1 and 2: every quote is on the page, every value in its own quote. */
function quoteFailures(products: readonly ProposedProduct[], text: string): string[] {
  const term = (p: ProposedProduct): string => String(p.termMonths);
  return [
    ...products
      .filter((p) => quotesOf(p).some((quote) => quote === '' || !text.includes(quote)))
      .map((p) => `quote_not_in_snapshot:${term(p)}`),
    ...products.filter((p) => !valueInQuote(p)).map((p) => `value_not_in_quote:${term(p)}`),
  ];
}

/** Checks 1–3 of ADR-026 and check 6 of ADR-028. Reasons are `<check>:<detail>`. */
function checkProposal(
  config: HtmlTableConfig,
  products: readonly ProposedProduct[],
  html: string,
  pdf: { text: string; answer: PdfAnswer } | null,
): string[] {
  const failures = quoteFailures(products, flatText(cheerio.load(html)('body').text()));
  let read: string[];
  try {
    read = readTableConfig(config, html, pdf?.text ?? null).products.map((row) => {
      const penalty = row.earlyWithdrawal.value;
      const days = penalty.kind === 'days_of_interest' ? penalty.days : 0;
      return `${String(row.termMonths)}|${row.tiers[0]?.apy ?? ''}|${String(days)}|${String(row.minOpening)}`;
    });
  } catch {
    return [...failures, 'config_invalid'];
  }
  const expected = withPdfFacts(products, pdf?.answer ?? null).map(modelKey);
  failures.push(...pdfMismatches(config, html, pdf?.text ?? null));
  if (read.length === 0) failures.push('config_reads_nothing');
  else if (read.join(';') !== expected.join(';')) failures.push('config_differs_from_model');
  return failures;
}

/** ADR-026 check 4: a second, separate extraction must list the same products. */
function sameProducts(
  a: ModelAnswer,
  b: { supported: boolean; products: ProposedProduct[] },
): boolean {
  const key = (p: ProposedProduct): string => `${modelKey(p)}|${p.ratePercent}`;
  return (
    a.supported === b.supported && a.products.map(key).join(';') === b.products.map(key).join(';')
  );
}

/** Facts of the page answer, the ones it states; the rest may come from the PDF. */
function pageOf(page: PagePatterns): HtmlTableConfig['page'] {
  return {
    asOf: page.asOf,
    ...(page.minDollars === '' ? {} : { minDollars: page.minDollars }),
    ...(page.compounding === null ? {} : { compounding: page.compounding }),
    ...(page.penalties.length === 0 ? {} : { penalties: page.penalties }),
  };
}

export async function proposeAdapter(input: {
  create: Create;
  bank: Bank;
  html: string;
  /** Reads the linked PDF through the scrape session; absent, a PDF link is not followed. */
  fetchPdf?: PdfFetch;
}): Promise<Proposal> {
  const content = `Bank: ${input.bank.bankName}\nURL: ${input.bank.url}\n\n${cleanHtml(input.html)}`;
  const messages = await Promise.all([
    askModel(input.create, { system: SYSTEM, schema: SCHEMA, content }),
    askModel(input.create, { system: RECHECK_SYSTEM, schema: RECHECK_SCHEMA, content }),
  ]);
  const answer = answerOf(messages[0]) as ModelAnswer;
  const recheck = answerOf(messages[1]) as { supported: boolean; products: ProposedProduct[] };
  const twin = sameProducts(answer, recheck) ? [] : ['second_extraction_differs'];
  const base = {
    model: messages[0].model,
    promptVersion: PROMPT_VERSION,
    products: answer.products,
  };
  if (!answer.supported) {
    const failures = [`unsupported:${answer.reason.slice(0, 200)}`];
    return { ...base, config: null, failures, usage: usageOf(messages), pdf: null };
  }
  const { page, ...body } = answer.config;
  const pageConfig: HtmlTableConfig = {
    kind: 'html_table',
    ...input.bank,
    ...body,
    page: pageOf(page),
  };
  const pdf = await readPdf(input, answer.pdfUrl);
  if (pdf.messages !== undefined) messages.push(...pdf.messages);
  const config: HtmlTableConfig =
    pdf.found === null ? pageConfig : { ...pageConfig, pdf: pdf.found.block };
  return {
    ...base,
    config,
    usage: usageOf(messages),
    pdf: pdf.found?.fetched ?? null,
    failures: [
      ...pdf.failures,
      ...checkProposal(config, answer.products, input.html, pdf.found),
      ...twin,
      ...apyRateFailures(
        answer.products,
        (config.page.compounding ?? config.pdf?.compounding)?.value ?? null,
      ),
    ],
  };
}

async function readPdf(
  input: { create: Create; bank: Bank; fetchPdf?: PdfFetch },
  href: string,
): Promise<{
  found: {
    block: NonNullable<HtmlTableConfig['pdf']>;
    answer: PdfAnswer;
    text: string;
    fetched: FetchedPdf;
  } | null;
  failures: string[];
  messages?: Awaited<ReturnType<typeof proposePdf>>['messages'];
}> {
  if (href === '' || input.fetchPdf === undefined) return { found: null, failures: [] };
  let url: string;
  try {
    url = new URL(href, input.bank.url).href;
  } catch {
    return { found: null, failures: ['pdf_url_invalid'] };
  }
  const fetched = await input.fetchPdf(url);
  if ('failure' in fetched) return { found: null, failures: [fetched.failure] };
  const proposed = await proposePdf({
    create: input.create,
    bankName: input.bank.bankName,
    url: fetched.url,
    text: fetched.text,
  });
  return {
    found: { block: proposed.block, answer: proposed.answer, text: fetched.text, fetched },
    failures: proposed.failures,
    messages: proposed.messages,
  };
}
