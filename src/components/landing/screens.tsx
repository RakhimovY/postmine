'use client';

import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { useTranslations } from 'next-intl';
import { MousePointer2 } from 'lucide-react';
import { APP_SCREENS, screenVariant, variantPath, type AppScreen } from '@/lib/public-image-variants';
import s from './screens.module.css';

/**
 * Real captures of the app, played as a scene. A beat names the capture, the part of it in view (in the capture's CSS pixels,
 * from card edge to card edge: the window is only as tall as that part) and where the cursor is. `say` is the caption
 * with the speaker's words: 'now' while they talk, 'said' once the recording is over. The parent says the same in text, so the scene itself is decoration. A window that is told its height (the stacked cards
 * on a phone) may be shorter than the part: there it starts at `top`, so what the beat is about stays in view. With `ends` it
 * ends in one of these gaps: the last one it can reach while it starts between `from` and `top`, so no line is cut at its lower edge.
 */
export type Beat = {
  shot: AppScreen;
  at: readonly [x: number, y: number, width: number, height: number];
  top?: number;
  from?: number;
  ends?: readonly number[];
  cursor?: readonly [x: number, y: number];
  press?: boolean;
  say?: 'now' | 'said';
};

/** `eager` is a media query: where it holds, the light capture of the first beat is fetched at once and first. Every other capture waits until it is near the screen. */
export function Screen({ beats, beat, className, eager }: { beats: readonly Beat[]; beat: number; className?: string; eager?: string }) {
  const now = beats[Math.min(beat, beats.length - 1)];
  const width = APP_SCREENS[now.shot][0];
  const [x, y, view, height] = now.at;
  // Lengths of the capture as drawn before the camera's scale; `room` is the height of a window that is told its height.
  const scale = width / view;
  const drawn = (value: number) => `${(value / width) * 100}cqw`;
  const room = `(100cqh - ${now.say ? 1 : 0} * var(--say-room, 0px)) / ${scale}`;
  const top = now.top ?? y;
  const reach = now.ends?.map((end, i) => (i ? `min(${drawn(end)}, (${room} + ${drawn(top - end)}) * 999)` : drawn(end)));
  const start = reach ? `clamp(${drawn(now.from ?? -width)}, max(${reach.join(', ')}) - ${room}, ${drawn(top)})` : drawn(top);
  const lastCursor = beats.slice(0, beat + 1).findLast((item) => item.cursor)?.cursor;
  return (
    <div className={[s.view, className].filter(Boolean).join(' ')} style={{ '--h': height / view } as CSSProperties} aria-hidden="true">
      <div className={s.frame} data-x={now.shot.startsWith('x-') || undefined}>
        <div className={s.crop}>
          <div className={s.layer} style={{ '--k': scale, '--x': -x / width, '--y': drawn(y), '--start': start, '--cx': (lastCursor?.[0] ?? width) / width, '--cy': (lastCursor?.[1] ?? 460) / width } as CSSProperties}>
            {[...new Set(beats.map((item) => item.shot))].map((name) => (
              <span key={name} className={s.shot} data-on={name === now.shot || undefined}>
                {(['light', 'dark'] as const).map((theme) => {
                  const image = screenVariant(name, theme);
                  const webp = variantPath(image, image.widths[0], 'webp');
                  // The eager picture has no plain source: outside its media query nothing of it is fetched.
                  const first = eager !== undefined && name === beats[0].shot && theme === 'light';
                  return (
                    <picture key={theme} className={s.themed} data-theme={theme}>
                      <source type="image/avif" srcSet={variantPath(image, image.widths[0], 'avif')} media={first ? eager : undefined} />
                      {first && <source srcSet={webp} media={eager} />}
                      <img src={first ? undefined : webp} width={image.width} height={image.height} alt="" loading={first ? 'eager' : 'lazy'} fetchPriority={first ? 'high' : undefined} decoding="async" />
                    </picture>
                  );
                })}
              </span>
            ))}
            <span className={s.cursor} data-on={now.cursor ? '' : undefined}>{now.press && <i key={beat} />}<MousePointer2 size={24} /></span>
          </div>
        </div>
      </div>
      {beats.some((item) => item.say) && <p className={s.say}><Spoken said={now.say === 'said'} /></p>}
    </div>
  );
}

export type SpokenLine = { name: string; lang: string; dir: 'ltr' | 'rtl'; text: string };

/**
 * What the speaker says, in the languages of `landing.tour.spoken`, one after another: the language's name, then the phrase
 * word by word. All of them lie in one cell, so the box keeps the size of the largest. Without motion it shows the first.
 * When the words are `said`, the language on screen stays, whole, under the label "You said".
 * `part` keeps only the names or only the phrases, for a card that shows the two in different places.
 * It is decoration: every parent hides it from readers.
 */
