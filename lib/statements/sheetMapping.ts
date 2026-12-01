/**
 * @file lib/statements/sheetMapping.ts
 * @description Turns the cells of a spreadsheet export into statement rows,
 * using a column mapping the user confirms (Date, Description, Debit/Credit or
 * one signed Amount column...). The result is the same `ParsedStatement` the PDF
 * reader produces, so both go through one review, duplicate check and save.
 *
 * Rows that can't be read are never dropped quietly: each one comes back in
 * `problems` with its spreadsheet row number and the reason.
 * Pure functions, no I/O.
 */

import {
  BALANCE_ROW,
  FAILED_STATUS,
  detectSource,
  findDate,
  near,
  parseMoney,
  roleOf,
  round2,
  type DayOrder,
} from './parse';
import type { ParsedStatement, StatementRow } from './types';

export type SheetCell = string | number | null;

export interface SheetData {
  kind: 'xlsx' | 'xls' | 'csv';
  fileName: string;
  sheetName: string;
  sheetCount: number;
  /** Excel workbooks from old Macs count days from 1904 instead of 1900. */
  date1904: boolean;
  /** Cells of the first sheet. Numbers stay numbers; text is trimmed. */
  rows: SheetCell[][];
  /** The spreadsheet row number (1-based) of each entry in `rows`. */
  rowNumbers: number[];
}

export const MAPPED_FIELDS = ['date', 'description', 'details', 'debit', 'credit', 'amount', 'drcr', 'balance', 'status'] as const;
export type MappedField = (typeof MAPPED_FIELDS)[number];

export interface ColumnMapping {
  /** Index into `sheet.rows` of the header row. */
  headerRow: number;
  /** split = separate money-out / money-in columns; single = one Amount column with +/-. */
  amountMode: 'split' | 'single';
  dayOrder: DayOrder;
  /** Column index for each field, or null when not used. */
  columns: Record<MappedField, number | null>;
}

export interface SheetProblem {
  rowNumber: number;
  /** 'error' = could not be read; 'skipped' = deliberately left out (balance line, failed payment...). */
  kind: 'error' | 'skipped';
  reason: string;
}

export interface SheetParseResult {
  statement: ParsedStatement;
  problems: SheetProblem[];
}

/* ------------------------------------------------------------------ */
/* Column names                                                        */
/* ------------------------------------------------------------------ */

