import type { ComponentType } from 'react';
import { Megaphone, Mic, Square } from 'lucide-react';
import { AiBrain01Icon } from '@/components/ui/ai-brain-01-icon';
import { AiMagicIcon } from '@/components/ui/ai-magic-icon';
import { BoldIcon } from '@/components/ui/bold-icon';
import { CancelCircleIcon } from '@/components/ui/cancel-circle-icon';
import { CheckmarkCircle02Icon } from '@/components/ui/checkmark-circle-02-icon';
import { ExpandParagraphIcon } from '@/components/ui/expand-paragraph-icon';
import { FireIcon } from '@/components/ui/fire-icon';
import { Gif01Icon } from '@/components/ui/gif-01-icon';
import { Image01Icon } from '@/components/ui/image-01-icon';
import { ItalicIcon } from '@/components/ui/italic-icon';
import { JokerIcon } from '@/components/ui/joker-icon';
import { LightbulbIcon } from '@/components/ui/lightbulb-icon';
import { Loading03Icon } from '@/components/ui/loading-03-icon';
import { MagicWand01Icon } from '@/components/ui/magic-wand-01-icon';
import { MagnetIcon } from '@/components/ui/magnet-icon';
import { MaskTheater01Icon } from '@/components/ui/mask-theater-01-icon';
import { MinimizeIcon } from '@/components/ui/minimize-icon';
import { PaletteIcon } from '@/components/ui/palette-icon';
import { Settings02Icon } from '@/components/ui/settings-02-icon';
import { SmileIcon } from '@/components/ui/smile-icon';
import { SpellCheckIcon } from '@/components/ui/spell-check-icon';
import { TranslateIcon } from '@/components/ui/translate-icon';

/** The toolbar glyph box: 20px, larger than the old 16/18px lucide icons, so it renders sharp on every toolbar. */
export const TOOL_ICON_SIZE = 20;
/** A 1.75 stroke at 20px draws about 1.5px, the weight the old 18px lucide icons had. */
const TOOL_STROKE = 1.75;

type GlyphProps = { size?: number; strokeWidth?: number; className?: string };

/** One tool glyph: the icon at the toolbar size and weight. Menus and chips pass their own smaller `size`. */
function tool(Icon: ComponentType<GlyphProps>) {
  return function ToolGlyph({ size = TOOL_ICON_SIZE, className }: { size?: number; className?: string }) {
    return <Icon size={size} strokeWidth={TOOL_STROKE} className={className} />;
  };
}

/**
 * The ONE icon map of every AI and composer-tool glyph. Surfaces import from here only; a meaning has one icon.
 * The presets and the reply tones share their keys, so "Engaging" is the same glyph in the menu, the chips and the Tone row.
 * Keys are the rewrite presets (lib/composer-rewrite/prompts), so a missing preset fails typecheck at its use site.
 */
export const AI_ICONS = {
  improve_grammar: tool(SpellCheckIcon),
  translate_en: tool(TranslateIcon),
  hook: tool(MagnetIcon),
  more_details: tool(ExpandParagraphIcon),
  engaging: tool(FireIcon),
  humorous: tool(JokerIcon),
  creative: tool(PaletteIcon),
  sarcastic: tool(MaskTheater01Icon),
  inspirational: tool(LightbulbIcon),
  concise: tool(MinimizeIcon),
  /** Pitch your product: the product goes into the text or the reply (the Pitch option). */
  pitch: tool(Megaphone),
  /** Generate reply: AI writes a new text. */
  generate: tool(AiMagicIcon),
  /** Improve writing with AI, and "Rewrite with AI" on a selection: AI rewrites the text in place. */
  improve: tool(MagicWand01Icon),
  /** The AI session's thinking status. */
  thinking: tool(AiBrain01Icon),
  /** A running AI tool's spinner, in place of the tool's glyph while it runs. */
  busy: tool(Loading03Icon),
  settings: tool(Settings02Icon),
  accept: tool(CheckmarkCircle02Icon),
  reject: tool(CancelCircleIcon),
  media: tool(Image01Icon),
  gif: tool(Gif01Icon),
  emoji: tool(SmileIcon),
  bold: tool(BoldIcon),
  italic: tool(ItalicIcon),
  /** Dictation: the mic starts a recording; the square stops it. */
  dictate: tool(Mic),
  stop: tool(Square),
};
