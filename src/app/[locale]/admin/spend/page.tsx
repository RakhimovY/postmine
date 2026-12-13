

import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { setRequestLocale } from 'next-intl/server';

import { redirect } from '@/i18n/navigation';
import { DashPage } from '@/components/dash/dash-app-shell';
import { EmptyState } from '@/components/ui/empty-state';
import { createAdminSupabase, createServerSupabase } from '@/lib/services/supabase';
import { isSpendAdmin } from '@/lib/spend/admin-access';
import {
  readSpendReport,
  readSpendReportDay,
  SpendReportError,
  type SpendBreakdown,
  type SpendKeyedRow,
  type SpendReport,
  type SpendTotals,
  type SpendWeekOverWeek,
  type SpendWindow,
} from '@/lib/spend/report';

import { ReadFailedToast } from './read-failed-toast';
import styles from './page.module.css';

type Props = {
  params: Promise<{ locale: string }>;
};

export const dynamic = 'force-dynamic';
export const metadata: Metadata = {
  title: 'Spend',
  robots: { index: false, follow: false },
};

const NOT_READY = 'Daily summary not ready yet - the nightly rollup has not sealed yesterday; reload later';

function usd(value: number): string {
  return `$${value.toFixed(4)}`;
}

function signedUsd(value: number): string {
  const sign = value > 0 ? '+' : value < 0 ? '-' : '';
  return `${sign}${usd(Math.abs(value))}`;
}

function percentText(percent: number | null): string {
  if (percent === null) return 'n/a';
  const sign = percent > 0 ? '+' : percent < 0 ? '-' : '';
  return `${sign}${Math.abs(percent).toFixed(1)}%`;
}

