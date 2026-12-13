import { AiMagicIcon } from '@/components/ui/ai-magic-icon';

/** The chat's one icon (Hugeicons AiMagicIcon): the sidebar and phone launchers and the header's Chat option all use it. */
export function ChatIcon({ size = 20 }: { size?: number }) {
  return <AiMagicIcon size={size} />;
}