export function Spoken({ part, said = false }: { part?: 'name' | 'text'; said?: boolean }) {
  const t = useTranslations('landing.tour');
  const box = useRef<HTMLSpanElement>(null);
  const [last, setLast] = useState<number | null>(null);
  useLayoutEffect(() => {
    const shown = [...box.current!.children].map((line) => Number(getComputedStyle(line).opacity));
    setLast(said ? shown.indexOf(Math.max(...shown)) : null);
  }, [said]);
  return (
    <span ref={box} className={s.spoken} data-said={last === null ? undefined : ''}>
      {(t.raw('spoken') as SpokenLine[]).map(({ name, lang, dir, text }, n) => (
        <span key={lang} data-last={n === last || undefined} style={{ '--n': n } as CSSProperties}>
          {part !== 'text' && <small>{last === null ? t('speaking', { language: name }) : t('said')}</small>}
          {part !== 'name' && <span lang={lang} dir={dir}>{text.split(' ').map((word, i) => <span key={i} style={{ '--i': i } as CSSProperties}>{word} </span>)}</span>}
        </span>
      ))}
    </span>
  );
}

/* ---------- The deck: three steps each, the same length on desktop and on the phone. On a phone every beat of a card has the card's own window shape. ---------- */

type Steps = readonly [readonly Beat[], readonly Beat[], readonly Beat[]];
export type SceneKey = 'feeds' | 'studio' | 'voice' | 'analytics' | 'x';

/** A window never starts inside a card and ends in a gap or between two lines. A cursor rests at the lower right corner of what it points at, so the label stays clear. */
export const DESK_SCENES: Record<SceneKey, Steps> = {
  feeds: [
    [
      { shot: 'feeds-list', at: [-30, 0, 900, 460] },
      { shot: 'feeds-list', at: [-30, 0, 900, 460], cursor: [153, 72], press: true },
      { shot: 'feeds-menu', at: [0, 0, 840, 460], cursor: [120, 202] },
      { shot: 'feeds-menu', at: [0, 0, 840, 460], cursor: [128, 270] },
    ],
    // The reply is a close-up on the hero's narrower capture: there the popover opens over the page's own header, not over the post above.
    [
      { shot: 'feeds-composer-open-wide', at: [-75, 82, 580, 343], cursor: [190, 400], press: true },
      { shot: 'feeds-generate-open-wide', at: [-75, 30, 580, 343], cursor: [394, 349], press: true },
      { shot: 'feeds-reply-ready-wide', at: [-75, 82, 580, 343] },
      { shot: 'feeds-reply-ready-wide', at: [-75, 82, 580, 343], cursor: [390, 398] },
      { shot: 'feeds-reply-ready-wide', at: [-75, 82, 580, 343], cursor: [390, 398], press: true },
    ],
    [
      { shot: 'my-replies', at: [-30, 0, 900, 486] },
      { shot: 'my-replies', at: [0, 0, 840, 486], cursor: [270, 246] },
      { shot: 'my-replies', at: [0, 0, 840, 486], cursor: [530, 246] },
    ],
  ],
  studio: [
    [
      { shot: 'studio-review', at: [-30, 0, 900, 548] },
      { shot: 'studio-review', at: [0, 222, 840, 486] },
    ],
    [
      { shot: 'studio-writers', at: [-30, 0, 900, 306] },
      { shot: 'studio-writers', at: [0, 0, 840, 306], cursor: [684, 113], press: true },
    ],
    [
      { shot: 'studio-review', at: [-30, 0, 900, 548], cursor: [736, 200], press: true },
      { shot: 'studio-review-scheduled', at: [-30, 0, 900, 548] },
      { shot: 'queue-list', at: [-40, 14, 920, 574] },
      { shot: 'queue-list', at: [0, 98, 840, 494] },
    ],
  ],
  voice: [
    [
      { shot: 'composer-empty', at: [0, 0, 840, 272], cursor: [686, 247], press: true, say: 'now' },
      { shot: 'composer-recording-1', at: [0, 0, 840, 272], say: 'now' },
      { shot: 'composer-recording-2', at: [0, 0, 840, 272], say: 'now' },
    ],
    [
      { shot: 'composer-recording-3', at: [390, 112, 450, 160], cursor: [763, 183], say: 'now' },
      { shot: 'composer-recording-3', at: [390, 112, 450, 160], cursor: [686, 247], press: true, say: 'now' },
      { shot: 'composer-result', at: [0, 0, 840, 272], say: 'said' },
    ],
    [
      { shot: 'composer-result', at: [0, 0, 840, 272], cursor: [712, 37], say: 'said' },
      { shot: 'composer-result', at: [0, 0, 840, 272], cursor: [712, 37], press: true, say: 'said' },
      { shot: 'queue-list', at: [-40, 14, 920, 250], say: 'said' },
    ],
  ],
  analytics: [
    [
      { shot: 'analytics-page', at: [-30, -6, 900, 562] },
      { shot: 'analytics-page', at: [0, 0, 840, 512], cursor: [440, 170] },
      { shot: 'analytics-page', at: [0, 0, 840, 512], cursor: [788, 140] },
    ],
    [
      { shot: 'analytics-page', at: [-30, -6, 900, 562] },
      { shot: 'analytics-page', at: [0, 0, 840, 512], cursor: [514, 482] },
      { shot: 'analytics-page', at: [0, 0, 840, 512], cursor: [514, 482], press: true },
    ],
    [
      { shot: 'analytics-calendar', at: [-30, 0, 900, 392] },
      { shot: 'analytics-calendar', at: [0, 8, 840, 372] },
      { shot: 'analytics-calendar', at: [0, 8, 840, 372], cursor: [770, 145] },
    ],
  ],
  x: [
    [
      { shot: 'x-side-panel', at: [76, 0, 900, 466] },
      { shot: 'x-side-panel', at: [76, 0, 900, 466], cursor: [632, 32] },
      { shot: 'x-side-panel', at: [76, 0, 900, 466], cursor: [948, 444] },
    ],
    [
      { shot: 'x-post', at: [58, 38, 526, 330] },
      { shot: 'x-post', at: [58, 38, 526, 330], cursor: [425, 345] },
      { shot: 'x-post', at: [58, 38, 526, 330], cursor: [425, 345], press: true },
      { shot: 'x-reply-ready', at: [58, 38, 526, 330] },
    ],
    [
      { shot: 'x-reply-ready', at: [58, 38, 526, 330] },
      { shot: 'x-reply-ready', at: [58, 38, 526, 330], cursor: [535, 346] },
      { shot: 'x-reply-ready', at: [58, 38, 526, 330], cursor: [535, 346], press: true },
    ],
  ],
};

