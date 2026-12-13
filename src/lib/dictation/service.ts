import 'server-only';

/**
 * The browser streams audio straight to Soniox with a single-use key. Hosted dictation reserves 3 credits
 * and settles the measured band and optional rewrite atomically, retaining only text lengths and hashes.
 * The single-process local web server admits sessions without a wallet and returns the raw transcript.
 */

import { createHash } from 'node:crypto';
import { z } from 'zod';
import { CREDIT_UNIT_SCALE } from '@/lib/ai-credits/arithmetic';
import { readAiAdmissionContext } from '@/lib/ai-credits/entitlements';
import type { AiAdmissionContext } from '@/lib/ai-credits/entitlements';
import { createAiCreditLedger } from '@/lib/ai-credits/ledger';
import type { AiCreditLedger, DictationSettlement } from '@/lib/ai-credits/ledger';
import { dictationCredits, quoteAiAction } from '@/lib/ai-credits/quote';
import { readAiContext, resolveRequestAiContextScope } from '@/lib/ai-context/context';
import { REWRITE_DIRECTIVES, boundedEditOutputCeiling } from '@/lib/composer-rewrite/prompts';
import { rewriteModelText } from '@/lib/composer-rewrite/service';
import { COMPOSER_GENERATION_LEASE_MS } from '@/lib/composer/quota';
import { isSelfHostOriginPair } from '@/lib/csp';
import { recordMissionEvent } from '@/lib/onboarding/missions';
import { logWarn } from '@/lib/log';
import { createAdminSupabase } from '@/lib/services/supabase';
import { recordRequestSpend, spendRequest } from '@/lib/spend/request';
import { codepointLength } from '@/lib/text/codepoint-length';

export const DICTATION_ACTIONS = ['none', 'improve_grammar', 'translate_en'] as const;
export type DictationAction = (typeof DICTATION_ACTIONS)[number];

/** A session reservation must outlive the longest recording (300 s) plus the complete call. */
export const DICTATION_SESSION_LEASE_MS = 7 * 60_000;
/** The dictation-scoped rewrite limit, in code points. Other rewrite callers keep their own limits. */
export const DICTATION_REWRITE_LIMIT = 6_000;
const MAX_DICTATION_MS = 300_000;
const MIN_DICTATION_MS = 1_500;
const CLOCK_SKEW_MS = 5_000;
const SONIOX_MODEL = 'stt-rt-v6';
const SONIOX_MINT_URL = 'https://api.soniox.com/v1/auth/temporary-api-key';

const sessionRowSchema = z.object({
  status: z.string(),
  quote: z.object({ policyVersion: z.string() }).passthrough(),
  created_at: z.string(),
  lease_expires_at: z.string(),
});
const mintedKeySchema = z.object({ api_key: z.string().min(1) });
const captureSchema = z.object({ eventId: z.string().uuid(), actionTime: z.string() }).strict();

type Denial =
  | { ok: false; error: 'insufficient_credits'; tier: AiAdmissionContext['tier']; resetAt: string | null; cta: 'wait' | 'upgrade' }
  | { ok: false; error: 'unavailable' };

export type SessionOutcome =
  | { ok: true; apiKey: string; model: typeof SONIOX_MODEL; terms: string[]; maxSeconds: 300 }
  | Denial
  | { ok: false; error: 'session_exists' | 'session_superseded' };

export type CompleteOutcome =
  | { ok: true; text: string; credits: number }
  | Denial
  | { ok: false; error: 'session_closed'; credits: number }
  | { ok: false; error: 'session_not_found' | 'session_expired' | 'duration_mismatch' | 'transcript_too_long' | 'too_short' };

type Completion = {
  requestId: string; durationMs: number; transcript: string; cancel: boolean; action: DictationAction;
};

/** Thrown inside a rewrite when its reservation is refused for balance; mapped to 402 by the caller. */
class InsufficientCredits extends Error {}

function fingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
function textHash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
function leaseIn(ms: number): string {
  return new Date(Date.now() + ms).toISOString();
}
/** Postgres timestamps carry microseconds; `Date.parse` needs milliseconds. */
function toMs(iso: string): number {
  return Date.parse(iso.replace(/(\.\d{3})\d+/, '$1'));
}
function textFacts(text: string, payloadFingerprint: string) {
  return { charCount: codepointLength(text), resultFingerprint: textHash(text), payloadFingerprint };
}

