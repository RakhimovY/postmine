/**
 * connections/list.ts - server-only
 *
 * Loads the connected social accounts for a workspace (admin client, bypasses
 * RLS) and shapes them into the view model the Connections UI consumes.
 *
 * One account per platform in v1 (partial unique on workspace_id+platform where
 * disconnected_at is null), so the result is keyed by platform.
 */

import 'server-only';

import { createAdminSupabase } from '@/lib/services/supabase';
import type { Platform } from '@/lib/platforms/types';
import { backfillXAvatar, avatarBackfillOnCooldown } from './x-avatar-backfill';
import { projectXConnection, type XConnectionView } from './x-connection-view';

export interface ConnectionView {
  id: string;
  platform: Platform;
  accountRef: string;
  displayName: string;
  /** 'en' | 'ru' - per-account content language */
  language: string;
  /** 'ok' | 'expiring' | 'expired' - daily token-health signal */
  status: 'ok' | 'expiring' | 'expired';
  /** Whole days until token_expires_at (null when no expiry recorded) */
  expiresInDays: number | null;
  meta: Record<string, unknown>;
  

  xConnection?: XConnectionView;
}

interface SocialAccountRow {
  id: string;
  platform: Platform;
  account_ref: string;
  display_name: string | null;
  language: string;
  status: 'ok' | 'expiring' | 'expired';
  token_expires_at: string | null;
  meta: Record<string, unknown> | null;
  // Selected only for the X avatar backfill (decrypt -> /users/me). Never leaves the
  // server: shaped OUT of ConnectionView below.
  encrypted_credentials: string | null;
}

function daysUntil(iso: string | null): number | null {
  if (!iso) return null;
  const ms = new Date(iso).getTime() - Date.now();
  return Math.max(0, Math.ceil(ms / (1000 * 60 * 60 * 24)));
}

/** Build the public X profile URL used by the connected-account card. */
export function accountUrl(_platform: Platform, accountRef: string): string {
  return `https://x.com/${accountRef.replace(/^@/, '')}`;
}

/**
 * Fetch connected (disconnected_at IS NULL) accounts for a workspace, keyed by
 * platform.
 */
export async function listConnections(
  workspaceId: string,
): Promise<Partial<Record<Platform, ConnectionView>>> {
  const admin = createAdminSupabase();

  const { data, error } = await admin
    .from('social_accounts')
    .select(
      'id, platform, account_ref, display_name, language, status, token_expires_at, meta, encrypted_credentials',
    )
    .eq('workspace_id', workspaceId)
    .is('disconnected_at', null)
    .eq('platform', 'x');

  if (error) {
    throw new Error(`listConnections failed: ${error.message}`);
  }

  const rows = (data ?? []) as SocialAccountRow[];
  const byPlatform: Partial<Record<Platform, ConnectionView>> = {};
  for (const row of rows) {
    byPlatform[row.platform] = {
      id: row.id,
      platform: row.platform,
      accountRef: row.account_ref,
      displayName: row.display_name ?? row.account_ref,
      language: row.language,
      status: row.status,
      expiresInDays: daysUntil(row.token_expires_at),
      meta: row.meta ?? {},
      ...(row.platform === 'x' ? { xConnection: projectXConnection(row) } : {}),
    };
  }

  // Backfill the connected X account's avatar for rows that predate avatar capture, so
   
  // when the avatar is missing, the token is not known-dead, AND a recent failed attempt
  // is not still within its cooldown (avatarBackfillOnCooldown) - so a failing backfill
  // does not re-hit the tightly rate-limited /users/me on every dashboard load. At most
  // one /users/me fetch per request; any failure degrades silently (see x-avatar-backfill.ts).
  const xView = byPlatform.x;
  const xRow = rows.find((r) => r.platform === 'x');
  if (
    xView &&
    xRow &&
    !xView.meta.avatarUrl &&
    xView.status !== 'expired' &&
    !avatarBackfillOnCooldown(xView.meta)
  ) {
    const avatarUrl = await backfillXAvatar({
      id: xRow.id,
      workspaceId,
      meta: xRow.meta,
      encrypted_credentials: xRow.encrypted_credentials,
      token_expires_at: xRow.token_expires_at,
    });
    if (avatarUrl) {
      xView.meta = { ...xView.meta, avatarUrl };
    }
  }

  return byPlatform;
}
