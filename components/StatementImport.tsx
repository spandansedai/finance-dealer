/**
 * @file components/StatementImport.tsx
 * @description Statement PDF import: pick an account and a PDF, review the rows
 * read from it, then save the ones you keep.
 *
 * The PDF is read in the browser (lib/statements/readPdf.ts) and never uploaded
 * or stored. This component never writes anywhere itself: it hands the reviewed
 * rows to `onImport`, which the page saves to Supabase for a signed-in user or
 * to the in-memory guest book in guest mode. Nothing is saved before the user
 * presses Save.
 */

'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { Account, AccountTransfer, Transaction } from '@/types';
import { formatNepaliNumber } from '@/lib/calculations/finance';
import {
  EXPENSE_CATEGORIES,
  INCOME_CATEGORIES,
  classifyRows,
  suggestCategory,
  type ImportRow,
} from '@/lib/statements/classify';
import type { ParsedStatement } from '@/lib/statements/types';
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
}

interface Props {
  accounts: Account[];
  transactions: Transaction[];
  transfers: AccountTransfer[];
  /** Guest books live in memory and are never pruned. */
  isGuest: boolean;
  onClose: () => void;
  /** Saves the reviewed rows. Resolve with an error message to keep the dialog open. */
  onImport: (payload: StatementImportPayload) => Promise<{ error?: string }>;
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

export function StatementImport({ accounts, transactions, transfers, isGuest, onClose, onImport }: Props) {
  const [step, setStep] = useState<'pick' | 'review' | 'done'>('pick');
  const [accountId, setAccountId] = useState(accounts[0]?.id ?? '');
  const [file, setFile] = useState<File | null>(null);
  const [password, setPassword] = useState('');
  const [needsPassword, setNeedsPassword] = useState(false);
  const [readError, setReadError] = useState<{ text: string; tone: 'warn' | 'loss' } | null>(null);
  const [reading, setReading] = useState(false);

  const [statement, setStatement] = useState<ParsedStatement | null>(null);
  const [rows, setRows] = useState<ImportRow[]>([]);
  const [skippedDuplicates, setSkippedDuplicates] = useState(0);
  const [markVerified, setMarkVerified] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedSummary, setSavedSummary] = useState<{ transactions: number; transfers: number } | null>(null);

  const [fxRate, setFxRate] = useState<FxRateResponse | null>(null);
  const [manualRate, setManualRate] = useState('');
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
    return () => {
      cancelled = true;
    };
  }, [isUsd, step]);

  const close = () => {
    setFile(null);
    setStatement(null);
    setRows([]);
    setPassword('');
    if (fileInput.current) fileInput.current.value = '';
    onClose();
  };

  const chooseFile = (picked: File | null) => {
    setFile(picked);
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
      setReadError({ text: 'Choose a statement PDF.', tone: 'loss' });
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
      const classified = classifyRows(parsed.rows, {
        accountId: account.id,
        accounts,
        transactions,
        transfers,
        isUsd,
        pruned: !isGuest,
      });
      setStatement(parsed);
      setRows(classified.rows);
      setSkippedDuplicates(classified.exactDuplicates);
      setStep('review');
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

  const usdRate =
    fxRate?.success && fxRate.buy && fxRate.buy > 0 && !manualRate ? fxRate.buy : Number(manualRate) > 0 ? Number(manualRate) : null;
  const rateStatus: Transaction['exchangeRateStatus'] = manualRate ? 'manual' : fxRate?.stale ? 'stale' : 'live';

  const save = async () => {
    setSaveError(null);
    if (!account) return;
    if (selected.length === 0) {
      setSaveError('Tick at least one row to save, or close to import nothing.');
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

    const payload: StatementImportPayload = { transactions: [], transfers: [] };
    for (const r of selected) {
      const description = r.description.trim().slice(0, MAX_TEXT);
      if (r.kind === 'transfer') {
        payload.transfers.push({
          fromAccountId: r.direction === 'out' ? account.id : r.otherAccountId,
          toAccountId: r.direction === 'out' ? r.otherAccountId : account.id,
          amount: Math.round(r.amount * 100) / 100,
          date: r.date,
          note: description,
          verified: markVerified,
        });
        continue;
      }
      const npr = isUsd && usdRate ? Number((r.amount * usdRate).toFixed(2)) : Math.round(r.amount * 100) / 100;
      payload.transactions.push({
        type: r.direction === 'in' ? 'income' : 'expense',
        amount: npr,
        category: r.category,
        description,
        date: r.date,
        accountId: account.id,
        originalAmount: isUsd ? r.amount : null,
        originalCurrency: isUsd ? 'USD' : null,
        exchangeRate: isUsd ? usdRate : null,
        exchangeRateDate: isUsd ? (rateStatus === 'manual' ? r.date : fxRate?.asOf ?? r.date) : null,
        exchangeRateStatus: isUsd ? rateStatus : null,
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
    setSavedSummary({ transactions: payload.transactions.length, transfers: payload.transfers.length });
    setRows([]);
    setStatement(null);
    setStep('done');
  };

  return (
    <ModalOverlay>
      <Modal className={step === 'review' ? 'max-w-[min(76rem,100%)]' : undefined} aria-labelledby="statement-import-title">
        <ModalHeader>
          <div>
            <h3 id="statement-import-title">Import a statement</h3>
            <FieldHint>
              {step === 'review'
                ? 'Check every row. Nothing is saved until you press Save.'
                : 'Read in your browser. The PDF is never uploaded or stored.'}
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
                <Label htmlFor="import-file">Statement PDF</Label>
                <input
                  ref={fileInput}
                  className="field"
                  id="import-file"
                  type="file"
                  accept="application/pdf,.pdf"
                  onChange={(e) => chooseFile(e.target.files?.[0] ?? null)}
                />
                <FieldHint>Bank e-statements, eSewa, Khalti and Dollar Card statements. Scanned images cannot be read.</FieldHint>
              </div>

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
                {reading ? 'Reading…' : needsPassword ? 'Unlock and read' : 'Read statement'}
              </Button>
            </ModalFooter>
          </form>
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
                  them with the PDF before saving.
                </Notice>
              )}
              {statement.warnings
                .filter((w) => !/closing balance/.test(w))
                .map((w) => (
                  <Notice key={w} tone="warn">
                    {w}
                  </Notice>
                ))}
              {skippedDuplicates > 0 && (
                <Notice>
                  {skippedDuplicates} {skippedDuplicates === 1 ? 'row is' : 'rows are'} already in your book (same date, amount and
                  description) and {skippedDuplicates === 1 ? 'was' : 'were'} skipped. Tick {skippedDuplicates === 1 ? 'it' : 'them'} to
                  save anyway.
                </Notice>
              )}
              {statement.currency === 'USD' && !isUsd && (
                <Notice tone="warn">This statement looks like it is in USD, but {account.name} is not a Dollar Card account.</Notice>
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
                    {fxRate?.success && fxRate.buy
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
                  setSaveError(null);
                }}
              >
                Choose another file
              </Button>
              <Button variant="primary" type="button" onClick={save} disabled={saving || selected.length === 0}>
                {saving ? 'Saving…' : `Save ${selected.length} ${selected.length === 1 ? 'entry' : 'entries'}`}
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
                {isGuest ? ' to this sample book. They reset when you reload.' : '.'}
              </Notice>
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
