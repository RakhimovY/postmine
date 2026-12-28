'use client';

import type { CSSProperties } from 'react';
import { MousePointer2 } from 'lucide-react';
import { APP_SCREENS, PHONE_SCREEN_WIDTH, screenVariant, variantPath, type AppScreen } from '@/lib/public-image-variants';
import s from './screens.module.css';

/**
 * Real captures of the app, played as a scene. A beat names the capture, the part of it in view (left, top and width in the
 * capture's CSS pixels) and where the cursor is. The parent says the same in text, so the scene itself is decoration.
 */
export type Beat = { shot: AppScreen; at: readonly [x: number, y: number, width: number]; cursor?: readonly [x: number, y: number]; press?: boolean; say?: boolean };

export function Screen({ beats, beat, phone = false, say, className }: { beats: readonly Beat[]; beat: number; phone?: boolean; say?: string; className?: string }) {
  const now = beats[Math.min(beat, beats.length - 1)];
  const width = phone ? PHONE_SCREEN_WIDTH : APP_SCREENS[now.shot][0];
  const [x, y, view] = now.at;
  const lastCursor = beats.slice(0, beat + 1).findLast((item) => item.cursor)?.cursor;
  return (
    <div className={[s.view, className].filter(Boolean).join(' ')} data-x={now.shot.startsWith('x-') || undefined} aria-hidden="true">
      <div className={s.layer} style={{ '--k': width / view, '--x': -x / width, '--y': -y / width, '--cx': (lastCursor?.[0] ?? width) / width, '--cy': (lastCursor?.[1] ?? 460) / width } as CSSProperties}>
        {[...new Set(beats.map((item) => item.shot))].map((name) => (
          <span key={name} className={s.shot} data-on={name === now.shot || undefined}>
            {(['light', 'dark'] as const).map((theme) => {
              const image = screenVariant(name, theme, phone);
              return (
                <picture key={theme} data-theme={theme}>
                  <source type="image/avif" srcSet={variantPath(image, image.widths[0], 'avif')} />
                  <img src={variantPath(image, image.widths[0], 'webp')} width={image.width} height={image.height} alt="" loading="lazy" decoding="async" />
                </picture>
              );
            })}
          </span>
        ))}
        <span className={s.cursor} data-on={now.cursor ? '' : undefined}>{now.press && <i key={beat} />}<MousePointer2 size={24} /></span>
      </div>
      {say && <p className={s.say} data-on={now.say || undefined}>{say}</p>}
    </div>
  );
}

/* ---------- The scenes: three steps each, the same length on desktop and on the phone. ---------- */

type Steps = readonly [readonly Beat[], readonly Beat[], readonly Beat[]];
export type SceneKey = 'feeds' | 'studio' | 'voice' | 'analytics' | 'x';

