/**
 * @file lib/statements/classify.ts
 * @description Turns parsed statement rows into proposed ledger entries:
 * suggests a category, spots movements between the user's own accounts
 * (eSewa / Khalti loads, ATM cash), and flags rows that are already recorded.
 * Pure functions; the review screen lets the user change every suggestion.
 */

import type { Account, AccountTransfer, Transaction } from '@/types';
import type { StatementRow } from './types';
import { EMPTY_IDENTITY, maskId, matchOwnAccount, mentionsOwnName, nameAppears, type OwnIdentity } from './identity';

export const INCOME_CATEGORIES = ['Salary', 'Side Hustle', 'Bonus / Allowance', 'Dividend & Returns', 'Freelance', 'Other Income'];
export const EXPENSE_CATEGORIES = [
  'Rent',
  'Food & Groceries',
  'Utilities',
  'Entertainment',
  'Transportation',
  'Healthcare',
  'Shopping',
  'Education',
  'Other Expense',
];

/** Keyword rules, first match wins. Matched against the lower-cased description. */
const EXPENSE_RULES: [string, RegExp][] = [
  ['Utilities', /esew-\s*utility|\bnea\b|nea_|electric|bijuli|khanepani|water\s*(bill|supply)|worldlink|vianet|subisu|classic\s*tech|dishhome|ntc\b|nepal\s*telecom|ncell|top\s*-?up|recharge|utility\s*payment|internet|broadband|landline|\bbill\s*pay/],
  ['Food & Groceries', /bhat-?bhateni|bigmart|big\s*mart|salesberry|megamart|mega\s*mart|grocery|groceries|mart\b|supermarket|foodmandu|bhojdeals|restaurant|cafe|caf[eé]|bakery|momo|kfc|pizza|burger|food|kitchen|tea\s*house|khaja/],
  ['Transportation', /pathao|indrive|in\s*drive|tootle|uber|taxi|petrol|fuel|diesel|nepal\s*oil|bus\s*(ticket|sewa)|air\s*lines?|airlines|buddha\s*air|yeti|shree\s*airlines|parking|vehicle|bike\s*service/],
  ['Healthcare', /hospital|clinic|pharma|medic|health|dental|diagnostic|lab\b|nursing|polyclinic|insurance\s*premium/],
  ['Education', /college|school|universit|campus|tuition|exam\s*fee|admission|course|udemy|coursera|books?\b|stationer/],
  ['Entertainment', /netflix|spotify|youtube|prime\s*video|disney|steam|playstation|xbox|epic\s*games|cinema|movie|qfx|big\s*movies|concert|game/],
  ['Shopping', /daraz|sastodeal|amazon|aliexpress|shop|store|fashion|clothing|electronics|mobile\s*shop|hamrobazar|mall\b/],
  ['Rent', /\brent\b|ghar\s*bhada|bhada|house\s*rent|room\s*rent|landlord/],
];

const INCOME_RULES: [string, RegExp][] = [
  ['Salary', /salary|payroll|sal\s*credit|wages|stipend/],
  ['Dividend & Returns', /dividend|interest\s*(credit|capitali[sz]ed|paid)|int\.?\s*pd|bonus\s*share|cash\s*dividend|\bipo\s*refund/],
  ['Bonus / Allowance', /bonus|allowance|incentive|reward|cash\s*back|cashback/],
  ['Freelance', /upwork|fiverr|payoneer|freelanc|paypal|wise\b/],
];

export function suggestCategory(description: string, direction: 'in' | 'out'): string {
  const text = description.toLowerCase();
  const rules = direction === 'in' ? INCOME_RULES : EXPENSE_RULES;
  for (const [category, pattern] of rules) {
    if (pattern.test(text)) return category;
  }
  return direction === 'in' ? 'Other Income' : 'Other Expense';
}

/** Which of the user's other accounts a row probably moved money to or from. */
type Counterparty = 'esewa' | 'khalti' | 'cash' | 'dollar_card' | null;

/** A bill (electricity, phone...) paid through a wallet straight from the bank: an expense. */
export const WALLET_BILL_PAYMENT = /esew-\s*utility|(e-?sewa|khalti)[^a-z]*(utility|bill)\s*pay/i;
/** eSewa "linked bank" movement: usually a wallet load, sometimes a payment eSewa took from the bank. */
const ESEWA_LINKED_BANK = /esew-\s*dla\b/i;