function units(value: number): string {
  return value.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

/** One period's totals, including the unpriced call count beside the dollar total. */
function TotalsList({ totals }: { totals: SpendTotals }) {
  return (
    <dl className={styles.totals}>
      <div>
        <dt>Cost (USD)</dt>
        <dd>{usd(totals.costUsd)}</dd>
      </div>
      <div>
        <dt>Calls</dt>
        <dd>{totals.calls}</dd>
      </div>
      <div>
        <dt>Failed calls</dt>
        <dd>{totals.failedCalls}</dd>
      </div>
      <div>
        <dt>Unpriced calls</dt>
        <dd>{totals.unpricedCalls}</dd>
      </div>
    </dl>
  );
}

function RowsTable({ caption, keyHeading, rows }: {
  caption: string;
  keyHeading: string;
  rows: Array<SpendTotals & { label: string }>;
}) {
  return (
    <div className={styles.scroll}>
      <table className={styles.table}>
        <caption>{caption}</caption>
        <thead>
          <tr>
            <th scope="col">{keyHeading}</th>
            <th scope="col" className={styles.num}>Calls</th>
            <th scope="col" className={styles.num}>Failed</th>
            <th scope="col" className={styles.num}>Units</th>
            <th scope="col" className={styles.num}>Cost (USD)</th>
            <th scope="col" className={styles.num}>Unpriced</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.label}>
              <th scope="row">{row.label}</th>
              <td className={styles.num}>{row.calls}</td>
              <td className={styles.num}>{row.failedCalls}</td>
              <td className={styles.num}>{units(row.units)}</td>
              <td className={styles.num}>{usd(row.costUsd)}</td>
              <td className={styles.num}>{row.unpricedCalls}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function keyed(rows: SpendKeyedRow[]): Array<SpendTotals & { label: string }> {
  return rows.map(({ key, ...totals }) => ({ label: key, ...totals }));
}

/** One period's four tables (provider, operation, feature, top users), or its empty state. */
function PeriodTables({ breakdown, emptyTitle }: { breakdown: SpendBreakdown; emptyTitle: string }) {
  if (breakdown.totals.calls === 0) return <EmptyState title={emptyTitle} />;
  return (
    <>
      <RowsTable caption="By provider" keyHeading="Provider" rows={keyed(breakdown.byProvider)} />
      <RowsTable caption="By operation" keyHeading="Operation" rows={keyed(breakdown.byOperation)} />
      <RowsTable caption="By feature" keyHeading="Feature" rows={keyed(breakdown.byFeature)} />
      <RowsTable
        caption="Top users"
        keyHeading="User"
        rows={[...breakdown.topUsers, { label: 'unattributed', ...breakdown.unattributed }]}
      />
    </>
  );
}

/** The 7-day tables, or the single not-ready line while the window is unavailable (never a partial table). */
function WindowTables({ window, emptyTitle }: { window: SpendWindow<SpendBreakdown>; emptyTitle: string }) {
  if (!window.ready) return <p className={styles.notReady}>{NOT_READY}</p>;
  return <PeriodTables breakdown={window.value} emptyTitle={emptyTitle} />;
}

/** The 7-day total, or the not-ready line in its place. */
function WindowTotal({ window }: { window: SpendWindow<SpendBreakdown> }) {
  if (!window.ready) return <p className={styles.notReady}>{NOT_READY}</p>;
  return <TotalsList totals={window.value.totals} />;
}

function WeekOverWeekSection({ result }: { result: SpendReport['weekOverWeek'] }) {
  if (!result.ready) return <p className={styles.notReady}>{NOT_READY}</p>;
  const delta: SpendWeekOverWeek = result.value;
  return (
    <dl className={styles.delta}>
      <div>
        <dt>Last 7 complete days</dt>
        <dd>{usd(delta.currentUsd)}</dd>
      </div>
      <div>
        <dt>The 7 days before</dt>
        <dd>{usd(delta.previousUsd)}</dd>
      </div>
      <div>
        <dt>Change (USD)</dt>
        <dd>{signedUsd(delta.absoluteUsd)}</dd>
      </div>
      <div>
        <dt>Change (%)</dt>
        <dd>{percentText(delta.percent)}</dd>
      </div>
    </dl>
  );
}

export default async function SpendAdminPage({ params }: Props) {
  const { locale } = await params;
  setRequestLocale(locale);

  const supabase = await createServerSupabase();
  const { data, error } = await supabase.auth.getUser();
  const user = data.user;
  if (error || !user || user.is_anonymous) {
    const expired = error ? '&expired=1' : '';
    redirect({
      href: `/login?next=${encodeURIComponent(`/${locale}/admin/spend`)}${expired}`,
      locale,
    });
    return null;
  }
  if (!isSpendAdmin(user.id, process.env.SPEND_ADMIN_USER_IDS)) notFound();

  const admin = createAdminSupabase();
  let report: SpendReport;
  try {
    report = await readSpendReport(admin, await readSpendReportDay(admin));
  } catch (cause) {
    if (!(cause instanceof SpendReportError)) throw cause;
    return (
      <DashPage title="Spend">
        <ReadFailedToast />
      </DashPage>
    );
  }

  return (
    <DashPage title="Spend">
      <section className={styles.section} aria-labelledby="spend-totals">
        <h2 id="spend-totals" className={styles.heading}>Totals</h2>
        <h3 className={styles.subheading}>Today</h3>
        <TotalsList totals={report.today.totals} />
        <h3 className={styles.subheading}>Last 7 days</h3>
        <WindowTotal window={report.week} />
      </section>
      <section className={styles.section} aria-labelledby="spend-today">
        <h2 id="spend-today" className={styles.heading}>Today</h2>
        <PeriodTables breakdown={report.today} emptyTitle="No spend recorded today" />
      </section>
      <section className={styles.section} aria-labelledby="spend-week">
        <h2 id="spend-week" className={styles.heading}>Last 7 days</h2>
        <WindowTables window={report.week} emptyTitle="No spend recorded in the last 7 days" />
      </section>
      <section className={styles.section} aria-labelledby="spend-wow">
        <h2 id="spend-wow" className={styles.heading}>Week over week</h2>
        <WeekOverWeekSection result={report.weekOverWeek} />
      </section>
    </DashPage>
  );
}
