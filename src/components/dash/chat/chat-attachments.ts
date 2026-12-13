import { CHAT_ATTACHMENT_EXTENSIONS, CHAT_ATTACHMENT_MAX_BYTES } from '@/lib/chat/attachment-limits';
import type { ChatAttachmentInput } from './chat-stream';

/** One image in the prompt: its preview, its upload state, and its path once it is stored. */
export type AttachmentTile = {
  key: string;
  name: string;
  preview: string;
  status: 'uploading' | 'ready' | 'failed';
  input?: ChatAttachmentInput;
};

/** Why a picked file cannot be attached, or null when it can. */
export function attachmentProblem(file: File): 'type' | 'size' | null {
  if (!(file.type in CHAT_ATTACHMENT_EXTENSIONS)) return 'type';
  if (file.size > CHAT_ATTACHMENT_MAX_BYTES) return 'size';
  return null;
}