/** The duration is a claim: it cannot exceed the time the session has been open, plus clock skew. */
export function wallClockAllows(durationMs: number, sessionCreatedMs: number, nowMs: number): boolean {
  return durationMs <= nowMs - sessionCreatedMs + CLOCK_SKEW_MS;
}

/** Improve and translate run on the whole transcript only within the dictation limit; `none` never rewrites. */
export function rewriteFits(action: DictationAction, transcript: string): boolean {
  return action === 'none' || codepointLength(transcript) <= DICTATION_REWRITE_LIMIT;
}

async function insufficient(accountId: string): Promise<Denial> {
  const entitlement = await readAiAdmissionContext(createAdminSupabase(), { accountId });
  return { ok: false, error: 'insufficient_credits', tier: entitlement.tier, resetAt: entitlement.periodEndsAt,
    cta: entitlement.tier === 'free' ? 'upgrade' : 'wait' };
}

async function mintTemporaryKey(userId: string, requestId: string, key: string | undefined): Promise<string> {
  if (!key) throw new Error('soniox_key_missing');
  const response = await spendRequest({
    provider: 'soniox', operation: 'temporary_key', unitKind: 'request',
    attribution: { feature: 'dictation', userId, workspaceId: null },
  }, () => fetch(SONIOX_MINT_URL, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    // One stream per key, at most the 300 s dictation cap, and the key may open a stream only for 60 s.
    body: JSON.stringify({ usage_type: 'transcribe_websocket', expires_in_seconds: 60, single_use: true,
      max_session_duration_seconds: MAX_DICTATION_MS / 1000, client_reference_id: `${userId}:${requestId}` }),
    signal: AbortSignal.timeout(10_000),
  }));
  if (!response.ok) throw new Error(`soniox_key_${response.status}`);
  return mintedKeySchema.parse(await response.json()).api_key;
}

/**
 * Soniox context terms: the connected X account's display name and handle, the product names, and PostMine, so
 * Soniox spells the names the user writes. A missing context or account only drops the part it cannot supply.
 */
async function dictationTerms(userId: string): Promise<string[]> {
  const scope = await resolveRequestAiContextScope(userId).catch(() => null);
  if (!scope) return ['PostMine'];
  const products = await readAiContext(scope).then(
    (context) => context.products.flatMap((product) => (product.name ? [product.name] : [])),
    () => [] as string[],
  );
  const { data } = await createAdminSupabase().from('social_accounts').select('display_name,account_ref')
    .eq('workspace_id', scope.workspaceId).eq('platform', 'x').is('disconnected_at', null).limit(1).maybeSingle();
  const identity = data ? [data.display_name, String(data.account_ref).replace(/^@/, '')] : [];
  return ['PostMine', ...identity.filter((term): term is string => typeof term === 'string' && term.length > 0), ...products];
}

async function releaseSession(ledger: AiCreditLedger, accountId: string, requestId: string): Promise<boolean> {
  const released = await ledger.cancel({ accountId }, { requestId, reason: 'user_cancelled', evidenceRef: null });
  return released.ok;
}

function recordAudioSpend(userId: string, durationMs: number): void {
  recordRequestSpend({ provider: 'soniox', operation: SONIOX_MODEL, unitKind: 'audio_second',
    units: Math.ceil(durationMs / 1000),
    attribution: { feature: 'dictation', userId, workspaceId: null } }, 'ok');
}

function recordAbandonedSpend(userId: string, createdMs: number): void {
  recordAudioSpend(userId, Math.min(MAX_DICTATION_MS, Date.now() - createdMs));
}

// Next bundles the two routes independently. Keep only per-user request metadata through the lease.
type LocalSession = { createdMs: number; state: 'minting' | 'open' | 'closed' };
const LOCAL_SESSIONS = Symbol.for('postmine.dictation-sessions');
const host = globalThis as typeof globalThis & { [LOCAL_SESSIONS]?: Map<string, Map<string, LocalSession>> };

function closeLocalSession(userId: string, session: LocalSession, durationMs?: number) {
  if (session.state === 'open') {
    if (durationMs === undefined) recordAbandonedSpend(userId, session.createdMs);
    else recordAudioSpend(userId, durationMs);
  }
  session.state = 'closed';
}

