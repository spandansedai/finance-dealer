/**
 * @file lib/statements/identity.ts
 * @description Tells transfers between the user's own accounts apart from
 * payments to other people, using details only the user's own accounts carry:
 * their wallet IDs / phone numbers / account numbers, and their name.
 *
 * "Fund Trf to eSewa 98XXXXX567" is the user's own eSewa only if 9801234567 is
 * their eSewa ID; otherwise it is money sent to someone else's eSewa.
 *
 * Privacy: these details are kept on this device only (localStorage when
 * signed in, memory in guest mode) and are never uploaded or logged.
 */

import type { Account } from '@/types';

export interface OwnIdentity {
  /** The user's name as banks print it, e.g. "Ram Bahadur Thapa". */
  names: string[];
  /** Per account: IDs that appear on statements (wallet ID, phone, account number). */
  byAccount: Record<string, string[]>;
}

export const EMPTY_IDENTITY: OwnIdentity = { names: [], byAccount: {} };

/* ------------------------------------------------------------------ */
/* Storage                                                             */
/* ------------------------------------------------------------------ */

const STORAGE_KEY = 'financeDealer.ownIdentity.v1';
let guestIdentity: OwnIdentity = EMPTY_IDENTITY;

const cleanList = (list: unknown): string[] =>
  Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter(Boolean).slice(0, 10) : [];

export function loadIdentity(isGuest: boolean): OwnIdentity {
  if (isGuest) return guestIdentity;
  if (typeof window === 'undefined') return EMPTY_IDENTITY;
  try {
    const raw = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? 'null') as Partial<OwnIdentity> | null;
    if (!raw || typeof raw !== 'object') return EMPTY_IDENTITY;
    const byAccount: Record<string, string[]> = {};
    for (const [id, list] of Object.entries(raw.byAccount ?? {})) {
      const clean = cleanList(list);
      if (clean.length) byAccount[id] = clean;
    }
    return { names: cleanList(raw.names), byAccount };
  } catch {
    return EMPTY_IDENTITY;
  }
}

export function saveIdentity(isGuest: boolean, identity: OwnIdentity): void {
  if (isGuest) {
    guestIdentity = identity;
    return;
  }
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(identity));
  } catch {
    // Storage blocked: the details just won't be remembered.
  }
}

/** "9801234567, 98-0123" -> ["9801234567", "98-0123"] */
export const splitList = (text: string) =>
  text
    .split(/[,;\n]+/)
    .map((x) => x.trim())
    .filter(Boolean);

/* ------------------------------------------------------------------ */
/* Matching                                                            */
/* ------------------------------------------------------------------ */

