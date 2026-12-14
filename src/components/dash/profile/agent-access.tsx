'use client';

import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { AUTHORIZATION, PLACEHOLDER, claudeCodeCommand, claudeDesktopConfig } from '@/components/docs/mcp-examples';
import { Button } from '@/components/ui/button';
import { ColumnTabs } from '@/components/ui/column-tabs';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { Modal } from '@/components/ui/modal';
import { SwitchRow } from '@/components/ui/switch-row';
import { TableState } from '@/components/ui/table-state';
import { isSelfHostOriginPair } from '@/lib/csp';
import { notify } from '@/lib/toast';
import styles from './agent-access.module.css';

type Scope = 'read' | 'read_write';

/** One key as the server lists it: no secret, no hash. */
interface AgentKey {
  id: string;
  name: string;
  scopes: Scope;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  oauth: boolean;
}

type View = { kind: 'list' } | { kind: 'activity'; key: AgentKey };
type Dialog = 'create' | 'created' | 'revoke' | null;

const CLIENTS = ['desktop', 'code', 'cursor', 'chatgpt'] as const;
type Client = (typeof CLIENTS)[number];

async function readKeys(): Promise<AgentKey[]> {
  const response = await fetch('/api/api-keys', { cache: 'no-store' });
  if (!response.ok) throw new Error('api_keys_load_failed');
  return (await response.json() as { keys?: AgentKey[] }).keys ?? [];
}

const noSubscribe = () => () => {};

/** The MCP server address of this environment (preview and production set NEXT_PUBLIC_ORIGIN). Server render has no origin; the client reads it on hydration. */
function useServerUrl() {
  const clientOrigin = useSyncExternalStore(noSubscribe, () => window.location.origin, () => '');
  return `${(process.env.NEXT_PUBLIC_ORIGIN?.trim() || clientOrigin).replace(/\/$/, '')}/api/mcp`;
}

