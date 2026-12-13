

import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { setRequestLocale } from 'next-intl/server';

import { Link, redirect } from '@/i18n/navigation';
import { EmptyState } from '@/components/ui/empty-state';
import { POST_LIBRARY_NICHES } from '@/lib/post-library/niches';
import { truncate } from '@/lib/log';
import { createAdminSupabase, createServerSupabase } from '@/lib/services/supabase';
import { isSpendAdmin } from '@/lib/spend/admin-access';

import { ReviewButtons } from './review-buttons';
import styles from './page.module.css';

type Props = {
  params: Promise<{ locale: string }>;
  searchParams: Promise<{ status?: string; niche?: string }>;
};

const STATUSES = ['pending', 'approved', 'rejected'] as const;
type Status = (typeof STATUSES)[number];

interface SampleRow {
  id: string;
  niche: string;
  direction: string;
  format: string;
  source: string;
  status: Status;
  author_handle: string;
  x_post_id: string;
  text: string;
}

export const dynamic = 'force-dynamic';
export const metadata: Metadata = {
  title: 'Post library',
  robots: { index: false, follow: false },
};

export default async function LibraryAdminPage({ params, searchParams }: Props) {
  const { locale } = await params;
  setRequestLocale(locale);
  const query = await searchParams;
  const status: Status = (STATUSES as readonly string[]).includes(query.status ?? '') ? (query.status as Status) : 'pending';
  const niche = (POST_LIBRARY_NICHES as readonly string[]).includes(query.niche ?? '') ? query.niche! : null;

  const supabase = await createServerSupabase();
  const { data, error } = await supabase.auth.getUser();
  const user = data.user;
  if (error || !user || user.is_anonymous) {
    const expired = error ? '&expired=1' : '';
    redirect({ href: `/login?next=${encodeURIComponent(`/${locale}/admin/library`)}${expired}`, locale });
    return null;
  }
  if (!isSpendAdmin(user.id, process.env.SPEND_ADMIN_USER_IDS)) notFound();

  const admin = createAdminSupabase();
  let listQuery = admin
    .from('post_library_samples')
    .select('id, niche, direction, format, source, status, x_post_id, author_handle, text')
    .eq('status', status)
    .order('collected_at', { ascending: false })
    .limit(200);
  if (niche) listQuery = listQuery.eq('niche', niche);
  const [counts, list] = await Promise.all([
    admin.from('post_library_samples').select('niche, status').limit(5000),
    listQuery,
  ]);
  if (counts.error || list.error) throw new Error('post_library_read_failed');

  const perNiche = new Map<string, Record<Status, number>>(
    POST_LIBRARY_NICHES.map((slug) => [slug, { pending: 0, approved: 0, rejected: 0 }]),
  );
  for (const row of (counts.data ?? []) as Array<{ niche: string; status: Status }>) {
    const tally = perNiche.get(row.niche);
    if (tally) tally[row.status]++;
  }
  const samples = (list.data ?? []) as SampleRow[];

  return (
    <main>
      <section className={styles.section}>
        <h1 className={styles.heading}>Post library</h1>
        <nav aria-label="Status" className={styles.filters}>
          {STATUSES.map((value) => (
            <Link key={value} href={`/admin/library?status=${value}${niche ? `&niche=${niche}` : ''}`} aria-current={value === status ? 'page' : undefined}>
              {value}
            </Link>
          ))}
        </nav>
        <div className={styles.scroll}>
          <table className={styles.table}>
            <caption>Samples per niche</caption>
            <thead>
              <tr>
                <th scope="col">Niche</th>
                <th scope="col" className={styles.num}>Pending</th>
                <th scope="col" className={styles.num}>Approved</th>
                <th scope="col" className={styles.num}>Rejected</th>
              </tr>
            </thead>
            <tbody>
              {POST_LIBRARY_NICHES.map((slug) => {
                const tally = perNiche.get(slug)!;
                return (
                  <tr key={slug}>
                    <th scope="row">
                      <Link href={`/admin/library?status=${status}&niche=${slug}`}>{slug}</Link>
                    </th>
                    <td className={styles.num}>{tally.pending}</td>
                    <td className={styles.num}>{tally.approved}</td>
                    <td className={styles.num}>{tally.rejected}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
      <section className={styles.section}>
        <h2 className={styles.subheading}>{niche ? `${status} · ${niche}` : `${status} · all niches`}</h2>
        {samples.length === 0 ? (
          <EmptyState title="No samples" />
        ) : (
          <div className={styles.scroll}>
            <table className={styles.table}>
              <caption>{`${samples.length} samples (newest first, max 200)`}</caption>
              <thead>
                <tr>
                  <th scope="col">Niche</th>
                  <th scope="col">Direction</th>
                  <th scope="col">Format</th>
                  <th scope="col">Source</th>
                  <th scope="col">Author</th>
                  <th scope="col">Text</th>
                  <th scope="col">Review</th>
                </tr>
              </thead>
              <tbody>
                {samples.map((sample) => (
                  <tr key={sample.id}>
                    <td>{sample.niche}</td>
                    <td>{sample.direction}</td>
                    <td>{sample.format}</td>
                    <td>{sample.source}</td>
                    <td>
                      <a href={`https://x.com/${sample.author_handle}/status/${sample.x_post_id}`} target="_blank" rel="noopener noreferrer">
                        {sample.author_handle}
                      </a>
                    </td>
                    <td>
                      <details>
                        <summary>{truncate(sample.text, 140)}</summary>
                        <p className={styles.fullText}>{sample.text}</p>
                      </details>
                    </td>
                    <td>
                      <ReviewButtons id={sample.id} status={sample.status} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </main>
  );
}