const MASK = /[xX*•#]/;

/** Does a printed token like "98XXXXX567" or "0123456789012" stand for this ID? */
function tokenMatchesId(token: string, digits: string): boolean {
  const t = token.replace(/[\s-]/g, '');
  if (!MASK.test(t)) {
    // Full number printed (possibly inside a longer reference).
    return digits.length >= 6 && t.includes(digits);
  }
  // Masked: same length, every visible digit agrees, and at least 3 digits visible.
  if (t.length !== digits.length) return false;
  let visible = 0;
  for (let i = 0; i < t.length; i++) {
    if (MASK.test(t[i])) continue;
    if (t[i] !== digits[i]) return false;
    visible++;
  }
  return visible >= 3;
}

/** The ID (as the user typed it) found in a description, or null. */
export function findOwnId(description: string, ids: string[]): string | null {
  const tokens = description.match(/[0-9xX*•#][0-9xX*•#\s-]{4,}[0-9xX*•#]/g) ?? [];
  const lower = description.toLowerCase();
  for (const id of ids) {
    const digits = id.replace(/\D/g, '');
    const isNumber = digits.length >= 6 && digits.length >= id.replace(/[\s+-]/g, '').length - 1;
    if (isNumber) {
      // +977 prefixes are often left off on statements.
      const variants = digits.startsWith('977') && digits.length > 10 ? [digits, digits.slice(3)] : [digits];
      if (tokens.some((token) => variants.some((v) => tokenMatchesId(token, v)))) return id;
    } else if (id.trim().length >= 4 && lower.includes(id.trim().toLowerCase())) {
      // Text IDs: usernames, emails.
      return id;
    }
  }
  return null;
}

const words = (text: string) => text.toLowerCase().match(/[a-z]+/g) ?? [];

/** All words of one of the user's names appear in the description. */
export function mentionsOwnName(description: string, names: string[]): boolean {
  const have = new Set(words(description));
  const squashed = description.toLowerCase().replace(/[^a-z]/g, '');
  return names.some((name) => {
    const parts = words(name).filter((w) => w.length >= 2);
    if (parts.length >= 2 && parts.every((w) => have.has(w))) return true;
    // Banks cut names short ("...:BOALNPKA:RAMBAH" for Ram Bahadur): a long enough start of the full name counts.
    const full = parts.join('');
    return full.length >= 8 && [...have].some((w) => w.length >= 6 && full.startsWith(w) && squashed.includes(w));
  });
}

const GENERIC = new Set(['bank', 'banks', 'account', 'acct', 'savings', 'saving', 'current', 'wallet', 'limited', 'ltd', 'the', 'and', 'card', 'my', 'main', 'salary', 'cash', 'hand', 'nepal', 'pvt', 'dollar', 'usd']);

/** Other accounts whose distinctive name words ("Nabil", "Siddhartha") appear in the description. */
function accountsNamedIn(description: string, accounts: Account[]): Account[] {
  const have = new Set(words(description));
  return accounts.filter((a) => {
    const distinctive = words(a.name).filter((w) => w.length >= 4 && !GENERIC.has(w));
    return (distinctive.length > 0 && distinctive.some((w) => have.has(w))) || nameAppears(description, a);
  });
}

/**
 * Wallet money moves through the wallet's own bank account, so a row like
 * "Fund Trf to NABIL BANK LTD (ESEW-..." names eSewa's bank, not the user's.
 */
export const WALLET_ROUTE = /\(?\s*esew-|e-?sewa|khalti|ime\s*pay|fonepay/i;

/**
 * Bank codes printed on Nepali statements (SWIFT style), by a word of the bank's
 * name. NIC Asia still uses Bank of Asia's code, BOALNPKA.
 */
const BANK_CODES: [RegExp, RegExp][] = [
  [/global\s*ime|gibl/i, /glbbnpka/i],
  [/siddhartha/i, /siddnpka/i],
  [/nic\s*asia|\bnic\b/i, /boalnpka|nicenpka/i],
  [/nabil/i, /narbnpka/i],
  [/\bnmb\b/i, /nmbbnpka/i],
  [/prabhu/i, /prvunpka/i],
];

const isWalletAccount = (account: Account) => account.type === 'wallet' || /e-?sewa|khalti|ime\s*pay|wallet/i.test(account.name);

/** The account's distinctive name is in the text ("GlobalIME" matches "Global IME"; "ESEW-" matches eSewa; bank codes). */
export function nameAppears(description: string, account: Account): boolean {
  const squashed = description.toLowerCase().replace(/[^a-z]/g, '');
  const name = account.name.toLowerCase();
  if (/e-?sewa/.test(name) && /esew/.test(squashed)) return true;
  if (BANK_CODES.some(([bank, code]) => bank.test(account.name) && code.test(description))) return true;
  const key = words(account.name)
    .filter((w) => !GENERIC.has(w))
    .join('');
  return key.length >= 4 && squashed.includes(key);
}

export type OwnMatch =
  | { account: Account; reason: 'id'; id: string }
  | { account: Account; reason: 'name' };

/**
 * Which of the user's other accounts this row moved money to or from, judged
 * by the user's own details only. null when nothing ties it to them.
 */
export function matchOwnAccount(description: string, others: Account[], identity: OwnIdentity): OwnMatch | null {
  // One ID can belong to several accounts (eSewa and Khalti both use the phone
  // number): then the account named in the row wins ("ESEW-..." -> eSewa).
  const hits: { account: Account; id: string }[] = [];
  for (const account of others) {
    const id = findOwnId(description, identity.byAccount[account.id] ?? []);
    // A wallet ID is the phone number, which banks also print as "who made this
    // payment" on almost every row. It only means the wallet when the row names it
    // ("MOS:eSewa:98...:Transfer"), not on "MOS:NCELL:98..." or a card payment.
    if (id && (!isWalletAccount(account) || nameAppears(description, account))) hits.push({ account, id });
  }
  if (hits.length) {
    const named = hits.find((h) => nameAppears(description, h.account)) ?? hits[0];
    return { account: named.account, reason: 'id', id: named.id };
  }
  // A bank named on a wallet row is the wallet's bank: never the user's account.
  if (identity.names.length && !WALLET_ROUTE.test(description) && mentionsOwnName(description, identity.names)) {
    const named = accountsNamedIn(description, others);
    if (named.length === 1) return { account: named[0], reason: 'name' };
  }
  return null;
}

/** "9801234567" -> "98•••••567", for tags shown on screen. */
export function maskId(id: string): string {
  const t = id.trim();
  if (t.length <= 5) return t;
  return `${t.slice(0, 2)}${'•'.repeat(Math.max(1, t.length - 5))}${t.slice(-3)}`;
}
