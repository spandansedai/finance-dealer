/**
 * @file components/StatementImport.tsx
 * @description Statement import: pick an account and a PDF, image (PNG/JPG, read
 * with on-device OCR), Excel or CSV file,
 * review the rows read from it, then save the ones you keep. Spreadsheets get
 * one extra step first, where the user confirms which column is which.
 *
 * Files are read in the browser (lib/statements/readPdf.ts, readSheet.ts) and
 * never uploaded or stored. This component never writes anywhere itself: it hands the reviewed
 * rows to `onImport`, which the page saves to Supabase for a signed-in user or
 * to the in-memory guest book in guest mode. Nothing is saved before the user
 * presses Save.
 */

'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { Account, AccountTransfer, BalanceAdjustment, Transaction } from '@/types';
import { formatNepaliNumber } from '@/lib/calculations/finance';
import {
  EXPENSE_CATEGORIES,
  INCOME_CATEGORIES,
  classifyRows,
  suggestCategory,
  type ImportRow,
  type TransferFix,
} from '@/lib/statements/classify';
import type { ParsedStatement } from '@/lib/statements/types';
import {
  MAPPED_FIELDS,
  applyMapping,
  cellText,
  columnCount,
  columnLabel,
  guessMapping,
  hasAmbiguousDates,
  mappingForHeaderRow,
  mappingFromPreset,
  mappingGaps,
  presetFromMapping,
  readDateCell,
  unnamedMappedColumns,
  type ColumnMapping,
  type MappedField,
  type MappingPreset,
  type SheetData,
  type SheetProblem,
} from '@/lib/statements/sheetMapping';
import { deletePreset, loadPresets, savePreset } from '@/lib/statements/presets';
import { bookEntriesNotOnStatement, reconcile, statementBalances } from '@/lib/statements/reconcile';
import { loadIdentity, saveIdentity, splitList, type OwnIdentity } from '@/lib/statements/identity';
import {
  Button,
  FieldHint,
  Input,
  Label,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalOverlay,
  Notice,
  Select,
  Tag,
} from '@/components/ui';

export interface StatementImportPayload {
  transactions: Omit<Transaction, 'id'>[];
  transfers: Omit<AccountTransfer, 'id'>[];
  /** At most one: the statement's opening balance, so the account starts where the bank does. */
  adjustments: Omit<BalanceAdjustment, 'id'>[];
  /** Income/expense entries from the other account's statement that are now part of a transfer. */
  replaceTransactionIds: string[];
  /** Existing transfers set to the amount that arrived (the fee is saved as an expense). */
  transferAmountFixes: { id: string; amount: number }[];
}

interface Props {
  accounts: Account[];
  transactions: Transaction[];
  transfers: AccountTransfer[];
  adjustments: BalanceAdjustment[];
  /** Guest books live in memory and are never pruned. */
  isGuest: boolean;
  onClose: () => void;
  /** Saves the reviewed rows. Resolve with an error message to keep the dialog open. */
  onImport: (payload: StatementImportPayload) => Promise<{ error?: string; warning?: string }>;
}

interface FxRateResponse {
  success: boolean;
  buy?: number;
  asOf?: string;
  stale?: boolean;
}

const MAX_TEXT = 250;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const money = (n: number) => formatNepaliNumber(Math.round(n * 100) / 100);

const SPREADSHEET = /\.(xlsx|xls|csv)$/i;
const isSpreadsheet = (file: File) => SPREADSHEET.test(file.name) || file.type === 'text/csv';
const IMAGE = /\.(png|jpe?g|webp)$/i;
const isImage = (file: File) => IMAGE.test(file.name) || /^image\/(png|jpeg|webp)$/.test(file.type);

const FIELD_LABELS: Record<MappedField, string> = {
  date: 'Date',
  description: 'Description',
  details: 'Extra details (optional)',
  debit: 'Money out (Debit / Dr)',
  credit: 'Money in (Credit / Cr)',
  amount: 'Amount (+ in, − out)',
  drcr: 'Dr/Cr or type column (optional)',
  balance: 'Balance (optional, used to check rows)',
  status: 'Status (optional, failed rows are left out)',
};

const PREVIEW_ROWS = 5;
const MAX_LISTED_PROBLEMS = 50;

