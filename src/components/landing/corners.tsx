import s from './corners.module.css';

const CORNERS = ['tl', 'tr', 'bl', 'br'] as const;
/** The four hairline marks inside a framed block (the hero, its tour, the closing block). */
export function Corners({ className }: { className?: string }) {
  return CORNERS.map((at) => <span key={at} className={`${s.corner} ${className ?? ''}`} data-at={at} aria-hidden="true" />);
}