export function detectCounterparty(description: string): Counterparty {
  const text = description.toLowerCase();
  if (WALLET_BILL_PAYMENT.test(text)) return null;
  if (/e-?sewa|\besew\b|esew-/.test(text)) return 'esewa';
  if (/khalti/.test(text)) return 'khalti';
  if (/\batm\b|cash\s*withdraw|self\s*cheque|counter\s*withdraw/.test(text)) return 'cash';
  if (/dollar\s*card|usd\s*card|card\s*load/.test(text)) return 'dollar_card';
  return null;
}

const COUNTERPARTY_LABEL: Record<Exclude<Counterparty, null>, string> = {
  esewa: 'eSewa',
  khalti: 'Khalti',
  cash: 'cash',
  dollar_card: 'Dollar Card',
};

export function findCounterpartyAccount(counterparty: Counterparty, accounts: Account[], importAccountId: string): Account | null {
  if (!counterparty) return null;
  const others = accounts.filter((a) => a.id !== importAccountId);
  const byName = (pattern: RegExp) => others.find((a) => pattern.test(a.name));
  switch (counterparty) {
    case 'esewa':
      return byName(/e-?sewa/i) ?? null;
    case 'khalti':
      return byName(/khalti/i) ?? null;
    case 'cash':
      return others.find((a) => a.type === 'cash') ?? byName(/cash|wallet/i) ?? null;
    case 'dollar_card':
      return others.find((a) => a.type === 'dollar_card') ?? null;
  }
}

/** One proposed ledger entry on the review screen. */
export interface ImportRow {
  key: string;
  include: boolean;
  date: string;
  description: string;
  /** Amount as printed on the statement (USD for Dollar Card statements). */
  amount: number;
  direction: 'in' | 'out';
  kind: 'transaction' | 'transfer';
  category: string;
  /** For transfers: the other account. */
  otherAccountId: string;
  /** Why the row starts unticked or needs a look. */
  flags: { tone: 'warn' | 'loss' | 'neutral'; text: string }[];
  balanceOk: boolean | null;
  /**
   * The same movement already in the book as income/expense on the other
   * account (imported from that account's statement). Saved as a transfer, it
   * replaces that entry, so the money is counted once.
   */
  pairWith?: { transactionId: string; accountId: string; amount: number; date: string };
}

/**
 * An existing transfer whose amount is the receiver's figure or the sender's
 * figure including a fee (NIC sends 2,010, Global IME receives 2,000). Saving
 * sets it to what arrived and records the difference as a fee on the sender.
 */
export interface TransferFix {
  transferId: string;
  fromAccountId: string;
  toAccountId: string;
  oldAmount: number;
  newAmount: number;
  fee: number;
  date: string;
}

const daysBetween = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;
const sameMoney = (a: number, b: number) => Math.abs(a - b) < 0.01;
const round2 = (n: number) => Math.round(n * 100) / 100;
const money2 = (n: number) => n.toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
/** Sender's figure may include a transfer fee: up to Rs 30 and under 5%. */
const withinFee = (sent: number, received: number) =>
  sent >= received - 0.005 && sent - received <= 30 && sent - received <= received * 0.05;

/** Start of the window the monthly cleanup keeps (first day of last month, Nepal time). */
export function retentionCutoff(now = new Date()): string {
  const nepal = new Date(now.getTime() + (5 * 60 + 45) * 60_000);
  const y = nepal.getUTCFullYear();
  const m = nepal.getUTCMonth();
  const first = new Date(Date.UTC(y, m - 1, 1));
  return first.toISOString().slice(0, 10);
}

interface ClassifyContext {
  accountId: string;
  accounts: Account[];
  transactions: Transaction[];
  transfers: AccountTransfer[];
  /** Amounts are USD and will be converted; duplicates compare the USD figure. */
  isUsd: boolean;
  /** Only signed-in books are pruned by the monthly cleanup. */
  pruned: boolean;
  /** The user's own IDs and name, used to tell their transfers from payments to others. */
  identity?: OwnIdentity;
}

/** Lower-case, single-spaced text, so "Fund  Trf" and "fund trf" compare equal. */
export const normaliseText = (text: string) => text.toLowerCase().replace(/\s+/g, ' ').trim();

