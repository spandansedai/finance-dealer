/**
 * @file app/manifest.ts
 * @description Web app manifest. Lets people "Add to Home Screen" from Safari
 * (iOS) or Chrome (Android) and get FinanceDealer as its own full-screen app,
 * with the three-bar logo as the icon instead of a page screenshot.
 * Next.js serves this automatically at /manifest.webmanifest.
 */

import type { MetadataRoute } from 'next';

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'FinanceDealer',
    short_name: 'FinanceDealer',
    description:
      'A personal account book for Nepal: salary, expenses, savings goals, and NEPSE portfolio tracking.',
    start_url: '/',
    // "standalone" hides the browser bars so it feels like a real app.
    display: 'standalone',
    background_color: '#f6f5f3',
    theme_color: '#4b4f96',
    icons: [
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
    ],
  };
}