/** A 360px capture is seen 364 wide, so page headings (and the links of X's sheet) keep 12px from the window edge. `top` is where the shorter window of a stacked card starts. */
export const PHONE_SCENES: Record<SceneKey, Steps> = {
  feeds: [
    [
      { shot: 'feeds-list-phone', at: [-2, 14, 364, 456], top: 28 },
      { shot: 'feeds-list-phone', at: [-2, 14, 364, 456], top: 28, cursor: [292, 71], press: true },
      { shot: 'feeds-menu-phone', at: [-2, 14, 364, 456], top: 28, cursor: [112, 190] },
      { shot: 'feeds-menu-phone', at: [-2, 14, 364, 456], top: 28, cursor: [118, 258] },
    ],
    [
      { shot: 'feeds-composer-open-phone', at: [-2, 213, 364, 456], from: 308, top: 322, ends: [562, 602, 622, 642], cursor: [165, 539], press: true },
      { shot: 'feeds-generate-open-phone', at: [80, 197, 290, 364], top: 325, cursor: [325, 488], press: true },
      { shot: 'feeds-thinking-phone', at: [-2, 213, 364, 456], from: 308, top: 322, ends: [562, 602, 622, 642] },
      { shot: 'feeds-reply-ready-phone', at: [-2, 213, 364, 456], from: 308, top: 322, ends: [562, 602, 622, 642], cursor: [319, 537] },
      { shot: 'feeds-reply-ready-phone', at: [-2, 213, 364, 456], from: 308, top: 322, ends: [562, 602, 622, 642], cursor: [319, 537], press: true },
    ],
    [
      { shot: 'my-replies-phone', at: [-2, -6, 364, 456] },
      { shot: 'my-replies-phone', at: [-2, -6, 364, 456], top: 56, cursor: [216, 294] },
      { shot: 'my-replies-phone', at: [-2, -6, 364, 456], top: 56, cursor: [333, 294] },
    ],
  ],
  studio: [
    [
      { shot: 'studio-review-phone', at: [-2, -7, 364, 456] },
      { shot: 'studio-review-phone', at: [6, 242, 348, 436], from: 232, top: 246, ends: [515, 537, 560, 626] },
    ],
    [
      { shot: 'studio-writers-phone', at: [-2, -7, 364, 456] },
      { shot: 'studio-writers-phone', at: [-2, -7, 364, 456], cursor: [114, 157], press: true },
    ],
    [
      { shot: 'studio-review-phone', at: [-2, -7, 364, 456], cursor: [264, 224] },
      { shot: 'studio-review-phone', at: [-2, -7, 364, 456], cursor: [264, 224], press: true },
      { shot: 'queue-list-phone', at: [-2, 14, 364, 456] },
      { shot: 'queue-list-phone', at: [-2, 14, 364, 456] },
    ],
  ],
  voice: [
    [
      { shot: 'composer-empty-phone', at: [-2, 0, 364, 262], top: 54, ends: [262], cursor: [232, 242], press: true, say: 'now' },
      { shot: 'composer-recording-1-phone', at: [-2, 0, 364, 262], top: 54, ends: [262], say: 'now' },
      { shot: 'composer-recording-2-phone', at: [-2, 0, 364, 262], top: 54, ends: [262], say: 'now' },
    ],
    [
      { shot: 'composer-recording-3-phone', at: [-2, 0, 364, 262], top: 54, ends: [262], cursor: [312, 180], say: 'now' },
      { shot: 'composer-recording-3-phone', at: [-2, 0, 364, 262], top: 54, ends: [262], cursor: [232, 242], press: true, say: 'now' },
      { shot: 'composer-result-phone', at: [-2, 0, 364, 262], top: 54, ends: [262], say: 'said' },
    ],
    [
      { shot: 'composer-result-phone', at: [-2, 0, 364, 262], top: 8, ends: [212, 262], cursor: [231, 37], say: 'said' },
      { shot: 'composer-result-phone', at: [-2, 0, 364, 262], top: 8, ends: [212, 262], cursor: [231, 37], press: true, say: 'said' },
      { shot: 'queue-list-phone', at: [-2, 0, 364, 268], top: 14, ends: [216, 268, 305], say: 'said' },
    ],
  ],
  analytics: [
    [
      { shot: 'analytics-page-phone', at: [-2, 0, 364, 354], top: 8, ends: [240, 282, 315, 354] },
      { shot: 'analytics-page-phone', at: [-2, 0, 364, 354], top: 8, ends: [240, 282, 315, 354], cursor: [170, 150] },
      { shot: 'analytics-page-phone', at: [-2, 0, 364, 354], top: 8, ends: [240, 282, 315, 354], cursor: [326, 125] },
    ],
    [
      { shot: 'analytics-page-phone', at: [-2, 0, 364, 354], top: 8, ends: [240, 282, 315, 354] },
      { shot: 'analytics-page-phone', at: [-2, 242, 364, 282], from: 242, top: 246, ends: [516, 524], cursor: [322, 498] },
      { shot: 'analytics-page-phone', at: [-2, 242, 364, 282], from: 242, top: 246, ends: [516, 524], cursor: [322, 498], press: true },
    ],
    [
      { shot: 'analytics-calendar-phone', at: [-2, 0, 364, 330], from: -12, top: 8, ends: [272, 304, 330] },
      { shot: 'analytics-calendar-phone', at: [-2, 0, 364, 330], from: -12, top: 8, ends: [272, 304, 330] },
      { shot: 'analytics-calendar-phone', at: [-2, 0, 364, 330], from: -12, top: 8, ends: [272, 304, 330], cursor: [330, 142] },
    ],
  ],
  x: [
    [
      { shot: 'x-side-panel-phone', at: [-2, -12, 364, 356], top: 8, ends: [320, 345, 367, 405, 443] },
      { shot: 'x-side-panel-phone', at: [-2, -12, 364, 356], top: 8, ends: [320, 345, 367, 405, 443], cursor: [194, 46] },
      { shot: 'x-side-panel-phone', at: [-2, -12, 364, 356], top: 8, ends: [320, 345, 367, 405, 443], cursor: [236, 298] },
    ],
    [
      { shot: 'x-post-phone', at: [-2, -3, 364, 356], top: 60 },
      { shot: 'x-post-phone', at: [-2, -3, 364, 356], top: 60, cursor: [223, 327] },
      { shot: 'x-post-phone', at: [-2, -3, 364, 356], top: 60, cursor: [223, 327], press: true },
      { shot: 'x-reply-ready-phone', at: [-2, -3, 364, 356], top: 60 },
    ],
    [
      { shot: 'x-reply-ready-phone', at: [-2, -3, 364, 356], top: 60 },
      { shot: 'x-reply-ready-phone', at: [-2, -3, 364, 356], top: 60, cursor: [336, 328] },
      { shot: 'x-reply-ready-phone', at: [-2, -3, 364, 356], top: 60, cursor: [336, 328], press: true },
    ],
  ],
};

