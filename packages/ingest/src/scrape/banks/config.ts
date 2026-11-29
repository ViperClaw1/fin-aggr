import * as cheerio from 'cheerio';
import type { Rule } from '@fa/contracts';
import { classifyTableRow } from '../../banks/table-rules';
import type { HtmlOffer } from './offer';
import { htmlOfferToProduct, UNSTATED_ELIGIBILITY, type BankExtract } from './normalize';

/**
 * Plan step 8.5 (ADR-026): an adapter is data. One executor reads every `html_table` config.
 * Patterns are regular-expression sources run on the page text (whitespace flattened). Every
 * pattern names the number it captures, so a value always comes from a quote on the page.
 * Other kinds (`ld_json`, `json_path`, `pdf_table`) are added with the first bank that needs one.
 */
export interface HtmlTableConfig {
  kind: 'html_table';
  institutionId: string;
  /** Bank name for the `sources` row. */
  bankName: string;
  url: string;
  timeZone: string;
  category: 'cd' | 'savings';
  /** Product name; `{term}` is the term in months. */
  name: string;
  /** Only tables whose caption contains this text. */
  caption: string;
  /** Cell indexes in a row (`th` and `td` alike). */
  columns: { term: number; apy: number };
  /** Group 1 is the APY percent, e.g. `^(\d+(?:\.\d+)?)% APY\b`. */
  apy: string;
  page: FactPatterns & {
    /** Groups 1–3 are month, day, year. */
    asOf: string;
    /** When the pattern matches, the eligibility rule carries this label. */
    eligibility?: { pattern: string; label: string };
  };
  /**
   * ADR-028: the Truth in Savings PDF. Its patterns run on the PDF text. Each of minDollars,
   * compounding and penalties must come from the page or the PDF; from both, they must agree.
   */
  pdf?: FactPatterns & { url: string };
}

interface FactPatterns {
  /** Group 1 is whole dollars, commas allowed. */
  minDollars?: string;
  compounding?: { pattern: string; value: 'daily' | 'monthly' };
  /** Group 1 is the day count. The first band whose `maxTermMonths` covers the term wins. */
  penalties?: { maxTermMonths: number | null; pattern: string }[];
}

const isText = (value: unknown): value is string => typeof value === 'string';
const isIndex = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < 50;

function compiles(source: unknown): boolean {
  if (!isText(source) || source === '' || source.length > 2000) return false;
  try {
    new RegExp(source, 'i');
    return true;
  } catch {
    return false;
  }
}

type Loose = Record<string, unknown>;
const field = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? (value as Loose)[key] : undefined;
const oneOf = (value: unknown, options: readonly string[]): boolean =>
  isText(value) && options.includes(value);
const isMonths = (value: unknown): boolean =>
  value === null ||
  (typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 600);

const FACTS = ['minDollars', 'compounding', 'penalties'] as const;

/** Fact patterns of one source: each present one well formed. */
function patternsValid(source: unknown): boolean {
  const min = field(source, 'minDollars');
  const compounding = field(source, 'compounding');
  const bands = field(source, 'penalties');
  return (
    (min === undefined || compiles(min)) &&
    (compounding === undefined ||
      (compiles(field(compounding, 'pattern')) &&
        oneOf(field(compounding, 'value'), ['daily', 'monthly']))) &&
    (bands === undefined ||
      (Array.isArray(bands) &&
        bands.length > 0 &&
        bands.every(
          (band) => compiles(field(band, 'pattern')) && isMonths(field(band, 'maxTermMonths')),
        )))
  );
}

