import { createClient } from '@supabase/supabase-js';
import { SIGNED_URL_SECONDS } from '../policy';
import { RAW_BUCKET } from '../scrape/rules';

/** The private `raw` bucket: snapshots by path. */
function storageClient(env: NodeJS.ProcessEnv) {
  const url = env['SUPABASE_URL']?.trim() ?? '';
  const key = env['SUPABASE_SECRET_KEY']?.trim() ?? '';
  if (url === '' || key === '') throw new Error('SUPABASE_URL or SUPABASE_SECRET_KEY is missing');
  return createClient(url, key, { auth: { persistSession: false } });
}

export async function uploadRaw(
  env: NodeJS.ProcessEnv,
  path: string,
  bytes: Uint8Array,
): Promise<void> {
  const uploaded = await storageClient(env)
    .storage.from(RAW_BUCKET)
    .upload(path, Buffer.from(bytes), {
      contentType: path.endsWith('.pdf') ? 'application/pdf' : 'application/json',
      upsert: true,
    });
  if (uploaded.error !== null) {
    throw new Error(`raw snapshot upload failed: ${uploaded.error.message}`);
  }
}

export async function downloadRawSnapshot(
  env: NodeJS.ProcessEnv,
  bucketPath: string,
): Promise<Uint8Array> {
  const downloaded = await storageClient(env).storage.from(RAW_BUCKET).download(bucketPath);
  if (downloaded.error !== null) throw new Error('raw snapshot download failed');
  return new Uint8Array(await downloaded.data.arrayBuffer());
}

export async function signedRawUrl(env: NodeJS.ProcessEnv, path: string): Promise<string> {
  const signed = await storageClient(env)
    .storage.from(RAW_BUCKET)
    .createSignedUrl(path, SIGNED_URL_SECONDS);
  if (signed.error !== null) throw new Error('signed url failed');
  return signed.data.signedUrl;
}
