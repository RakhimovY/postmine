'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Check } from 'lucide-react';
import { useConnections } from '@/components/connections/use-connections';
import { xConnectionState } from '@/components/connections/x-connection-state';
import { EndSessionForXReconnect } from '@/components/connections/end-session-for-x-reconnect';
import { Skeleton } from '@/components/ui/skeleton';
import { notify } from '@/lib/toast';
import { useDashNavigation } from '../dash-app-shell';
import { ProfileAvatar } from '../account/profile-avatar';
import { useDisplayTimeZone } from '../posts-workspace/calendar/use-display-timezone';
import { queueClient } from '../queue/queue-client';
import { QueueTimezonePicker } from '../queue/queue-pickers';
import { ScheduleWriter, scheduleFailureKey } from '../queue/schedule-writer';
import { AccountBillingScreen } from './account-billing-screen';
import type { LocalIntegrations } from './local-integrations';
import styles from './account.module.css';
import { useTabMemory } from '../tab-memory';

/** Only the local website supplies this row. The Chrome panel shares General. */
type GeneralProps = { Integrations?: typeof LocalIntegrations };

export function ProfileScreen({ pane, Integrations }: GeneralProps & { pane: 'general' | 'billing' }) {
  return <div className={styles.screen} data-profile-screen>
    {pane === 'billing' ? <AccountBillingScreen /> : <AccountGeneral Integrations={Integrations} />}
  </div>;
}

function AccountGeneral({ Integrations }: GeneralProps) {
  const t = useTranslations('dashboard.account');
  const profileT = useTranslations('dashboard.profileScreen');
  const connectionsT = useTranslations('connections');
  const navigation = useDashNavigation();
  const { connections, settled, loading, error, hasValue } = useConnections();
  const errorShown = useRef(false);
  const connection = connections.x;
  const state = xConnectionState(connection, error && !hasValue);
  const handle = connection?.accountRef ? `@${connection.accountRef.replace(/^@/, '')}` : null;

  useEffect(() => {
    if (error && !errorShown.current) {
      errorShown.current = true;
      notify({ type: 'error', title: connectionsT('xConnectErrorToast') });
    } else if (settled && !loading && !error) {
      errorShown.current = false;
    }
  }, [connectionsT, error, loading, settled]);

  return <>
    <section className={`${styles.card} ${styles.identity}`} aria-label={profileT('identity')}>
      <div className={styles.row}><strong>{t('name')}</strong><span className={styles.rowValue}>{navigation.profileName || navigation.userEmail}</span></div>
      <div className={styles.row}><strong>{t('avatar')}</strong>
        <span className={styles.avatar} aria-hidden="true">
          <ProfileAvatar avatarUrl={navigation.mobileProfile.avatarUrl} fallback={navigation.mobileProfile.initials} className={styles.avatarImage} />
        </span>
      </div>
    </section>

    <h2 className={styles.sectionTitle}>{t('settings')}</h2>
    <section className={styles.card} aria-label={t('settings')}>
      <div className={styles.row}>
        <div className={styles.rowCopy}><strong>{t('connectTitle')}</strong>
          <p className={styles.connectionMeta}>{!settled ? <Skeleton width={150} height={14} radius={6} />
            : handle ? t(state === 'connected' && !Integrations ? 'publishHandle' : 'connectionHandle', { handle }) : null}</p>
        </div>
      </div>
      <div className={styles.row}>
        <div className={styles.rowCopy}><strong>{t('connectionTitle')}</strong>
          <p className={styles.connectionMeta}><span role="status" className={styles.connectionState}
            data-tone={state === 'connected' ? 'success' : state === 'notConnected' ? undefined : 'warning'}>
            {!settled ? <Skeleton width={120} height={22} radius={999} /> : state === 'connected' ? <><Check size={14} aria-hidden />{t('connectedViaOAuth')}</>
              : state === 'reconnectRequired' ? <EndSessionForXReconnect /> : connectionsT(`xState.${state}`)}
          </span></p>
        </div>
      </div>
      <div className={`${styles.row} ${styles.timezoneRow}`}>
        <div className={styles.rowCopy}><strong>{t('timezone')}</strong>{!Integrations && <p>{t('timezoneHint')}</p>}</div>
        <div className={styles.timezoneValue}><ScheduleTimezone /></div>
      </div>
      {Integrations && <Integrations connection={settled ? state : null} handle={handle} />}
    </section>
  </>;
}

/**
 * The persisted Queue schedule is the one timezone authority: the same GET and ScheduleWriter CAS lane
 * as Queue, editing only the IANA zone. Rows stay as saved, so scheduled posts keep their UTC instants.
 */
function ScheduleTimezone() {
  const t = useTranslations('dashboard.queue');
  const memory = useTabMemory();
  const fallback = useDisplayTimeZone();
  const [writer, setWriter] = useState<ScheduleWriter | null>(null);
  const [zone, setZone] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    let lane: ScheduleWriter | undefined;
    queueClient.read().then((saved) => {
      if (!active) return;
      lane = new ScheduleWriter(saved, fallback, {
        read: queueClient.read,
        async put(value, expectedRevision) {
          memory?.invalidate('queue-layout', 'queue-slots', 'queue-calendar', 'queue-lists');
          const result = await queueClient.put(value, expectedRevision);
          memory?.invalidate('queue-layout', 'queue-slots', 'queue-calendar', 'queue-lists');
          return result;
        },
        changed(next, pending) { if (active) { setZone(next.timeZone); setSaving(pending); } },
        acknowledged() {},
        moved() {},
        failed(error) { notify({ type: 'error', title: t('saveFailed'), description: t(scheduleFailureKey(error)) }); },
      });
      setWriter(lane);
      setZone(lane.value.timeZone);
    }).catch(() => {
      if (active) { setFailed(true); notify({ type: 'error', title: t('loadFailed'), id: 'queue-schedule-load' }); }
    });
    return () => { active = false; lane?.dispose(); };
  }, [fallback, t, memory]);
  if (!writer && !failed) return <Skeleton width={160} height={38} radius={8} />;
  return <QueueTimezonePicker presentation="account" value={zone ?? fallback} disabled={!writer || saving}
    onChange={(timeZone) => writer?.edit({ ...writer.value, timeZone })} />;
}
