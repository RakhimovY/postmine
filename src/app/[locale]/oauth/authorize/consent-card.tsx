'use client';

import { useState, type ReactNode } from 'react';
import { BrandMark } from '@/components/brand/logo';
import { ProfileAvatar } from '@/components/dash/account/profile-avatar';
import { FlickeringGrid } from '@/components/landing/flickering-grid';
import { Button } from '@/components/ui/button';
import { Link01Icon } from '@/components/ui/link-01-icon';
import { SegmentedToggle } from '@/components/ui/segmented-toggle';
import type { ApiKeyScope } from '@/lib/mcp/api-contract';
import styles from './consent.module.css';

 

export interface ConsentCopy {
  title: string;
  request: ReactNode;
  signedIn: string;
  notYou: string;
  signInAnother: string;
  access: string;
  limitsLabel: string;
  limits: string;
  allow: string;
  deny: string;
  revoke: string;
  back: string;
  status: { unrecognised: string; rateLimited: string };
  scopes: Record<ApiKeyScope, { label: string; permissions: string[] }>;
}

export interface ConsentCardProps {
  copy: ConsentCopy;
  /** A notice in place of the consent: the request is not recognised, or this network is rate limited. */
  status: 'unrecognised' | 'rateLimited' | null;
  backHref: string;
  client: { name: string; logoSrc: string | null; initial: string };
  account: { email: string; initial: string } | null;
  /** The validated OAuth fields the form posts back; the consent route checks them again. */
  fields: Record<string, string>;
  signInHref: string;
}

export function ConsentCard({ copy, status, backHref, client, account, fields, signInHref }: ConsentCardProps) {
  // Read and write is the default; Read only is the other choice on this page.
  const [scope, setScope] = useState<ApiKeyScope>('read_write');
  const [busy, setBusy] = useState(false);
  // The decision buttons are never `disabled` here: the browser builds the form from the clicked button (its
  // name=decision value) only if it is still enabled, so a disabled Allow would post no decision and always deny.
  return (
    <main className={styles.page}>
      <div className={`land-page ${styles.backdrop}`} aria-hidden="true"><FlickeringGrid /></div>
      <section className={styles.card} aria-labelledby="consent-title">
        <header className={styles.intro}>
          <div className={styles.brand}>
            <BrandMark />
            {!status ? <>
              <Link01Icon size={16} className={styles.brandLink} />
              <span aria-hidden="true">
                <ProfileAvatar key={client.name} avatarUrl={client.logoSrc} fallback={client.initial} className={styles.clientMark} />
              </span>
            </> : null}
            <span className="sr-only">PostMine{!status ? ` ${client.name}` : ''}</span>
          </div>
          <h1 className={styles.title} id="consent-title">{status ? copy.status[status] : copy.title}</h1>
          {!status ? <p className={styles.request}>{copy.request}</p> : null}
        </header>
        {status || !account ? <Button asChild variant="secondary" className={styles.back}><a href={backHref}>{copy.back}</a></Button> : <>
          <div className={styles.account}>
            <div className={styles.identity}>
              <ProfileAvatar avatarUrl={null} fallback={account.initial} className={styles.avatar} />
              <div>
                <div className={styles.accountLabel}>{copy.signedIn}</div>
                <strong className={styles.handle}>{account.email}</strong>
              </div>
            </div>
            <div className={styles.switch}>
              <span>{copy.notYou}</span>
              <form method="post" action={signInHref}>
                <Button type="submit" variant="secondary" size="S" disabled={busy}>{copy.signInAnother}</Button>
              </form>
            </div>
          </div>

          <form method="post" action="/api/oauth/consent" className={styles.form} onSubmit={(event) => {
            if (busy) event.preventDefault();
            setBusy(true);
          }}>
            {Object.entries(fields).map(([name, value]) => <input key={name} type="hidden" name={name} value={value} />)}
            <input type="hidden" name="scope" value={scope} />
            <section className={styles.access} aria-labelledby="consent-access-title">
              <h2 className={styles.accessTitle} id="consent-access-title">{copy.access}</h2>
              <SegmentedToggle<ApiKeyScope> value={scope} onChange={setScope} ariaLabel={copy.access} size="L" fill disabled={busy}
                options={[{ value: 'read_write', label: copy.scopes.read_write.label }, { value: 'read', label: copy.scopes.read.label }]} />
              <ul className={styles.permissions}>
                {copy.scopes[scope].permissions.map((permission) => <li key={permission}>{permission}</li>)}
              </ul>
            </section>

            <p className={styles.limits}><strong>{copy.limitsLabel}</strong> {copy.limits}</p>

            <footer className={styles.footer}>
              <div className={styles.actions}>
                <Button type="submit" name="decision" value="deny" variant="secondary" size="L">{copy.deny}</Button>
                <Button type="submit" name="decision" value="approve" variant="cta" size="L" loading={busy}>
                  <span>{copy.allow}</span>
                </Button>
              </div>
              <p className={styles.finePrint}>{copy.revoke}</p>
            </footer>
          </form>
        </>}
      </section>
    </main>
  );
}
