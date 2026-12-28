'use client';

import type { CSSProperties } from 'react';
import { useTranslations } from 'next-intl';
import { MousePointer2 } from 'lucide-react';
import { APP_SCREENS, screenVariant, variantPath, type AppScreen } from '@/lib/public-image-variants';
import s from './screens.module.css';

/**
 * Real captures of the app, played as a scene. A beat names the capture, the part of it in view (in the capture's CSS pixels,
 * from card edge to card edge: the window is only as tall as that part) and where the cursor is. `say` shows what the speaker
 * says, `example` marks example numbers whose own label is out of view. The parent says the same in text, so the scene itself
 * is decoration.
 */
export type Beat = {
  shot: AppScreen;
  at: readonly [x: number, y: number, width: number, height: number];
  cursor?: readonly [x: number, y: number];
  press?: boolean;
  say?: boolean;
  example?: boolean;
};

export function Screen({ beats, beat, className }: { beats: readonly Beat[]; beat: number; className?: string }) {
  const t = useTranslations('landing.tour');
  const now = beats[Math.min(beat, beats.length - 1)];
  const width = APP_SCREENS[now.shot][0];
  const [x, y, view, height] = now.at;
  const lastCursor = beats.slice(0, beat + 1).findLast((item) => item.cursor)?.cursor;
  return (
    <div className={[s.view, className].filter(Boolean).join(' ')} style={{ '--h': height / view } as CSSProperties} aria-hidden="true">
      <div className={s.frame} data-x={now.shot.startsWith('x-') || undefined}>
        <div className={s.crop}>
          <div className={s.layer} style={{ '--k': width / view, '--x': -x / width, '--y': -y / width, '--cx': (lastCursor?.[0] ?? width) / width, '--cy': (lastCursor?.[1] ?? 460) / width } as CSSProperties}>
            {[...new Set(beats.map((item) => item.shot))].map((name) => (
              <span key={name} className={s.shot} data-on={name === now.shot || undefined}>
                {(['light', 'dark'] as const).map((theme) => {
                  const image = screenVariant(name, theme);
                  return (
                    <picture key={theme} className={s.themed} data-theme={theme}>
                      <source type="image/avif" srcSet={variantPath(image, image.widths[0], 'avif')} />
                      <img src={variantPath(image, image.widths[0], 'webp')} width={image.width} height={image.height} alt="" loading="lazy" decoding="async" />
                    </picture>
                  );
                })}
              </span>
            ))}
            <span className={s.cursor} data-on={now.cursor ? '' : undefined}>{now.press && <i key={beat} />}<MousePointer2 size={24} /></span>
          </div>
        </div>
        {now.example && <small className={s.example}>{t('example')}</small>}
      </div>
      {beats.some((item) => item.say) && <p className={s.say} data-on={now.say || undefined}><small>{t('speaking')}</small>{t('spoken')}</p>}
    </div>
  );
}

/* ---------- The deck: three steps each, the same length on desktop and on the phone. On a phone every beat of a card has the card's own window shape. ---------- */

type Steps = readonly [readonly Beat[], readonly Beat[], readonly Beat[]];
export type SceneKey = 'feeds' | 'studio' | 'voice' | 'analytics' | 'x';

