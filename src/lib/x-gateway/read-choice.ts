import 'server-only';

import { createHash } from 'node:crypto';
import { z } from 'zod';
import { isSelfHostOriginPair } from '@/lib/csp';
import { projectXConnection } from '@/lib/connections/x-connection-view';
import { lookupPrice, priceRefText } from '@/lib/spend/prices';
import { parseCreditCap, type GatewayAdmin, type XScope } from './ledger';

type Env = Readonly<Record<string, string | undefined>>;
type Scope = Pick<XScope, 'workspaceId' | 'userId' | 'xAccountId'>;
const source = z.enum(['official', 'twitterapi']);
export const confirmationSchema = z.strictObject({ source, revision: z.string().regex(/^[a-f0-9]{64}$/) });
const choiceSchema = z.strictObject({
  version: z.literal(1), ownerId: z.uuid(), xUserId: z.string(), source, revision: z.int().positive(),
});

function officialBudget(env: Env) {
  const raw = env.SELFHOST_X_DAILY_USD_CAP;
  const capUsd = Number(raw);
  if (!raw || !/^(?:\d+\.?\d*|\.\d+)$/.test(raw) || !Number.isFinite(capUsd) || capUsd <= 0
    || !env.X_CLIENT_ID?.trim() || !env.X_CLIENT_SECRET?.trim()) return null;
  const now = new Date();
  const post = lookupPrice('official', 'user_tweet_timeline', 'post_read', now);
  const user = lookupPrice('official', 'user_tweet_timeline', 'user_read', now);
  const profile = lookupPrice('official', 'user_info', 'user_read', now);
  if (!post || !user || !profile || profile.usd !== user.usd
    || ![post, user, profile].every(row => Number.isFinite(row.usd) && row.usd > 0 && priceRefText(row) === priceRefText(post))) return null;
  return { capUsd, postUsd: post.usd, userUsd: user.usd, priceRef: priceRefText(post) };
}

function configurationError(env: Env) {
  const key = env.SELFHOST_TWITTERAPI_KEY;
  if (!key) return 'key_missing';
  if (!/^[A-Za-z0-9._~+/=-]+$/.test(key)) return 'key_invalid';
  if (!env.X_API_DAILY_CREDIT_CAP) return 'cap_missing';
  if (parseCreditCap(env.X_API_DAILY_CREDIT_CAP) === null) return 'cap_invalid';
  return null;
}

/** Re-read the active account and its owner, including for jobs with only a workspace.
 * Fresh signals opt both reads out of Next request memoization across waits and retries. */
async function loadChoice(admin: GatewayAdmin, scope: Scope) {
  const { workspaceId } = scope;
  if (!workspaceId) return null;
  const { data, error } = await admin.from('workspaces')
    .select('owner_id,social_accounts!social_accounts_workspace_id_fkey(id,account_ref,status,token_expires_at,meta)')
    .eq('id', workspaceId).eq('social_accounts.platform', 'x').is('social_accounts.disconnected_at', null)
    .abortSignal(new AbortController().signal).maybeSingle();
  if (error) throw new Error('workspace_unavailable');
  const userId = data?.owner_id;
  if (!userId || (scope.userId != null && scope.userId !== userId) || data?.social_accounts.length !== 1) return null;
  const connection = projectXConnection(data.social_accounts[0]);
  const xAccountId = connection.externalUserId;
  if (!xAccountId || !/^[1-9][0-9]{0,19}$/.test(xAccountId) || (scope.xAccountId != null && scope.xAccountId !== xAccountId)
    || (connection.status !== 'ok' && connection.status !== 'expiring')
    || !connection.capabilities.identity || !connection.capabilities.read) return null;

  // Reserved subject, separate from real analytics ranges and the account refresh lock. Never claim a lease.
  const key = { workspace_id: workspaceId, x_user_id: '0', job: 'range', range_key: `x-read-choice:${xAccountId}` };
  const row = await admin.from('x_collection_coverage').select('checkpoint,status').match(key)
    .abortSignal(new AbortController().signal).maybeSingle();
  if (row.error) throw new Error('choice_unavailable');
  const saved = row.data === null ? null : choiceSchema.parse(row.data.checkpoint);
  if (saved && (row.data?.status !== 'not_started' || saved.ownerId !== userId || saved.xUserId !== xAccountId)) {
    throw new Error('choice_unavailable');
  }
  return { key, saved, accountId: data.social_accounts[0].id, handle: connection.username, expiresAt: connection.expiresAt, identity: { workspaceId, userId, xAccountId } };
}

