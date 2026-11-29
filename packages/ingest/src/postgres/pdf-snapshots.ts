import { databaseUrl, withClient } from '../db';
import type { Sql } from '../decisions';
import { sha256Hex } from '../pipeline';
import type { StoredPdf } from '../scrape/banks/pdf-night';
import type { Validators } from '../scrape/session';
import { insertSnapshot } from './institutions';
import { uploadRaw } from './raw';

/** ADR-028: a Truth in Savings PDF in `raw` as `.pdf`, with its HTTP validators. */
export async function savePdfSnapshot(
  env: NodeJS.ProcessEnv,
  input: { sourceId: string; bytes: Uint8Array; validators: Validators },
): Promise<{ snapshotId: number }> {
  const sha256 = sha256Hex(input.bytes);
  const bucketPath = `${input.sourceId}/${sha256}.pdf`;
  await uploadRaw(env, bucketPath, input.bytes);
  const snapshotId = await withClient(databaseUrl(env), (sql) =>
    insertSnapshot(sql, {
      sourceId: input.sourceId,
      sha256,
      bucketPath,
      bytes: input.bytes.byteLength,
      etag: input.validators.etag,
      modified: input.validators.modified,
    }),
  );
  return { snapshotId };
}

const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/**
 * ADR-028: the bank's newest Truth in Savings PDF snapshot, at or before `atOrBefore` when given:
 * a nightly `.pdf` row or the one an onboarding proposal kept (`adapter_configs.pdf_snapshot_id`).
 */
export async function latestPdfSnapshot(
  sql: Sql,
  sourceId: string,
  atOrBefore: number | null = null,
): Promise<StoredPdf | null> {
  const found = await sql.query(
    `select r.sha256, r.bucket_path, r.etag, r.last_modified from raw_snapshots r
     where r.source_id = $1 and ($2::bigint is null or r.id <= $2)
       and (r.bucket_path like '%.pdf'
            or exists (select 1 from adapter_configs a where a.pdf_snapshot_id = r.id))
     order by r.id desc limit 1`,
    [sourceId, atOrBefore],
  );
  const row = found.rows[0];
  if (row === undefined) return null;
  return {
    sha256: String(row['sha256']),
    bucketPath: String(row['bucket_path']),
    etag: text(row['etag']),
    modified: text(row['last_modified']),
  };
}
