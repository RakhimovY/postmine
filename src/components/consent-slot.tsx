import { ConsentBanner } from '@/components/consent-banner';
import { CONSENT_PREPAINT_SCRIPT, isPostHogConfigured } from '@/lib/posthog-shared';



export function ConsentSlot() {
  if (!isPostHogConfigured(process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN)) return null;
  return (
    <>
      <script dangerouslySetInnerHTML={{ __html: CONSENT_PREPAINT_SCRIPT }} />
      <ConsentBanner />
    </>
  );
}
