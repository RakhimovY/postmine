import { readFileSync, writeFileSync } from 'node:fs';

// Only the signed *public* anon role belongs in client chunks. Setup verifies
// it before Compose starts. Keep the image reusable across installations.
for (const path of readFileSync('anon-files', 'utf8').trim().split('\n')) {
  const source = readFileSync(path, 'utf8');
  writeFileSync(path, source.replaceAll('POSTMINE_LOCAL_ANON_PLACEHOLDER', process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY));
}