function localSessionsFor(userId: string) {
  const users = host[LOCAL_SESSIONS] ??= new Map<string, Map<string, LocalSession>>();
  const existing = users.get(userId);
  if (existing) return existing;
  const sessions = new Map<string, LocalSession>();
  users.set(userId, sessions);
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [id, session] of sessions) {
      if (session.createdMs + DICTATION_SESSION_LEASE_MS >= now) continue;
      closeLocalSession(userId, session);
      sessions.delete(id);
    }
    if (!sessions.size) {
      clearInterval(sweep);
      users.delete(userId);
    }
  }, 60_000).unref();
  return sessions;
}

async function startLocalSession(userId: string, requestId: string): Promise<SessionOutcome> {
  const key = process.env.SELFHOST_DICTATION_SONIOX_KEY;
  if (!key?.trim()) return { ok: false, error: 'unavailable' };
  const sessions = localSessionsFor(userId);
  if (sessions.has(requestId)) return { ok: false, error: 'session_exists' };
  // Claim synchronously before any await. A duplicate cannot evict the current take.
  for (const other of sessions.values()) closeLocalSession(userId, other);
  const session: LocalSession = { createdMs: Date.now(), state: 'minting' };
  sessions.set(requestId, session);
  const current = () => session.state === 'minting' && Date.now() < session.createdMs + DICTATION_SESSION_LEASE_MS;
  try {
    const terms = await dictationTerms(userId);
    if (!current()) return { ok: false, error: 'session_superseded' };
    const apiKey = await mintTemporaryKey(userId, requestId, key);
    if (!current()) return { ok: false, error: 'session_superseded' };
    session.state = 'open';
    return { ok: true, apiKey, model: SONIOX_MODEL, terms, maxSeconds: 300 };
  } catch {
    session.state = 'closed';
    logWarn('dictation', 'session_key_failed', { requestId });
    return { ok: false, error: 'unavailable' };
  }
}

export async function startDictationSession(userId: string, input: { requestId: string }): Promise<SessionOutcome> {
  if (isSelfHostOriginPair()) return startLocalSession(userId, input.requestId);
  const ledger = createAiCreditLedger(createAdminSupabase());
  const owner = { accountId: userId };
  const unavailable: Denial = { ok: false, error: 'unavailable' };
  let policyVersion: string;
  try {
    policyVersion = (await readAiAdmissionContext(createAdminSupabase(), owner)).policyVersion;
  } catch {
    return unavailable;
  }
  const quoted = quoteAiAction({ operation: 'dictation', credits: 3, policyVersion,
    payloadFingerprint: fingerprint({ requestId: input.requestId }) });
  if (!quoted.ok) return unavailable;
  // Admission supersedes the user's earlier unstarted sessions and reserves this one in one transaction: an older session never refuses a new one.
  const admitted = await ledger.beginDictationSession(owner, { requestId: input.requestId, quote: quoted.value,
    leaseExpiresAt: leaseIn(DICTATION_SESSION_LEASE_MS) });
  if (!admitted.ok) return admitted.error === 'insufficient_balance' ? insufficient(userId) : unavailable;
  if (!admitted.value.admitted) return { ok: false, error: 'session_exists' };
  for (const superseded of admitted.value.closed) recordAbandonedSpend(userId, toMs(superseded.createdAt));

  try {
    const terms = await dictationTerms(userId);
    const apiKey = await mintTemporaryKey(userId, input.requestId, process.env.SONIOX_API_KEY);
    // The key is returned only while this session is still open: a newer session may have superseded it meanwhile.
    const confirmed = await ledger.confirmDictationSession(owner, { requestId: input.requestId });
    if (!confirmed.ok) return { ok: false, error: 'session_superseded' };
    return { ok: true, apiKey, model: SONIOX_MODEL, terms, maxSeconds: 300 };
  } catch {
    logWarn('dictation', 'session_key_failed', { requestId: input.requestId });
    await releaseSession(ledger, userId, input.requestId);
    return unavailable;
  }
}

async function readSession(userId: string, requestId: string) {
  const { data, error } = await createAdminSupabase().from('ai_credit_requests')
    .select('status,quote,created_at,lease_expires_at').eq('account_id', userId).eq('request_id', requestId).maybeSingle();
  if (error) throw new Error(`dictation_session_read_failed:${error.message}`);
  const parsed = sessionRowSchema.safeParse(data);
  return parsed.success ? parsed.data : null;
}