/** Account > MCP: the key list, create with an access choice, the show-once key, revoke, and client setup. */
export function AgentAccessPane() {
  const t = useTranslations('dashboard.account.mcp');
  const selfHost = isSelfHostOriginPair();
  const format = useFormatter();
  const [keys, setKeys] = useState<AgentKey[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [generation, setGeneration] = useState(0);
  const [view, setView] = useState<View>({ kind: 'list' });
  const [dialog, setDialog] = useState<Dialog>(null);
  const [selected, setSelected] = useState<AgentKey | null>(null);
  const [name, setName] = useState('');
  const [write, setWrite] = useState(false);
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    readKeys().then((list) => { if (active) { setKeys(list); setFailed(false); } }).catch(() => {
      if (!active) return;
      setFailed(true);
      notify({ id: 'agent-access-keys', type: 'error', title: t('keysError'), description: t('keysErrorDescription') });
    });
    return () => { active = false; };
  }, [generation, t]);

  const reload = () => {
    setFailed(false);
    setGeneration((value) => value + 1);
  };

  const openCreate = () => {
    setName('');
    setWrite(false);
    setDialog('create');
  };

  const openRevoke = (key: AgentKey) => {
    setSelected(key);
    setDialog('revoke');
  };

  const closeDialog = () => {
    setDialog(null);
    setSecret('');
  };

  function create() {
    if (!name.trim() || busy) return;
    setBusy(true);
    fetch('/api/api-keys', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: name.trim(), scopes: write ? 'read_write' : 'read' }),
    })
      .then(async (response) => {
        if (!response.ok) throw new Error('create_failed');
        return await response.json() as { token: string; key: AgentKey };
      })
      .then(({ token, key }) => {
        setKeys((current) => [...(current ?? []), key]);
        setSecret(token);
        setDialog('created');
      })
      .catch(() => notify({ type: 'error', title: t('createError') }))
      .finally(() => setBusy(false));
  }

  function revoke() {
    if (!selected || busy) return;
    const target = selected;
    setBusy(true);
    fetch(`/api/api-keys/${target.id}`, { method: 'DELETE' })
      .then((response) => { if (!response.ok) throw new Error('revoke_failed'); })
      .then(() => {
        setKeys((current) => current?.map((key) => key.id === target.id ? { ...key, revokedAt: new Date().toISOString() } : key) ?? null);
        closeDialog();
      })
      .catch(() => notify({ type: 'error', title: t('revokeError') }))
      .finally(() => setBusy(false));
  }

  if (view.kind === 'activity') {
    const back = <Button variant="link" size="S" onClick={() => setView({ kind: 'list' })}>{t('back')}</Button>;
    return <div className={styles.flow}><Activity keyData={view.key} back={back} /></div>;
  }

  const date = (value: string) => <time dateTime={value} className={styles.date}>
    {format.dateTime(new Date(value), { month: 'short', day: 'numeric', year: 'numeric' })}
  </time>;
  const columns = [t('name'), t('access'), t('created'), t('lastUsed'), t('actions')];

  return <div className={styles.flow}>
    <section className={styles.card} aria-labelledby="key-list-title">
      <div className={`${styles.inset} ${styles.cardHead}`}>
        <div>
          <h2 className={styles.heading} id="key-list-title">{t('accessTitle')}</h2>
          <p className={styles.muted}>{t(selfHost ? 'localAccessDescription' : 'accessDescription')}</p>
        </div>
        <div className={styles.actions}>
          {keys !== null && !failed && keys.length > 0 ? <Button size="S" onClick={openCreate}>{t('createKey')}</Button> : null}
        </div>
      </div>
      {failed ? <EmptyState tone="error" title={t('keysError')}
        action={<Button size="S" variant="secondary" onClick={reload}>{t('retry')}</Button>} />
        : keys !== null && keys.length === 0 ? <EmptyState title={t('emptyKeys')} description={t('emptyDescription')}
          action={<Button size="S" onClick={openCreate}>{t('createKey')}</Button>} />
          : <div className={styles.tableScroll}><table role="table" className={`${styles.table} ${styles.keysTable}`} aria-label={t('accessTitle')} aria-busy={keys === null || undefined}>
            <thead role="rowgroup"><tr role="row">{columns.map((column) => <th key={column} scope="col" role="columnheader">{column}</th>)}</tr></thead>
            {keys === null ? <TableState columns={5} state="loading" widths={['75%', '70%', '75%', '75%', '60%']} /> :
              <tbody role="rowgroup">{keys.map((key) => <tr role="row" key={key.id}>
                <td role="cell"><strong>{key.name}</strong>{key.oauth ? <div className={styles.muted}>{t('connectedViaOAuth')}</div> : null}</td>
                <Cell label={t('access')}>{key.scopes === 'read_write' ? <Badge>{t('write')}</Badge> : <span className={styles.muted}>{t('read')}</span>}</Cell>
                <Cell label={t('created')}>{date(key.createdAt)}</Cell>
                <Cell label={t('lastUsed')}>{key.lastUsedAt ? date(key.lastUsedAt) : <span className={styles.muted}>{t('never')}</span>}</Cell>
                <td role="cell"><div className={`${styles.actions} ${styles.rowActions}`}>
                  <Button variant="link" size="S" aria-label={t('viewKeyActivity', { name: key.name })}
                    onClick={() => setView({ kind: 'activity', key })}>{t('viewActivity')}</Button>
                  {key.revokedAt ? <Badge tone="revoked">{t('revoked')}</Badge>
                    : <Button variant="ghost" size="S" aria-label={t('revokeKey', { name: key.name })} onClick={() => openRevoke(key)}>{t('revoke')}</Button>}
                </div></td>
              </tr>)}</tbody>}
          </table></div>}
    </section>

    <Setup selfHost={selfHost} />

    <Modal open={dialog === 'create' || dialog === 'created'} onClose={closeDialog}
      title={t(dialog === 'created' ? 'keyCreated' : 'createKey')} closeLabel={t('close')}
      footer={dialog === 'created' ? <CopyButton primary key={secret} value={secret} label={t('copyKey')} /> : <>
        <Button variant="ghost" onClick={closeDialog}>{t('cancel')}</Button>
        <Button variant="cta" type="submit" form="create-mcp-key" disabled={!name.trim() || busy} loading={busy}>{t('create')}</Button>
      </>}>
      {dialog === 'created' ? <div className={styles.field}>
        <span className={styles.fieldLabel}>{t('apiKey')}</span>
        <code className={`${styles.code} ${styles.secret}`}>{secret}</code>
        <p className={`${styles.muted} ${styles.warning}`}>{t('keyWarning')}</p>
      </div> : <form id="create-mcp-key" className={styles.dialog} onSubmit={(event) => { event.preventDefault(); create(); }}>
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="mcp-key-name">{t('keyName')}</label>
          <Input id="mcp-key-name" placeholder={t('namePlaceholder')} value={name} maxLength={80} required onChange={(event) => setName(event.target.value)} />
        </div>
        <div className={styles.accessField} data-write={write || undefined}>
          <div className={styles.copyRow}>
            <strong className={styles.fieldLabel}>{t('access')}</strong>
            <p className={styles.accessMode}>{t(write ? 'write' : 'read')}</p>
          </div>
          <SwitchRow label={t('enableWrite')} hint={t(write ? 'writeHint' : 'readHint')} checked={write} onChange={setWrite} />
        </div>
      </form>}
    </Modal>

    <Modal open={dialog === 'revoke'} onClose={closeDialog} title={t('revokeTitle')} closeLabel={t('close')}
      footer={<>
        <Button variant="ghost" onClick={closeDialog}>{t('cancel')}</Button>
        <Button variant="danger" loading={busy} onClick={revoke}>{t('revoke')}</Button>
      </>}>
      <p className={styles.muted}>{selected && t.rich('revokeText', {
        name: selected.name, strong: (chunk) => <strong>{chunk}</strong>,
      })}</p>
    </Modal>
  </div>;
}