/* ---------- The hero tour: one short scene per tab, the same length in both widths. ---------- */

export const TOUR_SCENES = {
  feeds: {
    wide: [
      { shot: 'feeds-list-wide', at: [-32, 22, 494, 466] },
      { shot: 'feeds-composer-open-wide', at: [0, 22, 430, 402], cursor: [190, 400], press: true },
      { shot: 'feeds-generate-open-wide', at: [0, 22, 430, 402], cursor: [394, 349], press: true },
      { shot: 'feeds-reply-ready-wide', at: [0, 22, 430, 402], cursor: [390, 398] },
      { shot: 'feeds-reply-ready-wide', at: [0, 22, 430, 402], cursor: [390, 398], press: true },
    ],
    phone: [
      { shot: 'feeds-list-phone', at: [-2, 28, 364, 442] },
      { shot: 'feeds-composer-open-phone', at: [-2, 213, 364, 456], cursor: [165, 539], press: true },
      { shot: 'feeds-generate-open-phone', at: [80, 197, 262, 308], cursor: [318, 487], press: true },
      { shot: 'feeds-reply-ready-phone', at: [-2, 213, 364, 456], cursor: [319, 537] },
      { shot: 'feeds-reply-ready-phone', at: [-2, 213, 364, 456], cursor: [319, 537], press: true },
    ],
  },
  mentions: {
    wide: [
      { shot: 'mentions-list-wide', at: [-12, 0, 454, 430] },
      { shot: 'mentions-list-wide', at: [-12, 0, 454, 430], cursor: [327, 209] },
      { shot: 'mentions-list-wide', at: [-12, 0, 454, 430], cursor: [327, 209], press: true },
    ],
    phone: [
      { shot: 'mentions-list-phone', at: [-2, 0, 364, 470] },
      { shot: 'mentions-list-phone', at: [-2, 0, 364, 470], cursor: [255, 209], press: true },
      { shot: 'mentions-reply-ready-phone', at: [-2, 0, 364, 470], cursor: [319, 338] },
    ],
  },
  voice: {
    wide: [
      { shot: 'composer-recording-1-wide', at: [0, 0, 430, 268], say: 'now' },
      { shot: 'composer-recording-2-wide', at: [0, 0, 430, 268], say: 'now' },
      { shot: 'composer-recording-3-wide', at: [0, 0, 430, 268], cursor: [308, 247], press: true, say: 'now' },
      { shot: 'composer-result-wide', at: [0, 0, 430, 268], say: 'said' },
      { shot: 'composer-result-wide', at: [0, 0, 430, 268], cursor: [300, 37], press: true, say: 'said' },
    ],
    phone: [
      { shot: 'composer-recording-1-phone', at: [-2, 0, 364, 272], say: 'now' },
      { shot: 'composer-recording-2-phone', at: [-2, 0, 364, 272], say: 'now' },
      { shot: 'composer-recording-3-phone', at: [-2, 0, 364, 272], cursor: [238, 247], press: true, say: 'now' },
      { shot: 'composer-result-phone', at: [-2, 0, 364, 272], say: 'said' },
      { shot: 'composer-result-phone', at: [-2, 0, 364, 272], cursor: [231, 37], press: true, say: 'said' },
    ],
  },
  studio: {
    wide: [
      { shot: 'studio-review-wide', at: [-8, 0, 446, 408] },
      { shot: 'studio-review-wide', at: [0, 226, 430, 366] },
      { shot: 'studio-review-wide', at: [0, 226, 430, 366], cursor: [334, 386], press: true },
    ],
    phone: [
      { shot: 'studio-review-phone', at: [-2, 0, 364, 449] },
      { shot: 'studio-review-phone', at: [-2, 0, 364, 449], cursor: [264, 224], press: true },
      { shot: 'studio-review-scheduled-phone', at: [-2, 0, 364, 429] },
    ],
  },
  analytics: {
    wide: [
      { shot: 'analytics-page-wide', at: [-8, 0, 446, 360] },
      { shot: 'analytics-page-wide', at: [-8, 0, 446, 360], cursor: [229, 140] },
      { shot: 'analytics-page-wide', at: [-8, 0, 446, 360], cursor: [338, 338] },
    ],
    phone: [
      { shot: 'analytics-page-phone', at: [-2, 0, 364, 356] },
      { shot: 'analytics-page-phone', at: [-2, 0, 364, 356], cursor: [170, 150] },
      { shot: 'analytics-page-phone', at: [-2, 0, 364, 356], cursor: [164, 334] },
    ],
  },
} satisfies Record<string, { wide: readonly Beat[]; phone: readonly Beat[] }>;