/** Each check is one field, so a failing config names nothing and runs nothing. */
const CONFIG_CHECKS: readonly ((c: unknown) => boolean)[] = [
  (c) => field(c, 'kind') === 'html_table',
  (c) =>
    isText(field(c, 'institutionId')) &&
    /^(fdic|ncua):\d+$/.test(String(field(c, 'institutionId'))),
  (c) => isText(field(c, 'bankName')) && isText(field(c, 'timeZone')) && isText(field(c, 'name')),
  (c) => isText(field(c, 'url')) && String(field(c, 'url')).startsWith('https://'),
  (c) => oneOf(field(c, 'category'), ['cd', 'savings']),
  (c) => isText(field(c, 'caption')) && field(c, 'caption') !== '',
  (c) => isIndex(field(field(c, 'columns'), 'term')) && isIndex(field(field(c, 'columns'), 'apy')),
  (c) => compiles(field(c, 'apy')),
  (c) => compiles(field(field(c, 'page'), 'asOf')),
  (c) => patternsValid(field(c, 'page')),
  (c) => {
    const pdf = field(c, 'pdf');
    return (
      pdf === undefined ||
      (isText(field(pdf, 'url')) &&
        String(field(pdf, 'url')).startsWith('https://') &&
        patternsValid(pdf))
    );
  },
  (c) =>
    FACTS.every(
      (fact) =>
        field(field(c, 'page'), fact) !== undefined || field(field(c, 'pdf'), fact) !== undefined,
    ),
  (c) => {
    const rule = field(field(c, 'page'), 'eligibility');
    return rule === undefined || (compiles(field(rule, 'pattern')) && isText(field(rule, 'label')));
  },
];

/**
 * A config read from `adapter_configs` was written by a model: check its shape before it runs.
 * Throws `adapter_config_invalid`; the bank is then skipped, not read with a guess.
 */
export function asHtmlTableConfig(value: unknown): HtmlTableConfig {
  if (!CONFIG_CHECKS.every((check) => check(value))) throw new Error('adapter_config_invalid');
  return value as HtmlTableConfig;
}

function flat(value: string): string {
  return value.replaceAll(' ', ' ').replace(/\s+/g, ' ').trim();
}

const re = (source: string): RegExp => new RegExp(source, 'i');

function digits(raw: string): number {
  let value = 0;
  for (const ch of raw) value = value * 10 + (ch.charCodeAt(0) - 48);
  return value;
}

interface Band {
  maxTermMonths: number | null;
  days: number;
  quote: string;
}

interface SourceFacts {
  minDollars?: string;
  compounding?: 'daily' | 'monthly';
  penalties?: Band[];
}

interface PageFacts {
  asOf: string;
  minDollars: string;
  compounding: 'daily' | 'monthly';
  penalties: Band[];
}

/** `undefined`: no pattern. `null`: the pattern did not match. */
function readMin(pattern: string | undefined, text: string): string | null | undefined {
  if (pattern === undefined) return undefined;
  const min = re(pattern).exec(text);
  return min === null ? null : (min[1] ?? '').replaceAll(',', '');
}

function readBands(patterns: FactPatterns['penalties'], text: string): Band[] | null | undefined {
  if (patterns === undefined) return undefined;
  const bands: Band[] = [];
  for (const band of patterns) {
    const match = re(band.pattern).exec(text);
    const days = match?.[1];
    if (match === null || days === undefined) return null;
    bands.push({ maxTermMonths: band.maxTermMonths, days: digits(days), quote: match[0] });
  }
  return bands;
}

/** Every pattern of one source or none: a missing sentence is not a guessed value. */
function readSource(patterns: FactPatterns | undefined, text: string | null): SourceFacts | null {
  if (patterns === undefined) return {};
  if (text === null) return null;
  const minDollars = readMin(patterns.minDollars, text);
  const penalties = readBands(patterns.penalties, text);
  const compounding = patterns.compounding;
  if (minDollars === null || penalties === null) return null;
  if (compounding !== undefined && !re(compounding.pattern).test(text)) return null;
  return {
    ...(minDollars === undefined ? {} : { minDollars }),
    ...(penalties === undefined ? {} : { penalties }),
    ...(compounding === undefined ? {} : { compounding: compounding.value }),
  };
}

const KEYS: Record<(typeof FACTS)[number], (facts: SourceFacts) => string | undefined> = {
  minDollars: (f) => f.minDollars,
  compounding: (f) => f.compounding,
  penalties: (f) =>
    f.penalties?.map((b) => `${String(b.maxTermMonths)}:${String(b.days)}`).join(','),
};