export const DESK_SCENES: Record<SceneKey, Steps> = {
  feeds: [
    [
      { shot: 'feeds-list', at: [-30, 0, 900, 560] },
      { shot: 'feeds-list', at: [-30, 0, 900, 560], cursor: [96, 70], press: true },
      { shot: 'feeds-menu', at: [14, 14, 812, 446], cursor: [96, 200] },
      { shot: 'feeds-menu', at: [14, 14, 812, 446], cursor: [96, 268] },
    ],
    [
      { shot: 'feeds-composer-open', at: [14, 246, 812, 481], cursor: [240, 519], press: true },
      { shot: 'feeds-generate-open', at: [14, 178, 812, 486], cursor: [378, 469], press: true },
      { shot: 'feeds-thinking', at: [14, 246, 812, 481] },
      { shot: 'feeds-reply-ready', at: [14, 246, 812, 481], cursor: [763, 519] },
      { shot: 'feeds-reply-ready', at: [14, 246, 812, 481], cursor: [763, 519], press: true },
    ],
    [
      { shot: 'my-replies', at: [-30, 0, 900, 476] },
      { shot: 'my-replies', at: [14, 14, 812, 460], cursor: [270, 232] },
      { shot: 'my-replies', at: [14, 14, 812, 460], cursor: [530, 232] },
    ],
  ],
  studio: [
    [
      { shot: 'studio-review', at: [0, 18, 840, 524] },
      { shot: 'studio-review', at: [14, 222, 812, 486] },
    ],
    [
      { shot: 'studio-writers', at: [-30, 0, 900, 306] },
      { shot: 'studio-writers', at: [14, 14, 812, 285], cursor: [649, 102], press: true },
    ],
    [
      { shot: 'studio-review', at: [0, 18, 840, 524], cursor: [706, 188], press: true },
      { shot: 'studio-review-scheduled', at: [0, 18, 840, 524] },
      { shot: 'queue-list', at: [-40, 14, 920, 574] },
      { shot: 'queue-list', at: [14, 98, 812, 494] },
    ],
  ],
  voice: [
    [
      { shot: 'composer-empty', at: [0, 0, 840, 272], cursor: [680, 242], press: true },
      { shot: 'composer-recording-1', at: [0, 0, 840, 272], say: true },
      { shot: 'composer-recording-2', at: [0, 0, 840, 272], say: true },
    ],
    [
      { shot: 'composer-recording-3', at: [410, 0, 430, 268], cursor: [752, 176] },
      { shot: 'composer-recording-3', at: [410, 0, 430, 268], cursor: [680, 242], press: true },
      { shot: 'composer-result', at: [0, 0, 840, 272] },
    ],
    [
      { shot: 'composer-result', at: [0, 0, 840, 272], cursor: [684, 29] },
      { shot: 'composer-result', at: [0, 0, 840, 272], cursor: [684, 29], press: true },
      { shot: 'queue-list', at: [-40, 14, 920, 574] },
    ],
  ],
  analytics: [
    [
      { shot: 'analytics-page', at: [-30, -6, 900, 562] },
      { shot: 'analytics-page', at: [14, 6, 812, 508], cursor: [440, 170] },
      { shot: 'analytics-page', at: [14, 6, 812, 508], cursor: [788, 140] },
    ],
    [
      { shot: 'analytics-page', at: [-30, -6, 900, 562] },
      { shot: 'analytics-page', at: [14, 252, 812, 254], example: true },
      { shot: 'analytics-page', at: [14, 252, 812, 254], cursor: [498, 480], press: true, example: true },
    ],
    [
      { shot: 'analytics-calendar', at: [-30, 14, 900, 376] },
      { shot: 'analytics-calendar', at: [14, 20, 812, 362] },
      { shot: 'analytics-calendar', at: [14, 20, 812, 362], cursor: [770, 145] },
    ],
  ],
  x: [
    [
      { shot: 'x-side-panel', at: [0, 0, 1320, 674] },
      { shot: 'x-side-panel', at: [258, 0, 1079, 674], cursor: [966, 23] },
      { shot: 'x-side-panel', at: [258, 0, 1079, 674], cursor: [1195, 635] },
    ],
    [
      { shot: 'x-post', at: [289, 34, 608, 372], cursor: [736, 338] },
      { shot: 'x-post', at: [289, 34, 608, 372], cursor: [736, 338], press: true },
      { shot: 'x-thinking', at: [289, 34, 608, 372] },
      { shot: 'x-reply-ready', at: [289, 34, 608, 372] },
    ],
    [
      { shot: 'x-reply-ready', at: [0, 0, 1320, 674] },
      { shot: 'x-reply-ready', at: [289, 34, 608, 372], cursor: [839, 338] },
      { shot: 'x-reply-ready', at: [289, 34, 608, 372], cursor: [839, 338], press: true },
    ],
  ],
};

