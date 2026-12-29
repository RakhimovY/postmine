


import { join } from 'node:path';
import { ImageResponse } from 'next/og';
import type { ReactElement } from 'react';
import sharp from 'sharp';

import { BASE } from '@/lib/seo-alternates';
import { safeAvatarUrl } from '@/lib/x-circle/fxtwitter';
import { layoutCircle } from '@/lib/x-circle/layout';
import { savedCircleFromParam, type SavedCircle } from '@/lib/x-circle/server/shares';

export const runtime = 'nodejs';

const WIDTH = 1200;
const HEIGHT = 630;
/** The circle is laid out on the 1200px PNG canvas and scaled into the left 630px square. */
const SCALE = HEIGHT / 1200;
const MEMBER_COUNT = 24;
const AVATAR_TIMEOUT_MS = 4000;
/** Decoded avatar side: the owner disc (the largest) is about 150px on the card. */
const AVATAR_PX = 200;
const INK = '#E7E9EA';
const INK_MUTED = 'rgba(231, 233, 234, 0.78)';
const OWNER_RING = '#3FD68C';
const MEMBER_RING = 'rgba(255, 255, 255, 0.95)';
const PLACEHOLDER_FILL = 'rgba(231, 233, 234, 0.16)';
const LINK = `${new URL(BASE).host}/x-circle`;
const CACHE_CONTROL = 'public, max-age=86400, s-maxage=86400, immutable';

// Literal project-root paths, so the build traces the files into the function bundle.
const ASSETS = {
  mark: join(process.cwd(), 'public/brand/tunnel-light/mark-512.png'),
  hug: join(process.cwd(), 'public/x-circle/paper-hug.webp'),
  wave: join(process.cwd(), 'public/x-circle/paper-wave.webp'),
};

/** Satori draws PNG and JPEG only, so a WebP file is decoded here. */
async function publicImage(path: string): Promise<string> {
  return `data:image/png;base64,${(await sharp(path).png().toBuffer()).toString('base64')}`;
}

/**
 * The avatar as a data URI, or null when it cannot be loaded (drawn as an initial disc). The
 * bytes are decoded here: one undecodable image would otherwise fail the whole card.
 */
async function loadAvatar(url: string): Promise<string | null> {
  const src = safeAvatarUrl(url);
  if (!src) return null;
  try {
    const response = await fetch(src, { signal: AbortSignal.timeout(AVATAR_TIMEOUT_MS) });
    if (!response.ok) return null;
    const jpeg = await sharp(Buffer.from(await response.arrayBuffer())).resize(AVATAR_PX, AVATAR_PX).jpeg().toBuffer();
    return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
  } catch {
    return null;
  }
}

function Disc({ x, y, d, ring, src, initial }: { x: number; y: number; d: number; ring: string; src?: string | null; initial?: string }) {
  const border = Math.max(2, 0.035 * d);
  return (
    <div
      style={{
        position: 'absolute',
        left: x - d / 2,
        top: y - d / 2,
        width: d,
        height: d,
        borderRadius: d / 2,
        border: `${border}px solid ${ring}`,
        background: PLACEHOLDER_FILL,
        overflow: 'hidden',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      {src ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={src} width={d - 2 * border} height={d - 2 * border} style={{ objectFit: 'cover' }} alt="" />
      ) : initial ? (
        <div style={{ color: INK, fontSize: Math.round(d * 0.42), lineHeight: 1 }}>{initial}</div>
      ) : null}
    </div>
  );
}

function Card({ circle, title, subtitle, mark, bird }: { circle: ReactElement; title: string; subtitle: string; mark: string; bird: string }) {
  return (
    <div style={{ width: WIDTH, height: HEIGHT, display: 'flex', position: 'relative', background: 'linear-gradient(135deg, #0D1713 0%, #203B2E 100%)', fontFamily: 'Geist' }}>
      <div style={{ position: 'relative', width: HEIGHT, height: HEIGHT, display: 'flex' }}>{circle}</div>
      <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'space-between', width: WIDTH - HEIGHT, padding: '56px 56px 48px 24px' }}>
        <div style={{ display: 'flex', alignItems: 'center' }}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={mark} width={52} height={52} alt="" />
          <div style={{ marginLeft: 14, color: INK, fontSize: 34 }}>PostMine</div>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column' }}>
          <div style={{ color: INK, fontSize: 58, lineHeight: 1.1, letterSpacing: -1 }}>{title}</div>
          <div style={{ color: INK_MUTED, fontSize: 30, marginTop: 18, lineHeight: 1.3 }}>{subtitle}</div>
        </div>
        <div style={{ display: 'flex', alignSelf: 'flex-start', color: INK, fontSize: 24, padding: '10px 18px', borderRadius: 12, background: 'rgba(8, 21, 15, 0.82)' }}>{LINK}</div>
      </div>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={bird} width={120} height={120} style={{ position: 'absolute', right: 36, bottom: 30, objectFit: 'contain' }} alt="" />
    </div>
  );
}

async function savedCard(saved: SavedCircle, mark: string): Promise<ReactElement> {
  const members = saved.members.slice(0, MEMBER_COUNT);
  const layout = layoutCircle(members, { count: MEMBER_COUNT });
  const people = [saved.owner, ...members.slice(0, layout.nodes.length)];
  const [bird, ...avatars] = await Promise.all([publicImage(ASSETS[saved.bird]), ...people.map((person) => loadAvatar(person.avatar))]);
  const circle = (
    <>
      {layout.nodes.map((node) => (
        <Disc key={node.rank} x={node.x * SCALE} y={node.y * SCALE} d={node.d * SCALE} ring={MEMBER_RING} src={avatars[node.rank]} initial={members[node.rank - 1].handle.charAt(0).toUpperCase()} />
      ))}
      <Disc x={layout.center.x * SCALE} y={layout.center.y * SCALE} d={layout.center.d * SCALE} ring={OWNER_RING} src={avatars[0]} initial={saved.owner.handle.charAt(0).toUpperCase()} />
    </>
  );
  return <Card circle={circle} title={`@${saved.owner.handle}'s X circle`} subtitle="The people I talk with most" mark={mark} bird={bird} />;
}

async function defaultCard(mark: string): Promise<ReactElement> {
  const bird = await publicImage(ASSETS.wave);
  // Only the geometry of a full circle is used; the sample discs carry no person.
  const layout = layoutCircle(Array.from({ length: MEMBER_COUNT }), { count: MEMBER_COUNT });
  const circle = (
    <>
      {layout.nodes.map((node) => (
        <Disc key={node.rank} x={node.x * SCALE} y={node.y * SCALE} d={node.d * SCALE} ring={MEMBER_RING} />
      ))}
      <Disc x={layout.center.x * SCALE} y={layout.center.y * SCALE} d={layout.center.d * SCALE} ring={OWNER_RING} />
    </>
  );
  return <Card circle={circle} title="Your X circle" subtitle="See who you talk with most on X. Free." mark={mark} bird={bird} />;
}

export async function GET(request: Request): Promise<Response> {
  const saved = await savedCircleFromParam(new URL(request.url).searchParams.get('c') ?? undefined);
  const mark = await publicImage(ASSETS.mark);
  const card = saved ? await savedCard(saved, mark) : await defaultCard(mark);
  return new ImageResponse(card, { width: WIDTH, height: HEIGHT, headers: { 'Cache-Control': CACHE_CONTROL } });
}
