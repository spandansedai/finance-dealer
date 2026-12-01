/**
 * @file lib/statements/types.ts
 * @description Shapes shared by the statement-import pipeline:
 * PDF text -> positioned lines -> parsed statement rows -> reviewed import rows.
 */

/** A run of text on one line, with its horizontal extent in page units. */
export interface TextCell {
  text: string;
  x0: number;
  x1: number;
}

/** One visual line of a PDF page, cells sorted left to right. */
export interface TextLine {
  page: number;
  /** Baseline position, growing downwards. */
  y: number;
  cells: TextCell[];
}

export type StatementSource = 'bank' | 'esewa' | 'khalti' | 'dollar_card' | 'unknown';

/** A money movement read from the statement, before the user reviews it. */
export interface StatementRow {
  /** ISO date (YYYY-MM-DD). */
  date: string;
  description: string;
  /** Always positive; direction says which way it moved. */
  amount: number;
  direction: 'in' | 'out';
  /** Running balance after this row, when the statement prints one. */
  balance: number | null;
  /** True when the previous balance +/- this amount equals this balance. */
  balanceOk: boolean | null;
  /** True when the direction had to be guessed rather than read from a column. */
  directionGuessed: boolean;
}

export interface ParsedStatement {
  source: StatementSource;
  currency: 'NPR' | 'USD';
  rows: StatementRow[];
  openingBalance: number | null;
  closingBalance: number | null;
  /**
   * Whether opening + money in - money out equals the closing balance.
   * null when the statement doesn't print both balances.
   */
  totalsMatch: boolean | null;
  /** First and last transaction dates. */
  period: { from: string; to: string } | null;
  /** Plain-language problems worth showing the user. */
  warnings: string[];
  /** Text from above the transaction table (account holder, bank name...). */
  headerText: string;
  /** 'table' when column headings were found; 'lines' when rows were guessed line by line. */
  layout?: 'table' | 'lines';
}
