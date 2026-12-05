/**
 * @file components/OfflineSupport.tsx
 * @description Turns on offline support and shows when the app is offline.
 *
 * Registers the service worker (public/sw.js) so pages open without internet,
 * asks the browser to keep this site's storage (so entries saved offline are
 * not cleared to free space), and shows a slim banner while offline.
 */

'use client';

import { useEffect, useState } from 'react';

export function OfflineSupport() {
  const [offline, setOffline] = useState(false);

  useEffect(() => {
    if ('serviceWorker' in navigator && process.env.NODE_ENV === 'production') {
      navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' }).catch(() => undefined);
    }
    navigator.storage?.persist?.().catch(() => undefined);

    const update = () => setOffline(!navigator.onLine);
    update();
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);

  if (!offline) return null;
  return (
    <div role="status" className="sticky top-0 z-50 border-b border-[var(--sayapatri)] bg-[var(--sayapatri-wash)] px-4 py-2 text-center text-[0.8125rem] text-[var(--ink)]">
      You&apos;re offline. New entries are saved on this device and added to your account when you&apos;re back online.
    </div>
  );
}
