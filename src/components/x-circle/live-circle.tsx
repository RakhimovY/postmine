'use client';

import type { CSSProperties } from 'react';
import { layoutCircle } from '@/lib/x-circle/layout';
import type { Member, Person } from '@/lib/x-circle/types';
import styles from './x-circle.module.css';

/** Layout units of the 1200-wide canvas per 1% of the square (the view is sized in cqw). */
const UNIT = 12;
/** Every node is laid out at this base width and scaled to its ring's diameter. */
const BASE = 120;

type NodeStyle = CSSProperties & Record<'--x' | '--y' | '--s', string>;

// Server and browser trigonometry can differ in the last digits; rounding keeps the saved-link
// view identical on both sides of hydration.
const round = (value: number) => Math.round(value * 1000) / 1000;

function nodeStyle(x: number, y: number, d: number): NodeStyle {
  return { '--x': `${round((x - BASE / 2) / UNIT)}cqw`, '--y': `${round((y - BASE / 2) / UNIT)}cqw`, '--s': String(round(d / BASE)) };
}

// CORS-mode load (pbs.twimg.com answers it): the cached image is then reusable by the canvas
// picture, which draws the same avatars and waits for each at most IMAGE_WAIT_MS.
function Avatar({ person }: { person: Person }) {
  return person.avatar
    // eslint-disable-next-line @next/next/no-img-element -- provider avatar (pbs.twimg.com), not a Next-optimizable local file
    ? <img src={person.avatar} alt="" draggable={false} crossOrigin="anonymous" />
    : <span aria-hidden="true">{person.handle.charAt(0).toUpperCase()}</span>;
}



export function LiveCircle({ owner, members, label }: { owner: Person; members: Member[]; label: string }) {
  const layout = layoutCircle(members);
  const labels = new Map(layout.labels.map((item) => [item.rank, item]));
  return (
    <div className={styles.live} role="img" aria-label={label} data-testid="x-circle-live">
      {layout.nodes.map((node) => {
        const member = members[node.rank - 1];
        const pill = labels.get(node.rank);
        const scale = node.d / BASE;
        return (
          <div key={member.handle.toLowerCase()} className={styles.liveNode} style={nodeStyle(node.x, node.y, node.d)} data-handle={member.handle}>
            <div className={styles.livePop}>
              <Avatar person={member} />
              {pill && (
                <b style={{ fontSize: `${round(pill.fontSize / UNIT / scale)}cqw` }}>
                  <i style={{ maxWidth: `${round(pill.maxTextWidth / scale / UNIT)}cqw` }}>@{member.handle}</i>
                </b>
              )}
            </div>
          </div>
        );
      })}
      <div className={`${styles.liveNode} ${styles.liveOwner}`} style={nodeStyle(layout.center.x, layout.center.y, layout.center.d)}>
        <div className={styles.livePop}>
          <Avatar person={owner} />
        </div>
      </div>
    </div>
  );
}
