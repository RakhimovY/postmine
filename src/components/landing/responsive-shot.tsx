'use client';

import { useEffect, useRef, useState } from 'react';
import { variantSrc, variantSrcSet, type PublicImageVariant } from '@/lib/public-image-variants';
import { onFirstScreenSettled } from './first-screen-gate';

/** A download starts once the image is this close to the viewport (about one screen ahead). */
const NEAR_VIEWPORT_MARGIN = '1200px 0px';



export function ResponsiveShot({
  image,
  alt,
  sizes,
  pictureClassName,
  imgClassName,
  deferred = false,
  afterFirstScreen = false,
}: {
  image: PublicImageVariant;
  alt: string;
  sizes: string;
  pictureClassName?: string;
  imgClassName?: string;
  deferred?: boolean;
  afterFirstScreen?: boolean;
}) {
  const imgRef = useRef<HTMLImageElement>(null);
  const [near, setNear] = useState(!deferred);
  const [settled, setSettled] = useState(!afterFirstScreen);

  useEffect(() => {
    if (!afterFirstScreen) return;
    return onFirstScreenSettled(() => setSettled(true));
  }, [afterFirstScreen]);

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

  const ready = near && settled;
  return (
    <picture className={pictureClassName}>
      {ready && <source type="image/avif" srcSet={variantSrcSet(image, 'avif')} sizes={sizes} />}
      <img
        ref={imgRef}
        className={imgClassName}
        src={ready ? variantSrc(image, 'webp') : undefined}
        srcSet={ready ? variantSrcSet(image, 'webp') : undefined}
        sizes={ready ? sizes : undefined}
        width={image.width}
        height={image.height}
        alt={alt}
      />
    </picture>
  );
}
