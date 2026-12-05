import type { MetadataRoute } from 'next';

/**
 * Web app manifest: lets FinanceDealer be installed ("Add to Home Screen" in
 * iPhone Safari, "Install app" in Chrome) and open full screen like an app.
 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'FinanceDealer',
    short_name: 'FinanceDealer',
    description: 'Your Nepali account book: income, expenses, accounts and NEPSE.',
    start_url: '/expenses',
    scope: '/',
    display: 'standalone',
    background_color: '#18181a',
    theme_color: '#18181a',
    icons: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
      { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  };
}