/** Credits already charged for a settled dictation and its rewrite: what a replayed complete reports. */
async function chargedCredits(userId: string, requestId: string): Promise<number> {
  const { data } = await createAdminSupabase().from('ai_credit_requests').select('charged_units')
    .eq('account_id', userId).in('request_id', [`${requestId}:band`, `${requestId}:rewrite`]);
  const units = (data ?? []).reduce((sum, row) => sum + Number(row.charged_units ?? 0), 0);
  return units / Number(CREDIT_UNIT_SCALE);
}

/** A generated rewrite: its text, the frozen quote fingerprint it settles under, its charge and its started request. */
type RewriteTurn = { text: string; payloadFingerprint: string; credits: number; requestStartId: string; rewriteId: string };

/** One rewrite call over the transcript, reserved and started before the model call; a failed call releases its reservation. */
async function rewriteTranscript(input: {
  ledger: AiCreditLedger; userId: string; requestId: string; action: Exclude<DictationAction, 'none'>;
  transcript: string; policyVersion: string;
}): Promise<RewriteTurn> {
  const owner = { accountId: input.userId };
  const rewriteId = `${input.requestId}:rewrite`;
  const quoted = quoteAiAction({ operation: 'edit', fragment: input.transcript, work: 'bounded',
    editedOutputCeiling: boundedEditOutputCeiling(input.transcript, DICTATION_REWRITE_LIMIT),
    policyVersion: input.policyVersion, payloadFingerprint: fingerprint({ requestId: rewriteId, action: input.action }) });
  if (!quoted.ok) throw new Error(quoted.error);
  const reserved = await input.ledger.reserve(owner, { requestId: rewriteId, quote: quoted.value,
    leaseExpiresAt: leaseIn(COMPOSER_GENERATION_LEASE_MS), dispatchEvidenceRef: null });
  if (!reserved.ok) {
    throw reserved.error === 'insufficient_balance' ? new InsufficientCredits() : new Error(reserved.error);
  }
  if ('effectiveSource' in reserved.value || reserved.value.disposition !== 'admitted') throw new Error('rewrite_admission_refused');
  const started = await input.ledger.startRequest(owner, { requestId: rewriteId, payloadFingerprint: quoted.value.payloadFingerprint });
  if (!started.ok || !started.value.started) throw new Error('rewrite_start_refused');
  try {
    const text = (await rewriteModelText({
      text: input.transcript, selection: null, directive: REWRITE_DIRECTIVES[input.action],
      allowedWeightedLength: DICTATION_REWRITE_LIMIT, onTelemetry: () => {},
      spend: { feature: 'dictation', userId: input.userId, workspaceId: null },
    })).trim();
    if (!text || codepointLength(text) > DICTATION_REWRITE_LIMIT) throw new Error('rewrite_invalid');
    return { text, payloadFingerprint: quoted.value.payloadFingerprint, credits: Number(quoted.value.costUnits / CREDIT_UNIT_SCALE),
      requestStartId: started.value.requestStartId, rewriteId };
  } catch (error) {
    await input.ledger.failAi(owner, { requestId: rewriteId, requestStartId: started.value.requestStartId, reason: 'provider_failed' });
    throw error;
  }
}

/** The mission counts the first finalized dictation only; capture verifies it in SQL, and a failure never fails the text. */
async function captureDictationMission(userId: string, requestId: string): Promise<void> {
  try {
    const { data, error } = await createAdminSupabase().rpc('onboarding_capture_dictation', { p_owner: userId, p_request_id: requestId });
    const source = captureSchema.safeParse(data);
    if (error || !source.success) return;
    await recordMissionEvent({ accountId: userId }, 'use_voice_input', { kind: 'semantic_event', eventId: source.data.eventId }, source.data.actionTime);
  } catch {
    logWarn('dictation', 'mission_capture_failed', { accountId: userId });
  }
}

function durationError(durationMs: number, createdMs: number): 'too_short' | 'duration_mismatch' | undefined {
  if (durationMs < MIN_DICTATION_MS) return 'too_short';
  if (!wallClockAllows(durationMs, createdMs, Date.now())) return 'duration_mismatch';
}