export function columnLetter(index: number): string {
  let n = index + 1;
  let out = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    out = String.fromCharCode(65 + r) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

export const cellText = (cell: SheetCell | undefined): string => (cell === null || cell === undefined ? '' : String(cell));

export const normaliseHeader = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** How a column is labelled in the UI: its header text, or its letter when the header is blank. */
export function columnLabel(sheet: SheetData, headerRow: number, index: number): string {
  const text = cellText(sheet.rows[headerRow]?.[index]);
  return text ? `${text} (${columnLetter(index)})` : `Column ${columnLetter(index)}`;
}

export function columnCount(sheet: SheetData): number {
  return sheet.rows.reduce((max, row) => Math.max(max, row.length), 0);
}

/**
 * Field for a header, using the PDF reader's synonyms first and then looser
 * "contains" rules common in wallet exports ("Date Time", "Dr.", "Remarks").
 */
function fieldOf(header: string): MappedField | null {
  const text = header.trim();
  if (!text) return null;
  switch (roleOf(text)) {
    case 'date':
      return 'date';
    case 'valueDate':
      return null; // used only when nothing better is found
    case 'desc':
      return 'description';
    case 'debit':
      return 'debit';
    case 'credit':
      return 'credit';
    case 'amount':
      return 'amount';
    case 'balance':
      return 'balance';
    case 'drcr':
      return 'drcr';
    case 'status':
      return 'status';
  }
  // "Amount(-) Rs" / "Amount(+) Rs" (Khalti): signed column headings.
  if (/amount|amt/i.test(text) && /\(\s*-\s*\)|\s-\s|−/.test(text)) return 'debit';
  if (/amount|amt/i.test(text) && /\(\s*\+\s*\)|\s\+\s/.test(text)) return 'credit';
  const t = normaliseHeader(text);
  if (/\b(date|miti)\b/.test(t)) return 'date';
  if (/\b(debit|dr|withdraw\w*|money out|paid out|sent)\b/.test(t)) return 'debit';
  if (/\b(credit|cr|deposit\w*|money in|received)\b/.test(t)) return 'credit';
  if (/\bbalance\b/.test(t)) return 'balance';
  if (/\b(amount|amt)\b/.test(t)) return 'amount';
  if (/\bstatus\b/.test(t)) return 'status';
  if (/\b(description|particulars?|narration|remarks?|details?|purpose|merchant|service|product|message|note)\b/.test(t)) return 'description';
  return null;
}

const emptyColumns = (): Record<MappedField, number | null> =>
  Object.fromEntries(MAPPED_FIELDS.map((f) => [f, null])) as Record<MappedField, number | null>;

/** Columns guessed from one header row. */
function columnsFromHeader(header: SheetCell[]): Record<MappedField, number | null> {
  const columns = emptyColumns();
  let valueDate: number | null = null;
  header.forEach((cell, index) => {
    const text = cellText(cell);
    if (!text) return;
    if (roleOf(text) === 'valueDate') {
      valueDate ??= index;
      return;
    }
    const field = fieldOf(text);
    if (!field) return;
    if (columns[field] === null) columns[field] = index;
    else if (field === 'description' && columns.details === null) columns.details = index;
  });
  columns.date ??= valueDate;
  return columns;
}

/** Guess which row is the header and what each column holds. */
export function guessMapping(sheet: SheetData): ColumnMapping {
  let best = { row: -1, score: 0 };
  const limit = Math.min(sheet.rows.length, 40);
  for (let r = 0; r < limit; r++) {
    const columns = columnsFromHeader(sheet.rows[r]);
    const hasMoney = columns.debit !== null || columns.credit !== null || columns.amount !== null;
    const score = Object.values(columns).filter((c) => c !== null).length + (columns.date !== null ? 2 : 0) + (hasMoney ? 2 : 0);
    if (columns.date !== null && hasMoney && score > best.score) best = { row: r, score };
  }
  const headerRow = best.row >= 0 ? best.row : Math.max(0, sheet.rows.findIndex((row) => row.some((c) => c !== null)));
  return mappingForHeaderRow(sheet, headerRow);
}

/** The guessed mapping for a given header row (used when the user picks a different row). */
export function mappingForHeaderRow(sheet: SheetData, headerRow: number): ColumnMapping {
  const columns = columnsFromHeader(sheet.rows[headerRow] ?? []);
  const amountMode = columns.debit !== null || columns.credit !== null ? 'split' : 'single';
  if (amountMode === 'split') columns.amount = null;
  return { headerRow, amountMode, columns, dayOrder: detectSheetDayOrder(sheet, headerRow, columns.date) };
}

/** Day-first unless some text date in the column only makes sense month-first. */
export function detectSheetDayOrder(sheet: SheetData, headerRow: number, dateColumn: number | null): DayOrder {
  if (dateColumn === null) return 'dmy';
  let dmy = 0;
  let mdy = 0;
  for (let r = headerRow + 1; r < sheet.rows.length; r++) {
    const cell = sheet.rows[r][dateColumn];
    if (typeof cell !== 'string') continue;
    const m = cell.match(/\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})\b/);
    if (!m) continue;
    if (+m[1] > 12) dmy++;
    if (+m[2] > 12) mdy++;
  }
  return mdy > dmy ? 'mdy' : 'dmy';
}

/** True when the date column has dates like 03/04/2025 that read differently day-first and month-first. */
export function hasAmbiguousDates(sheet: SheetData, mapping: ColumnMapping): boolean {
  const col = mapping.columns.date;
  if (col === null) return false;
  for (let r = mapping.headerRow + 1; r < sheet.rows.length; r++) {
    const cell = sheet.rows[r][col];
    if (typeof cell !== 'string') continue;
    const m = cell.match(/\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})\b/);
    if (m && +m[1] <= 12 && +m[2] <= 12 && m[1] !== m[2]) return true;
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* Cell values                                                         */
/* ------------------------------------------------------------------ */

const pad = (n: number) => String(n).padStart(2, '0');

/**
 * Excel stores dates as a day count: 1 = 1900-01-01 (with Excel's fake
 * 1900-02-29 counted, hence the 1899-12-30 epoch), or 0 = 1904-01-01 on
 * old Mac workbooks. A time of day is the fraction and is dropped.
 */