export function StatementImport({ accounts, transactions, transfers, adjustments, isGuest, onClose, onImport }: Props) {
  const [step, setStep] = useState<'pick' | 'map' | 'review' | 'done'>('pick');
  const [accountId, setAccountId] = useState(accounts[0]?.id ?? '');
  const [file, setFile] = useState<File | null>(null);
  /** Every picked file; more than one only for the pages of one statement saved as images. */
  const [pickedFiles, setPickedFiles] = useState<File[]>([]);
  const [password, setPassword] = useState('');
  const [needsPassword, setNeedsPassword] = useState(false);
  const [readError, setReadError] = useState<{ text: string; tone: 'warn' | 'loss' } | null>(null);
  const [reading, setReading] = useState(false);
  /** OCR progress (0-1) while an image is being read. */
  const [ocrProgress, setOcrProgress] = useState<number | null>(null);

  const [statement, setStatement] = useState<ParsedStatement | null>(null);
  const [rows, setRows] = useState<ImportRow[]>([]);
  const [skippedDuplicates, setSkippedDuplicates] = useState(0);
  const [transferFixes, setTransferFixes] = useState<TransferFix[]>([]);
  const [markVerified, setMarkVerified] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedSummary, setSavedSummary] = useState<{
    transactions: number;
    transfers: number;
    opening: number | null;
    warning?: string;
  } | null>(null);
  // Statement opening/closing balance, editable in case one wasn't read.
  const [openingInput, setOpeningInput] = useState('');
  const [closingInput, setClosingInput] = useState('');
  const [applyOpening, setApplyOpening] = useState(true);
  // The user's own IDs and name, kept on this device only (see lib/statements/identity.ts).
  const [identityText, setIdentityText] = useState(() => {
    const saved = loadIdentity(isGuest);
    return {
      names: saved.names.join(', '),
      byAccount: Object.fromEntries(Object.entries(saved.byAccount).map(([id, list]) => [id, list.join(', ')])) as Record<string, string>,
    };
  });
  const identity: OwnIdentity = useMemo(
    () => ({
      names: splitList(identityText.names),
      byAccount: Object.fromEntries(
        Object.entries(identityText.byAccount)
          .map(([id, text]) => [id, splitList(text)] as const)
          .filter(([, list]) => list.length > 0),
      ),
    }),
    [identityText],
  );
  const updateIdentity = (patch: { names?: string; account?: { id: string; text: string } }) => {
    setIdentityText((prev) => {
      const next = {
        names: patch.names ?? prev.names,
        byAccount: patch.account ? { ...prev.byAccount, [patch.account.id]: patch.account.text } : prev.byAccount,
      };
      saveIdentity(isGuest, {
        names: splitList(next.names),
        byAccount: Object.fromEntries(
          Object.entries(next.byAccount)
            .map(([id, text]) => [id, splitList(text)] as const)
            .filter(([, list]) => list.length > 0),
        ),
      });
      return next;
    });
  };

  // Spreadsheet imports: the first sheet's cells, kept only until review starts.
  const [sheet, setSheet] = useState<SheetData | null>(null);
  const [mapping, setMapping] = useState<ColumnMapping | null>(null);
  const [presets, setPresets] = useState<MappingPreset[]>([]);
  const [appliedPreset, setAppliedPreset] = useState<string | null>(null);
  const [presetName, setPresetName] = useState('');
  const [presetMessage, setPresetMessage] = useState<string | null>(null);
  const [sheetProblems, setSheetProblems] = useState<SheetProblem[]>([]);

  const [fxRate, setFxRate] = useState<FxRateResponse | null>(null);
  const [manualRate, setManualRate] = useState('');
  /** NRB's USD rates per day over the statement's dates (for card rows without a matching bank payment). */
  const [nrbDaily, setNrbDaily] = useState<Record<string, { buy: number; sell: number }> | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const account = accounts.find((a) => a.id === accountId) ?? null;
  const isUsd = account?.type === 'dollar_card';
  const otherAccounts = accounts.filter((a) => a.id !== accountId);

  useEffect(() => {
    if (!isUsd || step !== 'review') return;
    let cancelled = false;
    fetch('/api/fx-rate')
      .then((r) => r.json() as Promise<FxRateResponse>)
      .then((data) => !cancelled && setFxRate(data))
      .catch(() => !cancelled && setFxRate({ success: false }));
    const dates = rows.map((r) => r.date).filter((d) => ISO_DATE.test(d)).sort();
    if (dates.length) {
      // From a week earlier: NRB publishes no rate on holidays, so use the last one before.
      // NRB serves up to 95 days at a time; older rows then fall back to today's rate.
      const last = dates[dates.length - 1];
      const earliest = Math.max(Date.parse(dates[0]) - 7 * 86_400_000, Date.parse(last) - 95 * 86_400_000);
      const from = new Date(earliest).toISOString().slice(0, 10);
      fetch(`/api/fx-rate/history?from=${from}&to=${last}`)
        .then((r) => r.json() as Promise<{ success: boolean; rates?: Record<string, { buy: number; sell: number }> }>)
        .then((data) => !cancelled && setNrbDaily(data.success && data.rates ? data.rates : null))
        .catch(() => !cancelled && setNrbDaily(null));
    }
    return () => {
      cancelled = true;
    };
    // Rows are only read for their date range when review starts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isUsd, step]);

  /** NRB's selling rate on a date (or the last published day before it); banks load the card near it. */
  const nrbSellOn = (date: string): { rate: number; date: string } | null => {
    if (!nrbDaily) return null;
    const day = Object.keys(nrbDaily)
      .filter((d) => d <= date)
      .sort()
      .pop();
    return day ? { rate: nrbDaily[day].sell, date: day } : null;
  };

  const close = () => {
    setFile(null);
    setPickedFiles([]);
    setStatement(null);
    setRows([]);
    setSheet(null);
    setMapping(null);
    setSheetProblems([]);
    setPassword('');
    if (fileInput.current) fileInput.current.value = '';
    onClose();
  };

  const chooseFiles = (list: FileList | null) => {
    const picked = list ? Array.from(list) : [];
    setPickedFiles(picked);
    setFile(picked[0] ?? null);
    setNeedsPassword(false);
    setPassword('');
    setReadError(null);
  };

  const read = async (e: React.FormEvent) => {
    e.preventDefault();
    setReadError(null);
    if (!account) {
      setReadError({ text: 'Choose which account this statement is for.', tone: 'loss' });
      return;
    }
    if (!file) {
      setReadError({ text: 'Choose a statement PDF, image, Excel or CSV file.', tone: 'loss' });
      return;
    }
    if (pickedFiles.length > 1 && !pickedFiles.every(isImage)) {
      setReadError({ text: 'Choose several files only for the pages of one statement saved as images (PNG, JPG). Otherwise pick one file.', tone: 'loss' });
      return;
    }
    if (isImage(file)) {
      await openImage(pickedFiles.length ? pickedFiles : [file]);
      return;
    }
    if (isSpreadsheet(file)) {
      await openSpreadsheet(file);
      return;
    }
    if (needsPassword && !password) {
      setReadError({ text: 'Enter the PDF password.', tone: 'loss' });
      return;
    }
    setReading(true);
    try {
      const { readStatementPdf } = await import('@/lib/statements/readPdf');
      const result = await readStatementPdf(file, needsPassword ? password : undefined);
      if (!result.ok) {
        if (result.reason === 'needs-password' || result.reason === 'wrong-password') setNeedsPassword(true);
        if (result.reason === 'wrong-password') setPassword('');
        setReadError({ text: result.message, tone: result.reason === 'needs-password' ? 'warn' : 'loss' });
        return;
      }
      const parsed = result.statement;
      if (parsed.rows.length === 0) {
        setReadError({
          tone: 'loss',
          text: `${parsed.warnings[0] ?? 'No transactions were found.'} Nothing was saved. If this is a statement from a bank or wallet that should work, the layout may be one the reader doesn't know yet.`,
        });
        return;
      }
      startReview(parsed, []);
      // The parsed rows are all we keep; drop the file and password now.
      setFile(null);
      setPassword('');
      if (fileInput.current) fileInput.current.value = '';
    } catch {
      setReadError({ text: 'Something went wrong while reading this statement. Nothing was saved.', tone: 'loss' });
    } finally {
      setReading(false);
    }
  };

  /** The one review path for PDFs and spreadsheets: duplicate check, then the review table. */
  const startReview = (parsed: ParsedStatement, problems: SheetProblem[], fromImage = false) => {
    if (!account) return;
    const classified = classifyRows(parsed.rows, {
      accountId: account.id,
      accounts,
      transactions,
      transfers,
      isUsd,
      pruned: !isGuest,
      identity,
    });
    // Text recognition can misread digits: from an image, only rows the
    // running balance confirms start ticked.
    const reviewed = fromImage
      ? classified.rows.map((row) =>
          row.balanceOk === true || !row.include
            ? row
            : {
                ...row,
                include: false,
                flags: [...row.flags, { tone: 'warn' as const, text: 'Read from the image and not confirmed by the balance: check it, then tick' }],
              },
        )
      : classified.rows;
    const balances = statementBalances(parsed);
    setOpeningInput(balances.opening === null ? '' : String(balances.opening));
    setClosingInput(balances.closing === null ? '' : String(balances.closing));
    setApplyOpening(balances.opening !== null);
    setStatement(parsed);
    setRows(reviewed);
    setSkippedDuplicates(classified.exactDuplicates);
    setTransferFixes(classified.transferFixes);
    setSheetProblems(problems);
    setStep('review');
  };

  const openImage = async (picked: File[]) => {
    setReading(true);
    setOcrProgress(0);
    try {
      const { readStatementImages } = await import('@/lib/statements/readImage');
      const result = await readStatementImages(picked, setOcrProgress);
      if (!result.ok) {
        setReadError({ text: result.message, tone: 'loss' });
        return;
      }
      if (result.statement.rows.length === 0) {
        setReadError({
          tone: 'loss',
          text: 'No transactions could be found in this image. Nothing was saved. It works best on a full, sharp statement page with Date, Description and amount columns; a cropped or blurry screenshot may not read.',
        });
        return;
      }
      startReview(result.statement, [], true);
      // The parsed rows are all we keep; drop the image now.
      setFile(null);
      setPickedFiles([]);
      if (fileInput.current) fileInput.current.value = '';
    } catch {
      setReadError({ text: 'Something went wrong while reading this image. Nothing was saved.', tone: 'loss' });
    } finally {
      setReading(false);
      setOcrProgress(null);
    }
  };

  const openSpreadsheet = async (picked: File) => {
    setReading(true);
    try {
      const { readSpreadsheet } = await import('@/lib/statements/readSheet');
      const result = await readSpreadsheet(picked);
      if (!result.ok) {
        setReadError({ text: result.message, tone: 'loss' });
        return;
      }
      const saved = loadPresets(isGuest);
      // A saved preset whose columns are all in this file wins over the guess.
      let chosen: ColumnMapping | null = null;
      let presetUsed: string | null = null;
      for (const preset of saved) {
        chosen = mappingFromPreset(result.sheet, preset);
        if (chosen) {
          presetUsed = preset.name;
          break;
        }
      }
      setPresets(saved);
      setAppliedPreset(presetUsed);
      setPresetName(presetUsed ?? '');
      setPresetMessage(null);
      setSheet(result.sheet);
      setMapping(chosen ?? guessMapping(result.sheet));
      setStep('map');
      // The cells are all we keep; drop the file now.
      setFile(null);
      setPickedFiles([]);
      if (fileInput.current) fileInput.current.value = '';
    } catch {
      setReadError({ text: 'Something went wrong while reading this file. Nothing was saved.', tone: 'loss' });
    } finally {
      setReading(false);
    }
  };

  const sheetResult = useMemo(() => (sheet && mapping && mappingGaps(mapping).length === 0 ? applyMapping(sheet, mapping) : null), [sheet, mapping]);
  const gaps = mapping ? mappingGaps(mapping) : [];
  const sheetErrors = sheetResult?.problems.filter((p) => p.kind === 'error') ?? [];

  const setColumn = (field: MappedField, value: string) => {
    if (!mapping) return;
    setAppliedPreset(null);
    setMapping({ ...mapping, columns: { ...mapping.columns, [field]: value === '' ? null : Number(value) } });
  };

  const applyPreset = (name: string) => {
    if (!sheet) return;
    setPresetMessage(null);
    if (!name) {
      setAppliedPreset(null);
      setMapping(guessMapping(sheet));
      return;
    }
    const preset = presets.find((p) => p.name === name);
    const next = preset ? mappingFromPreset(sheet, preset) : null;
    if (!next) {
      setPresetMessage(`"${name}" doesn't fit this file: some of its columns aren't in the header.`);
      return;
    }
    setMapping(next);
    setAppliedPreset(name);
    setPresetName(name);
  };

  const saveCurrentPreset = () => {
    if (!sheet || !mapping) return;
    const name = presetName.trim().slice(0, 40);
    if (!name) {
      setPresetMessage('Give the preset a name, such as eSewa or Khalti.');
      return;
    }
    const unnamed = unnamedMappedColumns(sheet, mapping);
    if (unnamed.length) {
      setPresetMessage(`Column ${unnamed.join(', ')} has no heading, so it can't be remembered. Check the header row.`);
      return;
    }
    setPresets(savePreset(isGuest, presetFromMapping(name, sheet, mapping)));
    setAppliedPreset(name);
    setPresetMessage(
      isGuest
        ? `Saved "${name}" for this visit. Guest presets reset when you reload.`
        : `Saved "${name}". Files with these column headings will use it automatically.`,
    );
  };

  const removePreset = (name: string) => {
    setPresets(deletePreset(isGuest, name));
    if (appliedPreset === name) setAppliedPreset(null);
    setPresetMessage(`Deleted "${name}".`);
  };

  const continueFromMapping = () => {
    if (!sheetResult) return;
    if (sheetResult.statement.rows.length === 0) {
      setReadError(null);
      setPresetMessage(null);
      return;
    }
    startReview(sheetResult.statement, sheetResult.problems);
    // Only the mapped rows go forward; drop the raw cells.
    setSheet(null);
    setMapping(null);
  };

  const backToPick = () => {
    setSheet(null);
    setMapping(null);
    setSheetProblems([]);
    setStep('pick');
  };

  const update = (key: string, patch: Partial<ImportRow>) =>
    setRows((prev) => prev.map((row) => (row.key === key ? { ...row, ...patch } : row)));

  const remove = (key: string) => setRows((prev) => prev.filter((row) => row.key !== key));

  const changeType = (row: ImportRow, value: string) => {
    if (value.startsWith('transfer:')) {
      update(row.key, { kind: 'transfer', otherAccountId: value.slice('transfer:'.length) });
      return;
    }
    const direction = value === 'income' ? 'in' : 'out';
    update(row.key, {
      kind: 'transaction',
      direction,
      otherAccountId: '',
      category: direction === row.direction && row.kind === 'transaction' ? row.category : suggestCategory(row.description, direction),
    });
  };

  const selected = rows.filter((r) => r.include);
  const totals = useMemo(() => {
    let moneyIn = 0;
    let moneyOut = 0;
    for (const r of selected) {
      if (r.direction === 'in') moneyIn += r.amount;
      else moneyOut += r.amount;
    }
    return { moneyIn, moneyOut };
  }, [selected]);

  // Reconcile against the statement's balances (NPR accounts only).
  const parseAmount = (text: string) => (text.trim() !== '' && Number.isFinite(Number(text)) ? Number(text) : null);
  const openingValue = parseAmount(openingInput);
  const closingValue = parseAmount(closingInput);
  const rowDates = rows.map((r) => r.date).filter((d) => ISO_DATE.test(d)).sort();
  const periodFrom = rowDates[0] ?? null;
  const periodTo = rowDates[rowDates.length - 1] ?? null;
  const period = periodFrom && periodTo ? { from: periodFrom, to: periodTo } : null;
  const reconciliation = useMemo(() => {
    if (!account || isUsd || !periodFrom || !periodTo || openingValue === null) return null;
    // Fee corrections to existing transfers also move this account's balance.
    const fixNet = transferFixes.reduce(
      (sum, f) =>
        sum + (f.toAccountId === account.id ? f.newAmount - f.oldAmount : 0) + (f.fromAccountId === account.id ? f.oldAmount - f.newAmount - f.fee : 0),
      0,
    );
    const newNet = fixNet + selected.reduce((sum, r) => sum + (r.direction === 'in' ? r.amount : -r.amount), 0);
    return reconcile({
      accountId: account.id,
      from: periodFrom,
      to: periodTo,
      opening: openingValue,
      closing: closingValue,
      newNet,
      applyOpening,
      book: { transactions, transfers, adjustments },
    });
  }, [account, isUsd, periodFrom, periodTo, openingValue, closingValue, selected, applyOpening, transactions, transfers, adjustments, transferFixes]);
  const strays = useMemo(
    () =>
      account && periodFrom && periodTo && reconciliation && reconciliation.difference !== null && Math.abs(reconciliation.difference) >= 0.01
        ? bookEntriesNotOnStatement(account.id, periodFrom, periodTo, { transactions, transfers, adjustments }, statement?.rows ?? [])
        : [],
    [account, periodFrom, periodTo, reconciliation, transactions, transfers, adjustments, statement],
  );
  const pendingOpening = Boolean(applyOpening && reconciliation && Math.abs(reconciliation.adjustment) >= 0.01);

  const usdRate =
    fxRate?.success && fxRate.buy && fxRate.buy > 0 && !manualRate ? fxRate.buy : Number(manualRate) > 0 ? Number(manualRate) : null;
  const rateStatus: Transaction['exchangeRateStatus'] = manualRate ? 'manual' : fxRate?.stale ? 'stale' : 'live';

  const save = async () => {
    setSaveError(null);
    if (!account) return;
    if (selected.length === 0 && !pendingOpening) {
      setSaveError('Tick at least one row to save, or close to import nothing.');
      return;
    }
    if (!isUsd && applyOpening && openingValue === null) {
      setSaveError("Enter the statement's opening balance, or untick \"Set the opening balance\".");
      return;
    }
    if (isUsd && !usdRate) {
      setSaveError('Enter an NPR-per-USD rate to convert this Dollar Card statement.');
      return;
    }
    const problems: string[] = [];
    for (const r of selected) {
      const where = `Row dated ${r.date || '(no date)'}`;
      if (!ISO_DATE.test(r.date) || Number.isNaN(Date.parse(r.date))) problems.push(`${where}: the date is not valid.`);
      if (!(r.amount > 0) || !Number.isFinite(r.amount)) problems.push(`${where}: the amount must be more than 0.`);
      if (!r.description.trim()) problems.push(`${where}: add a description.`);
      if (r.kind === 'transfer' && (!r.otherAccountId || r.otherAccountId === account.id)) {
        problems.push(`${where}: choose the other account for this transfer.`);
      }
    }
    if (problems.length) {
      setSaveError(problems.slice(0, 3).join(' ') + (problems.length > 3 ? ` (${problems.length - 3} more)` : ''));
      return;
    }

    const payload: StatementImportPayload = {
      transactions: [],
      transfers: [],
      adjustments: [],
      replaceTransactionIds: [],
      transferAmountFixes: [],
    };
    const feeEntry = (accountId: string, amount: number, date: string): Omit<Transaction, 'id'> => ({
      type: 'expense',
      amount: Math.round(amount * 100) / 100,
      category: 'Other Expense',
      description: 'Transfer fee',
      date,
      accountId,
      originalAmount: null,
      originalCurrency: null,
      exchangeRate: null,
      exchangeRateDate: null,
      exchangeRateStatus: null,
      verified: markVerified,
    });
    // Card loads paired with the bank's payment, with the rupees-per-dollar each cost.
    const loads = isUsd
      ? selected
          .filter((r) => r.kind === 'transfer' && r.direction === 'in' && r.pairWith && r.amount > 0)
          .map((r) => ({ usd: r.amount, date: r.date, rate: r.pairWith!.amount / r.amount, used: false }))
          .sort((a, b) => a.date.localeCompare(b.date))
      : [];
    /** The load that paid for a card payment: same dollars on or before that day, else the latest load before it. */
    const fundingLoad = (r: ImportRow) => {
      if (r.direction !== 'out' || loads.length === 0) return null;
      const before = loads.filter((l) => l.date <= r.date);
      const exact = before.filter((l) => !l.used && Math.abs(l.usd - r.amount) < 0.005).pop();
      if (exact) {
        exact.used = true;
        return exact;
      }
      return before.pop() ?? null;
    };
    for (const f of transferFixes) {
      payload.transferAmountFixes.push({ id: f.transferId, amount: f.newAmount });
      payload.transactions.push(feeEntry(f.fromAccountId, f.fee, f.date));
    }
    if (pendingOpening && reconciliation && period) {
      payload.adjustments.push({
        accountId: account.id,
        amount: reconciliation.adjustment,
        date: period.from,
        note: `Opening balance from statement (${period.from} to ${period.to})`,
        verified: markVerified,
      });
    }
    for (const r of selected) {
      const description = r.description.trim().slice(0, MAX_TEXT);
      if (r.kind === 'transfer') {
        // Paired with the other statement's entry: replace it, and split out any fee.
        const pair = r.pairWith && r.pairWith.accountId === r.otherAccountId ? r.pairWith : null;
        // Dollar Card load: the transfer is the rupees the bank charged (r.amount is USD).
        const unpairedRate = manualRate ? usdRate : nrbSellOn(r.date)?.rate ?? usdRate;
        const moved = pair ? (isUsd ? pair.amount : Math.min(r.amount, pair.amount)) : isUsd && unpairedRate ? r.amount * unpairedRate : r.amount;
        if (pair && isUsd) {
          payload.replaceTransactionIds.push(pair.transactionId);
        } else if (pair) {
          payload.replaceTransactionIds.push(pair.transactionId);
          const fee = Math.abs(r.amount - pair.amount);
          if (fee >= 0.01) payload.transactions.push(feeEntry(r.direction === 'out' ? account.id : r.otherAccountId, fee, r.date));
        }
        payload.transfers.push({
          fromAccountId: r.direction === 'out' ? account.id : r.otherAccountId,
          toAccountId: r.direction === 'out' ? r.otherAccountId : account.id,
          amount: Math.round(moved * 100) / 100,
          date: r.date,
          note: description,
          verified: markVerified,
        });
        continue;
      }
      // Card spending is converted at the rate the user actually paid when loading
      // the card (the load that funded it), so the card's rupee balance comes out exact.
      // Otherwise NRB's selling rate on the day (a typed rate overrides both).
      const load = isUsd ? fundingLoad(r) : null;
      const daily = isUsd && !manualRate && !load ? nrbSellOn(r.date) : null;
      const rate = load ? load.rate : daily ? daily.rate : usdRate;
      const npr = isUsd && rate ? Number((r.amount * rate).toFixed(2)) : Math.round(r.amount * 100) / 100;
      payload.transactions.push({
        type: r.direction === 'in' ? 'income' : 'expense',
        amount: npr,
        category: r.category,
        description,
        date: r.date,
        accountId: account.id,
        originalAmount: isUsd ? r.amount : null,
        originalCurrency: isUsd ? 'USD' : null,
        exchangeRate: isUsd ? rate : null,
        exchangeRateDate: isUsd ? (load ? load.date : daily ? daily.date : rateStatus === 'manual' ? r.date : fxRate?.asOf ?? r.date) : null,
        exchangeRateStatus: isUsd ? (load ? 'manual' : daily ? 'live' : rateStatus) : null,
        verified: markVerified,
      });
    }

    setSaving(true);
    const result = await onImport(payload);
    setSaving(false);
    if (result.error) {
      setSaveError(result.error);
      return;
    }
    setSavedSummary({
      transactions: payload.transactions.length,
      transfers: payload.transfers.length,
      opening: payload.adjustments[0]?.amount ?? null,
      warning: result.warning,
    });
    setRows([]);
    setStatement(null);
    setStep('done');
  };

  return (
    <ModalOverlay>
      <Modal className={step === 'review' || step === 'map' ? 'max-w-[min(76rem,100%)]' : undefined} aria-labelledby="statement-import-title">
        <ModalHeader>
          <div>
            <h3 id="statement-import-title">Import a statement</h3>
            <FieldHint>
              {step === 'review'
                ? 'Check every row. Nothing is saved until you press Save.'
                : step === 'map'
                  ? 'Tell us which column is which. Nothing is saved yet.'
                  : 'Read on this device. The file is never uploaded or stored.'}
            </FieldHint>
          </div>
          <Button variant="link" size="sm" type="button" onClick={close}>
            Close
          </Button>
        </ModalHeader>

        {step === 'pick' && (
          <form onSubmit={read}>
            <ModalBody className="space-y-4">
              {accounts.length === 0 ? (
                <Notice tone="warn">
                  Add the bank or wallet account this statement belongs to first (in Accounts below), then import into it.
                </Notice>
              ) : (
                <div>
                  <Label htmlFor="import-account">Statement for account</Label>
                  <Select id="import-account" value={accountId} onChange={(e) => setAccountId(e.target.value)}>
                    {accounts.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                        {a.type === 'dollar_card' ? ' (USD)' : ''}
                      </option>
                    ))}
                  </Select>
                  {isUsd && <FieldHint>Amounts are read as USD and converted to NPR at the NRB rate when saved.</FieldHint>}
                </div>
              )}

              <div>
                <Label htmlFor="import-file">Statement file</Label>
                <input
                  ref={fileInput}
                  className="field"
                  id="import-file"
                  type="file"
                  accept="application/pdf,.pdf,image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp,.xlsx,.xls,.csv,text/csv,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                  multiple
                  onChange={(e) => chooseFiles(e.target.files)}
                />
                <FieldHint>
                  PDF e-statements from banks, eSewa, Khalti and Dollar Card; statement images (PNG, JPG) such as GBIME exports (pick all pages together), read
                  on this device with text recognition; or Excel (.xlsx, .xls) and CSV exports.
                </FieldHint>
              </div>

              {accounts.length > 1 && (
                <details className="space-y-3">
                  <summary className="cursor-pointer font-medium">Your own accounts (tells your transfers apart from payments to others)</summary>
                  <FieldHint>
                    A row only counts as a transfer between your accounts when it shows one of these, such as your eSewa ID or your
                    name with your other bank&apos;s name. A row that mentions eSewa with someone else&apos;s number is treated as a
                    payment. {isGuest ? 'Kept in memory for this visit only.' : 'Saved on this device only, never uploaded.'}
                  </FieldHint>
                  <div>
                    <Label htmlFor="own-names">Your name as banks print it</Label>
                    <Input
                      id="own-names"
                      type="text"
                      autoComplete="off"
                      placeholder="e.g. Ram Bahadur Thapa"
                      value={identityText.names}
                      onChange={(e) => updateIdentity({ names: e.target.value })}
                    />
                  </div>
                  {accounts
                    .filter((a) => a.type !== 'cash')
                    .map((a) => (
                      <div key={a.id}>
                        <Label htmlFor={`own-id-${a.id}`}>{a.name}: IDs on statements</Label>
                        <Input
                          id={`own-id-${a.id}`}
                          type="text"
                          autoComplete="off"
                          placeholder={
                            /e-?sewa|khalti|ime\s*pay|wallet/i.test(a.name) || a.type === 'wallet'
                              ? 'Wallet ID / phone, e.g. 98XXXXXXXX'
                              : a.type === 'dollar_card'
                                ? 'Card or account number'
                                : 'Account number'
                          }
                          value={identityText.byAccount[a.id] ?? ''}
                          onChange={(e) => updateIdentity({ account: { id: a.id, text: e.target.value } })}
                        />
                      </div>
                    ))}
                  <FieldHint>Separate several with commas. Masked numbers on statements (98XXXXX567) are matched too.</FieldHint>
                </details>
              )}

              {needsPassword && (
                <div>
                  <Label htmlFor="import-password">PDF password</Label>
                  <Input
                    id="import-password"
                    type="password"
                    autoComplete="off"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    autoFocus
                  />
                  <FieldHint>Used once to open the file in this tab. It is not saved or sent anywhere.</FieldHint>
                </div>
              )}

              {ocrProgress !== null && (
                <Notice role="status">
                  Reading the image on this device… {Math.round(ocrProgress * 100)}%. The first image takes a little longer while
                  the reader loads.
                </Notice>
              )}

              {readError && (
                <Notice tone={readError.tone} role="alert">
                  {readError.text}
                </Notice>
              )}
            </ModalBody>
            <ModalFooter>
              <Button type="button" onClick={close}>
                Cancel
              </Button>
              <Button variant="primary" type="submit" disabled={reading || !file || accounts.length === 0}>
                {reading
                  ? 'Reading…'
                  : needsPassword
                    ? 'Unlock and read'
                    : file && isSpreadsheet(file)
                      ? 'Open spreadsheet'
                      : file && isImage(file)
                        ? pickedFiles.length > 1
                          ? `Read ${pickedFiles.length} images as one statement`
                          : 'Read image'
                        : 'Read statement'}
              </Button>
            </ModalFooter>
          </form>
        )}

        {step === 'map' && sheet && mapping && account && (
          <>
            <ModalBody className="space-y-4">
              <div className="flex flex-wrap items-center gap-2">
                <Tag tone="brand">{account.name}</Tag>
                <Tag>{sheet.fileName}</Tag>
                <Tag>
                  {sheet.kind === 'csv' ? 'CSV' : `Sheet "${sheet.sheetName}"`}
                  {sheet.sheetCount > 1 ? ` (first of ${sheet.sheetCount})` : ''}
                </Tag>
                {appliedPreset && <Tag tone="gain">Using preset {appliedPreset}</Tag>}
              </div>
              {sheet.sheetCount > 1 && (
                <FieldHint>Only the first sheet is read. If your transactions are on another sheet, move it first and save.</FieldHint>
              )}

              <div className="flex flex-wrap items-end gap-3">
                {presets.length > 0 && (
                  <div>
                    <Label htmlFor="map-preset">Saved mapping</Label>
                    <Select id="map-preset" value={appliedPreset ?? ''} onChange={(e) => applyPreset(e.target.value)}>
                      <option value="">None (guess from headings)</option>
                      {presets.map((p) => (
                        <option key={p.name} value={p.name}>
                          {p.name}
                        </option>
                      ))}
                    </Select>
                  </div>
                )}
                {appliedPreset && (
                  <Button variant="link" tone="danger" size="sm" type="button" onClick={() => removePreset(appliedPreset)}>
                    Delete preset
                  </Button>
                )}
                <div>
                  <Label htmlFor="map-header-row">Header row</Label>
                  <Select
                    id="map-header-row"
                    value={mapping.headerRow}
                    onChange={(e) => {
                      setAppliedPreset(null);
                      setMapping(mappingForHeaderRow(sheet, Number(e.target.value)));
                    }}
                  >
                    {sheet.rows.slice(0, 40).map((row, i) =>
                      row.some((c) => c !== null) ? (
                        <option key={i} value={i}>
                          Row {sheet.rowNumbers[i]}: {row.map(cellText).filter(Boolean).join(' | ').slice(0, 60)}
                        </option>
                      ) : null,
                    )}
                  </Select>
                </div>
              </div>

              <div className="max-h-[30vh] overflow-auto">
                <table className="floor">
                  <thead>
                    <tr>
                      <th scope="col">Row</th>
                      {Array.from({ length: columnCount(sheet) }, (_, i) => (
                        <th key={i} scope="col">
                          {columnLabel(sheet, mapping.headerRow, i)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {sheet.rows.slice(mapping.headerRow + 1, mapping.headerRow + 1 + PREVIEW_ROWS).map((row, i) => (
                      <tr key={i}>
                        <td className="fig fig-sm fig-mute">{sheet.rowNumbers[mapping.headerRow + 1 + i]}</td>
                        {Array.from({ length: columnCount(sheet) }, (_, c) => (
                          <td key={c}>
                            {c === mapping.columns.date && typeof row[c] === 'number' ? (
                              <>
                                {readDateCell(row[c], mapping.dayOrder, sheet.date1904) ?? cellText(row[c])}{' '}
                                <span className="fig fig-sm fig-mute">(Excel {cellText(row[c])})</span>
                              </>
                            ) : (
                              cellText(row[c])
                            )}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <FieldHint>The first {PREVIEW_ROWS} rows under the header, exactly as they are in the file.</FieldHint>

              <fieldset className="space-y-2">
                <legend className="font-medium">How are amounts shown?</legend>
                <label className="flex items-center gap-2">
                  <input
                    type="radio"
                    name="amount-mode"
                    checked={mapping.amountMode === 'split'}
                    onChange={() => {
                      setAppliedPreset(null);
                      setMapping({ ...mapping, amountMode: 'split' });
                    }}
                  />
                  <span>Separate columns for money out (Debit) and money in (Credit)</span>
                </label>
                <label className="flex items-center gap-2">
                  <input
                    type="radio"
                    name="amount-mode"
                    checked={mapping.amountMode === 'single'}
                    onChange={() => {
                      setAppliedPreset(null);
                      setMapping({ ...mapping, amountMode: 'single' });
                    }}
                  />
                  <span>One Amount column: minus is money out, plus or no sign is money in</span>
                </label>
              </fieldset>

              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {MAPPED_FIELDS.filter((f) =>
                  mapping.amountMode === 'split' ? f !== 'amount' && f !== 'drcr' : f !== 'debit' && f !== 'credit',
                ).map((field) => (
                  <div key={field}>
                    <Label htmlFor={`map-${field}`}>{FIELD_LABELS[field]}</Label>
                    <Select id={`map-${field}`} value={mapping.columns[field] ?? ''} onChange={(e) => setColumn(field, e.target.value)}>
                      <option value="">{field === 'date' ? 'Choose a column' : 'Not used'}</option>
                      {Array.from({ length: columnCount(sheet) }, (_, i) => (
                        <option key={i} value={i}>
                          {columnLabel(sheet, mapping.headerRow, i)}
                        </option>
                      ))}
                    </Select>
                  </div>
                ))}
                <div>
                  <Label htmlFor="map-day-order">Dates are written</Label>
                  <Select
                    id="map-day-order"
                    value={mapping.dayOrder}
                    onChange={(e) => {
                      setAppliedPreset(null);
                      setMapping({ ...mapping, dayOrder: e.target.value === 'mdy' ? 'mdy' : 'dmy' });
                    }}
                  >
                    <option value="dmy">Day first (31/12/2025)</option>
                    <option value="mdy">Month first (12/31/2025)</option>
                  </Select>
                  {hasAmbiguousDates(sheet, mapping) && (
                    <FieldHint>Some dates could be read either way. Check the dates in the next step.</FieldHint>
                  )}
                </div>
              </div>

              {gaps.map((g) => (
                <Notice key={g} tone="warn">
                  {g}
                </Notice>
              ))}

              {sheetResult && (
                <>
                  <Notice tone={sheetResult.statement.rows.length === 0 ? 'loss' : sheetErrors.length ? 'warn' : 'gain'} role="status">
                    {sheetResult.statement.rows.length} {sheetResult.statement.rows.length === 1 ? 'row is' : 'rows are'} ready to review.
                    {sheetErrors.length > 0 &&
                      ` ${sheetErrors.length} ${sheetErrors.length === 1 ? 'row' : 'rows'} couldn't be read and will not be imported; see the list below.`}
                    {sheetResult.statement.rows.length === 0 && ' Check the column choices above. Nothing will be saved.'}
                  </Notice>
                  <SheetProblemList problems={sheetResult.problems} />
                </>
              )}

              <div className="flex flex-wrap items-end gap-3">
                <div>
                  <Label htmlFor="map-preset-name">Save this mapping as</Label>
                  <Input
                    id="map-preset-name"
                    type="text"
                    maxLength={40}
                    list="map-preset-suggestions"
                    placeholder="e.g. eSewa"
                    value={presetName}
                    onChange={(e) => setPresetName(e.target.value)}
                  />
                  <datalist id="map-preset-suggestions">
                    <option value="eSewa" />
                    <option value="Khalti" />
                  </datalist>
                </div>
                <Button type="button" onClick={saveCurrentPreset} disabled={gaps.length > 0}>
                  Save preset
                </Button>
              </div>
              {presetMessage && <FieldHint role="status">{presetMessage}</FieldHint>}
            </ModalBody>
            <ModalFooter>
              <Button type="button" onClick={backToPick}>
                Choose another file
              </Button>
              <Button
                variant="primary"
                type="button"
                onClick={continueFromMapping}
                disabled={!sheetResult || sheetResult.statement.rows.length === 0}
              >
                Review {sheetResult?.statement.rows.length ?? 0} {sheetResult?.statement.rows.length === 1 ? 'row' : 'rows'}
              </Button>
            </ModalFooter>
          </>
        )}

        {step === 'review' && statement && account && (
          <>
            <ModalBody className="space-y-4">
              <div className="flex flex-wrap items-center gap-2">
                <Tag tone="brand">{account.name}</Tag>
                {statement.period && (
                  <Tag>
                    {statement.period.from} to {statement.period.to}
                  </Tag>
                )}
                <Tag>{rows.length} rows read</Tag>
                <Tag tone="gain">In {isUsd ? '$' : 'Rs'} {money(totals.moneyIn)}</Tag>
                <Tag tone="loss">Out {isUsd ? '$' : 'Rs'} {money(totals.moneyOut)}</Tag>
              </div>

              {statement.totalsMatch === true && (
                <Notice tone="gain">
                  Every row adds up: opening balance {money(statement.openingBalance ?? 0)} plus these movements equals the
                  statement&apos;s closing balance {money(statement.closingBalance ?? 0)}.
                </Notice>
              )}
              {statement.totalsMatch === false && (
                <Notice tone="loss">
                  These rows don&apos;t add up to the statement&apos;s closing balance, so some may be missing or misread. Compare
                  them with the statement before saving.
                </Notice>
              )}
              {statement.warnings
                .filter((w) => !/closing balance/.test(w))
                .map((w) => (
                  <Notice key={w} tone="warn">
                    {w}
                  </Notice>
                ))}
              {transferFixes.length > 0 && (
                <Notice>
                  {transferFixes.length === 1 ? 'A transfer' : `${transferFixes.length} transfers`} already in your book included the
                  sender&apos;s fee ({transferFixes.map((f) => `Rs ${money(f.oldAmount)} → ${money(f.newAmount)}`).join(', ')}). On save{' '}
                  {transferFixes.length === 1 ? 'it is' : 'they are'} set to what arrived, and the difference is saved as a transfer
                  fee.
                </Notice>
              )}
              {skippedDuplicates > 0 && (
                <Notice>
                  {skippedDuplicates} {skippedDuplicates === 1 ? 'row is' : 'rows are'} already in your book (same date, amount and
                  description) and {skippedDuplicates === 1 ? 'was' : 'were'} skipped. Tick {skippedDuplicates === 1 ? 'it' : 'them'} to
                  save anyway.
                </Notice>
              )}
              {sheetProblems.some((p) => p.kind === 'error') && (
                <Notice tone="warn">
                  {sheetProblems.filter((p) => p.kind === 'error').length} spreadsheet{' '}
                  {sheetProblems.filter((p) => p.kind === 'error').length === 1 ? 'row' : 'rows'} couldn&apos;t be read and{' '}
                  {sheetProblems.filter((p) => p.kind === 'error').length === 1 ? 'is' : 'are'} not in this list. Add{' '}
                  {sheetProblems.filter((p) => p.kind === 'error').length === 1 ? 'it' : 'them'} by hand if needed.
                </Notice>
              )}
              {sheetProblems.length > 0 && <SheetProblemList problems={sheetProblems} />}
              {statement.currency === 'USD' && !isUsd && (
                <Notice tone="warn">This statement looks like it is in USD, but {account.name} is not a Dollar Card account.</Notice>
              )}

              {!isUsd && period && (
                <section className="space-y-3 rounded-md border border-line p-3" aria-labelledby="import-balances-title">
                  <h4 id="import-balances-title" className="font-medium">
                    Statement balances
                  </h4>
                  <div className="flex flex-wrap items-end gap-3">
                    <div>
                      <Label htmlFor="import-opening">Opening balance on {period.from} (Rs)</Label>
                      <Input
                        id="import-opening"
                        numeric
                        type="number"
                        step="0.01"
                        className="w-40"
                        placeholder="Not found"
                        value={openingInput}
                        onChange={(e) => setOpeningInput(e.target.value)}
                      />
                    </div>
                    <div>
                      <Label htmlFor="import-closing">Closing balance on {period.to} (Rs)</Label>
                      <Input
                        id="import-closing"
                        numeric
                        type="number"
                        step="0.01"
                        className="w-40"
                        placeholder="Not found"
                        value={closingInput}
                        onChange={(e) => setClosingInput(e.target.value)}
                      />
                    </div>
                  </div>
                  {(statement.openingBalance === null || statement.closingBalance === null) && (
                    <FieldHint>
                      {openingValue === null || closingValue === null
                        ? 'A balance was not found on the statement. Type it in from the statement to check this import.'
                        : 'Worked out from the running balance column. Check it against the statement.'}
                    </FieldHint>
                  )}

                  {reconciliation ? (
                    <>
                      <label className="flex items-start gap-2">
                        <input type="checkbox" checked={applyOpening} onChange={(e) => setApplyOpening(e.target.checked)} />
                        <span>
                          Set the opening balance: before {period.from} your book has Rs {money(reconciliation.before)} in{' '}
                          {account.name}.{' '}
                          {Math.abs(reconciliation.adjustment) < 0.01
                            ? 'That already matches the statement, so nothing will be added.'
                            : `An opening balance adjustment of Rs ${money(reconciliation.adjustment)} will be added on ${period.from}, so the account starts at Rs ${money(openingValue ?? 0)} like the statement.`}
                        </span>
                      </label>
                      {reconciliation.difference === null ? (
                        <Notice tone="warn">
                          After saving, {account.name} will show Rs {money(reconciliation.projected)} on {period.to}. Enter the
                          closing balance to check it.
                        </Notice>
                      ) : Math.abs(reconciliation.difference) < 0.01 ? (
                        <Notice tone="gain">
                          After saving, {account.name} will show Rs {money(reconciliation.projected)} on {period.to}: the same as the
                          statement&apos;s closing balance.
                        </Notice>
                      ) : (
                        <Notice tone="loss">
                          After saving, {account.name} would show Rs {money(reconciliation.projected)} on {period.to}, but the
                          statement says Rs {money(closingValue ?? 0)} ({reconciliation.difference > 0 ? 'Rs ' : '−Rs '}
                          {money(Math.abs(reconciliation.difference))} {reconciliation.difference > 0 ? 'too much' : 'too little'}).
                          {!applyOpening && ' Tick "Set the opening balance" above.'}
                          {rows.some((r) => !r.include) && ' Some rows below are unticked.'}
                          {strays.length > 0
                            ? ` Your book also has ${strays.length} ${strays.length === 1 ? 'entry' : 'entries'} for ${account.name} in these dates that ${strays.length === 1 ? 'is' : 'are'} not on this statement (listed below). If ${strays.length === 1 ? 'it was' : 'they were'} entered by mistake or twice, delete ${strays.length === 1 ? 'it' : 'them'} from your book and import again.`
                            : ` Check for entries already in your book for ${account.name} between ${period.from} and ${period.to}.`}
                        </Notice>
                      )}
                      {strays.length > 0 && reconciliation.difference !== null && Math.abs(reconciliation.difference) >= 0.01 && (
                        <ul className="space-y-1">
                          {strays.slice(0, 15).map((e, i) => (
                            <li key={`${e.date}-${i}`} className="flex flex-wrap items-center gap-2">
                              <Tag tone="warn">In your book, not on the statement</Tag>
                              <span>
                                {e.date} · {e.description} ·{' '}
                                <span className={e.amount >= 0 ? 'fig fig-sm fig-gain' : 'fig fig-sm fig-loss'}>
                                  {e.amount >= 0 ? '+' : '−'}Rs {money(Math.abs(e.amount))}
                                </span>
                              </span>
                            </li>
                          ))}
                          {strays.length > 15 && <li>…and {strays.length - 15} more.</li>}
                        </ul>
                      )}
                    </>
                  ) : (
                    <FieldHint>Enter the opening balance to line {account.name} up with the statement.</FieldHint>
                  )}
                </section>
              )}

              {isUsd && (
                <div className="flex flex-wrap items-end gap-3">
                  <div>
                    <Label htmlFor="import-rate">NPR per USD</Label>
                    <Input
                      id="import-rate"
                      numeric
                      type="number"
                      step="any"
                      min="0.01"
                      placeholder={fxRate?.buy ? String(fxRate.buy) : 'e.g. 142.50'}
                      value={manualRate}
                      onChange={(e) => setManualRate(e.target.value)}
                    />
                  </div>
                  <FieldHint>
                    {nrbDaily
                      ? 'Card loads matched to your bank use the rupees the bank charged; other rows use NRB’s selling rate on their date. Type a rate to use one rate for everything.'
                      : fxRate?.success && fxRate.buy
                      ? `NRB buying rate ${fxRate.buy}${fxRate.stale ? ' (not today’s)' : ''}. Type a rate to override it.`
                      : fxRate
                        ? 'The NRB rate is unavailable. Enter a rate to continue.'
                        : 'Loading the NRB rate…'}
                  </FieldHint>
                </div>
              )}

              <div className="max-h-[55vh] overflow-auto">
                <table className="floor min-w-[960px]">
                  <thead>
                    <tr>
                      <th scope="col">
                        <span className="sr-only">Include</span>
                      </th>
                      <th scope="col">Date</th>
                      <th scope="col">Description</th>
                      <th scope="col" className="num">
                        Amount {isUsd ? '(USD)' : '(Rs)'}
                      </th>
                      <th scope="col">Record as</th>
                      <th scope="col">Category</th>
                      <th scope="col">
                        <span className="sr-only">Remove</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row) => (
                      <tr key={row.key} className={row.include ? undefined : 'opacity-60'}>
                        <td>
                          <input
                            type="checkbox"
                            checked={row.include}
                            onChange={(e) => update(row.key, { include: e.target.checked })}
                            aria-label={`Include ${row.description}`}
                          />
                        </td>
                        <td>
                          <Input
                            type="date"
                            className="min-w-[9.5rem]"
                            value={row.date}
                            onChange={(e) => update(row.key, { date: e.target.value })}
                          />
                        </td>
                        <td className="min-w-[16rem]">
                          <Input
                            type="text"
                            maxLength={MAX_TEXT}
                            value={row.description}
                            onChange={(e) => update(row.key, { description: e.target.value })}
                          />
                          {row.flags.length > 0 && (
                            <div className="mt-1 flex flex-wrap gap-1">
                              {row.flags.map((f) => (
                                <Tag key={f.text} tone={f.tone}>
                                  {f.text}
                                </Tag>
                              ))}
                            </div>
                          )}
                        </td>
                        <td className="num">
                          <Input
                            numeric
                            type="number"
                            step="0.01"
                            min="0.01"
                            className="w-28"
                            value={Number.isFinite(row.amount) ? row.amount : ''}
                            onChange={(e) => update(row.key, { amount: Number(e.target.value) })}
                          />
                          <span className={row.direction === 'in' ? 'fig fig-sm fig-gain' : 'fig fig-sm fig-loss'}>
                            {row.direction === 'in' ? 'money in' : 'money out'}
                          </span>
                        </td>
                        <td>
                          <Select
                            value={row.kind === 'transfer' ? `transfer:${row.otherAccountId}` : row.direction === 'in' ? 'income' : 'expense'}
                            onChange={(e) => changeType(row, e.target.value)}
                          >
                            <option value="expense">Expense</option>
                            <option value="income">Income</option>
                            {otherAccounts.map((a) => (
                              <option key={a.id} value={`transfer:${a.id}`}>
                                Transfer {row.direction === 'out' ? 'to' : 'from'} {a.name}
                              </option>
                            ))}
                          </Select>
                        </td>
                        <td>
                          {row.kind === 'transfer' ? (
                            <span className="fig fig-sm fig-mute">Between your accounts</span>
                          ) : (
                            <Select value={row.category} onChange={(e) => update(row.key, { category: e.target.value })}>
                              {(row.direction === 'in' ? INCOME_CATEGORIES : EXPENSE_CATEGORIES).map((c) => (
                                <option key={c} value={c}>
                                  {c}
                                </option>
                              ))}
                            </Select>
                          )}
                        </td>
                        <td>
                          <Button variant="link" tone="danger" size="sm" type="button" onClick={() => remove(row.key)}>
                            Remove
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <label className="flex items-center gap-2">
                <input type="checkbox" checked={markVerified} onChange={(e) => setMarkVerified(e.target.checked)} />
                <span>Mark saved entries as verified against this statement (locks them against accidental edits)</span>
              </label>

              {saveError && (
                <Notice tone="loss" role="alert">
                  {saveError}
                </Notice>
              )}
            </ModalBody>
            <ModalFooter>
              <Button
                type="button"
                onClick={() => {
                  setStep('pick');
                  setStatement(null);
                  setRows([]);
                  setSheetProblems([]);
                  setSaveError(null);
                }}
              >
                Choose another file
              </Button>
              <Button variant="primary" type="button" onClick={save} disabled={saving || (selected.length === 0 && !pendingOpening)}>
                {saving
                  ? 'Saving…'
                  : selected.length === 0 && pendingOpening
                    ? 'Save opening balance'
                    : `Save ${selected.length} ${selected.length === 1 ? 'entry' : 'entries'}${pendingOpening ? ' + opening balance' : ''}`}
              </Button>
            </ModalFooter>
          </>
        )}

        {step === 'done' && savedSummary && (
          <>
            <ModalBody className="space-y-3">
              <Notice tone="gain">
                Saved {savedSummary.transactions} income/expense {savedSummary.transactions === 1 ? 'entry' : 'entries'}
                {savedSummary.transfers > 0 &&
                  ` and ${savedSummary.transfers} ${savedSummary.transfers === 1 ? 'transfer' : 'transfers'}`}
                {savedSummary.opening !== null && `, plus an opening balance adjustment of Rs ${money(savedSummary.opening)}`}
                {isGuest ? ' to this sample book. They reset when you reload.' : '.'}
              </Notice>
              {savedSummary.warning && <Notice tone="warn">{savedSummary.warning}</Notice>}
              {skippedDuplicates > 0 && (
                <FieldHint>
                  {skippedDuplicates} already-recorded {skippedDuplicates === 1 ? 'row was' : 'rows were'} skipped.
                </FieldHint>
              )}
            </ModalBody>
            <ModalFooter>
              <Button
                type="button"
                onClick={() => {
                  setSavedSummary(null);
                  setSkippedDuplicates(0);
                  setSheetProblems([]);
                  setStep('pick');
                }}
              >
                Import another
              </Button>
              <Button variant="primary" type="button" onClick={close}>
                Done
              </Button>
            </ModalFooter>
          </>
        )}
      </Modal>
    </ModalOverlay>
  );
}

/** Every spreadsheet row that was not turned into an entry, with the reason. */
function SheetProblemList({ problems }: { problems: SheetProblem[] }) {
  if (problems.length === 0) return null;
  const errors = problems.filter((p) => p.kind === 'error').length;
  return (
    <details open={errors > 0 && errors <= 10}>
      <summary className="cursor-pointer">
        {errors > 0 ? `${errors} unreadable` : ''}
        {errors > 0 && problems.length > errors ? ', ' : ''}
        {problems.length > errors ? `${problems.length - errors} left out on purpose` : ''} (by spreadsheet row)
      </summary>
      <ul className="mt-2 space-y-1">
        {problems.slice(0, MAX_LISTED_PROBLEMS).map((p) => (
          <li key={`${p.rowNumber}-${p.reason}`} className="flex flex-wrap gap-2">
            <Tag tone={p.kind === 'error' ? 'loss' : 'neutral'}>Row {p.rowNumber}</Tag>
            <span>{p.reason}</span>
          </li>
        ))}
        {problems.length > MAX_LISTED_PROBLEMS && <li>…and {problems.length - MAX_LISTED_PROBLEMS} more.</li>}
      </ul>
    </details>
  );
}