export async function localAuthorSource(admin: GatewayAdmin, scope: Scope) {
  if (!isSelfHostOriginPair()) return null;
  const current = await loadChoice(admin, scope);
  if (current?.saved?.source === 'twitterapi') return 'twitterapi';
  const budget = officialBudget(process.env);
  if (current?.saved?.source !== 'official' || !current.accountId || !budget) return null;
  return { accountId: current.accountId as string, ...budget };
}

/** Only for the injected official route. This choice cannot start a job or authorize vendor reads. */
export async function localOfficialReadIdentity(admin: GatewayAdmin, scope: Scope, now: () => number, accountId?: string) {
  if (!isSelfHostOriginPair()) return null;
  try {
    const current = await loadChoice(admin, scope);
    if (current?.saved?.source !== 'official' || (accountId && accountId !== current.accountId)) return null;
    if (current.expiresAt !== null && !(Date.parse(current.expiresAt) > now())) return null;
    return current.identity;
  } catch {
    return null;
  }
}

/** A local read needs both a confirmed source and a usable spending ceiling. No live provider probe. */
export async function localReadIdentity(admin: GatewayAdmin, scope: Scope, env: Env = process.env) {
  if (!isSelfHostOriginPair() || configurationError(env)) return null;
  try {
    const current = await loadChoice(admin, scope);
    return current?.saved?.source === 'twitterapi' && !configurationError(env) ? current.identity : null;
  } catch {
    return null;
  }
}

/** Bind even the initial revision to the connection shown to the owner. No credential enters the digest. */
function revisionFor(scope: Scope, revision: number) {
  return createHash('sha256').update(JSON.stringify([scope.workspaceId, scope.userId, scope.xAccountId, revision])).digest('hex');
}

export async function readChoiceState(admin: GatewayAdmin, scope: { userId: string; workspaceId: string },
  confirmation?: z.infer<typeof confirmationSchema>, env: Env = process.env) {
  if (!isSelfHostOriginPair()) return { status: 404, body: null };
  const current = await loadChoice(admin, scope);
  if (!current || (confirmation && !current.handle?.trim())) {
    return { status: 409, body: { error: 'connection_unavailable' } };
  }
  const { key, identity, saved } = current;
  const reason = configurationError(env);
  const ready = Boolean(officialBudget(env));
  const sources = {
    official: { configured: ready, reason: ready ? null : 'official_unconfigured' },
    twitterapi: { configured: reason === null, reason },
  };
  const revision = saved?.revision ?? 0;
  const state = (selected: z.infer<typeof source> | null, version: number) => ({
    status: 200, body: { handle: current.handle, source: selected, revision: revisionFor(identity, version), sources },
  });
  if (!confirmation) return state(saved?.source ?? null, revision);
  const refusal = sources[confirmation.source].reason;
  if (refusal) return { status: 409, body: { error: refusal } };
  const conflict = { status: 409, body: { error: 'stale_revision' } };
  if (confirmation.revision !== revisionFor(identity, revision)) return conflict;

  const checkpoint = choiceSchema.parse({ version: 1, ownerId: identity.userId, xUserId: identity.xAccountId,
    source: confirmation.source, revision: revision + 1 });
  const table = admin.from('x_collection_coverage');
  const write = saved
    ? table.update({ checkpoint }).match(key).eq('status', 'not_started').eq('checkpoint', JSON.stringify(saved))
    : table.insert({ ...key, checkpoint });
  const result = await write.select('range_key').maybeSingle();
  if (result.error?.code === '23505') return conflict;
  if (result.error) throw new Error('choice_unavailable');
  return result.data ? state(checkpoint.source, checkpoint.revision) : conflict;
}
