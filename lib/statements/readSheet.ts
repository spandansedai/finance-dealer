/**
 * @file lib/statements/readSheet.ts
 * @description Opens an Excel (.xlsx / .xls) or CSV statement export in the
 * browser and returns the cells of its first sheet.
 *
 * Privacy: like the PDF reader, the file is read inside the browser tab only.
 * It is never uploaded, stored, or logged.
 */

import type { SheetCell, SheetData } from './sheetMapping';

export type ReadSheetResult = { ok: true; sheet: SheetData } | { ok: false; message: string };

const MAX_BYTES = 15 * 1024 * 1024;
/** Statement exports are a few thousand rows at most; stop runaway files early. */
const MAX_ROWS = 20_000;

export const SPREADSHEET_FILE = /\.(xlsx|xls|csv)$/i;

export function spreadsheetKind(file: File): SheetData['kind'] | null {
  const ext = file.name.match(SPREADSHEET_FILE)?.[1]?.toLowerCase();
  if (ext === 'xlsx' || ext === 'xls' || ext === 'csv') return ext;
  if (file.type === 'text/csv') return 'csv';
  return null;
}

function toCell(value: unknown): SheetCell {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10);
  const text = String(value).replace(/\s+/g, ' ').trim();
  return text === '' ? null : text;
}

export async function readSpreadsheet(file: File): Promise<ReadSheetResult> {
  const kind = spreadsheetKind(file);
  if (!kind) return { ok: false, message: 'Choose an Excel (.xlsx, .xls) or CSV file.' };
  if (file.size > MAX_BYTES) {
    return { ok: false, message: 'That file is larger than 15 MB. Statement exports are usually much smaller; check it is the right file.' };
  }

  // A real .xlsx is a zip file ("PK"). (.xls is left alone: many banks export
  // an HTML table named .xls, which the reader handles.)
  if (kind === 'xlsx') {
    const magic = new Uint8Array(await file.slice(0, 2).arrayBuffer());
    if (magic[0] !== 0x50 || magic[1] !== 0x4b) {
      return { ok: false, message: 'This file is not a real Excel workbook, even though it ends in .xlsx. Try exporting it again.' };
    }
  }

  const XLSX = await import('xlsx');
  let workbook: import('xlsx').WorkBook;
  try {
    workbook =
      kind === 'csv'
        ? // raw: keep every CSV value as typed text, so "03/11/2025" is not
          // silently re-read as a US date before the user picks the date order.
          XLSX.read(await file.text(), { type: 'string', raw: true, dense: true, sheets: 0 })
        : XLSX.read(new Uint8Array(await file.arrayBuffer()), { type: 'array', dense: true, cellDates: false, sheets: 0 });
  } catch (error) {
    const text = String((error as Error)?.message ?? '');
    if (/password|encrypt/i.test(text)) {
      return {
        ok: false,
        message:
          'This spreadsheet is password protected, and protected Excel files cannot be opened here. Open it in Excel or LibreOffice, remove the password, save, and choose it again.',
      };
    }
    return { ok: false, message: 'This file could not be opened as a spreadsheet. It may be damaged; try exporting it again.' };
  }

  const sheetName = workbook.SheetNames[0];
  const worksheet = sheetName ? workbook.Sheets[sheetName] : undefined;
  if (!worksheet || !worksheet['!ref']) {
    return { ok: false, message: 'The first sheet of this file is empty. Nothing was imported.' };
  }

  const start = XLSX.utils.decode_range(worksheet['!ref']).s.r;
  const raw = XLSX.utils.sheet_to_json<unknown[]>(worksheet, { header: 1, raw: true, defval: null, blankrows: true });
  if (raw.length > MAX_ROWS) {
    return { ok: false, message: `This sheet has more than ${MAX_ROWS.toLocaleString()} rows. Export a shorter date range and try again.` };
  }

  const rows: SheetCell[][] = [];
  const rowNumbers: number[] = [];
  raw.forEach((row, i) => {
    rows.push((row ?? []).map(toCell));
    rowNumbers.push(start + i + 1);
  });
  // Trailing empty rows carry nothing.
  while (rows.length && rows[rows.length - 1].every((c) => c === null)) {
    rows.pop();
    rowNumbers.pop();
  }
  if (rows.length === 0) return { ok: false, message: 'The first sheet of this file is empty. Nothing was imported.' };

  return {
    ok: true,
    sheet: {
      kind,
      fileName: file.name,
      sheetName,
      sheetCount: workbook.SheetNames.length,
      date1904: Boolean(workbook.Workbook?.WBProps?.date1904),
      rows,
      rowNumbers,
    },
  };
}
