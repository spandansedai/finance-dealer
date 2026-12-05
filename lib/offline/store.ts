/**
 * @file lib/offline/store.ts
 * @description What the app keeps on this device for offline use, per signed-in user:
 *
 * - snapshot: the last copy of the user's book loaded from Supabase, so the
 *   Income & expenses page opens without internet. Removed on sign-out.
 * - outbox: entries added while offline, saved here until they reach Supabase.
 *   Each carries its final id (made on the device), so sending one twice can
 *   never create a duplicate. Kept across sign-out so nothing typed is lost;
 *   it is sent the next time the same user is signed in and online.
 *
 * Stored in localStorage, which iPhone Safari and installed (home screen) apps
 * both support. Nothing here is sent anywhere except the user's own Supabase rows.
 */

import type { Account, AccountTransfer, BalanceAdjustment, Transaction } from '@/types';

const SNAPSHOT_KEY = (userId: string) => `financeDealer.offline.snapshot.${userId}`;
const OUTBOX_KEY = (userId: string) => `financeDealer.offline.outbox.${userId}`;
const OUTBOX_EVENT = 'financedealer:outbox';

export interface BookSnapshot {
  savedAt: string;
  transactions: Transaction[];
  accounts: Account[];
  transfers: AccountTransfer[];
  adjustments: BalanceAdjustment[];
}

/** A row exactly as it will be inserted into Supabase (snake_case, with id and user_id). */
export type OutboxTable = 'transactions' | 'transfers' | 'balance_adjustments';

export interface OutboxItem {
  /** The row's own id, made on the device. */
  id: string;
  table: OutboxTable;
  row: Record<string, unknown> & { id: string; user_id: string };
  createdAt: string;
  /** Set when Supabase refused the row for a reason other than being offline. */
  error?: string;
}

const read = <T,>(key: string, fallback: T): T => {
  if (typeof window === 'undefined') return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
};

const write = (key: string, value: unknown): boolean => {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
};

/* ------------------------------------------------------------------ */
/* Snapshot                                                            */
/* ------------------------------------------------------------------ */

export function saveSnapshot(userId: string, book: Omit<BookSnapshot, 'savedAt'>): void {
  write(SNAPSHOT_KEY(userId), { ...book, savedAt: new Date().toISOString() });
}

export function loadSnapshot(userId: string): BookSnapshot | null {
  const snap = read<BookSnapshot | null>(SNAPSHOT_KEY(userId), null);
  return snap && Array.isArray(snap.transactions) ? snap : null;
}

/** Forget every user's saved book on this device (sign-out). The outbox is kept. */
export function clearSnapshots(): void {
  if (typeof window === 'undefined') return;
  for (let i = window.localStorage.length - 1; i >= 0; i--) {
    const key = window.localStorage.key(i);
    if (key?.startsWith('financeDealer.offline.snapshot.')) window.localStorage.removeItem(key);
  }
}

/* ------------------------------------------------------------------ */
/* Outbox                                                              */
/* ------------------------------------------------------------------ */

export function readOutbox(userId: string): OutboxItem[] {
  const list = read<OutboxItem[]>(OUTBOX_KEY(userId), []);
  return Array.isArray(list) ? list : [];
}

function writeOutbox(userId: string, items: OutboxItem[]): boolean {
  const ok = items.length ? write(OUTBOX_KEY(userId), items) : (window.localStorage.removeItem(OUTBOX_KEY(userId)), true);
  // Let other parts of the page (and other tabs, via the storage event) update their counts.
  window.dispatchEvent(new CustomEvent(OUTBOX_EVENT));
  return ok;
}

/** Queue a row. Returns false if the device refused to store it (storage full or blocked). */
export function enqueue(userId: string, table: OutboxTable, row: OutboxItem['row']): boolean {
  const items = readOutbox(userId).filter((item) => item.id !== row.id);
  items.push({ id: row.id, table, row, createdAt: new Date().toISOString() });
  return writeOutbox(userId, items);
}

export function removeFromOutbox(userId: string, ids: string[]): void {
  const drop = new Set(ids);
  writeOutbox(userId, readOutbox(userId).filter((item) => !drop.has(item.id)));
}

export function markOutboxError(userId: string, id: string, error: string): void {
  writeOutbox(
    userId,
    readOutbox(userId).map((item) => (item.id === id ? { ...item, error } : item)),
  );
}

/** Subscribe to outbox changes in this tab and other tabs. */
export function onOutboxChange(callback: () => void): () => void {
  const onStorage = (e: StorageEvent) => {
    if (e.key?.startsWith('financeDealer.offline.outbox.')) callback();
  };
  window.addEventListener(OUTBOX_EVENT, callback);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(OUTBOX_EVENT, callback);
    window.removeEventListener('storage', onStorage);
  };
}

/** A device-made id for a new row. */
export function newRowId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  // Older Safari: RFC 4122 v4 from getRandomValues.
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
