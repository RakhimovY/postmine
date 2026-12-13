import { z } from 'zod';
import { codepointLength } from '../../src/lib/text/codepoint-length';
import { REWRITE_GROUPS } from '../../src/components/dash/composer/ai/rewrite-overlay';

export type PublicIdentity = { id: string; name: string; handle: string; avatarUrl: string | null };
const setupStateSchema = z.enum(['unknown', 'required', 'complete', 'unavailable']);
export type SetupState = 'unknown' | 'required' | 'complete' | 'unavailable';
/** Owner setup from GET /api/onboarding; null unless signed in. Set by the background gate, never by the panel or content. */
export type AuthStatus = { state: 'signed_out' | 'pending' | 'signed_in'; identity: PublicIdentity | null; setup?: SetupState | null };
 
export const setupChangedSchema = z.object({
  type: z.literal('SETUP_CHANGED'), state: z.enum(['signed_in', 'signed_out']),
  ownerId: z.uuid().nullable(), setup: setupStateSchema.nullable(),
}).strict();
export type SetupChanged = z.infer<typeof setupChangedSchema>;
 
export const attentionNoticeMessage = { type: 'ATTENTION_NOTICE' } as const;
export const attentionNoticeSchema = z.object({ type: z.literal('ATTENTION_NOTICE') }).strict();
export type ApiRequest = { type: 'COMPOSER_REQUEST'; id: string; path: string; method: string; body?: string; headers?: Record<string, string>; ownerId?: string };
export type PublicReply = { status: number; body: unknown };
export type ContentCommand = { type: 'AUTH_STATUS' | 'OPEN_PANEL' | 'PRODUCTS' } | { type: 'CLOSE_PANEL'; nonce: string } | { type: 'GENERATE_REPLY'; ownerId: string; input: GenerateReplyCommandInput } | { type: 'IMPROVE_REPLY'; ownerId: string; input: ImproveReplyCommandInput } | { type: 'IMPROVE_POST'; ownerId: string; input: ImprovePostCommandInput };

// OPEN_PANEL is content-only: SW returns a single-use nonce bound to tab + main document.
// The nonce travels only to the exact iframe window over a private MessageChannel, never its URL.
// PANEL_REGISTER atomically consumes the nonce and pins tab + frameId + documentId; no frame lookup.
// CLOSE_PANEL includes that open's nonce, so a delayed old close cannot revoke a newer pin.
// Private port: PANEL_READY confirms acceptance; PANEL_LOST and PANEL_CLOSE tear down the host.
export const panelRegisterSchema = z.object({ type: z.literal('PANEL_REGISTER'), nonce: z.uuid() }).strict();

export const replyToneSchema = z.enum(['engaging', 'humorous', 'creative', 'sarcastic', 'inspirational', 'concise']);
/** Thoughts are bounded in Unicode code points (0..500), the panel's and the server's contract (reply-ai `boundedText`). */
const thoughtsSchema = z.string().refine((text) => codepointLength(text) <= 500);
/** The native Generate sends the target's post id only (r6 F3): the server fetches the post and its ancestors. */
export const generateReplyCommandSchema = z.object({ postId: z.string().regex(/^\d+$/), tone: replyToneSchema, thoughts: thoughtsSchema.optional(), pitch: z.boolean().optional() }).strict();
export type GenerateReplyCommandInput = z.infer<typeof generateReplyCommandSchema>;
 
const rewriteActions: readonly string[] = [...REWRITE_GROUPS.flatMap((group) => group.actions), 'pitch'];
const improveFields = {
  draft: z.string().refine((text) => codepointLength(text) >= 1 && codepointLength(text) <= 25000),
  action: z.string().refine((action) => rewriteActions.includes(action)).optional(),
  instruction: z.string().trim().min(1).optional(),
};
const exactlyOneOperation = (command: { action?: string; instruction?: string }) => (command.action === undefined) !== (command.instruction === undefined);
/** The reply Improve: the post id the server admits by id, the draft and exactly one operation. */
export const improveReplyCommandSchema = z.object({ postId: z.string().regex(/^\d+$/), ...improveFields }).strict().refine(exactlyOneOperation);
export type ImproveReplyCommandInput = z.infer<typeof improveReplyCommandSchema>;
 