function Cell({ label, children }: { label: string; children: ReactNode }) {
  return <td role="cell"><span aria-hidden className={styles.cellLabel}>{label}</span>{children}</td>;
}

function Badge({ tone, children }: { tone?: 'revoked' | ActivityRow['outcome']; children: ReactNode }) {
  return <span className={styles.badge} data-tone={tone}>{children}</span>;
}

function CopyButton({ value, label, primary = false }: { value: string; label: string; primary?: boolean }) {
  const t = useTranslations('dashboard.account.mcp');
  const [copied, setCopied] = useState(false);
  return <Button size={primary ? 'M' : 'S'} variant={primary ? 'cta' : 'secondary'}
    aria-label={copied ? t('copied') : label} onClick={async () => {
      try {
        await navigator.clipboard.writeText(value);
        setCopied(true);
      } catch {
        notify({ type: 'error', title: t('copyError') });
      }
    }}><span aria-live="polite">{copied ? t('copied') : t(primary ? 'copyKey' : 'copy')}</span></Button>;
}

function cursorConfig(server: string) {
  return JSON.stringify({ mcpServers: { postmine: { url: server, headers: { Authorization: AUTHORIZATION } } } }, null, 2);
}

/** Connect instructions, always shown under the key list: server URL, client tabs with their snippets, and what the agent can do. */
function Setup({ selfHost }: { selfHost: boolean }) {
  const t = useTranslations('dashboard.account.mcp');
  const [client, setClient] = useState<Client>('desktop');
  const server = useServerUrl();
  const localHint = selfHost && (client === 'desktop' || client === 'chatgpt') ? t(`clients.${client}.localHint`) : null;
  const steps = t.raw(`clients.${client}.steps`) as { title: string; detail: string }[];
  const config = {
    desktop: selfHost ? claudeDesktopConfig(server) : t('desktopConfig', { url: server, authorization: AUTHORIZATION }),
    code: claudeCodeCommand(server),
    cursor: cursorConfig(server),
    chatgpt: selfHost ? null : t('chatgptConfig', { url: server }),
  }[client];
  return <>
    <section className={styles.section} aria-labelledby="mcp-setup">
      <div className={styles.stack}>
        <h2 className={styles.heading} id="mcp-setup">{t('connect')}</h2>
        <p className={styles.muted}>{t('connectIntro')}</p>
      </div>
      <ColumnTabs<Client> tabs={CLIENTS.map((id) => ({
        id,
        label: t(`clients.${id}.name`),
        controls: 'mcp-client',
      }))}
        value={client} onChange={setClient} ariaLabel={t('setup')} scroll />
      <div className={`${styles.card} ${styles.inset} ${config ? styles.setupPanel : styles.stack}`} role="tabpanel" id="mcp-client" aria-label={t(`clients.${client}.name`)}>
        {localHint ? <p className={styles.muted}>{localHint}</p> : <div className={styles.stack}>
          <ol className={styles.steps}>{steps.map((step) => <li key={step.title}>
            <strong>{step.title}</strong><p className={styles.muted}>{step.detail}</p>
          </li>)}</ol>
          {client === 'chatgpt' ? <p className={`${styles.muted} ${styles.warning}`}>{t('chatgptNotice')}</p> : null}
        </div>}
        {config && <div className={styles.setupConfig}>
          <div className={styles.credentials}>
            <div className={styles.copyRow}>
              <strong className={styles.fieldLabel}>{t('serverUrl')}</strong>
              <CopyButton value={server} label={`${t('copy')} ${t('serverUrl')}`} />
            </div>
            <code className={styles.code}>{server}</code>
            {client !== 'chatgpt' ? <div className={styles.copyRow}>
              <span className={styles.muted}>{t('keyPlaceholder')}</span>
              <code className={styles.copyValue}>{PLACEHOLDER}</code>
            </div> : null}
          </div>
          <div className={styles.configBlock}>
            <div className={styles.copyRow}>
              <strong className={styles.fieldLabel}>{t('config')}</strong>
              <CopyButton key={client} value={config} label={`${t('copy')} ${t('config')}`} />
            </div>
            <pre className={styles.code}><code>{config}</code></pre>
          </div>
        </div>}
      </div>
    </section>
    <div className={styles.capabilities}>
      <section className={`${styles.card} ${styles.inset} ${styles.stack}`}>
        <h2 className={styles.cardTitle}>{t('canDo')}</h2>
        <ul>
          {(t.raw('capabilities') as string[]).map((item) => <li key={item}>{item}</li>)}
          <li>{t(selfHost ? 'localQueueCapability' : 'queueCapability')}</li>
          {!selfHost && <li>{t('accountCapability')}</li>}
        </ul>
      </section>
      <section className={`${styles.card} ${styles.inset} ${styles.stack}`}>
        <h2 className={styles.cardTitle}>{t('cantDo')}</h2>
        <ul>
          <li>{t(selfHost ? 'localPublishRestriction' : 'publishRestriction')}</li>
          <li>{t('manageRestriction')}</li>
        </ul>
      </section>
    </div>
  </>;
}