export const PHONE_SCENES: Record<SceneKey, Steps> = {
  feeds: [
    [
      { shot: 'feeds-list-phone', at: [6, 24, 348, 452] },
      { shot: 'feeds-list-phone', at: [6, 24, 348, 452], cursor: [140, 59], press: true },
      { shot: 'feeds-menu-phone', at: [6, 24, 348, 452], cursor: [110, 182] },
      { shot: 'feeds-menu-phone', at: [6, 24, 348, 452], cursor: [110, 251] },
    ],
    [
      { shot: 'feeds-composer-open-phone', at: [6, 212, 348, 452], cursor: [155, 529], press: true },
      { shot: 'feeds-generate-open-phone', at: [6, 108, 348, 452], cursor: [236, 488], press: true },
      { shot: 'feeds-thinking-phone', at: [6, 212, 348, 452] },
      { shot: 'feeds-reply-ready-phone', at: [6, 212, 348, 452], cursor: [318, 537] },
      { shot: 'feeds-reply-ready-phone', at: [6, 212, 348, 452], cursor: [318, 537], press: true },
    ],
    [
      { shot: 'my-replies-phone', at: [6, 8, 348, 452] },
      { shot: 'my-replies-phone', at: [6, 8, 348, 452], cursor: [95, 285] },
      { shot: 'my-replies-phone', at: [6, 8, 348, 452], cursor: [300, 285] },
    ],
  ],
  studio: [
    [
      { shot: 'studio-review-phone', at: [6, -8, 348, 452] },
      { shot: 'studio-review-phone', at: [6, 245, 348, 452] },
    ],
    [
      { shot: 'studio-writers-phone', at: [6, -8, 348, 452] },
      { shot: 'studio-writers-phone', at: [6, -8, 348, 452], cursor: [104, 153], press: true },
    ],
    [
      { shot: 'studio-review-phone', at: [6, -8, 348, 452], cursor: [262, 221], press: true },
      { shot: 'studio-review-scheduled-phone', at: [6, -8, 348, 452] },
      { shot: 'queue-list-phone', at: [6, 0, 348, 452] },
      { shot: 'queue-list-phone', at: [6, 0, 348, 452] },
    ],
  ],
  voice: [
    [
      { shot: 'composer-empty-phone', at: [6, 0, 348, 330], cursor: [229, 238], press: true, say: true },
      { shot: 'composer-recording-1-phone', at: [6, 0, 348, 330], say: true },
      { shot: 'composer-recording-2-phone', at: [6, 0, 348, 330], say: true },
    ],
    [
      { shot: 'composer-recording-3-phone', at: [6, 0, 348, 330], cursor: [297, 172], say: true },
      { shot: 'composer-recording-3-phone', at: [6, 0, 348, 330], cursor: [229, 238], press: true, say: true },
      { shot: 'composer-result-phone', at: [6, 0, 348, 330], say: true },
    ],
    [
      { shot: 'composer-result-phone', at: [6, 0, 348, 330], cursor: [206, 37], say: true },
      { shot: 'composer-result-phone', at: [6, 0, 348, 330], cursor: [206, 37], press: true, say: true },
      { shot: 'queue-list-phone', at: [6, 0, 348, 330], say: true },
    ],
  ],
  analytics: [
    [
      { shot: 'analytics-page-phone', at: [6, 0, 348, 356] },
      { shot: 'analytics-page-phone', at: [6, 0, 348, 356], cursor: [170, 145] },
      { shot: 'analytics-page-phone', at: [6, 0, 348, 356], cursor: [326, 125] },
    ],
    [
      { shot: 'analytics-page-phone', at: [6, 0, 348, 356] },
      { shot: 'analytics-page-phone', at: [6, 242, 348, 356], example: true },
      { shot: 'analytics-page-phone', at: [6, 242, 348, 356], cursor: [308, 490], press: true, example: true },
    ],
    [
      { shot: 'analytics-calendar-phone', at: [6, 0, 348, 356] },
      { shot: 'analytics-calendar-phone', at: [6, 0, 348, 356] },
      { shot: 'analytics-calendar-phone', at: [6, 0, 348, 356], cursor: [330, 132] },
    ],
  ],
  x: [
    [
      { shot: 'x-side-panel-phone', at: [6, 0, 348, 336] },
      { shot: 'x-side-panel-phone', at: [6, 0, 348, 336], cursor: [194, 40] },
      { shot: 'x-side-panel-phone', at: [6, 0, 348, 336], cursor: [236, 281] },
    ],
    [
      { shot: 'x-post-phone', at: [6, 0, 348, 372], cursor: [212, 337] },
      { shot: 'x-post-phone', at: [6, 0, 348, 372], cursor: [212, 337], press: true },
      { shot: 'x-thinking-phone', at: [6, 0, 348, 372] },
      { shot: 'x-reply-ready-phone', at: [6, 0, 348, 372] },
    ],
    [
      { shot: 'x-reply-ready-phone', at: [6, 0, 348, 372] },
      { shot: 'x-reply-ready-phone', at: [6, 0, 348, 372], cursor: [322, 345] },
      { shot: 'x-reply-ready-phone', at: [6, 0, 348, 372], cursor: [322, 345], press: true },
    ],
  ],
};

