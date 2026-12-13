


import 'server-only';

import { setLogSink, type LogSink } from '@/lib/log';
import { captureTelemetry, runAfterResponse, telemetryEnvironment, type TelemetryCapture } from './capture';
import { telemetryRelease } from './release';
import { buildLogErrorProperties, buildLogProperties, telemetryDistinctId } from './schema';

type Schedule = (task: Promise<void>) => void;

/**
 * Build the sink. `capture` and `schedule` are injectable for tests; production uses the bounded
 * PostHog capture scheduled after the response. Every failure is contained: a sink never throws.
 */
export function createLogSink(capture: TelemetryCapture = captureTelemetry, schedule: Schedule = runAfterResponse): LogSink {
  return (event) => {
    const data = event.data;
    const distinctId = telemetryDistinctId(data?.userId);
    const common = { release: telemetryRelease(), environment: telemetryEnvironment() };
    const send = (name: string, properties: Record<string, unknown>) => {
      schedule(capture(distinctId, name, properties).catch(() => undefined));
    };
    if (event.level === 'error') {
      send('$exception', buildLogErrorProperties({ domain: event.domain, stage: event.stage, data, err: event.err, ...common }));
      return;
    }
    const properties = buildLogProperties({ level: event.level, domain: event.domain, stage: event.stage, data, ...common });
    if (properties) send('app_log', properties);
  };
}

/** Register the server sink. Called once per server process from `instrumentation.ts`. */
export function installLogSink(): void {
  setLogSink(createLogSink());
}
