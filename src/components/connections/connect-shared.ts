'use client';

/** Client-safe X connection constants shared by dashboard connection surfaces. */

import type { Platform } from '@/lib/platforms/types';

export type { ConnectionView } from '@/lib/connections/list';
export type { XCapabilities, XConnectionView } from '@/lib/connections/x-connection-view';


export const PLATFORM_NAMES: Record<Platform, string> = {
  x: 'X',
};

export const OAUTH_PLATFORMS = ['x'] as const;
export type OAuthPlatform = (typeof OAUTH_PLATFORMS)[number];





export const OAUTH_START_HREF: Record<OAuthPlatform, string> = {
  x: '/api/oauth/x/start',
};



export function xConnectUrl(next: string): string {
  return `${OAUTH_START_HREF.x}?next=${encodeURIComponent(next)}`;
}

export function accountUrl(_platform: Platform, accountRef: string): string {
  return `https://x.com/${accountRef.replace(/^@/, '')}`;
}
