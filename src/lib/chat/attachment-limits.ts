

export const CHAT_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;

export const CHAT_ATTACHMENT_EXTENSIONS = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
} as const;
export type ChatAttachmentMedia = keyof typeof CHAT_ATTACHMENT_EXTENSIONS;
export const CHAT_ATTACHMENT_MEDIA = Object.keys(CHAT_ATTACHMENT_EXTENSIONS) as [ChatAttachmentMedia, ...ChatAttachmentMedia[]];

/** The file picker's accept list. */
export const CHAT_ATTACHMENT_MEDIA_ACCEPT = Object.keys(CHAT_ATTACHMENT_EXTENSIONS).join(',');
