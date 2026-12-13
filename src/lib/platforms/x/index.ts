


import { randomUUID } from 'node:crypto';
import type { XScope } from '@/lib/x-gateway/ledger';
import type {
  PlatformAdapter,
  TargetPayload,
  SocialAccountRow,
  PublishedStep,
  PublishDispatch,
} from '../types';
import { CAPS, PublishError } from '../types';
import { registerAdapter } from '../registry';
import { publicMediaUrl } from '../../media';
import { xUploadMedia, xUploadGif, xCreatePost, type XCreatePostArgs } from '../../services/x';
import { assertXSendEnabled, isSimulatedXPostId, mayCreateXContent } from '../../services/x-publish-mode';
import { readFrozenPostImage } from '../../services/post-images';
 
// proactively before posting; refreshXCredsForce is the reactive backstop after a 401. Both
// rotate+persist tokens under a per-account lock (see services/x-token.ts).
import { refreshXCredsForce } from '../../services/x-token';
import { authorizeXOperation } from './capability-gate';
// twitter-text exposes parseTweet only on its ESM default export in the bundler
// target; destructure from the default so it resolves under Turbopack (matching
// src/components/compose/counters.ts). A named import builds nowhere reachable
// by an app route until publish-core is pulled in.
import twitterText from 'twitter-text';
const { parseTweet } = twitterText;
import { composeX } from './links';
import { validateXParts } from './parts';
import { nativePartText, planNativeX } from '@/lib/publish-core/native-plan';
import { nativeReplyTargetId } from '@/lib/posts/schedule-intent';
import { lookupPrice } from '@/lib/spend/prices';

// Per-successful-post paid-API cost, in cents: the official post-create price from the price table
// ($0.015 without a URL, unchanged here). Fractional on purpose; the orchestrator rounds the
// ACCUMULATED total (not each step) before bump_usage. URL-bearing posts keep this counter value.
const POST_CREATE_PRICE = lookupPrice('official', 'tweet_create', 'request', new Date());
if (POST_CREATE_PRICE === null) throw new Error('official tweet_create request price missing from PRICE_TABLE');
const SPEND_CENTS_PER_POST = POST_CREATE_PRICE.usd * 100;

const MAX_IMAGES = CAPS.x.maxImages; // 4

// The ordered text-bearing BODY units actually posted. Legacy/adapt payloads remain URL-free;
// exact-consent composer payloads preserve the reviewed body, including any URL already present.
// composeX is the single source of truth shared with publish-core.
function bodyUnits(payload: TargetPayload): string[] {
  return composeX(payload).bodyUnits;
}

// account_ref may be stored with a leading '@'; permalink wants the bare handle.
function handleOf(account: SocialAccountRow): string {
  return account.account_ref.replace(/^@/, '');
}

 
function permalinkFor(account: SocialAccountRow, postId: string): string | undefined {
  return isSimulatedXPostId(postId) ? undefined : `https://x.com/${handleOf(account)}/status/${postId}`;
}

