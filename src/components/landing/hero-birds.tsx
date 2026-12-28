'use client';

import { useEffect, useRef, type CSSProperties, type RefObject } from 'react';
import { HERO_BIRDS, variantSrc, variantSrcSet } from '@/lib/public-image-variants';
import { MOBILE_QUERY } from '@/components/ui/mobile-query';
import { useLive } from './use-live';
import s from './hero.module.css';

const BIRDS = [
  { art: HERO_BIRDS.glide, style: { '--size': '136px', '--top': '2%', '--left': '-2%', '--turn': '-6deg', '--flip': -1, '--delay': '0s' } },
  { art: HERO_BIRDS.rise, style: { '--size': '112px', '--top': '76%', '--left': '78%', '--turn': '4deg', '--delay': '-2s' } },
  { art: HERO_BIRDS.soar, style: { '--size': '96px', '--top': '4%', '--left': '72%', '--turn': '-24deg', '--delay': '-3.4s' } },
] as const;
const REACH = 240;
const FIRST_FLIGHT = 1500;
const FLIGHT_EVERY = 4000;

/** Paper birds around the headline: they lean away from the pointer, and now and then one dives into the button. */
export function HeroBirds({ area, target }: { area: RefObject<HTMLElement | null>; target: RefObject<HTMLElement | null> }) {
  const root = useRef<HTMLDivElement>(null);
  const live = useLive(root);

  useEffect(() => {
    const field = area.current;
    const birds = [...(root.current?.children ?? [])] as HTMLElement[];
    // On a phone every flight to the button crosses the copy. Keep the gentle CSS hover.
    if (!live || !field || window.matchMedia(MOBILE_QUERY).matches) return;
    const lean = (event: PointerEvent) => {
      for (const bird of birds) {
        const box = bird.getBoundingClientRect();
        const dx = box.left + box.width / 2 - event.clientX;
        const dy = box.top + box.height / 2 - event.clientY;
        const distance = Math.hypot(dx, dy) || 1;
        const push = Math.max(0, 1 - distance / REACH) * 46;
        const inner = bird.firstElementChild as HTMLElement;
        inner.style.translate = `${((dx / distance) * push).toFixed(1)}px ${((dy / distance) * push).toFixed(1)}px`;
        inner.style.rotate = `${((dx / distance) * push * 0.3).toFixed(1)}deg`;
      }
    };
    field.addEventListener('pointermove', lean);

    let next = 0;
    let flight: Animation | undefined;
    const fly = () => {
      const actions = target.current;
      const button = actions?.querySelector('.btn');
      if (!actions || !button) return;
      const bird = birds[next++ % birds.length];
      const from = bird.getBoundingClientRect();
      const to = button.getBoundingClientRect();
      const x = to.left + to.width / 2 - from.left - from.width / 2;
      const y = to.top + to.height / 2 - from.top - from.height / 2;
      flight = bird.animate([
        { transform: 'none', easing: 'ease-out' },
        { transform: `translate(${x * 0.2}px, ${y * 0.2 - 46}px) rotate(-10deg)`, offset: 0.35, easing: 'ease-in' },
        { transform: `translate(${x}px, ${y}px) rotate(14deg) scale(0.18)`, opacity: 1, offset: 0.97 },
        { transform: `translate(${x}px, ${y}px) scale(0)`, opacity: 0 },
      ], { duration: 1250 });
      flight.onfinish = () => {
        actions.toggleAttribute('data-gulp', true);
        window.setTimeout(() => actions.removeAttribute('data-gulp'), 560);
        bird.animate([{ opacity: 0, transform: 'translateY(-40px) scale(0.7)' }, { opacity: 1, transform: 'none' }], { duration: 900, delay: 500, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'backwards' });
      };
    };
    const first = window.setTimeout(fly, FIRST_FLIGHT);
    const timer = window.setInterval(fly, FLIGHT_EVERY);
    return () => {
      field.removeEventListener('pointermove', lean);
      window.clearTimeout(first);
      window.clearInterval(timer);
      flight?.cancel();
    };
  }, [live, area, target]);

  return (
    <div className={s.birds} ref={root} data-live={live} aria-hidden="true">
      {BIRDS.map(({ art, style }) => (
        <div key={art.base} className={s.bird} style={style as CSSProperties}>
          <span>
            <picture>
              <source type="image/avif" srcSet={variantSrcSet(art, 'avif')} sizes="136px" />
              <img src={variantSrc(art, 'webp')} srcSet={variantSrcSet(art, 'webp')} sizes="136px" width={art.width} height={art.height} alt="" />
            </picture>
          </span>
        </div>
      ))}
    </div>
  );
}
