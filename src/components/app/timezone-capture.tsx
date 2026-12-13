'use client';

import { useEffect } from 'react';

interface TimezoneCaptureProps {
  /** True when workspace.timezone is null (capture needed) */
  needsCapture: boolean;
  workspaceId: string;
}

/**
 * Invisible client component that fires a one-time POST to capture the
 * user's browser timezone. Only runs when needsCapture is true.
 */
export function TimezoneCapture({ needsCapture, workspaceId }: TimezoneCaptureProps) {
  useEffect(() => {
    if (!needsCapture) return;

    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (!tz) return;

    void fetch('/api/workspace/timezone', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId, timezone: tz }),
    });
  }, [needsCapture, workspaceId]);

  return null;
}