const exactKey = (date: string, amount: number, text: string) => `${date}|${amount.toFixed(2)}|${normaliseText(text)}`;

export interface ClassifyResult {
  rows: ImportRow[];
  /** Rows skipped because the book already has the same date + amount + description. */
  exactDuplicates: number;
  /** Existing transfers to correct for a fee (see TransferFix). */
  transferFixes: TransferFix[];
}

/** Rupee amount a bank charged for a Dollar Card load, as printed on the card statement (":1902:F", ":497:FE"). */
export function loadRupees(description: string): number | null {
  const m = description.replace(/\s+/g, '').match(/:(\d{2,7})[:.](FE?)\b/i);
  return m ? Number(m[1]) : null;
}

export function classifyRows(rows: StatementRow[], ctx: ClassifyContext): ClassifyResult {
  const cutoff = retentionCutoff();
  const account = ctx.accounts.find((a) => a.id === ctx.accountId);

  // Existing entries by date + amount + description, counted so that two
  // genuine identical payments on one day are both kept when only one exists.
  const existing = new Map<string, number>();
  const bump = (key: string) => existing.set(key, (existing.get(key) ?? 0) + 1);
  for (const t of ctx.transactions) {
    bump(exactKey(t.date, ctx.isUsd && t.originalAmount != null ? t.originalAmount : t.amount, t.description));
  }
  for (const t of ctx.transfers) bump(exactKey(t.date, t.amount, t.note));
  let exactDuplicates = 0;
  const transferFixes: TransferFix[] = [];
  const usedTransfers = new Set<string>();
  const usedTransactions = new Set<string>();

  const proposed = rows.map((row, i) => {
    const flags: ImportRow['flags'] = [];
    const counterparty = detectCounterparty(row.description);
    // A wallet statement's own name in a row (eSewa rows mentioning eSewa) is not a transfer.
    const selfCounterparty =
      (counterparty === 'esewa' && account && /e-?sewa/i.test(account.name)) ||
      (counterparty === 'khalti' && account && /khalti/i.test(account.name)) ||
      (counterparty === 'dollar_card' && account?.type === 'dollar_card');
    const identity = ctx.identity ?? EMPTY_IDENTITY;
    const others = ctx.accounts.filter((a) => a.id !== ctx.accountId);
    // Strongest evidence first: one of the user's own IDs, or their name plus an account name.
    const own = matchOwnAccount(row.description, others, identity);
    const guessed = own || selfCounterparty ? null : findCounterpartyAccount(counterparty, ctx.accounts, ctx.accountId);

    let kind: ImportRow['kind'] = 'transaction';
    let include = true;
    let other: Account | null = null as Account | null;
    if (own) {
      kind = 'transfer';
      other = own.account;
      flags.push({
        tone: 'neutral',
        text: `Your own ${own.account.name}: ${own.reason === 'id' ? `matches your ID ${maskId(own.id)}` : 'mentions your name'}`,
      });
    } else if (guessed && counterparty) {
      const label = COUNTERPARTY_LABEL[counterparty];
      const linkedBank = counterparty === 'esewa' && ESEWA_LINKED_BANK.test(row.description);
      if (linkedBank) {
        // No wallet ID is printed on these, so "not your ID" proves nothing.
        kind = 'transfer';
        other = guessed;
        flags.push({
          tone: 'warn',
          text: `eSewa linked-bank movement: usually a load into your ${guessed.name}, but it can be a payment eSewa took straight from this bank. Check your eSewa statement; if it was a payment, choose Expense.`,
        });
      } else if ((identity.byAccount[guessed.id] ?? []).length > 0 && counterparty !== 'cash') {
        // The user told us their ID for this account and it isn't here: someone else's wallet.
        flags.push({
          tone: 'warn',
          text: `Mentions ${label} but not your ${guessed.name} ID, so it's treated as money ${row.direction === 'out' ? 'sent to' : 'received from'} someone else. If it was yours, choose Transfer.`,
        });
      } else {
        kind = 'transfer';
        other = guessed;
        if (counterparty !== 'cash') {
          flags.push({
            tone: 'warn',
            text: `Guessed as your ${guessed.name} because it mentions ${label}. Add your ${guessed.name} ID under "Your own accounts" to check it's yours.`,
          });
        }
      }
    } else if (WALLET_BILL_PAYMENT.test(row.description)) {
      flags.push({ tone: 'neutral', text: 'Bill paid through eSewa straight from this bank, so it is an expense' });
    } else if (identity.names.length && mentionsOwnName(row.description, identity.names)) {
      flags.push({
        tone: 'neutral',
        text: 'Mentions your name: if this moved money between your own accounts, choose Transfer',
      });
    } else if (counterparty && !selfCounterparty) {
      flags.push({
        tone: 'warn',
        text: `Looks like a move to or from ${COUNTERPARTY_LABEL[counterparty]}. Add that account to record it as a transfer.`,
      });
    }

    // 1. Exact duplicate: same date + amount + description already in the book.
    const key = exactKey(row.date, row.amount, row.description);
    const exactLeft = existing.get(key) ?? 0;
    let duplicate: 'exact' | 'transfer' | 'possible' | null = null;
    if (exactLeft > 0) {
      existing.set(key, exactLeft - 1);
      duplicate = 'exact';
    }

    // 2. The same movement seen from the other side. Which of the user's
    //    accounts could be on the other end: the one their details point to,
    //    else any account the row names (eSewa, a bank or its code).
    const others2 = ctx.accounts.filter((a) => a.id !== ctx.accountId);
    const candidates = other
      ? [other]
      : selfCounterparty
        ? []
        : others2.filter((a) => a.type !== 'cash' && (a.id === guessed?.id || nameAppears(row.description, a)));
    const sentHere = row.direction === 'out';
    // 2a. Already a transfer between the two (exact amount, or the sender's figure with a fee).
    let duplicateTransfer: AccountTransfer | undefined;
    let fix: TransferFix | null = null;
    if (!duplicate && !ctx.isUsd) {
      const touches = (t: AccountTransfer) =>
        !usedTransfers.has(t.id) &&
        daysBetween(t.date, row.date) <= 1 &&
        (sentHere ? t.fromAccountId === ctx.accountId : t.toAccountId === ctx.accountId);
      duplicateTransfer =
        ctx.transfers.find((t) => touches(t) && sameMoney(t.amount, row.amount)) ??
        ctx.transfers.find(
          (t) =>
            touches(t) &&
            candidates.some((c) => c.id === (sentHere ? t.toAccountId : t.fromAccountId)) &&
            (sentHere ? withinFee(row.amount, t.amount) : withinFee(t.amount, row.amount)),
        );
      if (duplicateTransfer) {
        usedTransfers.add(duplicateTransfer.id);
        duplicate = 'transfer';
        const received = Math.min(duplicateTransfer.amount, row.amount);
        const sent = Math.max(duplicateTransfer.amount, row.amount);
        if (!sameMoney(sent, received)) {
          fix = {
            transferId: duplicateTransfer.id,
            fromAccountId: duplicateTransfer.fromAccountId,
            toAccountId: duplicateTransfer.toAccountId,
            oldAmount: duplicateTransfer.amount,
            newAmount: received,
            fee: round2(sent - received),
            date: duplicateTransfer.date,
          };
          transferFixes.push(fix);
        }
      }
    }
    let pairWith: ImportRow['pairWith'];
    // 2c. Dollar Card load: the card statement prints the rupees the bank charged
    //     ("R4U6DSXMLJB:98...:1902:F" for a $12.50 load that cost Rs 1,901.88).
    //     The bank's own statement has that payment as an expense on the same day:
    //     together they are one transfer of those rupees, bank -> card.
    if (!duplicate && ctx.isUsd && row.direction === 'in') {
      const rupees = loadRupees(row.description);
      const hit =
        rupees === null
          ? undefined
          : ctx.transactions.find(
              (t) =>
                !usedTransactions.has(t.id) &&
                !t.verified &&
                t.originalAmount == null &&
                t.type === 'expense' &&
                !!t.accountId &&
                t.accountId !== ctx.accountId &&
                daysBetween(t.date, row.date) <= 1 &&
                Math.abs(t.amount - rupees) <= 1,
            );
      if (hit && hit.accountId) {
        usedTransactions.add(hit.id);
        pairWith = { transactionId: hit.id, accountId: hit.accountId, amount: hit.amount, date: hit.date };
        kind = 'transfer';
        other = ctx.accounts.find((a) => a.id === hit.accountId) ?? other;
        flags.length = 0;
        flags.push({
          tone: 'neutral',
          text: `Loaded from your ${other?.name ?? 'bank'}: Rs ${money2(hit.amount)} for $${money2(row.amount)} (Rs ${money2(round2(hit.amount / row.amount))} per $). Saved once as a transfer.`,
        });
      }
    }

    // 2b. Recorded as income/expense from the other account's own statement:
    //     the pair is one transfer between the user's accounts.
    if (!duplicate && !ctx.isUsd && candidates.length) {
      const match = (exact: boolean) =>
        ctx.transactions.find(
          (t) =>
            !usedTransactions.has(t.id) &&
            !t.verified &&
            t.originalAmount == null &&
            candidates.some((c) => c.id === t.accountId) &&
            t.type === (sentHere ? 'income' : 'expense') &&
            daysBetween(t.date, row.date) <= 1 &&
            (exact ? sameMoney(t.amount, row.amount) : sentHere ? withinFee(row.amount, t.amount) : withinFee(t.amount, row.amount)),
        );
      const hit = match(true) ?? match(false);
      if (hit && hit.accountId) {
        usedTransactions.add(hit.id);
        pairWith = { transactionId: hit.id, accountId: hit.accountId, amount: hit.amount, date: hit.date };
        kind = 'transfer';
        other = ctx.accounts.find((a) => a.id === hit.accountId) ?? other;
        const fee = round2(Math.abs(hit.amount - row.amount));
        // Earlier guesses about this row no longer apply: the other statement proves it.
        flags.length = 0;
        flags.push({
          tone: 'neutral',
          text: `Same money ${sentHere ? 'arrived in' : 'left'} your ${other?.name ?? 'other account'} on ${hit.date}: saved once as a transfer${fee > 0 ? `, with the Rs ${money2(fee)} difference as a transfer fee` : ''}`,
        });
      }
    }

    // 3. Same date, amount and account but worded differently: probably the
    //    same entry with an edited description, but could be a real repeat.
    if (!duplicate) {
      const similar = ctx.transactions.some(
        (t) =>
          t.accountId === ctx.accountId &&
          t.type === (row.direction === 'in' ? 'income' : 'expense') &&
          t.date === row.date &&
          sameMoney(ctx.isUsd && t.originalAmount != null ? t.originalAmount : t.amount, row.amount),
      );
      if (similar) duplicate = 'possible';
    }

    if (duplicate === 'exact') {
      include = false;
      exactDuplicates++;
      flags.unshift({ tone: 'neutral', text: 'Already recorded: same date, amount and description' });
    } else if (duplicate === 'transfer' && duplicateTransfer) {
      include = false;
      const otherId =
        duplicateTransfer.fromAccountId === ctx.accountId ? duplicateTransfer.toAccountId : duplicateTransfer.fromAccountId;
      const otherName = ctx.accounts.find((a) => a.id === otherId)?.name;
      flags.length = 0;
      flags.push({
        tone: 'neutral',
        text: `Already recorded as a transfer${otherName ? ` with ${otherName}` : ''}${fix ? `; it will be corrected to Rs ${money2(fix.newAmount)} plus a Rs ${money2(fix.fee)} transfer fee` : ''}`,
      });
    } else if (duplicate === 'possible') {
      flags.unshift({ tone: 'warn', text: 'Possible duplicate: same date and amount already on this account' });
    }

    if (row.balanceOk === false) {
      // Probably misread: leave it out unless the user checks and re-ticks it.
      include = false;
      flags.push({ tone: 'loss', text: "Doesn't match the running balance, so it may be misread" });
    }
    if (ctx.pruned && row.date < cutoff) {
      flags.push({ tone: 'warn', text: 'Older than last month: the monthly cleanup will fold it into an opening balance' });
    }

    return {
      key: `${i}-${row.date}-${row.amount}`,
      include,
      date: row.date,
      description: row.description,
      amount: row.amount,
      direction: row.direction,
      kind,
      category: suggestCategory(row.description, row.direction),
      otherAccountId: other?.id ?? '',
      flags,
      balanceOk: row.balanceOk,
      ...(pairWith ? { pairWith } : {}),
    };
  });

  return { rows: proposed, exactDuplicates, transferFixes };
}
