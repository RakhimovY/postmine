import { ConsentBanner } from '@/components/consent-banner';
import { CONSENT_PREPAINT_SCRIPT, isPostHogConfigured } from '@/lib/posthog-shared';
import { isGa4MeasurementId } from '@/lib/ga4';



export function ConsentSlot() {
  const analyticsConfigured =
    isPostHogConfigured(process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN) ||
    isGa4MeasurementId(process.env.NEXT_PUBLIC_GA_MEASUREMENT_ID);
  if (!analyticsConfigured) return null;
  return (
    <>
      <script dangerouslySetInnerHTML={{ __html: CONSENT_PREPAINT_SCRIPT }} />
      <ConsentBanner />
    </>
  );
}
