


import 'server-only';

import { captureTelemetry, telemetryEnvironment, type TelemetryCapture } from './capture';
import { telemetryRelease } from './release';
import { buildExceptionProperties, telemetryDistinctId, type ClientErrorReport } from './schema';

export async function sendClientErrorReport(
  report: ClientErrorReport,
  userId: string | null,
  capture: TelemetryCapture = captureTelemetry,
): Promise<void> {
  const properties = buildExceptionProperties({
    error: { name: report.errorClass, stack: report.stack },
    platform: 'web:javascript',
    prefix: 'client',
    stage: 'uncaught',
    route: report.route,
    routeType: 'client',
    ids: { userId },
    release: report.release ?? telemetryRelease(),
    environment: telemetryEnvironment(),
  });
  try {
    await capture(telemetryDistinctId(userId), '$exception', properties);
  } catch {
    // Telemetry is best-effort; the browser has already moved on.
  }
}
