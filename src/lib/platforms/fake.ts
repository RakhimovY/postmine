import type { Platform, PlatformAdapter, TargetPayload, SocialAccountRow, PublishedStep, PublishDispatch } from './types';
import { CAPS, PublishError } from './types';
import { nativePartText, planNativeX } from '@/lib/publish-core/native-plan';
import { nativeReplyTargetId } from '@/lib/posts/schedule-intent';
import type { XCreatePostArgs } from '@/lib/services/x';
import { assertXSendEnabled } from '@/lib/services/x-publish-mode';

function hashSlice(text: string): string {
  // Simple deterministic hash from the first 32 chars of text
  let h = 0;
  const slice = text.slice(0, 32);
  for (let i = 0; i < slice.length; i++) {
    h = (Math.imul(31, h) + slice.charCodeAt(i)) | 0;
  }
  return Math.abs(h).toString(16).padStart(8, '0');
}

 

export function fakeAdapter(platform: Platform): PlatformAdapter {
  const caps = CAPS[platform];

  return {
    meta: { ...caps },

    validate(payload: TargetPayload, account: SocialAccountRow): string[] {
      void payload;
      void account;
      return [];
    },

    async publish(
      payload: TargetPayload,
      account: SocialAccountRow,
      completed: PublishedStep[],
      onStep: (s: PublishedStep) => Promise<void>,
      dispatch?: PublishDispatch,
    ): Promise<void> {
      if (platform === 'x') assertXSendEnabled();
      const plan = dispatch?.plan ?? planNativeX(payload, account);
      // Preserve the existing no-write failure controls, on actual admitted text only.
      const allText = plan.parts.map((part) => part.payload.text).join(' ');

      if (allText.includes('[FAIL_TRANSIENT]')) {
        throw new PublishError('transient', 'fake_5xx', 'fake transient');
      }
      if (allText.includes('[FAIL_AUTH]')) {
        throw new PublishError('auth', 'fake_auth', 'fake auth error');
      }
      if (allText.includes('[FAIL_PERM]')) {
        throw new PublishError('permanent', 'fake_perm', 'fake permanent error');
      }

      const known = [...completed];

      for (const part of plan.parts) {
        const { kind, index, payload: body } = part;
        if (known.some((step) => step.kind === kind && step.index === index)) continue;
        const parentBinding = body.parent;
        const parent = parentBinding.kind === 'step'
          ? known.find((step) => `${step.kind}:${step.index}` === parentBinding.stepId)?.remotePostId
          : nativeReplyTargetId(payload);
        const firstPermalink = known.find((step) => step.kind === 'segment' && step.index === 0)?.permalink;
        const mediaCount = (body.media?.length ?? 0) + (body.gif ? 1 : 0)
          + body.legacyMedia.length + (body.privateMedia?.images.length ?? 0);
        const args: XCreatePostArgs = {
          text: nativePartText(part, firstPermalink),
          ...(parent ? { reply_to: parent } : {}),
          ...(mediaCount > 0 ? { media_ids: Array.from({ length: mediaCount }, (_, i) => `fake-media-${part.stepId}-${i}`) } : {}),
          ...(body.poll ? { poll: body.poll } : {}),
          ...(body.paid_partnership ? { paid_partnership: true } : {}),
          ...(body.made_with_ai ? { made_with_ai: true } : {}),
        };
        await dispatch?.beforeStep(kind, index, part, args);
        const hash = hashSlice(args.text + index);
        const remotePostId = `fake-${platform}-${index}-${hash}`;
        const permalink = `https://fake.local/${platform}/${remotePostId}`;

        const step: PublishedStep = {
          kind,
          index,
          remotePostId,
          permalink,
          ...(kind === 'first_comment' && plan.productLinkWithheld ? { productLinkWithheld: true as const } : {}),
        };

        known.push(step);
        await onStep(step);
      }
      if (plan.productLinkWithheld && !plan.parts.some((part) => part.kind === 'first_comment')
        && !known.some((step) => step.kind === 'first_comment')) {
        await onStep({ kind: 'first_comment', index: 0, productLinkWithheld: true });
      }
    },
  };
}
