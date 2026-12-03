/**
 * @file lib/statements/parse.ts
 * @description Reads transactions out of positioned statement text.
 *
 * Works across banks and wallets without per-bank code:
 * 1. Find the table header row (Date / Description / Debit / Credit / Balance,
 *    or any of their common synonyms) and use it to split the page into columns.
 * 2. Every line with a date in the date column starts a transaction. Wrapped
 *    description lines, which some banks print above as well as below the
 *    dated line, join the transaction whose dated line is nearest.
 * 3. Money direction comes from the debit/credit columns, a Dr/Cr marker, a
 *    sign, or failing those the change in the running balance.
 * 4. The running balance, and opening/closing balances, are used to check that
 *    nothing was misread or skipped.
 *
 * Statements without a recognisable header fall back to reading any line that
 * starts with a date and carries amounts.
 */

import type { ParsedStatement, StatementRow, StatementSource, TextCell, TextLine } from './types';

export type Role =
  | 'date'
  | 'valueDate'
  | 'desc'
  | 'debit'
  | 'credit'
  | 'amount'
  | 'balance'
  | 'drcr'
  | 'status'
  | 'other';

/** Header synonyms, checked in order; the first match wins. */
const ROLE_PATTERNS: [Role, RegExp][] = [
  ['valueDate', /^value\s*date$/i],
  ['date', /^((txn|tran|trans|transaction|posting|post|book|booking)\.?\s*)?date(\s*(\/|&)\s*time)?$|^date\s*\(?ad\)?$/i],
  ['debit', /^(withdraws?|withdrawals?|withdrawl|debits?|dr\.?|debit\s*amount|withdrawal\s*amount|money\s*out|paid\s*out|out(flow)?)(\s*\(?(npr|rs\.?|usd)\)?)?$/i],
  ['credit', /^(deposits?|credits?|cr\.?|credit\s*amount|deposit\s*amount|money\s*in|paid\s*in|in(flow)?)(\s*\(?(npr|rs\.?|usd)\)?)?$/i],
  ['balance', /^((running|available|closing|ledger)\s*)?bal(ance)?\.?(\s*\(?(npr|rs\.?|usd)\)?)?$/i],
  ['drcr', /^(dr\s*\/\s*cr|cr\s*\/\s*dr|debit\s*\/\s*credit|txn\s*type|transaction\s*type|type|d\/c|c\/d)$/i],
  ['amount', /^((txn|transaction)\s*)?amount(\s*\(?(npr|rs\.?|usd)\)?)?$|^amt\.?$/i],
  ['status', /^status$/i],
  ['desc', /^(description|descriptions|particulars?|narration|narrative|remarks?|details?|transaction\s*details?|purpose|merchant|service|activity|note)$/i],
];

export const BALANCE_ROW = /\b(opening|closing)\s*balance\b|\bbalance\s*(b\/?f|c\/?f|brought|carried)\b|\b(brought|carried)\s*forward\b|^total(s)?\b/i;
export const FAILED_STATUS = /\b(fail(ed|ure)?|cancel+ed|reversed|declined|rejected|pending|refunded)\b/i;
const FOOTER = /computer\s*(\/|or)?\s*system\s*generated|does not require|notice in writing|end of statement|page\s*\d+\s*(of|\/)\s*\d+/i;