export function excelSerialToIso(serial: number, date1904 = false): string | null {
  // 1990-01-01 .. 2060-12-31, matching the range accepted for text dates.
  const days = Math.floor(serial);
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  const date = new Date(epoch + days * 86_400_000);
  const y = date.getUTCFullYear();
  if (y < 1990 || y > 2060) return null;
  return `${y}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

export function readDateCell(cell: SheetCell, order: DayOrder, date1904: boolean): string | null {
  if (cell === null) return null;
  if (typeof cell === 'number') {
    // 20251103 written as a number
    if (/^\d{8}$/.test(String(cell))) return findDate(String(cell).replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3'), order)?.iso ?? null;
    return excelSerialToIso(cell, date1904);
  }
  const text = cell.trim();
  if (/^\d{8}$/.test(text)) return findDate(text.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3'), order)?.iso ?? null;
  // A serial number that arrived as text (some CSV exports).
  if (/^\d{5}(\.\d+)?$/.test(text)) return excelSerialToIso(Number(text), date1904);
  return findDate(text, order)?.iso ?? null;
}

interface CellMoney {
  value: number;
  sign: 'in' | 'out' | null;
}

/** null = empty cell, 'bad' = something there that isn't an amount. */
function readMoneyCell(cell: SheetCell): CellMoney | null | 'bad' {
  if (cell === null) return null;
  if (typeof cell === 'number') return { value: Math.abs(cell), sign: cell < 0 ? 'out' : null };
  const text = cell.trim();
  if (!text || /^[-–—]$/.test(text)) return null;
  const parsed = parseMoney(text.replace(/\s+/g, ''));
  return parsed ? { value: parsed.value, sign: parsed.sign } : 'bad';
}

function directionFromType(text: string): 'in' | 'out' | null {
  const t = text.toLowerCase();
  if (/^(dr|d)\.?$|debit|withdraw|paid|payment|sent|transfer\s*out|out\b|purchase|charge|fee/.test(t)) return 'out';
  if (/^(cr|c)\.?$|credit|deposit|received|receive|refund|cash\s*back|load|top.?up\s*in|transfer\s*in|\bin\b/.test(t)) return 'in';
  return null;
}

const quote = (cell: SheetCell) => `"${cellText(cell).slice(0, 40)}"`;

/* ------------------------------------------------------------------ */
/* Apply a mapping                                                     */
/* ------------------------------------------------------------------ */

interface Draft {
  rowNumber: number;
  date: string;
  description: string;
  amount: number;
  direction: 'in' | 'out';
  balance: number | null;
}

export function applyMapping(sheet: SheetData, mapping: ColumnMapping): SheetParseResult {
  const { columns, amountMode, dayOrder, headerRow } = mapping;
  const problems: SheetProblem[] = [];
  const drafts: Draft[] = [];
  let openingBalance: number | null = null;
  let closingBalance: number | null = null;
  const label = (field: MappedField) => {
    const index = columns[field];
    return index === null ? field : columnLabel(sheet, headerRow, index);
  };

  // Wallet exports (Khalti) name the other party in separate From / To columns.
  const headerTexts = (sheet.rows[headerRow] ?? []).map((c) => normaliseHeader(cellText(c)));
  const fromCol = headerTexts.findIndex((h) => h === 'from' || h === 'sender');
  const toCol = headerTexts.findIndex((h) => h === 'to' || h === 'receiver');

  for (let r = headerRow + 1; r < sheet.rows.length; r++) {
    const row = sheet.rows[r];
    const rowNumber = sheet.rowNumbers[r];
    if (row.every((c) => c === null)) continue; // blank spacer row
    const get = (field: MappedField): SheetCell => {
      const index = columns[field];
      return index === null ? null : (row[index] ?? null);
    };
    const description = [cellText(get('description')), cellText(get('details'))].filter(Boolean).join(' - ');
    const rowText = row.map(cellText).join(' ');

    // A repeated header (multi-page exports) is not a transaction.
    if (columns.date !== null && cellText(row[columns.date]) === cellText(sheet.rows[headerRow][columns.date]) && cellText(row[columns.date])) {
      problems.push({ rowNumber, kind: 'skipped', reason: 'Repeated header row' });
      continue;
    }

    const balanceCell = readMoneyCell(get('balance'));
    const balance = balanceCell && balanceCell !== 'bad' ? (balanceCell.sign === 'out' ? -balanceCell.value : balanceCell.value) : null;

    if (BALANCE_ROW.test(description) || (!get('date') && BALANCE_ROW.test(rowText))) {
      const value = balance ?? firstMoney([get('amount'), get('credit'), get('debit')]);
      if (/opening|brought|b\/?f/i.test(rowText) && openingBalance === null) openingBalance = value;
      if (/closing|carried|c\/?f/i.test(rowText)) closingBalance = value;
      problems.push({ rowNumber, kind: 'skipped', reason: 'Opening/closing balance or total line, not a transaction' });
      continue;
    }

    const status = cellText(get('status'));
    if (status && FAILED_STATUS.test(status)) {
      problems.push({ rowNumber, kind: 'skipped', reason: `Status is "${status}", so no money moved` });
      continue;
    }

    // Summary blocks under the table ("Total 98", "Pending 0"): no date and no money.
    const anyMoney = (['debit', 'credit', 'amount'] as const).some((f) => {
      const m = readMoneyCell(get(f));
      return m !== null && m !== 'bad' && m.value !== 0;
    });
    if (!anyMoney && !readDateCell(get('date'), dayOrder, sheet.date1904)) {
      problems.push({ rowNumber, kind: 'skipped', reason: 'Summary line, not a transaction' });
      continue;
    }

    const errors: string[] = [];
    const dateCell = get('date');
    const date = readDateCell(dateCell, dayOrder, sheet.date1904);
    if (!date) errors.push(dateCell === null ? 'no date' : `couldn't read the date ${quote(dateCell)}`);

    let amount: number | null = null;
    let direction: 'in' | 'out' | null = null;
    if (amountMode === 'split') {
      const debit = readMoneyCell(get('debit'));
      const credit = readMoneyCell(get('credit'));
      if (debit === 'bad') errors.push(`couldn't read the amount ${quote(get('debit'))} in ${label('debit')}`);
      if (credit === 'bad') errors.push(`couldn't read the amount ${quote(get('credit'))} in ${label('credit')}`);
      if (debit !== 'bad' && credit !== 'bad') {
        const out = debit?.value ?? 0;
        const inn = credit?.value ?? 0;
        if (out > 0 && inn > 0) {
          amount = Math.abs(inn - out);
          direction = inn >= out ? 'in' : 'out';
        } else if (out > 0) {
          amount = out;
          direction = 'out';
        } else if (inn > 0) {
          amount = inn;
          direction = 'in';
        } else {
          errors.push('no amount in either the money-out or money-in column');
        }
      }
    } else {
      const cell = readMoneyCell(get('amount'));
      if (cell === 'bad') errors.push(`couldn't read the amount ${quote(get('amount'))}`);
      else if (cell === null || cell.value === 0) errors.push('no amount');
      else {
        amount = cell.value;
        const typeText = cellText(get('drcr'));
        // A Dr/Cr column wins; otherwise minus = money out and plus = money in.
        direction = (typeText ? directionFromType(typeText) : null) ?? cell.sign ?? 'in';
        if (typeText && !directionFromType(typeText) && !cell.sign) {
          errors.push(`couldn't tell from ${quote(typeText)} whether money came in or went out`);
        }
      }
    }

    if (errors.length || !date || amount === null || direction === null) {
      problems.push({ rowNumber, kind: 'error', reason: capitalise(errors.join('; ') || 'could not be read') });
      continue;
    }
    // "Bank debit of Rs 94.0" + From "GlobalIME Bank Limited" -> "... (from GlobalIME Bank Limited)".
    const partyCol = direction === 'in' ? fromCol : toCol;
    const party = partyCol >= 0 ? cellText(row[partyCol]) : '';
    const fullDescription =
      party && !description.toLowerCase().includes(party.toLowerCase())
        ? `${description || 'Statement entry'} (${direction === 'in' ? 'from' : 'to'} ${party})`
        : description || 'Statement entry';
    drafts.push({ rowNumber, date, description: fullDescription, amount: round2(amount), direction, balance });
  }

  // Same balance checks as the PDF reader, trying both row orders.
  const toRows = (list: Draft[]): StatementRow[] => {
    let prev: number | null = openingBalance;
    return list.map((d) => {
      const balanceOk = prev !== null && d.balance !== null ? near(prev + (d.direction === 'in' ? d.amount : -d.amount), d.balance) : null;
      if (d.balance !== null) prev = d.balance;
      return { date: d.date, description: d.description, amount: d.amount, direction: d.direction, balance: d.balance, balanceOk, directionGuessed: false };
    });
  };
  let rows = toRows(drafts);
  if (drafts.filter((d) => d.balance !== null).length >= 2) {
    const reversed = toRows([...drafts].reverse());
    const score = (list: StatementRow[]) => list.filter((x) => x.balanceOk).length;
    if (score(reversed) > score(rows)) rows = reversed;
  }

  const warnings: string[] = [];
  const broken = rows.filter((x) => x.balanceOk === false).length;
  if (broken) {
    warnings.push(`${broken} ${broken === 1 ? 'row does' : 'rows do'} not agree with the running balance. Check the column mapping.`);
  }
  let totalsMatch: boolean | null = null;
  if (openingBalance !== null && closingBalance !== null && rows.length) {
    const net = rows.reduce((sum, x) => sum + (x.direction === 'in' ? x.amount : -x.amount), 0);
    totalsMatch = near(round2(openingBalance + net), closingBalance);
  }

  const headerText = [sheet.fileName, ...sheet.rows.slice(0, headerRow).map((row) => row.map(cellText).join('  '))].join('\n');
  const headerCells = (sheet.rows[headerRow] ?? []).map(cellText).join(' ');
  const dates = rows.map((x) => x.date).sort();
  return {
    statement: {
      source: detectSource(headerText),
      currency: /\busd\b|\$/i.test(headerText + ' ' + headerCells) ? 'USD' : 'NPR',
      rows,
      openingBalance,
      closingBalance,
      totalsMatch,
      period: dates.length ? { from: dates[0], to: dates[dates.length - 1] } : null,
      warnings,
      headerText,
    },
    problems,
  };
}