/* ---------- The hero tour: one short scene per tab, the same length in both widths. ---------- */

export const TOUR_SCENES = {
  feeds: {
    wide: [
      { shot: 'feeds-list-wide', at: [0, 22, 430, 466] },
      { shot: 'feeds-composer-open-wide', at: [0, 22, 430, 488], cursor: [179, 390], press: true },
      { shot: 'feeds-generate-open-wide', at: [0, 22, 430, 488], cursor: [281, 340], press: true },
      { shot: 'feeds-reply-ready-wide', at: [0, 22, 430, 488], cursor: [370, 390] },
      { shot: 'feeds-reply-ready-wide', at: [0, 22, 430, 488], cursor: [370, 390], press: true },
    ],
    phone: [
      { shot: 'feeds-list-phone', at: [6, 12, 348, 460] },
      { shot: 'feeds-composer-open-phone', at: [6, 212, 348, 460], cursor: [155, 529], press: true },
      { shot: 'feeds-generate-open-phone', at: [6, 108, 348, 460], cursor: [236, 488], press: true },
      { shot: 'feeds-reply-ready-phone', at: [6, 212, 348, 460], cursor: [318, 537] },
      { shot: 'feeds-reply-ready-phone', at: [6, 212, 348, 460], cursor: [318, 537], press: true },
    ],
  },
  mentions: {
    wide: [
      { shot: 'mentions-list-wide', at: [0, 0, 430, 430] },
      { shot: 'mentions-list-wide', at: [0, 0, 430, 430], cursor: [150, 195] },
      { shot: 'mentions-list-wide', at: [0, 0, 430, 430], cursor: [150, 195], press: true },
    ],
    phone: [
      { shot: 'mentions-list-phone', at: [6, 8, 348, 460] },
      { shot: 'mentions-list-phone', at: [6, 8, 348, 460], cursor: [196, 203], press: true },
      { shot: 'mentions-reply-ready-phone', at: [6, 8, 348, 460], cursor: [318, 338] },
    ],
  },
  voice: {
    wide: [
      { shot: 'composer-recording-1-wide', at: [0, 0, 430, 268], say: true },
      { shot: 'composer-recording-2-wide', at: [0, 0, 430, 268], say: true },
      { shot: 'composer-recording-3-wide', at: [0, 0, 430, 268], cursor: [299, 238], press: true, say: true },
      { shot: 'composer-result-wide', at: [0, 0, 430, 268] },
      { shot: 'composer-result-wide', at: [0, 0, 430, 268], cursor: [270, 29], press: true },
    ],
    phone: [
      { shot: 'composer-recording-1-phone', at: [6, 0, 348, 360], say: true },
      { shot: 'composer-recording-2-phone', at: [6, 0, 348, 360], say: true },
      { shot: 'composer-recording-3-phone', at: [6, 0, 348, 360], cursor: [229, 238], press: true, say: true },
      { shot: 'composer-result-phone', at: [6, 0, 348, 360], say: true },
      { shot: 'composer-result-phone', at: [6, 0, 348, 360], cursor: [206, 37], press: true, say: true },
    ],
  },
  studio: {
    wide: [
      { shot: 'studio-review-wide', at: [0, 0, 430, 408] },
      { shot: 'studio-review-wide', at: [0, 226, 430, 366] },
      { shot: 'studio-review-wide', at: [0, 226, 430, 366], cursor: [311, 375], press: true },
    ],
    phone: [
      { shot: 'studio-review-phone', at: [6, -8, 348, 460] },
      { shot: 'studio-review-phone', at: [6, -8, 348, 460], cursor: [262, 221], press: true },
      { shot: 'studio-review-scheduled-phone', at: [6, 6, 348, 460] },
    ],
  },
  analytics: {
    wide: [
      { shot: 'analytics-page-wide', at: [0, 0, 430, 360] },
      { shot: 'analytics-page-wide', at: [0, 0, 430, 360], cursor: [229, 134] },
      { shot: 'analytics-page-wide', at: [0, 0, 430, 360], cursor: [318, 335] },
    ],
    phone: [
      { shot: 'analytics-page-phone', at: [0, 0, 360, 476] },
      { shot: 'analytics-page-phone', at: [0, 0, 360, 476], cursor: [170, 145] },
      { shot: 'analytics-page-phone', at: [0, 0, 360, 476], cursor: [262, 440] },
    ],
  },
} satisfies Record<string, { wide: readonly Beat[]; phone: readonly Beat[] }>;