export const xAdapter: PlatformAdapter = {
  meta: { ...CAPS.x },

  validate(payload: TargetPayload, account: SocialAccountRow): string[] {
     
    if (payload.xParts) return validateXParts(payload, account);
    const issues: string[] = [];
    // Validate what ACTUALLY posts. A separately selected reply link does not count toward
    // the body's limit; an exact-consent body URL does because it remains in the body.
    const units = bodyUnits(payload);
    const hasAnyText = units.some((u) => u.trim().length > 0);
    if (!hasAnyText) {
      issues.push('Text or segments are required');
    }

    const limit = CAPS.x.charLimit(account);
    // Weighted length via twitter-text: URLs count as 23 regardless of raw length,
    // CJK weighs 2, etc. Each unit (single post or chain segment) is checked alone.
    for (let i = 0; i < units.length; i++) {
      const { weightedLength } = parseTweet(units[i]);
      if (weightedLength > limit) {
        const label = payload.segments && payload.segments.length > 0 ? `Segment ${i + 1}` : 'Text';
        issues.push(`${label} exceeds ${limit} weighted characters`);
      }
    }

    // Shared-pool trim guarantees ≤4 at payload-build time; assert defensively so a
    // bug upstream surfaces as a validation issue rather than a silent API rejection.
    const mediaCount = (payload.mediaPaths ?? []).filter((m) => m.length > 0).length + (payload.privateMedia?.images.length ?? 0);
    if (mediaCount > MAX_IMAGES) {
      issues.push(`Too many images: ${mediaCount} (max ${MAX_IMAGES})`);
    }
    if (payload.gif && mediaCount > 0) issues.push('A GIF cannot be combined with images');
    if (payload.privateMedia && ((payload.mediaPaths?.length ?? 0) > 0 || payload.privateMedia.workspaceId !== account.workspace_id)) issues.push('Invalid private image scope');
    if (payload.privateMedia?.images.some((image) => [...image.alt].length > 1000)) issues.push('Image description exceeds 1000 characters');
    return issues;
  },

  async publish(
    payload: TargetPayload,
    account: SocialAccountRow,
    completed: PublishedStep[],
    onStep: (s: PublishedStep) => Promise<void>,
    dispatch?: PublishDispatch,
  ): Promise<void> {
    assertXSendEnabled();
     
    // payloads preserve the reviewed body and add only the separately selected reply link.
     
    // plan is composed without a frozen product link, so no provider call ever carries it.
    const parts = payload.xParts;
    const plan = dispatch?.plan ?? planNativeX(payload, account);
    const productLinkSkipped = plan.productLinkWithheld === true;
    const replyText = plan.parts.find((part) => part.kind === 'first_comment')?.payload.text ?? '';
    const media = parts ? [] : (payload.mediaPaths ?? []).filter((m) => m.length > 0);
    const privateMedia = parts ? undefined : payload.privateMedia;
    const replyGif = parts ? undefined : payload.gif;
    const issues = xAdapter.validate(payload, account);
    if (issues.length) throw new PublishError('permanent', 'validation', issues.join('; '));

     
    // content, scheduled, retry) converges on this adapter, so one gate at its entry covers
    // them all: the owner-scoped stored connection must PROVE the grant each operation needs -
    // post creation always, media upload only when the payload actually carries media - before
    // any provider call. It also performs the proactive token refresh the publish path has
     
    // and ZERO provider calls.
    const needsMedia = media.length > 0
      || (privateMedia?.images.length ?? 0) > 0
      || replyGif !== undefined
      || (parts ?? []).some((part) => (part.photos?.length ?? 0) > 0 || part.gif !== undefined);
    let creds = await authorizeXOperation({
      account,
      operations: needsMedia ? ['post', 'media'] : ['post'],
    });
    const gatewayScope: XScope = {
      feature: 'publish', workspaceId: account.workspace_id,
      xAccountId: typeof account.meta.xUserId === 'string' ? account.meta.xUserId : undefined,
      scopeId: randomUUID(),
    };


    // Known step records (resumed + emitted this run) so reply steps resolve prior
    // ids even when an earlier step was published in a previous attempt. Shared across
    // a reactive retry so already-posted steps are skipped (never re-sent).
    const known: PublishedStep[] = [...completed];


    // Lazily-uploaded media ids; uploaded once, only if a media-bearing un-completed
    // step is actually reached (skipped entirely on a resume past the first step). Reads
    // `creds` at call time, so a reactive re-upload after a 401 uses the refreshed token.
    let uploadedMediaIds: string[] | undefined;
    const ensureMedia = async (): Promise<string[]> => {
      if (uploadedMediaIds) return uploadedMediaIds;
      const ids: string[] = [];
      for (const path of media) {
        ids.push(await xUploadMedia(creds, publicMediaUrl(path), undefined, gatewayScope));
      }
      for (const image of privateMedia?.images ?? []) {
        const bytes = await readFrozenPostImage(privateMedia!, image);
        ids.push(await xUploadMedia(creds, bytes, { mime: image.mime, alt: image.alt }, gatewayScope));
      }
      if (replyGif) ids.push(await xUploadGif(creds, replyGif.url, gatewayScope));
      uploadedMediaIds = ids;
      return ids;
    };

     
    // per part, so a resume past a part (or a reactive retry) never re-uploads it.
    const partMediaIds = new Map<number, string[]>();
    const ensurePartMedia = async (index: number): Promise<string[]> => {
      const cached = partMediaIds.get(index);
      if (cached) return cached;
      const part = parts![index];
      const ids: string[] = [];
      for (const image of part.photos ?? []) {
        const bytes = await readFrozenPostImage(payload.xPartsScope!, image);
        ids.push(await xUploadMedia(creds, bytes, { mime: image.mime, alt: image.alt }, gatewayScope));
      }
      if (part.gif) ids.push(await xUploadGif(creds, part.gif.url, gatewayScope));
      partMediaIds.set(index, ids);
      return ids;
    };

    // Admission and execution share these exact ordered parts, including the reply slot.
    const runPublish = async (): Promise<void> => {
      for (const part of plan.parts) {
        if (known.some((step) => step.kind === part.kind && step.index === part.index)) continue;
        const body = part.payload;
        const parentBinding = body.parent;
        const parent = parentBinding.kind === 'step'
          ? known.find((step) => `${step.kind}:${step.index}` === parentBinding.stepId)?.remotePostId
          : nativeReplyTargetId(payload);
        if (parentBinding.kind === 'step' && !parent) {
          throw new PublishError('permanent', 'publish_outcome_unknown', 'The parent part has no confirmed receipt.');
        }
        const firstPermalink = known.find((step) => step.kind === 'segment' && step.index === 0)?.permalink;
        if (body.finisher && !firstPermalink && mayCreateXContent() && process.env.ADAPTERS_FAKE !== '1') {
          throw new PublishError('permanent', 'publish_outcome_unknown', 'The first part has no confirmed permalink.');
        }
        const mediaIds = part.kind === 'first_comment' ? []
          : parts ? await ensurePartMedia(part.index)
          : part.index === 0 ? await ensureMedia() : [];
        const args: XCreatePostArgs = {
          text: nativePartText(part, firstPermalink),
          ...(mediaIds.length > 0 ? { media_ids: mediaIds } : {}),
          ...(parent ? { reply_to: parent } : {}),
          ...(body.poll ? { poll: body.poll } : {}),
          ...(body.paid_partnership ? { paid_partnership: true } : {}),
          ...(body.made_with_ai ? { made_with_ai: true } : {}),
        };
        await dispatch?.beforeStep(part.kind, part.index, part, args);
        let res: { id: string };
        try {
          res = await xCreatePost(creds, args, gatewayScope);
        } catch (error) {
          if (error instanceof PublishError && ['x_auth', 'x_bad_request', 'x_duplicate', 'x_rate_limited'].includes(error.code)) {
            await dispatch?.rejectedStep(error.code as 'x_auth' | 'x_bad_request' | 'x_duplicate' | 'x_rate_limited');
            throw error;
          }
          throw new PublishError('permanent', 'publish_outcome_unknown', 'The publication outcome is not confirmed. Do not resend this Post.');
        }
        // The SDK's existing ADAPTERS_FAKE ids are numeric but still not provider receipts.
        const remoteId = process.env.ADAPTERS_FAKE === '1' && !isSimulatedXPostId(res.id) ? `fake-${res.id}` : res.id;
        const record: PublishedStep = {
          kind: part.kind, index: part.index, remotePostId: remoteId,
          permalink: permalinkFor(account, remoteId),
          ...(isSimulatedXPostId(remoteId) ? {} : { spendCents: SPEND_CENTS_PER_POST }),
          ...(part.kind === 'first_comment' && productLinkSkipped ? { productLinkWithheld: true as const } : {}),
        };
        known.push(record);
        await onStep(record);
      }

       
      // remote id and no spend, after the body is live. A later retry or resume, even after the
      // flag is turned back on, finds the slot completed and never sends the link late.
      if (productLinkSkipped && replyText.length === 0 && !known.some((c) => c.kind === 'first_comment' && c.index === 0)) {
        const record: PublishedStep = { kind: 'first_comment', index: 0, productLinkWithheld: true };
        known.push(record);
        await onStep(record);
      }
    };

    try {
      await runPublish();
    } catch (err) {
      // REACTIVE backstop: a 401 slipped past the proactive refresh (clock skew, early
      // revocation, or an unknown expiry). Force ONE refresh + retry the publish once,
      // resuming via `known`. A 4xx on this refresh throws auth (→ reconnect); a second
      // auth failure propagates → publish-core flips status='expired'.
      if (err instanceof PublishError && err.kind === 'auth') {
        creds = await refreshXCredsForce(account, creds);
        await runPublish();
      } else {
        throw err;
      }
    }
  },
};

registerAdapter('x', xAdapter);
