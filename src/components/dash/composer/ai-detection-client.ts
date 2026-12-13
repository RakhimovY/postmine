


import type { AiDetectionReason, AiDetectionResult } from '@/lib/ai-detection/contract';
import { attentionAcknowledged } from './composer-client';
import type { AiDetector } from './use-composer';

 
export class AiDetectionRequestError extends Error {
  constructor(public readonly code: string, public readonly acknowledged = false) {
    super(code);
    this.name = 'AiDetectionRequestError';
  }
}

function isReason(value: unknown): value is AiDetectionReason {
  if (!value || typeof value !== 'object') return false;
  const reason = value as Record<string, unknown>;
  return typeof reason.text === 'string' && Number.isInteger(reason.start) && Number.isInteger(reason.end);
}

function detectionResult(value: unknown): AiDetectionResult | null {
  if (!value || typeof value !== 'object') return null;
  const body = value as Record<string, unknown>;
  if (body.status === 'too_short') return { status: 'too_short' };
  if (
    body.status === 'scored'
    && typeof body.score === 'number' && Number.isFinite(body.score)
    && (body.band === 'human' || body.band === 'uncertain' || body.band === 'ai')
    && typeof body.label === 'string'
    && Array.isArray(body.reasons) && body.reasons.length <= 3 && body.reasons.every(isReason)
  ) {
    return { status: 'scored', score: body.score, band: body.band, label: body.label, reasons: body.reasons };
  }
  return null;
}

export function createAiDetector(
  fetchImpl: (input: string, init: RequestInit) => Promise<Response> = (input, init) => fetch(input, init),
): AiDetector {
  return async ({ draftId, partId, text }) => {
    const response = await fetchImpl('/api/composer/ai-detection', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ draftId, partId, text }),
    });
    const payload: unknown = await response.json().catch(() => null);
    const result = response.ok ? detectionResult(payload) : null;
    if (result) return result;
    const body = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
    const code = typeof body.error === 'string' ? body.error : 'detection_unavailable';
    throw new AiDetectionRequestError(code, response.status === 403 && code === 'onboarding_required' && attentionAcknowledged(response));
  };
}

/** The rewrite instruction behind "Fix these tells": the reasons, by name. */
export function fixTellsInstruction(reasons: readonly AiDetectionReason[]): string {
  return `Remove these AI writing tells and keep the meaning, facts and language: ${reasons.map((reason) => reason.text).join('; ')}.`;
}