function firstMoney(cells: SheetCell[]): number | null {
  for (const cell of cells) {
    const m = readMoneyCell(cell);
    if (m && m !== 'bad') return m.sign === 'out' ? -m.value : m.value;
  }
  return null;
}

const capitalise = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** What still has to be chosen before the mapping can be used. */
export function mappingGaps(mapping: ColumnMapping): string[] {
  const gaps: string[] = [];
  const c = mapping.columns;
  if (c.date === null) gaps.push('Choose the Date column.');
  if (mapping.amountMode === 'split' && c.debit === null && c.credit === null) gaps.push('Choose the money-out and/or money-in column.');
  if (mapping.amountMode === 'single' && c.amount === null) gaps.push('Choose the Amount column.');
  return gaps;
}

/* ------------------------------------------------------------------ */
/* Presets                                                             */
/* ------------------------------------------------------------------ */

/** A saved mapping. Columns are remembered by header name, so a reordered export still matches. */
export interface MappingPreset {
  name: string;
  amountMode: ColumnMapping['amountMode'];
  dayOrder: DayOrder;
  columns: Partial<Record<MappedField, string>>;
}

export function presetFromMapping(name: string, sheet: SheetData, mapping: ColumnMapping): MappingPreset {
  const header = sheet.rows[mapping.headerRow] ?? [];
  const columns: MappingPreset['columns'] = {};
  for (const field of MAPPED_FIELDS) {
    const index = mapping.columns[field];
    if (index === null) continue;
    const text = normaliseHeader(cellText(header[index]));
    if (text) columns[field] = text;
  }
  return { name: name.trim(), amountMode: mapping.amountMode, dayOrder: mapping.dayOrder, columns };
}

