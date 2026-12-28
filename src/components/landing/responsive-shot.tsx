'use client';

import { useEffect, useRef, useState } from 'react';
import { variantSrc, variantSrcSet, type PublicImageVariant } from '@/lib/public-image-variants';

/** A download starts once the image is this close to the viewport (about one screen ahead). */
const NEAR_VIEWPORT_MARGIN = '1200px 0px';



export function ResponsiveShot({
  image,
  alt,
  sizes,
  pictureClassName,
  imgClassName,
  deferred = false,
}: {
  image: PublicImageVariant;
  alt: string;
  sizes: string;
  pictureClassName?: string;
  imgClassName?: string;
  deferred?: boolean;
}) {
  const imgRef = useRef<HTMLImageElement>(null);
  const [near, setNear] = useState(!deferred);

  useEffect(() => {
    const img = imgRef.current;
    if (!deferred || !img) return;
    if (typeof IntersectionObserver === 'undefined') {
      // Every browser this site supports has IntersectionObserver; this path only keeps the picture loading without it.
      const timer = window.setTimeout(() => setNear(true));
      return () => window.clearTimeout(timer);
    }
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      setNear(true);
      observer.disconnect();
    }, { rootMargin: NEAR_VIEWPORT_MARGIN });
    observer.observe(img);
    return () => observer.disconnect();
  }, [deferred]);

  return (
    <picture className={pictureClassName}>
      {near && <source type="image/avif" srcSet={variantSrcSet(image, 'avif')} sizes={sizes} />}
      <img
        ref={imgRef}
        className={imgClassName}
        src={near ? variantSrc(image, 'webp') : undefined}
        srcSet={near ? variantSrcSet(image, 'webp') : undefined}
        sizes={near ? sizes : undefined}
        width={image.width}
        height={image.height}
        alt={alt}
      />
    </picture>
  );
}
