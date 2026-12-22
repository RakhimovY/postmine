import { readFileSync, writeFileSync } from 'node:fs';

// Setup verifies these public browser inputs. Keep the image reusable across installations.
for (const path of readFileSync('public-files', 'utf8').trim().split('\n')) {
  const source = readFileSync(path, 'utf8');
  writeFileSync(path, source
    .replaceAll('POSTMINE_LOCAL_ANON_PLACEHOLDER', process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY)
    .replaceAll('POSTMINE_LOCAL_KLIPY_PLACEHOLDER', process.env.NEXT_PUBLIC_KLIPY_API_KEY ?? ''));
}