export function roleOf(text: string): Role | null {
  const clean = text.replace(/[\s.:]+$/g, '').replace(/\s+/g, ' ').trim();
  for (const [role, pattern] of ROLE_PATTERNS) {
    if (pattern.test(clean)) return role;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Value parsing                                                       */
/* ------------------------------------------------------------------ */

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};

export type DayOrder = 'dmy' | 'mdy';

interface DateHit {
  iso: string;
  /** Matched text, so it can be stripped from a mixed cell. */
  match: string;
}

const pad = (n: number) => String(n).padStart(2, '0');

function validYmd(y: number, m: number, d: number): string | null {
  // Bikram Sambat years (2070-2099 BS ~ 2013-2043 AD) are rejected here: they
  // would otherwise read as far-future AD dates.
  if (y < 1990 || y > 2060 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCMonth() !== m - 1) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

const fullYear = (y: number) => (y < 100 ? 2000 + y : y);

function monthNumber(name: string): number | null {
  const key = name.toLowerCase();
  return MONTHS[key.slice(0, 4)] ?? MONTHS[key.slice(0, 3)] ?? null;
}

/** Find the first date in a string. Handles ISO, numeric (D/M/Y or M/D/Y) and month-name forms. */
export function findDate(text: string, order: DayOrder = 'dmy'): DateHit | null {
  let m = text.match(/\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b/);
  if (m) {
    const iso = validYmd(+m[1], +m[2], +m[3]);
    if (iso) return { iso, match: m[0] };
  }
  m = text.match(/\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})\b/);
  if (m) {
    const a = +m[1];
    const b = +m[2];
    const y = fullYear(+m[3]);
    const [d, mo] = order === 'mdy' ? [b, a] : [a, b];
    const iso = validYmd(y, mo, d) ?? validYmd(y, d, mo);
    if (iso) return { iso, match: m[0] };
  }
  m = text.match(/\b(\d{1,2})(?:st|nd|rd|th)?[\s\-/.,]*([A-Za-z]{3,9})[\s\-/.,]*(\d{2}|\d{4})\b/);
  if (m) {
    const mo = monthNumber(m[2]);
    const iso = mo ? validYmd(fullYear(+m[3]), mo, +m[1]) : null;
    if (iso) return { iso, match: m[0] };
  }
  m = text.match(/\b([A-Za-z]{3,9})[\s\-/.]+(\d{1,2})(?:st|nd|rd|th)?,?[\s\-/.]+(\d{4})\b/);
  if (m) {
    const mo = monthNumber(m[1]);
    if (mo) {
      const iso = validYmd(+m[3], mo, +m[2]);
      if (iso) return { iso, match: m[0] };
    }
  }
  return null;
}

interface Money {
  value: number;
  /** Direction read from the text itself: a minus sign, brackets, or Dr/Cr. */
  sign: 'in' | 'out' | null;
}

/** Parse an amount like "1,23,456.78", "(500.00)", "-95", "2,500.00 Cr" or "$12.99". */
export function parseMoney(text: string): Money | null {
  let t = text.trim();
  if (!t || /^[-–—]$/.test(t)) return null;
  let sign: Money['sign'] = null;
  const marker = t.match(/\b(dr|cr)\.?$/i) ?? t.match(/^(dr|cr)\.?\b/i);
  if (marker) {
    sign = marker[1].toLowerCase() === 'dr' ? 'out' : 'in';
    t = t.replace(marker[0], '').trim();
  }
  t = t.replace(/^(npr|rs\.?|usd|us\$|\$)\s*/i, '').replace(/\s*(npr|usd)$/i, '');
  let negative = false;
  if (/^\(.*\)$/.test(t)) {
    negative = true;
    t = t.slice(1, -1);
  }
  if (/^[-–]/.test(t)) {
    negative = true;
    t = t.slice(1).trim();
  } else if (/^\+/.test(t)) {
    t = t.slice(1).trim();
  }
  if (!/^\d{1,3}(,\d{2,3})*(\.\d+)?$|^\d+(\.\d+)?$/.test(t)) return null;
  const value = Number(t.replace(/,/g, ''));
  if (!Number.isFinite(value)) return null;
  if (negative && !sign) sign = 'out';
  return { value, sign };
}

export const round2 = (n: number) => Math.round(n * 100) / 100;
export const near = (a: number, b: number) => Math.abs(a - b) < 0.015;

/* ------------------------------------------------------------------ */
/* Header + columns                                                    */
/* ------------------------------------------------------------------ */

interface Column {
  role: Role;
  /** Owned x-range on the page. */
  left: number;
  right: number;
}

interface Header {
  index: number;
  /** Index of the last line belonging to the header (headers can wrap to two lines). */
  endIndex: number;
  columns: Column[];
}

function hasMoneyRoles(roles: Role[]) {
  return roles.includes('debit') || roles.includes('credit') || roles.includes('amount');
}

/** Build column ranges from header cells: each column owns the space halfway to its neighbours. */
function buildColumns(cells: { role: Role; x0: number; x1: number }[]): Column[] {
  const sorted = [...cells].sort((a, b) => a.x0 - b.x0);
  return sorted.map((cell, i) => {
    const prev = sorted[i - 1];
    const next = sorted[i + 1];
    return {
      role: cell.role,
      left: prev ? (prev.x1 + cell.x0) / 2 : -Infinity,
      right: next ? (cell.x1 + next.x0) / 2 : Infinity,
    };
  });
}

