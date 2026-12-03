/**
 * @file lib/statements/reconcile.ts
 * @description Lines an account up with a statement's opening and closing balance.
 *
 * An account's balance in the app is the sum of its entries, starting from 0.
 * A statement starts from whatever was already in the account (its opening
 * balance), so importing only the movements leaves that starting money out.
 * These helpers work out the one "opening balance" adjustment that fixes it,
 * and what the account will show at the statement's end once saved, so the
 * review screen can prove it matches the statement's closing balance.
 *
 * Amounts here are NPR; Dollar Card (USD) statements are not reconciled.
 */

import type { AccountTransfer, BalanceAdjustment, Transaction } from '@/types';
import type { ParsedStatement } from './types';

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Opening and closing balance: as printed on the statement, or else worked
 * out from the first and last rows' running balance.
 */
export function statementBalances(statement: ParsedStatement): { opening: number | null; closing: number | null } {
  const rows = statement.rows;
  let opening = statement.openingBalance;
  let closing = statement.closingBalance;
  const first = rows[0];
  const last = rows[rows.length - 1];
  if (opening === null && first && first.balance !== null) {
    opening = round2(first.balance - (first.direction === 'in' ? first.amount : -first.amount));
  }
  if (closing === null && last && last.balance !== null) closing = last.balance;
  return { opening, closing };
}

interface Book {
  transactions: Transaction[];
  transfers: AccountTransfer[];
  adjustments: BalanceAdjustment[];
}

const txEffect = (t: Transaction, accountId: string) =>
  t.accountId === accountId ? (t.type === 'income' ? Number(t.amount) || 0 : -(Number(t.amount) || 0)) : 0;

const transferEffect = (t: AccountTransfer, accountId: string) =>
  (t.toAccountId === accountId ? Number(t.amount) || 0 : 0) - (t.fromAccountId === accountId ? Number(t.amount) || 0 : 0);

/**
 * What the book holds for the account before the statement starts.
 * Adjustments dated on the start day count as "before": they are opening
 * balances (from an earlier import or the monthly cleanup), so importing the
 * same statement twice does not add a second one.
 */
export function bookBalanceBefore(accountId: string, from: string, book: Book): number {
  let total = 0;
  for (const t of book.transactions) if (t.date < from) total += txEffect(t, accountId);
  for (const t of book.transfers) if (t.date < from) total += transferEffect(t, accountId);
  for (const a of book.adjustments) if (a.accountId === accountId && a.date <= from) total += Number(a.amount) || 0;
  return round2(total);
}

/** Net change the book already has for the account within the statement's dates. */
export function bookNetWithin(accountId: string, from: string, to: string, book: Book): number {
  let total = 0;
  const inside = (date: string) => date >= from && date <= to;
  for (const t of book.transactions) if (inside(t.date)) total += txEffect(t, accountId);
  for (const t of book.transfers) if (inside(t.date)) total += transferEffect(t, accountId);
  for (const a of book.adjustments) if (a.accountId === accountId && a.date > from && a.date <= to) total += Number(a.amount) || 0;
  return round2(total);
}

export interface Reconciliation {
  /** Book balance for the account just before the statement starts. */
  before: number;
  /** Adjustment that makes `before` equal the statement's opening balance. */
  adjustment: number;
  /** What the account will show on the statement's last day after saving. */
  projected: number;
  /** projected minus the statement's closing balance (null without a closing balance). */
  difference: number | null;
}

export function reconcile(params: {
  accountId: string;
  from: string;
  to: string;
  opening: number;
  closing: number | null;
  /** Signed net of the rows about to be saved (+ in, - out). */
  newNet: number;
  applyOpening: boolean;
  book: Book;
}): Reconciliation {
  const { accountId, from, to, opening, closing, newNet, applyOpening, book } = params;
  const before = bookBalanceBefore(accountId, from, book);
  const adjustment = round2(opening - before);
  const start = applyOpening ? opening : before;
  const projected = round2(start + bookNetWithin(accountId, from, to, book) + newNet);
  return { before, adjustment, projected, difference: closing === null ? null : round2(projected - closing) };
}

export interface StrayEntry {
  date: string;
  description: string;
  /** Signed effect on the account (+ in, - out). */
  amount: number;
}

/**
 * Book entries for the account within the statement's dates that match no
 * statement row (same date, amount and direction; transfers may be a day
 * apart). These are what make the projected balance differ from the bank's.
 */
export function bookEntriesNotOnStatement(
  accountId: string,
  from: string,
  to: string,
  book: Book,
  rows: { date: string; amount: number; direction: 'in' | 'out' }[],
): StrayEntry[] {
  const unused = rows.map((r) => ({ date: r.date, signed: r.direction === 'in' ? r.amount : -r.amount, used: false }));
  const dayGap = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;
  const take = (date: string, signed: number, slack: number) => {
    const hit = unused.find((r) => !r.used && Math.abs(r.signed - signed) < 0.01 && dayGap(r.date, date) <= slack);
    if (hit) hit.used = true;
    return Boolean(hit);
  };
  const strays: StrayEntry[] = [];
  const inside = (date: string) => date >= from && date <= to;
  for (const t of book.transactions) {
    if (t.accountId !== accountId || !inside(t.date)) continue;
    const signed = txEffect(t, accountId);
    if (!take(t.date, signed, 0)) strays.push({ date: t.date, description: t.description || t.category, amount: round2(signed) });
  }
  for (const t of book.transfers) {
    if ((t.fromAccountId !== accountId && t.toAccountId !== accountId) || !inside(t.date)) continue;
    const signed = transferEffect(t, accountId);
    if (signed !== 0 && !take(t.date, signed, 1)) strays.push({ date: t.date, description: t.note || 'Transfer', amount: round2(signed) });
  }
  for (const a of book.adjustments) {
    if (a.accountId === accountId && a.date > from && a.date <= to) {
      strays.push({ date: a.date, description: a.note || 'Balance adjustment', amount: round2(Number(a.amount) || 0) });
    }
  }
  return strays.sort((x, y) => x.date.localeCompare(y.date));
}
