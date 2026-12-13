/**
 * Web App Manifest for the active tunnel-light brand.
 *
 * Served at /manifest.webmanifest; Next auto-injects <link rel="manifest">.
 * Icons are committed PNG derivatives, served from public/icons.
 */

import type { MetadataRoute } from 'next';
import { PRODUCT_DESCRIPTION } from '@/lib/seo-schema';

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'PostMine',
    short_name: 'PostMine',
    description: PRODUCT_DESCRIPTION,
    start_url: '/',
    display: 'standalone',
    background_color: '#050608',
    theme_color: '#050608',
    icons: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/icons/maskable-192.png', sizes: '192x192', type: 'image/png', purpose: 'maskable' },
      { src: '/icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  };
}