function headerCells(cells: TextCell[]) {
  return cells.map((cell) => ({ role: roleOf(cell.text) ?? ('other' as Role), x0: cell.x0, x1: cell.x1 }));
}

function tryHeader(lines: TextLine[], i: number): Header | null {
  const line = lines[i];
  const single = headerCells(line.cells);
  const roles = single.map((c) => c.role);
  const known = roles.filter((r) => r !== 'other').length;
  if (roles.includes('date') && hasMoneyRoles(roles) && known >= 3 && known >= line.cells.length * 0.6) {
    return { index: i, endIndex: i, columns: buildColumns(single) };
  }

  // Two-line headers ("Transaction" over "Date", "Withdraw" over "(NPR)"): merge
  // the next line's cells into the ones they sit under, then retry.
  const next = lines[i + 1];
  if (!next || next.page !== line.page || next.y - line.y > 16) return null;
  const merged: TextCell[] = line.cells.map((c) => ({ ...c }));
  for (const cell of next.cells) {
    const target = merged.find((m) => cell.x0 < m.x1 + 4 && cell.x1 > m.x0 - 4);
    if (target) {
      target.text = `${target.text} ${cell.text}`;
      target.x0 = Math.min(target.x0, cell.x0);
      target.x1 = Math.max(target.x1, cell.x1);
    } else {
      merged.push({ ...cell });
    }
  }
  const pair = headerCells(merged);
  const pairRoles = pair.map((c) => c.role);
  const pairKnown = pairRoles.filter((r) => r !== 'other').length;
  if (pairRoles.includes('date') && hasMoneyRoles(pairRoles) && pairKnown >= 3 && pairKnown >= merged.length * 0.6) {
    return { index: i, endIndex: i + 1, columns: buildColumns(pair) };
  }
  return null;
}

function columnFor(columns: Column[], cell: TextCell): Role {
  const centre = (cell.x0 + cell.x1) / 2;
  const hit = columns.find((c) => centre >= c.left && centre < c.right);
  return hit?.role ?? 'other';
}

/* ------------------------------------------------------------------ */
/* Row assembly                                                        */
/* ------------------------------------------------------------------ */

interface Draft {
  page: number;
  y: number;
  date: string;
  descParts: { y: number; x: number; text: string }[];
  debit: Money | null;
  credit: Money | null;
  amount: Money | null;
  balance: Money | null;
  drcr: 'in' | 'out' | null;
  status: string;
  isBalanceRow: boolean;
}

function detectDayOrder(lines: TextLine[]): DayOrder {
  let dmy = 0;
  let mdy = 0;
  for (const line of lines) {
    for (const cell of line.cells) {
      const m = cell.text.match(/\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})\b/);
      if (!m) continue;
      if (+m[1] > 12) dmy++;
      if (+m[2] > 12) mdy++;
    }
  }
  return mdy > dmy ? 'mdy' : 'dmy';
}

function readDrCr(text: string): 'in' | 'out' | null {
  const t = text.trim().toLowerCase();
  if (/^(dr|debit|d|withdraw(al)?|out|sent|paid|payment)\.?$/.test(t)) return 'out';
  if (/^(cr|credit|c|deposit|in|received|load|refund)\.?$/.test(t)) return 'in';
  return null;
}

