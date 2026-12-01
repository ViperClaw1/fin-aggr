import type { Sql } from '../decisions';

/**
 * The seeded mock version is not a baseline.
 * The count gate and a move check start from the first real publish.
 */
export async function previousUnlessMock<T>(
  sql: Sql,
  domain: string,
  load: (sql: Sql) => Promise<readonly T[]>,
): Promise<T[]> {
  const result = await sql.query(
    `select is_mock from dataset_versions where domain = $1 and is_current`,
    [domain],
  );
  if (result.rows[0]?.['is_mock'] === true) return [];
  return [...(await load(sql))];
}

/**
 * Serialises publishes of one domain until the caller's transaction ends.
 * Call it before reading the current version: a publish copies rows it does not own
 * (other banks, the other regulator's prefix), so it must see the last committed publish.
 * Without it two parallel publishes both flip `is_current` and one fails on
 * `dataset_versions_one_current`, or the later one drops the earlier one's rows.
 */
export async function lockDomain(sql: Sql, domain: string): Promise<void> {
  await sql.query(`select pg_advisory_xact_lock(hashtext('publish:' || $1))`, [domain]);
}
