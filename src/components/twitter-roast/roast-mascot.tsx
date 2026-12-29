'use client';

import { ResponsiveShot } from '@/components/landing/responsive-shot';
import { CANARY_MASCOT, type PublicImageVariant } from '@/lib/public-image-variants';
import styles from './roast-shared.module.css';



export type MascotImage = { src: string; alt: string; variant?: PublicImageVariant };



export function RoastMascot({
  remark,
  image = { src: '/twitter-roast/paper-canary.png', alt: 'An unimpressed orange canary miner points at the post feed', variant: CANARY_MASCOT },
}: {
  remark: string;
   
  image?: MascotImage;
}) {
  return (
    <div className={styles.mascot}>
      <div className={styles.bubble} role="status" aria-live="polite">
        {remark}
      </div>
      {image.variant ? (
        <ResponsiveShot
          image={image.variant}
          alt={image.alt}
          sizes="(max-width: 760px) 165px, 240px"
          pictureClassName={styles.mascotPicture}
          deferred
        />
      ) : (
        // eslint-disable-next-line @next/next/no-img-element -- committed demo asset
        <img src={image.src} alt={image.alt} />
      )}
    </div>
  );
}
