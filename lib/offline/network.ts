/**
 * @file lib/offline/network.ts
 * @description Tells "the internet is down" apart from a real error
 * (permission, validation), so only the first kind is queued for later.
 */

const NETWORK_MESSAGE = /failed to fetch|load failed|networkerror|network request failed|fetch failed|the internet connection appears to be offline|err_internet_disconnected|timed? ?out/i;

export function isNetworkError(error: unknown): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  if (!error) return false;
  const e = error as { message?: string; name?: string; status?: number; details?: string };
  if (e.name === 'AuthRetryableFetchError' || e.name === 'TypeError') return true;
  // supabase-js reports a failed fetch with status 0.
  if (e.status === 0) return true;
  return NETWORK_MESSAGE.test(`${e.message ?? ''} ${e.details ?? ''}`);
}
