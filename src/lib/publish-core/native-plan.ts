import { createHash } from 'node:crypto';
import type { SocialAccountRow, StepKind, TargetPayload } from '@/lib/platforms/types';
import { CAPS, PublishError } from '@/lib/platforms/types';
import { composeX, detectUrls } from '@/lib/platforms/x/links';
import { applyThreadOptions, xPartsReplyText } from '@/lib/platforms/x/parts';
import { withProductLinkPolicy } from '@/lib/platforms/x/product-link';

/** Symbolic parent references are resolved from confirmed receipts, never client reply_to. */
export type NativeParent = { kind: 'root' } | { kind: 'step'; stepId: string };
export type NativePartPayload = {
  text: string;
  finisher: boolean;
  media: NonNullable<TargetPayload['xParts']>[number]['photos'];
  mediaScope: TargetPayload['xPartsScope'] | null;
  gif: string | null;
  legacyMedia: string[];
  privateMedia: TargetPayload['privateMedia'] | null;
  poll: { options: string[]; duration_minutes: number } | null;
  paid_partnership: boolean;
  made_with_ai: boolean;
  parent: NativeParent;
};
export type NativePlanPart = {
  stepId: string;
  kind: StepKind;
  index: number;
  payload: NativePartPayload;
  payloadFingerprint: string;
  hasLinks: boolean;
};
export type NativePlan = { parts: NativePlanPart[]; productLinkWithheld?: true };

export function nativePayloadFingerprint(payload: NativePartPayload): string {
  // Fixed-order DTO, including frozen media refs and actual trimmed poll options.
  return createHash('sha256').update(JSON.stringify({
    text: payload.text, finisher: payload.finisher, media: payload.media ?? [], mediaScope: payload.mediaScope,
    gif: payload.gif, legacyMedia: payload.legacyMedia, privateMedia: payload.privateMedia,
    poll: payload.poll, paid_partnership: payload.paid_partnership,
    made_with_ai: payload.made_with_ai, parent: payload.parent,
  })).digest('hex');
}

/** Freeze the actual product-link projection once. Admission and execution use this same plan. */
export function planNativeX(storedPayload: TargetPayload, account: SocialAccountRow): NativePlan {
  const payload = withProductLinkPolicy(storedPayload);
  const composition = composeX(payload);
  const parts = payload.xParts;
  const chain = parts !== undefined || (payload.segments ?? []).some((text) => text.trim().length > 0);
  const kind: StepKind = chain ? 'segment' : 'main';
  const texts = parts
    ? applyThreadOptions(parts.map((part) => part.text), payload.xThreadOptions, { limit: CAPS.x.charLimit(account) }).texts
    : composition.bodyUnits;
  const plan: NativePlanPart[] = [];
  const add = (stepKind: StepKind, index: number, body: NativePartPayload): void => {
    plan.push({ stepId: `${stepKind}:${index}`, kind: stepKind, index, payload: body,
      payloadFingerprint: nativePayloadFingerprint(body), hasLinks: body.finisher || detectUrls(body.text).length > 0 });
  };
  texts.forEach((text, index) => {
    const part = parts?.[index];
    add(kind, index, {
      text, finisher: Boolean(parts && texts.length > 1 && index === texts.length - 1 && payload.xThreadOptions?.finisher),
      media: part?.photos ?? [], gif: part?.gif?.url ?? (!parts && index === 0 ? payload.gif?.url ?? null : null),
      mediaScope: parts ? payload.xPartsScope ?? null : null,
      legacyMedia: !parts && index === 0 ? (payload.mediaPaths ?? []).filter(Boolean) : [],
      privateMedia: !parts && index === 0 ? payload.privateMedia ?? null : null,
      poll: part?.poll ? { options: part.poll.options.map((option) => option.trim()), duration_minutes: part.poll.durationMinutes } : null,
      paid_partnership: part?.paidPartnership === true, made_with_ai: part?.madeWithAi === true,
      parent: index > 0 ? { kind: 'step', stepId: `${kind}:${index - 1}` } : { kind: 'root' },
    });
  });
  const reply = parts ? xPartsReplyText(payload) : composition.replyText;
  if (reply.length > 0) add('first_comment', 0, {
    text: reply, finisher: false, media: [], mediaScope: null, gif: null, legacyMedia: [], privateMedia: null,
    poll: null, paid_partnership: false, made_with_ai: false,
    parent: { kind: 'step', stepId: `${kind}:0` },
  });
  if (plan.length === 0) throw new PublishError('permanent', 'validation', 'No native publication parts.');
  return { parts: plan, ...(payload !== storedPayload ? { productLinkWithheld: true as const } : {}) };
}

/** An actual write requires the confirmed first permalink; no-write transports omit an unavailable finisher. */
export function nativePartText(part: NativePlanPart, firstPermalink?: string): string {
  if (!part.payload.finisher || !firstPermalink) return part.payload.text;
  return `${part.payload.text}\n${firstPermalink}`;
}
