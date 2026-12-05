/**
 * @file lib/offline/sync.ts
 * @description Sends entries saved on the device (the outbox) to Supabase.
 *
 * Runs when the page opens, when the connection comes back, and when the app is
 * brought to the front (iPhone Safari has no background sync, so the app has
 * to be open). Rows go in the order they were made. A row Supabase already has
 * (same id, from an earlier attempt that timed out after saving, or another
 * tab) counts as sent. A row Supabase refuses for a real reason stays on the
 * device with the reason, so it is never silently dropped.
 */

import { supabase } from '@/lib/supabase';
import { isNetworkError } from './network';
import { markOutboxError, readOutbox, removeFromOutbox } from './store';

export interface FlushResult {
  sent: number;
  failed: number;
  /** Stopped because the connection dropped; the rest stay queued. */
  offline: boolean;
}

let running: Promise<FlushResult> | null = null;

export function flushOutbox(userId: string): Promise<FlushResult> {
  // One flush at a time: the "online" and "focus" events often fire together.
  running ??= doFlush(userId).finally(() => {
    running = null;
  });
  return running;
}

async function doFlush(userId: string): Promise<FlushResult> {
  const result: FlushResult = { sent: 0, failed: 0, offline: false };
  const items = readOutbox(userId).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  for (const item of items) {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      result.offline = true;
      break;
    }
    const { error } = await supabase.from(item.table).insert(item.row);
    if (!error || error.code === '23505') {
      // 23505 = this id is already in Supabase: it was sent before.
      removeFromOutbox(userId, [item.id]);
      result.sent++;
      continue;
    }
    if (isNetworkError(error)) {
      result.offline = true;
      break;
    }
    markOutboxError(userId, item.id, error.message || 'Supabase refused this entry.');
    result.failed++;
  }
  return result;
}
