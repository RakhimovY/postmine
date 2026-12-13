export const glassSuggestionIcons = {
  author: 'Author analysis',
  credits: 'Credits',
  pictures: 'Add pictures',
  queue: 'Queue',
  reply: 'Reply',
  retry: 'Retry',
  review: 'Review',
  schedule: 'Schedule',
  shorten: 'Shorten',
  tone: 'Change tone',
  variants: 'More variants',
} as const;

export type GlassSuggestionIcon = keyof typeof glassSuggestionIcons;

export const glassTemplateIconPath = (slug: string) => `/brand/chat-templates/${slug}.png?v=glass`;
export const glassSuggestionIconPath = (icon: GlassSuggestionIcon) => `/brand/chat-suggestions/${icon}.svg`;
