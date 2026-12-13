import 'server-only';

import { randomUUID } from 'node:crypto';
import { logEvent } from '@/lib/log';
import { writeToneProfileFromX, type ToneWriterResult } from './writer';
import { bindXVoiceSource, resolveXVoiceSource } from './x-voice-source';
import { redactXAccountId } from './x-voice-provenance';

interface ActivationDeps {
  resolveSource?: typeof resolveXVoiceSource;
  bindSource?: typeof bindXVoiceSource;
  write?: typeof writeToneProfileFromX;
  /** Captured from the successful server-verified OAuth handoff, never a client handle. */
  expectedAccountId?: string;
}

/** The shared post-X-connection step binds provenance first, then detects for future generations. */
export async function activateToneFromX(
  workspaceId: string,
  returnedHandle: string,
  deps: ActivationDeps = {},
): Promise<ToneWriterResult | 'stale'> {
  const operationId = randomUUID();
  const startedAt = performance.now();
  let resolvedSourceLog: { sourceAccount: string; sourceKind: string } | null = null;
  logEvent('tone-profile', 'started', { operationId, workspaceId, workflow: 'bind_x_voice_source' });
  try {
    const callbackHandle = returnedHandle.trim().replace(/^@/, '');
    const source = await (deps.resolveSource ?? resolveXVoiceSource)(workspaceId, callbackHandle);
    if (!source) {
      logEvent('tone-profile', 'canceled', {
        operationId,
        workspaceId,
        workflow: 'bind_x_voice_source',
        elapsedMs: Math.round(performance.now() - startedAt),
        code: 'explicit_source_unresolved',
      });
      return 'skipped';
    }
    if (deps.expectedAccountId && source.accountId !== deps.expectedAccountId) {
      logEvent('tone-profile', 'canceled', { operationId, workspaceId, workflow: 'bind_x_voice_source',
        elapsedMs: Math.round(performance.now() - startedAt), code: 'source_stale' });
      return 'stale';
    }
    resolvedSourceLog = {
      sourceAccount: redactXAccountId(source.accountId),
      sourceKind: source.sourceKind,
    };
    const bound = await (deps.bindSource ?? bindXVoiceSource)(workspaceId, source);
    if (!bound) {
      logEvent('tone-profile', 'canceled', {
        operationId,
        workspaceId,
        workflow: 'bind_x_voice_source',
        ...resolvedSourceLog,
        elapsedMs: Math.round(performance.now() - startedAt),
        code: 'source_stale',
      });
      return 'stale';
    }
    logEvent('tone-profile', 'completed', {
      operationId,
      workspaceId,
      workflow: 'bind_x_voice_source',
      ...resolvedSourceLog,
      elapsedMs: Math.round(performance.now() - startedAt),
      code: 'source_bound',
    });
    return (deps.write ?? writeToneProfileFromX)({ workspaceId });
  } catch {
    logEvent('tone-profile', 'failed', {
      operationId,
      workspaceId,
      workflow: 'bind_x_voice_source',
      ...(resolvedSourceLog ?? {}),
      elapsedMs: Math.round(performance.now() - startedAt),
      code: 'source_bind_failed',
    });
    return 'deferred';
  }
}
