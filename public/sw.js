/**
 * FinanceDealer service worker: lets the app open without internet.
 *
 * - Pages: fetched from the network when online (always fresh), and the copy
 *   is kept; offline, the last copy is shown.
 * - App code and styles (/_next/static, fonts, icons): kept after first use;
 *   their file names change with every deploy, so a kept copy is never stale.
 * - Never touched: Supabase and other sites, /api routes, anything that is not
 *   a GET. The user's data is not cached here; the app keeps its own copy.
 *
 * Works in iPhone Safari (iOS 11.3+) and installed home-screen apps. iOS has no
 * background sync, so entries added offline are sent by the app itself the
 * next time it is opened online.
 */

const VERSION = 'v1';
const PAGES = `fd-pages-${VERSION}`;
const ASSETS = `fd-assets-${VERSION}`;
const START_PAGES = ['/', '/expenses', '/dashboard', '/portfolio', '/salary', '/settings', '/login'];
const MAX_ASSETS = 400;

/**
 * Keep the main pages and every script/style they load, so they open offline
 * even if the user has not visited them yet. With onlyMissing, fetch just the
 * pages not kept yet (run again while online in case install was interrupted).
 */
async function keepStartPages(onlyMissing) {
  const pages = await caches.open(PAGES);
  const assets = await caches.open(ASSETS);
  await Promise.all(
    START_PAGES.map(async (path) => {
      if (onlyMissing && (await pages.match(path))) return;
      try {
        const res = await fetch(path, { credentials: 'same-origin' });
        if (!res.ok || res.redirected) return;
        const html = await res.clone().text();
        await pages.put(path, res);
        const urls = [...new Set(html.match(/\/_next\/static\/[^"'\s)\\]+/g) || [])];
        await Promise.all(urls.map(async (u) => ((await assets.match(u)) ? undefined : assets.add(u).catch(() => undefined))));
      } catch {
        // Offline: pages are kept as they are visited instead.
      }
    }),
  );
}

self.addEventListener('install', (event) => {
  event.waitUntil(keepStartPages(false).then(() => self.skipWaiting()));
});

let toppedUp = false;

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keep = new Set([PAGES, ASSETS]);
      for (const key of await caches.keys()) if (!keep.has(key)) await caches.delete(key);
      await trim(ASSETS, MAX_ASSETS);
      await self.clients.claim();
    })(),
  );
});

async function trim(name, max) {
  const cache = await caches.open(name);
  const keys = await cache.keys();
  for (let i = 0; i < keys.length - max; i++) await cache.delete(keys[i]);
}

const isAsset = (url) =>
  url.pathname.startsWith('/_next/static/') ||
  url.pathname.startsWith('/ocr/') ||
  /\.(?:css|js|woff2?|png|svg|ico|webmanifest)$/.test(url.pathname);

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname === '/sw.js') return;

  // Page loads: network first, kept copy when offline.
  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        const cache = await caches.open(PAGES);
        try {
          const res = await fetch(request);
          if (res.ok && !res.redirected) await cache.put(url.pathname, res.clone());
          // Online: make sure the main pages are kept too (once per worker start).
          if (!toppedUp) {
            toppedUp = true;
            event.waitUntil(keepStartPages(true));
          }
          return res;
        } catch {
          return (
            (await cache.match(url.pathname)) ||
            new Response(
              '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Offline · FinanceDealer</title>' +
                '<body style="font-family:system-ui,sans-serif;padding:2rem;line-height:1.5;max-width:32rem;margin:auto">' +
                '<h1 style="font-size:1.25rem">You&apos;re offline</h1>' +
                '<p>This page has not been saved on this device yet. These work offline:</p>' +
                '<p><a href="/expenses">Income &amp; expenses</a> · <a href="/dashboard">Dashboard</a> · <a href="/portfolio">NEPSE</a> · <a href="/salary">Salary &amp; tax</a></p></body></html>',
              { headers: { 'Content-Type': 'text/html; charset=utf-8' } },
            )
          );
        }
      })(),
    );
    return;
  }

  // In-app navigations (Next.js page data) are left alone: offline they fail,
  // Next.js falls back to a full page load, and that is served from the kept page.

  // App code, styles, fonts, icons: kept copy first (names change per deploy).
  if (isAsset(url)) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(ASSETS);
        const hit = await cache.match(request);
        if (hit) return hit;
        const res = await fetch(request);
        if (res.ok) cache.put(request, res.clone()).catch(() => undefined);
        return res;
      })(),
    );
  }
});
