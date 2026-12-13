'use client';

import { useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { Play } from 'lucide-react';
import styles from './blog.module.css';

const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;

/** Figure: a product screenshot in its bordered frame. Plain image: no link, no zoom, no caption; the alt text describes it. */
export function Figure({ src, alt }: { src: string; alt: string }) {
  return (
    <figure className={styles.figure} data-blog-block="figure">
      <div className={styles.figureFrame}>
        <img className={styles.figureImage} src={src} alt={alt} loading="lazy" />
      </div>
    </figure>
  );
}

/** Lite YouTube embed: a thumbnail until the reader clicks, then the iframe. Renders nothing until the video ID is set. */
export function Video({ id, title }: { id: string; title: string }) {
  const [playing, setPlaying] = useState(false);
  if (!YOUTUBE_ID.test(id)) return null;
  if (playing) {
    return (
      <div className={styles.video} data-blog-block="video">
        <iframe
          className={styles.videoFrame}
          src={`https://www.youtube-nocookie.com/embed/${id}?autoplay=1`}
          title={title}
          allow="accelerometer; autoplay; clipboard-write; encrypted-media; picture-in-picture"
          allowFullScreen
        />
      </div>
    );
  }
  return (
    <div className={styles.video} data-blog-block="video">
      <a
        className={styles.videoPoster}
        href={`https://www.youtube-nocookie.com/watch?v=${id}`}
        onClick={(event) => {
          event.preventDefault();
          setPlaying(true);
        }}
      >
        <img className={styles.videoThumb} src={`https://i.ytimg.com/vi/${id}/hqdefault.jpg`} alt="" loading="lazy" />
        <span className={styles.videoPlay} aria-hidden="true">
          <Play />
        </span>
        <span className={styles.videoLabel}>Play video: {title}</span>
      </a>
    </div>
  );
}

/* The divider stays between these shares so each side keeps a readable width. */
const MIN_SPLIT = 20;
const MAX_SPLIT = 80;

/** Works and Avoid as one comparison: drag the vertical divider (pointer or touch), or move it with the arrow keys.
 *  Each side's text sits inside its own half and reflows as the divider moves; on phone the lists stack. */
export function ProsConsSlider({ pros, cons }: { pros: string[]; cons: string[] }) {
  const [position, setPosition] = useState(50);
  const stage = useRef<HTMLDivElement>(null);
  const clamp = (value: number) => Math.min(MAX_SPLIT, Math.max(MIN_SPLIT, value));
  const place = (clientX: number) => {
    const box = stage.current?.getBoundingClientRect();
    if (!box) return;
    setPosition(clamp(((clientX - box.left) / box.width) * 100));
  };
  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 10 : 2;
    if (event.key === 'ArrowLeft') setPosition((value) => clamp(value - step));
    else if (event.key === 'ArrowRight') setPosition((value) => clamp(value + step));
    else if (event.key === 'Home') setPosition(MIN_SPLIT);
    else if (event.key === 'End') setPosition(MAX_SPLIT);
    else return;
    event.preventDefault();
  };
  return (
    <figure className={styles.compare} data-blog-block="pros-cons">
      <div
        ref={stage}
        className={styles.compareStage}
        style={{ '--split': `${position}%` } as CSSProperties}
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          place(event.clientX);
        }}
        onPointerMove={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId)) place(event.clientX);
        }}
      >
        <div className={styles.compareWorks}>
          <p className={styles.compareHead}>Works</p>
          <ul>
            {pros.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
        <div className={styles.compareAvoid}>
          <p className={styles.compareHead}>Avoid</p>
          <ul>
            {cons.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
        <div
          role="slider"
          tabIndex={0}
          aria-label="Compare the Avoid reply with the Works reply"
          aria-valuemin={MIN_SPLIT}
          aria-valuemax={MAX_SPLIT}
          aria-valuenow={Math.round(position)}
          className={styles.compareDivider}
          style={{ left: `${position}%` }}
          onKeyDown={onKey}
        />
      </div>
    </figure>
  );
}
