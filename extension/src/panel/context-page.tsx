import { useEffect, useState } from 'react';
import { OnboardingContextSections, ContextSkeleton } from '../../../src/components/context/onboarding-context-sections';
import { useContextSections } from '../../../src/components/context/use-context-sections';
import { useProductsScope } from '../../../src/components/context/products/product-model';
import { notify } from '../../../src/lib/toast';
import en from '../../../src/messages/en.json';
import { AccountCanvas } from './account-pages';

const LOAD_FAILED_TOAST = 'extension-context-load';

/** The Context screen: the Account canvas with its Context pane (the General / Billing / Context row stays), the website's Context block for the owner's default project. */
export function ContextPage() {
  const [projectId, setProjectId] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let current = true;
    // The panel's only source of a project id is the default project of GET /api/projects; products and Context load after it.
    void fetch('/api/projects', { cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error('projects_unavailable');
        return (await response.json()) as { defaultProjectId: string | null };
      })
      .then((body) => {
        if (!current) return;
        if (body.defaultProjectId) setProjectId(body.defaultProjectId);
        else setFailed(true);
      })
      .catch(() => {
        if (!current) return;
        setFailed(true);
        notify({ type: 'error', id: LOAD_FAILED_TOAST, title: en.dashboard.context.loadError });
      });
    return () => { current = false; };
  }, []);
  return <AccountCanvas pane="context">
    {projectId ? <ContextBody activeProjectId={projectId} /> : failed ? null : <ContextSkeleton />}
  </AccountCanvas>;
}

function ContextBody({ activeProjectId }: { activeProjectId: string }) {
  useProductsScope(activeProjectId);
  const context = useContextSections(activeProjectId, 'context');
  return <OnboardingContextSections activeProjectId={activeProjectId} context={context} />;
}
