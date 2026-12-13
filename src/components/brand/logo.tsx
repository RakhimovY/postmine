/**
 * PostMine brand logo, active tunnel-light identity.
 *
 * The mark is a founder-approved PNG asset. Do not redraw it as SVG.
 * Metadata and PWA derivatives are committed under public/brand and public/icons.
 */

import { BRAND_MARK_SMALL, variantPath } from '@/lib/public-image-variants';

 
const BRAND_MARK_SRC = variantPath(BRAND_MARK_SMALL, 128, 'webp');

export function BrandMark({
  size = 26,
  className,
  alt = '',
  loading,
  variant = 'header',
}: {
  size?: number;
  className?: string;
  alt?: string;
  loading?: 'eager' | 'lazy';
  /** `header`: the framed header mark. `hero`: the Roast hero mark, sized by its own variant (56 px, 36 px on phones). */
  variant?: 'header' | 'hero';
}) {
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      className={[variant === 'hero' ? 'brand-mark-hero' : 'logo-mark', className].filter(Boolean).join(' ') || undefined}
      src={BRAND_MARK_SRC}
      width={size}
      height={size}
      alt={alt}
      aria-hidden={alt ? undefined : true}
      decoding="async"
      loading={loading}
    />
  );
}

export function Logo({ markSize = 26 }: { markSize?: number }) {
  return (
    <>
      <BrandMark size={markSize} />
      <span className="logo-word">PostMine</span>
    </>
  );
}
