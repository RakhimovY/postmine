import Image from 'next/image';

/** A glass icon from the design system's asset paths (`src/design-system/glass-icons.ts`). Decorative: the label beside it names it. */
export function GlassIcon({ src, size }: { src: string; size: 14 | 20 }) {
  return <Image src={src} alt="" width={size} height={size} unoptimized />;
}