export const DESK_SCENES: Record<SceneKey, Steps> = {
  feeds: [
    [
      { shot: 'feeds-list', at: [0, 0, 840] },
      { shot: 'feeds-list', at: [0, 20, 680], cursor: [96, 70], press: true },
      { shot: 'feeds-menu', at: [0, 20, 680], cursor: [96, 200] },
      { shot: 'feeds-menu', at: [0, 20, 640], cursor: [96, 268] },
    ],
    [
      { shot: 'feeds-generate-open', at: [0, 180, 840], cursor: [240, 519] },
      { shot: 'feeds-generate-open', at: [150, 180, 560], cursor: [378, 469], press: true },
      { shot: 'feeds-thinking', at: [20, 240, 640] },
      { shot: 'feeds-reply-ready', at: [20, 240, 820], cursor: [763, 519] },
      { shot: 'feeds-reply-ready', at: [20, 240, 820], cursor: [763, 519], press: true },
    ],
    [
      { shot: 'my-replies', at: [0, 0, 840] },
      { shot: 'my-replies', at: [0, 130, 640], cursor: [270, 232] },
      { shot: 'my-replies', at: [0, 130, 640], cursor: [530, 232] },
    ],
  ],
  studio: [
    [
      { shot: 'studio-review', at: [0, 0, 840] },
      { shot: 'studio-review', at: [0, 130, 840] },
      { shot: 'studio-review', at: [0, 255, 840] },
    ],
    [
      { shot: 'studio-writers', at: [0, 0, 840] },
      { shot: 'studio-writers', at: [0, 0, 560] },
      { shot: 'studio-writers', at: [280, 0, 560], cursor: [649, 102], press: true },
    ],
    [
      { shot: 'studio-review', at: [0, 0, 840], cursor: [706, 188] },
      { shot: 'studio-review', at: [230, 20, 600], cursor: [706, 188], press: true },
      { shot: 'studio-review-scheduled', at: [0, 0, 840] },
      { shot: 'queue-list', at: [0, 20, 840] },
      { shot: 'queue-list', at: [0, 90, 640] },
    ],
  ],
  voice: [
    [
      { shot: 'composer-empty', at: [0, 0, 840], cursor: [680, 242] },
      { shot: 'composer-empty', at: [0, 0, 840], cursor: [680, 242], press: true },
      { shot: 'composer-recording', at: [0, 0, 840], say: true },
      { shot: 'composer-recording', at: [0, 0, 840], say: true },
    ],
    [
      { shot: 'composer-recording', at: [330, 50, 500], cursor: [752, 176], say: true },
      { shot: 'composer-recording', at: [330, 50, 500], cursor: [680, 242], press: true, say: true },
      { shot: 'composer-result', at: [0, 20, 620] },
    ],
    [
      { shot: 'composer-result', at: [0, 0, 840], cursor: [684, 29] },
      { shot: 'composer-result', at: [240, 0, 600], cursor: [684, 29], press: true },
      { shot: 'composer-scheduled', at: [0, 0, 840] },
      { shot: 'queue-list', at: [0, 60, 640] },
    ],
  ],
  analytics: [
    [
      { shot: 'analytics-page', at: [0, 0, 840] },
      { shot: 'analytics-page', at: [10, 30, 820], cursor: [440, 170] },
      { shot: 'analytics-page', at: [10, 30, 820], cursor: [788, 140] },
    ],
    [
      { shot: 'analytics-page', at: [0, 88, 840] },
      { shot: 'analytics-page', at: [0, 230, 580] },
      { shot: 'analytics-page', at: [0, 230, 580], cursor: [498, 480], press: true },
    ],
    [
      { shot: 'analytics-calendar', at: [0, 0, 840] },
      { shot: 'analytics-calendar', at: [0, 30, 640] },
      { shot: 'analytics-calendar', at: [200, 60, 640], cursor: [770, 145] },
    ],
  ],
  x: [
    [
      { shot: 'x-side-panel', at: [0, 0, 1320] },
      { shot: 'x-side-panel', at: [760, 0, 560], cursor: [1000, 34] },
      { shot: 'x-side-panel', at: [760, 370, 560], cursor: [1250, 557] },
    ],
    [
      { shot: 'x-post', at: [240, 40, 660], cursor: [715, 361] },
      { shot: 'x-post', at: [240, 40, 660], cursor: [715, 361], press: true },
      { shot: 'x-generate-open', at: [330, 330, 720], cursor: [860, 667] },
      { shot: 'x-generate-open', at: [330, 330, 720], cursor: [860, 667], press: true },
      { shot: 'x-thinking', at: [240, 40, 760] },
      { shot: 'x-reply-ready', at: [240, 40, 660] },
    ],
    [
      { shot: 'x-reply-ready', at: [0, 0, 1320] },
      { shot: 'x-reply-ready', at: [240, 40, 660], cursor: [818, 361] },
      { shot: 'x-reply-ready', at: [240, 40, 660], cursor: [818, 361], press: true },
    ],
  ],
};