function parseWithHeader(lines: TextLine[], headers: Header[], order: DayOrder): Draft[] {
  const drafts: Draft[] = [];

  headers.forEach((header, h) => {
    const stop = headers[h + 1]?.index ?? lines.length;
    // Without a repeated header, one header's columns carry on across later pages.
    const region = lines.slice(header.endIndex + 1, stop);

    // Pass 1: anchors, the lines that carry a date in the date column.
    const anchors: Draft[] = [];
    const loose: TextLine[] = [];
    for (const line of region) {
      if (line.cells.some((cell) => FOOTER.test(cell.text))) break;
      const byRole = new Map<Role, TextCell[]>();
      for (const cell of line.cells) {
        const role = columnFor(header.columns, cell);
        byRole.set(role, [...(byRole.get(role) ?? []), cell]);
      }
      const dateText = (byRole.get('date') ?? []).map((c) => c.text).join(' ');
      const hit = findDate(dateText, order);
      if (!hit) {
        loose.push(line);
        continue;
      }
      const text = (role: Role) => (byRole.get(role) ?? []).map((c) => c.text).join(' ');
      // Text that spilled from the description into the date cell.
      const spill = dateText.replace(hit.match, '').replace(/\b\d{1,2}:\d{2}(:\d{2})?\s*(am|pm)?\b/gi, '').trim();
      const descParts = (byRole.get('desc') ?? []).map((c) => ({ y: line.y, x: c.x0, text: c.text }));
      for (const role of ['other'] as Role[]) {
        for (const c of byRole.get(role) ?? []) {
          if (!/^\d+$/.test(c.text)) descParts.push({ y: line.y, x: c.x0, text: c.text });
        }
      }
      if (spill && !/^\d+$/.test(spill)) descParts.unshift({ y: line.y, x: -1, text: spill });
      anchors.push({
        page: line.page,
        y: line.y,
        date: hit.iso,
        descParts,
        debit: parseMoney(text('debit')),
        credit: parseMoney(text('credit')),
        amount: parseMoney(text('amount')),
        balance: parseMoney(text('balance')),
        drcr: readDrCr(text('drcr')),
        status: text('status'),
        isBalanceRow: false,
      });
    }

    if (anchors.length === 0) return;

    // Pass 2: wrapped description lines join the nearest anchor, but only
    // within the table body (not the text block far below the last row).
    const gaps = anchors
      .slice(1)
      .map((a, i) => (a.page === anchors[i].page ? a.y - anchors[i].y : 0))
      .filter((g) => g > 0)
      .sort((a, b) => a - b);
    const typicalGap = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 30;
    for (const line of loose) {
      // "Opening Balance NPR. 100.00" / "Closing Balance ..." / "Total" lines are not
      // part of the nearest row's description; glued on, they made that row look like
      // a balance line and it was dropped.
      if (BALANCE_ROW.test(line.cells.map((c) => c.text).join(' ').trim())) continue;
      const onPage = anchors.filter((a) => a.page === line.page);
      if (onPage.length === 0) continue;
      if (line.y < onPage[0].y - typicalGap * 0.75 || line.y > onPage[onPage.length - 1].y + typicalGap * 0.75) continue;
      let nearest = onPage[0];
      for (const a of onPage) {
        if (Math.abs(a.y - line.y) < Math.abs(nearest.y - line.y)) nearest = a;
      }
      for (const cell of line.cells) {
        const role = columnFor(header.columns, cell);
        if (role === 'desc' || role === 'other' || role === 'date') {
          nearest.descParts.push({ y: line.y, x: cell.x0, text: cell.text });
        }
      }
    }

    drafts.push(...anchors);
  });

  for (const d of drafts) {
    d.descParts.sort((a, b) => a.y - b.y || a.x - b.x);
    d.isBalanceRow = BALANCE_ROW.test(d.descParts.map((p) => p.text).join(' '));
  }
  return drafts;
}

/** Header-less statements: lines that start with a date and end in amounts. */
function parseLoose(lines: TextLine[], order: DayOrder): Draft[] {
  const drafts: Draft[] = [];
  for (const line of lines) {
    const firstText = line.cells.slice(0, 2).map((c) => c.text).join(' ');
    const hit = findDate(firstText, order);
    if (!hit) continue;
    const money: Money[] = [];
    const desc: string[] = [];
    for (const cell of line.cells) {
      const withoutDate = cell.text.replace(hit.match, '').trim();
      if (!withoutDate) continue;
      const parsed = parseMoney(withoutDate);
      if (parsed && /[.,]\d{2}\b|^\d+$/.test(withoutDate) && money.length < 4) money.push(parsed);
      else if (!findDate(withoutDate, order)) desc.push(withoutDate);
    }
    if (money.length === 0) continue;
    const balance = money.length >= 2 ? money[money.length - 1] : null;
    const amount = money.length >= 2 ? money[money.length - 2] : money[0];
    const description = desc.join(' ');
    drafts.push({
      page: line.page,
      y: line.y,
      date: hit.iso,
      descParts: [{ y: line.y, x: 0, text: description }],
      debit: null,
      credit: null,
      amount,
      balance,
      drcr: null,
      status: '',
      isBalanceRow: BALANCE_ROW.test(description),
    });
  }
  return drafts;
}

