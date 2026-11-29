import * as cheerio from 'cheerio';
import type { LdJsonConfig } from './config-types';
import { field, flat, re } from './pattern';

/** Text of every `application/ld+json` block, whitespace collapsed, one block per entry. */
export function ldJsonTexts(html: string): string[] {
  const page = cheerio.load(html);
  return page('script[type="application/ld+json"]')
    .toArray()
    .map((script) => flat(page(script).text()));
}

const spread = (items: readonly unknown[]): unknown[] =>
  items.flatMap((item): unknown[] => (Array.isArray(item) ? (item as unknown[]) : [item]));

/** Values at a dot path; arrays on the way are flattened. `""` is the value itself. */
function at(value: unknown, path: string): unknown[] {
  let found: unknown[] = [value];
  for (const key of path === '' ? [] : path.split('.')) {
    found = spread(found).map((item) => field(item, key));
  }
  return spread(found).filter((item) => item !== undefined && item !== null);
}

function scalar(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? flat(String(value)) : '';
}

/** Term text and APY text of each offer the config's paths reach. A broken block is skipped. */
export function ldRows(
  ld: LdJsonConfig['ld'],
  html: string,
): { termText: string; apyText: string }[] {
  const termOf = (value: string): string =>
    ld.termPattern === undefined ? value : (re(ld.termPattern).exec(value)?.[1] ?? '');
  const kept = (offer: unknown): boolean =>
    ld.filter === undefined || re(ld.filter.pattern).test(scalar(at(offer, ld.filter.path)[0]));
  return ldJsonTexts(html).flatMap((text) => {
    let block: unknown;
    try {
      block = JSON.parse(text) as unknown;
    } catch {
      return [];
    }
    return at(block, ld.items)
      .filter(kept)
      .map((offer) => ({
        termText: termOf(scalar(at(offer, ld.term)[0])),
        apyText: scalar(at(offer, ld.apy)[0]),
      }));
  });
}