interface Facts {
  facts: PageFacts | null;
  /** ADR-028 check 6: facts the page and the PDF both state with different values. */
  mismatches: string[];
}

function readFacts(config: HtmlTableConfig, text: string, pdf: string | null): Facts {
  const date = re(config.page.asOf).exec(text);
  const page = readSource(config.page, text);
  const doc = readSource(config.pdf, pdf);
  if (date === null || page === null || doc === null) return { facts: null, mismatches: [] };
  const mismatches = FACTS.filter((fact) => {
    const [a, b] = [KEYS[fact](page), KEYS[fact](doc)];
    return a !== undefined && b !== undefined && a !== b;
  }).map((fact) => `pdf_differs_from_page:${fact}`);
  const merged = { ...doc, ...page };
  const { minDollars, compounding, penalties } = merged;
  if (mismatches.length > 0 || minDollars === undefined) return { facts: null, mismatches };
  if (compounding === undefined || penalties === undefined) return { facts: null, mismatches };
  const [month, day, year] = [date[1] ?? '', date[2] ?? '', date[3] ?? ''];
  const asOf = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
  return { facts: { asOf, minDollars, compounding, penalties }, mismatches };
}

/** ADR-028 check 6 for a review row: empty when the page and the PDF agree. */
export function pdfMismatches(config: HtmlTableConfig, html: string, pdf: string | null): string[] {
  return readFacts(config, flat(cheerio.load(html)('body').text()), pdf).mismatches;
}

export function extractTableOffers(
  config: HtmlTableConfig,
  html: string,
  pdf: string | null = null,
): HtmlOffer[] {
  const page = cheerio.load(html);
  const { facts } = readFacts(config, flat(page('body').text()), pdf);
  if (facts === null) return [];
  const apy = re(config.apy);
  const offers: HtmlOffer[] = [];
  page('table')
    .filter((_, table) => flat(page(table).find('caption').text()).includes(config.caption))
    .find('tr')
    .each((_, row) => {
      const cells = page(row).find('th, td');
      const rate = apy.exec(flat(page(cells[config.columns.apy]).text()));
      const term = classifyTableRow({
        termText: flat(page(cells[config.columns.term]).text()),
        conditionText: '',
        asOfText: facts.asOf,
        opensOnlineNationwide: true,
      }).termMonths;
      if (rate === null || term === null) return;
      const band = facts.penalties.find((p) => p.maxTermMonths === null || term <= p.maxTermMonths);
      if (band === undefined) return;
      offers.push({
        name: config.name.replace('{term}', String(term)),
        category: config.category,
        termMonths: term,
        apyPercent: rate[1] ?? '',
        asOf: facts.asOf,
        minDollars: facts.minDollars,
        compounding: facts.compounding,
        penaltyDays: band.days,
        quote: band.quote,
      });
    });
  return offers;
}

function eligibilityOf(config: HtmlTableConfig, text: string): Rule {
  const rule = config.page.eligibility;
  if (rule === undefined || !re(rule.pattern).test(text)) return UNSTATED_ELIGIBILITY;
  return { op: 'and', args: [], label: rule.label };
}

/** `pdf` is the Truth in Savings text (ADR-028); null when the config has no PDF. */
export function readTableConfig(
  config: HtmlTableConfig,
  html: string,
  pdf: string | null = null,
): BankExtract {
  const text = flat(cheerio.load(html)('body').text());
  const mismatches = readFacts(config, text, pdf).mismatches;
  return {
    ...(mismatches.length === 0 ? {} : { blocked: mismatches.join(' ') }),
    products: extractTableOffers(config, html, pdf).map((offer) =>
      htmlOfferToProduct({
        offer,
        institutionId: config.institutionId,
        url: config.url,
        eligibility: eligibilityOf(config, text),
      }),
    ),
    extra: [],
  };
}