/* ------------------------------------------------------------------ */
/* Source detection                                                    */
/* ------------------------------------------------------------------ */

export function detectSource(headerText: string): StatementSource {
  const t = headerText.toLowerCase();
  if (/dollar\s*card|prepaid\s*usd|usd\s*card/.test(t)) return 'dollar_card';
  if (/\besewa\b|e-sewa/.test(t)) return 'esewa';
  if (/\bkhalti\b/.test(t)) return 'khalti';
  if (/\bbank\b|a\/c\s*(no|type)|account\s*(no|number|statement)/.test(t)) return 'bank';
  return 'unknown';
}

function detectCurrency(headerText: string, source: StatementSource): 'NPR' | 'USD' {
  if (source === 'dollar_card') return 'USD';
  const m = headerText.match(/currency\s*:?\s*([A-Z0-9$]{3})/i);
  // "USD", or how text recognition sometimes reads it ("usb", "U5D", "US$").
  if (m && /^u[s5][dbo0$]$/i.test(m[1])) return 'USD';
  if (/\bamount\s*\(?usd\)?|\(usd\)/i.test(headerText)) return 'USD';
  return 'NPR';
}

function labelledAmount(text: string, label: RegExp): number | null {
  const m = text.match(new RegExp(`${label.source}\\s*:?\\s*(?:npr|rs|usd)?\\.?\\s*(-?[\\d,]+(?:\\.\\d+)?)`, 'i'));
  if (!m) return null;
  // The number is the last group; the label itself may contain groups ("bal(ance)?").
  return parseMoney(m[m.length - 1])?.value ?? null;
}

/* ------------------------------------------------------------------ */
/* Main entry                                                          */
/* ------------------------------------------------------------------ */