function completeLocalSession(userId: string, input: Completion): CompleteOutcome {
  const session = host[LOCAL_SESSIONS]?.get(userId)?.get(input.requestId);
  if (!session) return { ok: false, error: 'session_not_found' };
  if (session.state === 'closed') return { ok: false, error: 'session_closed', credits: 0 };
  if (session.createdMs + DICTATION_SESSION_LEASE_MS <= Date.now()) {
    closeLocalSession(userId, session);
    return { ok: false, error: 'session_expired' };
  }
  const cancel = input.cancel || !input.transcript.trim();
  if (!cancel) {
    if (session.state !== 'open') return { ok: false, error: 'session_not_found' };
    const error = durationError(input.durationMs, session.createdMs);
    if (error) return { ok: false, error };
  }
  closeLocalSession(userId, session, input.durationMs);
  return { ok: true, text: cancel ? '' : input.transcript, credits: 0 };
}

export async function completeDictation(userId: string, input: Completion): Promise<CompleteOutcome> {
  if (isSelfHostOriginPair()) return completeLocalSession(userId, input);
  const ledger = createAiCreditLedger(createAdminSupabase());
  const owner = { accountId: userId };
  const unavailable: Denial = { ok: false, error: 'unavailable' };
  const session = await readSession(userId, input.requestId);
  if (!session) return { ok: false, error: 'session_not_found' };
  if (session.status !== 'reserved') {
    return { ok: false, error: 'session_closed', credits: await chargedCredits(userId, input.requestId) };
  }
  if (toMs(session.lease_expires_at) <= Date.now()) {
    recordAbandonedSpend(userId, toMs(session.created_at));
    return { ok: false, error: 'session_expired' };
  }
  // Soniox streamed this session's audio, so its spend is recorded whatever the charge outcome.
  recordAudioSpend(userId, input.durationMs);

  if (input.cancel || input.transcript.trim() === '') {
    return (await releaseSession(ledger, userId, input.requestId)) ? { ok: true, text: '', credits: 0 } : unavailable;
  }
  const error = durationError(input.durationMs, toMs(session.created_at));
  if (error) return { ok: false, error };
  if (!rewriteFits(input.action, input.transcript)) return { ok: false, error: 'transcript_too_long' };

  const band = dictationCredits(input.durationMs);
  const bandId = `${input.requestId}:band`;
  const bandQuoted = quoteAiAction({ operation: 'dictation', credits: band, policyVersion: session.quote.policyVersion,
    payloadFingerprint: fingerprint({ requestId: bandId, band, action: input.action }) });
  if (!bandQuoted.ok) return unavailable;

  // The rewrite (if any) is reserved and generated before settlement; the settlement then closes the session hold,
  // charges the band and commits the rewrite in one transaction. A refusal leaves the session reserved.
  let rewrite: RewriteTurn | null = null;
  try {
    if (input.action !== 'none') {
      rewrite = await rewriteTranscript({ ledger, userId, requestId: input.requestId, action: input.action,
        transcript: input.transcript, policyVersion: session.quote.policyVersion });
    }
  } catch (error) {
    if (error instanceof InsufficientCredits) return insufficient(userId);
    logWarn('dictation', 'complete_failed', { requestId: input.requestId });
    return unavailable;
  }

  const settlement: DictationSettlement = {
    sessionRequestId: input.requestId,
    bandRequestId: bandId,
    bandQuote: bandQuoted.value,
    bandLeaseExpiresAt: leaseIn(COMPOSER_GENERATION_LEASE_MS),
    band: textFacts(input.transcript, bandQuoted.value.payloadFingerprint),
    ...(rewrite ? { rewrite: { requestId: rewrite.rewriteId, ...textFacts(rewrite.text, rewrite.payloadFingerprint) } } : {}),
  };
  const settled = await ledger.settleDictation(owner, settlement);
  if (!settled.ok) {
    if (rewrite) await ledger.failAi(owner, { requestId: rewrite.rewriteId, requestStartId: rewrite.requestStartId, reason: 'provider_failed' });
    if (settled.error === 'insufficient_balance') return insufficient(userId);
    logWarn('dictation', 'complete_failed', { requestId: input.requestId });
    return unavailable;
  }
  await captureDictationMission(userId, bandId);
  const credits = band + (rewrite?.credits ?? 0);
  return { ok: true, text: rewrite ? rewrite.text : input.transcript, credits };
}