export const PHONE_SCENES: Record<SceneKey | 'mentions', Steps> = {
  feeds: [
    [
      { shot: 'feeds-list', at: [0, 0, 360] },
      { shot: 'feeds-list', at: [5, 20, 350], cursor: [140, 59], press: true },
      { shot: 'feeds-menu', at: [5, 20, 350], cursor: [110, 182] },
      { shot: 'feeds-menu', at: [5, 20, 350], cursor: [110, 251] },
    ],
    [
      { shot: 'feeds-generate-open', at: [0, 190, 360], cursor: [155, 529] },
      { shot: 'feeds-generate-open', at: [0, 190, 360], cursor: [211, 480], press: true },
      { shot: 'feeds-thinking', at: [0, 215, 360] },
      { shot: 'feeds-reply-ready', at: [0, 215, 360], cursor: [302, 529] },
      { shot: 'feeds-reply-ready', at: [0, 215, 360], cursor: [302, 529], press: true },
    ],
    [
      { shot: 'my-replies', at: [0, 0, 360] },
      { shot: 'my-replies', at: [5, 60, 350], cursor: [95, 285] },
      { shot: 'my-replies', at: [5, 60, 350], cursor: [300, 285] },
    ],
  ],
  mentions: [
    [
      { shot: 'mentions-list', at: [0, 0, 360] },
      { shot: 'mentions-list', at: [0, 0, 360], cursor: [164, 195] },
      { shot: 'mentions-list', at: [0, 0, 360], cursor: [164, 195], press: true },
    ],
    [{ shot: 'mentions-reply-ready', at: [0, 0, 360] }],
    [
      { shot: 'mentions-reply-ready', at: [6, 30, 346], cursor: [302, 330] },
      { shot: 'mentions-reply-ready', at: [6, 30, 346], cursor: [302, 330], press: true },
    ],
  ],
  studio: [
    [
      { shot: 'studio-review', at: [0, 0, 360] },
      { shot: 'studio-review', at: [0, 130, 360] },
      { shot: 'studio-review', at: [0, 290, 360] },
    ],
    [
      { shot: 'studio-writers', at: [0, 0, 360] },
      { shot: 'studio-writers', at: [6, 0, 340] },
      { shot: 'studio-writers', at: [6, 0, 340], cursor: [80, 145], press: true },
    ],
    [
      { shot: 'studio-review', at: [0, 0, 360], cursor: [241, 213] },
      { shot: 'studio-review', at: [8, 30, 344], cursor: [241, 213], press: true },
      { shot: 'studio-review-scheduled', at: [0, 0, 360] },
      { shot: 'queue-list', at: [0, 0, 360] },
      { shot: 'queue-list', at: [10, 80, 340] },
    ],
  ],
  voice: [
    [
      { shot: 'composer-empty', at: [0, 0, 360], cursor: [229, 238] },
      { shot: 'composer-empty', at: [0, 0, 360], cursor: [229, 238], press: true },
      { shot: 'composer-recording', at: [0, 0, 360], say: true },
      { shot: 'composer-recording', at: [20, 40, 335], say: true },
    ],
    [
      { shot: 'composer-recording', at: [60, 60, 290], cursor: [297, 172], say: true },
      { shot: 'composer-recording', at: [60, 60, 290], cursor: [229, 238], press: true, say: true },
      { shot: 'composer-result', at: [0, 0, 360] },
    ],
    [
      { shot: 'composer-result', at: [0, 0, 360], cursor: [185, 29] },
      { shot: 'composer-result', at: [0, 0, 360], cursor: [185, 29], press: true },
      { shot: 'queue-list', at: [0, 0, 360] },
    ],
  ],
  analytics: [
    [
      { shot: 'analytics-page', at: [0, 0, 360] },
      { shot: 'analytics-page', at: [10, 20, 340], cursor: [170, 145] },
      { shot: 'analytics-page', at: [10, 20, 340], cursor: [326, 125] },
    ],
    [
      { shot: 'analytics-page', at: [0, 100, 360] },
      { shot: 'analytics-page', at: [6, 190, 348] },
      { shot: 'analytics-page', at: [6, 190, 348], cursor: [308, 490], press: true },
    ],
    [
      { shot: 'analytics-calendar', at: [0, 0, 360] },
      { shot: 'analytics-calendar', at: [10, 20, 340] },
      { shot: 'analytics-calendar', at: [10, 20, 340], cursor: [330, 132] },
    ],
  ],
  x: [
    [
      { shot: 'x-side-panel', at: [0, 0, 360] },
      { shot: 'x-side-panel', at: [0, 120, 360] },
      { shot: 'x-side-panel', at: [0, 240, 360] },
    ],
    [
      { shot: 'x-post', at: [0, 0, 360], cursor: [212, 337] },
      { shot: 'x-post', at: [0, 0, 360], cursor: [212, 337], press: true },
      { shot: 'x-generate-open', at: [0, 245, 360], cursor: [140, 643] },
      { shot: 'x-generate-open', at: [0, 245, 360], cursor: [140, 643], press: true },
      { shot: 'x-thinking', at: [0, 0, 360] },
      { shot: 'x-reply-ready', at: [0, 0, 360] },
    ],
    [
      { shot: 'x-reply-ready', at: [0, 0, 360] },
      { shot: 'x-reply-ready', at: [7, 20, 345], cursor: [305, 337] },
      { shot: 'x-reply-ready', at: [7, 20, 345], cursor: [305, 337], press: true },
    ],
  ],
};