interface ActivityRow {
  id: string;
  keyId: string;
  tool: string;
  targetIds: string[];
  outcome: 'ok' | 'partial' | 'error';
  errorCode: string | null;
  createdAt: string;
}

/** This key's writes, newest first: the server filters by key before it limits, so other keys cannot crowd them out. */
async function readActivity(keyId: string): Promise<ActivityRow[]> {
  const response = await fetch(`/api/api-keys/activity?keyId=${encodeURIComponent(keyId)}`, { cache: 'no-store' });
  if (!response.ok) throw new Error('activity_load_failed');
  return (await response.json() as { activity?: ActivityRow[] }).activity ?? [];
}

 
function Activity({ keyData, back }: { keyData: AgentKey; back: ReactNode }) {
  const t = useTranslations('dashboard.account.mcp');
  const format = useFormatter();
  const [rows, setRows] = useState<ActivityRow[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [generation, setGeneration] = useState(0);

  useEffect(() => {
    let active = true;
    readActivity(keyData.id).then((list) => {
      if (!active) return;
      setRows(list);
      setFailed(false);
    }).catch(() => {
      if (!active) return;
      setFailed(true);
      notify({ id: 'agent-access-activity', type: 'error', title: t('activityError') });
    });
    return () => { active = false; };
  }, [generation, keyData.id, t]);

  const outcome = (value: ActivityRow['outcome']) => t(`outcome.${value}`);
  return <section className={styles.section} aria-labelledby="activity-heading">
    <div className={styles.stack}>
      <div className={styles.copyRow}><h2 className={styles.heading} id="activity-heading">{t('activity')}</h2>{back}</div>
      <p className={styles.muted}>{t('activityFor', { name: keyData.name })}</p>
    </div>
    <div className={styles.card}>
      {failed ? <EmptyState tone="error" title={t('activityError')}
        action={<Button size="S" variant="secondary" onClick={() => { setFailed(false); setGeneration((value) => value + 1); }}>{t('retry')}</Button>} />
        : <table role="table" className={styles.table} aria-label={t('activity')} aria-busy={rows === null || undefined}>
          <thead role="rowgroup"><tr role="row">{[t('when'), t('tool'), t('result'), t('item')].map((column) => <th key={column} scope="col" role="columnheader">{column}</th>)}</tr></thead>
          {rows === null ? <TableState columns={4} state="loading" widths={['90%', '85%', '80%', '65%']} />
            : rows.length === 0 ? <TableState columns={4} state="empty">{t('emptyActivity')}</TableState>
              : <tbody role="rowgroup">{rows.map((row) => <tr role="row" key={row.id}>
                <td role="cell"><time className={styles.date} dateTime={row.createdAt}>
                  {format.dateTime(new Date(row.createdAt), { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}
                </time></td>
                <Cell label={t('tool')}><code>{row.tool}</code></Cell>
                <Cell label={t('result')}>
                  <div className={styles.field}>
                    <Badge tone={row.outcome}>{outcome(row.outcome)}</Badge>
                    {row.errorCode ? <span className={styles.muted}>{row.errorCode}</span> : null}
                  </div>
                </Cell>
                <Cell label={t('item')}>{row.targetIds.length > 0 ? t('itemsCount', { count: row.targetIds.length })
                  : <span className={styles.muted}>{t('noItem')}</span>}</Cell>
              </tr>)}</tbody>}
        </table>}
    </div>
  </section>;
}
