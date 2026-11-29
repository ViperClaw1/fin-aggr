/** Text helpers shared by the config readers (`html_table`, `ld_json`). */

export function flat(value: string): string {
  return value.replaceAll(' ', ' ').replace(/\s+/g, ' ').trim();
}

/** Every config pattern runs case-insensitive. */
export const re = (source: string): RegExp => new RegExp(source, 'i');

type Loose = Record<string, unknown>;

export const field = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? (value as Loose)[key] : undefined;