export const improvePostCommandSchema = z.object({ ...improveFields }).strict().refine(exactlyOneOperation);
export type ImprovePostCommandInput = z.infer<typeof improvePostCommandSchema>;
export const apiRequestSchema = z.object({
  type: z.literal('COMPOSER_REQUEST'), id: z.uuid(), path: z.string(), method: z.string(),
  ownerId: z.uuid().optional(),
  body: z.string().optional(), headers: z.record(z.string(), z.string()).optional(),
}).strict();
const authStatusCommand = z.object({ type: z.literal('AUTH_STATUS'), credits: z.boolean().optional(), refresh: z.boolean().optional() }).strict();
export const contentCommandSchema = z.discriminatedUnion('type', [
  authStatusCommand, z.object({ type: z.literal('OPEN_PANEL') }).strict(),
  z.object({ type: z.literal('CLOSE_PANEL'), nonce: z.uuid() }).strict(),
  z.object({ type: z.literal('GENERATE_REPLY'), ownerId: z.uuid(), input: generateReplyCommandSchema }).strict(),
  z.object({ type: z.literal('IMPROVE_REPLY'), ownerId: z.uuid(), input: improveReplyCommandSchema }).strict(),
  z.object({ type: z.literal('IMPROVE_POST'), ownerId: z.uuid(), input: improvePostCommandSchema }).strict(),
  z.object({ type: z.literal('CONSENT_STATUS'), ownerId: z.uuid() }).strict(),
  z.object({ type: z.literal('CONSENT_ACCEPT'), ownerId: z.uuid() }).strict(),
  z.object({ type: z.literal('PRODUCTS') }).strict(),
]);
export const panelCommandSchema = z.discriminatedUnion('type', [
  authStatusCommand, z.object({ type: z.literal('LOGIN') }).strict(), z.object({ type: z.literal('LOGOUT') }).strict(),
]);
export const portCommandSchema = z.union([
  apiRequestSchema, z.object({ type: z.enum(['CANCEL', 'UPLOAD']), id: z.uuid() }).strict(),
]);
export const publicReplySchema = z.object({ status: z.number().int().min(200).max(599), body: z.unknown(), attention: z.literal(true).optional() });
export const authStatusSchema = z.object({
  state: z.enum(['signed_out', 'pending', 'signed_in']),
  identity: z.object({ id: z.uuid(), name: z.string(), handle: z.string(), avatarUrl: z.string().nullable() }).nullable(),
  credits: publicReplySchema.optional(),
  setup: setupStateSchema.nullable().optional(),
});
export const transportEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('RESPONSE'), id: z.uuid(), status: z.number().int().min(200).max(599), headers: z.record(z.string(), z.string()) }),
  z.object({ type: z.literal('CHUNK'), id: z.uuid(), text: z.string() }),
  z.object({ type: z.literal('BYTES'), id: z.uuid(), base64: z.string() }),
  z.object({ type: z.literal('ATTENTION'), id: z.uuid() }),
  z.object({ type: z.enum(['END', 'ERROR']), id: z.uuid() }),
]);
 
const dictationAction = z.enum(['none', 'improve_grammar', 'translate_en']);
export const dictationCommandSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('DICTATION_START'), requestId: z.uuid() }).strict(),
  z.object({ type: z.literal('DICTATION_LEVEL'), requestId: z.uuid() }).strict(),
  z.object({ type: z.literal('DICTATION_CANCEL'), requestId: z.uuid() }).strict(),
  z.object({ type: z.literal('DICTATION_STOP'), requestId: z.uuid(), action: dictationAction }).strict(),
]);
export type DictationCommand = z.infer<typeof dictationCommandSchema>;
/** The background's answer to a dictation command. Never carries the Soniox key: the content script receives this too. */
export interface DictationRelayReply { status: number; body?: unknown; level?: number }
export type OffscreenCommand =
  | { target: 'offscreen'; type: 'DICTATION_START'; requestId: string; session: { apiKey: string; model: string; terms: string[] } }
  | { target: 'offscreen'; type: 'DICTATION_STOP'; requestId: string }
  | { target: 'offscreen'; type: 'DICTATION_CANCEL'; requestId: string }
  | { target: 'offscreen'; type: 'DICTATION_LEVEL'; requestId: string };
export interface OffscreenReply { status: number; durationMs?: number; transcript?: string; cancel?: boolean; failed?: boolean; level?: number }
export const config = __POSTMINE_CONFIG__;
