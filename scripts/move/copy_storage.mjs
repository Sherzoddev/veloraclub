// Copies every file of every Storage bucket from the old project to the new
// one (same bucket names, same paths, same public flag). Run by the
// "Move database to Frankfurt" workflow; keys come from the environment.
import { createClient } from '@supabase/supabase-js';

const need = (k) => {
  const v = process.env[k];
  if (!v) throw new Error(`missing ${k}`);
  return v;
};
const oldDb = createClient(need('OLD_URL'), need('OLD_SERVICE_KEY'), { auth: { persistSession: false } });
const newDb = createClient(need('NEW_URL'), need('NEW_SERVICE_KEY'), { auth: { persistSession: false } });

async function listAll(bucket, path = '') {
  const out = [];
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await oldDb.storage.from(bucket).list(path, { limit: 1000, offset });
    if (error) throw new Error(`list ${bucket}/${path}: ${error.message}`);
    for (const item of data) {
      if (!item.metadata) out.push(...(await listAll(bucket, `${path}${item.name}/`)));
      else out.push({ path: `${path}${item.name}`, metadata: item.metadata });
    }
    if (data.length < 1000) return out;
  }
}

const { data: buckets, error } = await oldDb.storage.listBuckets();
if (error) throw new Error(`buckets: ${error.message}`);
let ok = 0;
let failed = 0;
for (const b of buckets) {
  const { data: exists } = await newDb.storage.getBucket(b.name);
  if (!exists) {
    const { error: e } = await newDb.storage.createBucket(b.name, {
      public: b.public,
      fileSizeLimit: b.file_size_limit ?? undefined,
      allowedMimeTypes: b.allowed_mime_types ?? undefined,
    });
    if (e) throw new Error(`create bucket ${b.name}: ${e.message}`);
  }
  const files = await listAll(b.name);
  console.log(`bucket ${b.name}: ${files.length} files`);
  for (const f of files) {
    const { data: blob, error: de } = await oldDb.storage.from(b.name).download(f.path);
    if (de) { failed++; console.error(`download ${b.name}/${f.path}: ${de.message}`); continue; }
    const { error: ue } = await newDb.storage.from(b.name).upload(f.path, blob, {
      upsert: true,
      contentType: f.metadata?.mimetype,
      cacheControl: f.metadata?.cacheControl,
    });
    if (ue) { failed++; console.error(`upload ${b.name}/${f.path}: ${ue.message}`); continue; }
    ok++;
  }
}
console.log(`files copied: ${ok}, failed: ${failed}`);
if (failed) process.exit(1);