export function parseStatement(lines: TextLine[]): ParsedStatement {
  const warnings: string[] = [];
  const order = detectDayOrder(lines);

  const headers: Header[] = [];
  for (let i = 0; i < lines.length; i++) {
    const header = tryHeader(lines, i);
    if (header) {
      headers.push(header);
      i = header.endIndex;
    }
  }

  const firstHeaderIndex = headers[0]?.index ?? Math.min(lines.length, 12);
  const headerText = lines
    .slice(0, firstHeaderIndex)
    .map((line) => line.cells.map((c) => c.text).join('  '))
    .join('\n');

  let drafts = headers.length ? parseWithHeader(lines, headers, order) : [];
  let layout: ParsedStatement['layout'] = 'table';
  if (drafts.length === 0) {
    layout = 'lines';
    drafts = parseLoose(lines, order);
    if (drafts.length) warnings.push('No column headings were recognised, so rows were read line by line. Check directions carefully.');
  }

  const source = detectSource(headerText);
  const currency = detectCurrency(headerText + '\n' + headers.map((h) => lines[h.index].cells.map((c) => c.text).join(' ')).join(' '), source);

  // Opening/closing balances: printed balance rows first, then labelled header values.
  let openingBalance: number | null = null;
  let closingBalance: number | null = null;
  for (const d of drafts) {
    if (!d.isBalanceRow) continue;
    const label = d.descParts.map((p) => p.text).join(' ');
    const value = d.balance?.value ?? d.amount?.value ?? d.credit?.value ?? d.debit?.value ?? null;
    if (/opening|brought|b\/?f/i.test(label) && openingBalance === null) openingBalance = value;
    if (/closing|carried|c\/?f/i.test(label)) closingBalance = value;
  }
  const allText = lines.map((l) => l.cells.map((c) => c.text).join('  ')).join('\n');
  openingBalance ??= labelledAmount(allText, /opening\s*bal(ance)?/);
  closingBalance ??= labelledAmount(allText, /closing\s*bal(ance)?/);

  let skippedStatus = 0;
  const movements = drafts.filter((d) => {
    if (d.isBalanceRow) return false;
    if (d.status && FAILED_STATUS.test(d.status)) {
      skippedStatus++;
      return false;
    }
    return true;
  });
  const noAmount = movements.filter(
    (d) => !(d.debit?.value || d.credit?.value || d.amount?.value),
  ).length;
  if (noAmount) {
    warnings.push(
      `${noAmount} dated ${noAmount === 1 ? 'row has' : 'rows have'} no readable amount and ${noAmount === 1 ? 'is' : 'are'} not in this list. Compare with the statement and add ${noAmount === 1 ? 'it' : 'them'} by hand if needed.`,
    );
  }
  if (skippedStatus) {
    warnings.push(`${skippedStatus} failed, pending or reversed ${skippedStatus === 1 ? 'entry was' : 'entries were'} left out.`);
  }

  // Statements list newest-first or oldest-first; balances tell us which.
  const withBalance = movements.filter((d) => d.balance);
  // When a single Amount column marks spending with a minus sign or brackets,
  // an unsigned amount in that column is money in.
  const signedAmounts = movements.some((d) => d.amount?.sign === 'out' && !d.drcr);
  const rowsFor = (list: Draft[]): StatementRow[] => {
    const rows: StatementRow[] = [];
    let prevBalance: number | null = openingBalance;
    for (const d of list) {
      let amount: number | null = null;
      let direction: 'in' | 'out' | null = null;
      let guessed = false;
      const debit = d.debit?.value ?? 0;
      const credit = d.credit?.value ?? 0;
      if (debit > 0 && credit === 0) {
        amount = debit;
        direction = 'out';
      } else if (credit > 0 && debit === 0) {
        amount = credit;
        direction = 'in';
      } else if (d.amount && d.amount.value !== 0) {
        amount = d.amount.value;
        direction = d.drcr ?? d.amount.sign ?? (signedAmounts ? 'in' : null);
      } else if (debit > 0 && credit > 0) {
        // Both columns filled: record the net movement.
        amount = Math.abs(credit - debit);
        direction = credit >= debit ? 'in' : 'out';
      }
      if (amount === null || amount === 0) continue;

      const balance = d.balance ? (d.balance.sign === 'out' ? -d.balance.value : d.balance.value) : null;
      if (prevBalance !== null && balance !== null) {
        const inferred = near(prevBalance + amount, balance) ? 'in' : near(prevBalance - amount, balance) ? 'out' : null;
        if (!direction && inferred) direction = inferred;
      }
      if (!direction) {
        direction = 'out';
        guessed = true;
      }
      const balanceOk =
        prevBalance !== null && balance !== null
          ? near(prevBalance + (direction === 'in' ? amount : -amount), balance)
          : null;

      const description = d.descParts
        .map((p) => p.text)
        .join(' ')
        .replace(/\s+/g, ' ')
        .replace(/\s*-\s+(?=\S)/g, '-')
        .trim();
      rows.push({
        date: d.date,
        description: description || 'Statement entry',
        amount: round2(amount),
        direction,
        balance,
        balanceOk,
        directionGuessed: guessed,
      });
      if (balance !== null) prevBalance = balance;
    }
    return rows;
  };

  let rows = rowsFor(movements);
  if (withBalance.length >= 2) {
    const reversed = rowsFor([...movements].reverse());
    const score = (list: StatementRow[]) => list.filter((r) => r.balanceOk).length;
    if (score(reversed) > score(rows)) rows = reversed;
  }

  if (rows.some((r) => r.directionGuessed)) {
    warnings.push('Some rows had no debit/credit marker; they were set to money out. Check them before importing.');
  }
  const broken = rows.filter((r) => r.balanceOk === false).length;
  if (broken) {
    warnings.push(`${broken} ${broken === 1 ? 'row does' : 'rows do'} not agree with the running balance. An amount may have been misread.`);
  }

  let totalsMatch: boolean | null = null;
  if (openingBalance !== null && closingBalance !== null && rows.length) {
    const net = rows.reduce((sum, r) => sum + (r.direction === 'in' ? r.amount : -r.amount), 0);
    totalsMatch = near(round2(openingBalance + net), closingBalance);
    if (!totalsMatch) {
      warnings.push('The rows found do not add up to the closing balance, so some may be missing or misread.');
    }
  }

  if (rows.length === 0) {
    warnings.push(
      lines.length === 0
        ? 'This PDF has no readable text. It may be a scanned image, which cannot be imported.'
        : 'No transactions were found in this PDF.',
    );
  }

  const dates = rows.map((r) => r.date).sort();
  return {
    source,
    currency,
    rows,
    openingBalance,
    closingBalance,
    totalsMatch,
    period: dates.length ? { from: dates[0], to: dates[dates.length - 1] } : null,
    warnings,
    headerText,
    layout,
  };
}