/** Columns a preset needs that have no header name (they can't be saved). */
export function unnamedMappedColumns(sheet: SheetData, mapping: ColumnMapping): string[] {
  const header = sheet.rows[mapping.headerRow] ?? [];
  return MAPPED_FIELDS.filter((f) => mapping.columns[f] !== null && !normaliseHeader(cellText(header[mapping.columns[f]!]))).map((f) =>
    columnLetter(mapping.columns[f]!),
  );
}

/** The mapping a preset gives for this sheet, or null when its columns aren't all there. */
export function mappingFromPreset(sheet: SheetData, preset: MappingPreset): ColumnMapping | null {
  const wanted = Object.entries(preset.columns) as [MappedField, string][];
  if (wanted.length === 0) return null;
  const limit = Math.min(sheet.rows.length, 40);
  for (let r = 0; r < limit; r++) {
    const header = sheet.rows[r].map((c) => normaliseHeader(cellText(c)));
    const columns = emptyColumns();
    let all = true;
    for (const [field, name] of wanted) {
      const index = header.indexOf(name);
      if (index < 0) {
        all = false;
        break;
      }
      columns[field] = index;
    }
    if (all) {
      const mapping: ColumnMapping = { headerRow: r, amountMode: preset.amountMode, dayOrder: preset.dayOrder, columns };
      return mappingGaps(mapping).length ? null : mapping;
    }
  }
  return null;
}
