/**
 * @file app/expenses/page.tsx
 * @description Income and Expense tracking module with live-derived account balances,
 * dedicated balance adjustment reconciling, transaction verification/locking, and cleanup helpers.
 * Persists data to Supabase for authenticated users and RAM for guest mode.
 */

'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Account,
  AccountTransfer,
  AccountType,
  BalanceAdjustment,
  Transaction,
  TransactionType,
} from '@/types';
import {
  calculateAccountBalances,
  calculateNetSavings,
  calculateSavingsRate,
  calculateTotalByType,
  formatNepaliNumber,
} from '@/lib/calculations/finance';
import { supabase } from '@/lib/supabase';
import { getSignedInUser } from '@/lib/offline/session';
import { isNetworkError } from '@/lib/offline/network';
import {
  enqueue,
  loadSnapshot,
  onOutboxChange,
  newRowId,
  readOutbox,
  removeFromOutbox,
  saveSnapshot,
  type OutboxItem,
  type OutboxTable,
} from '@/lib/offline/store';
import { flushOutbox } from '@/lib/offline/sync';
import { useGuestMode } from '@/context/GuestModeContext';
import { AccountsManager } from '@/components/AccountsManager';
import { LedgerRow } from '@/components/LedgerRow';
import { StatementImport, type StatementImportPayload } from '@/components/StatementImport';
import {
  AffixField,
  Button,
  ButtonLink,
  Card,
  CardBody,
  CardFooter,
  CardHeader,
  CardSubtitle,
  CardTitle,
  EmptyBody,
  EmptyMark,
  EmptyState,
  EmptyTitle,
  FieldHint,
  Input,
  Label,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalOverlay,
  Notice,
  PageHeader,
  PageShell,
  Panel,
  Select,
  Stamp,
  Tag,
} from '@/components/ui';

/**
 * Interface representing a raw transaction record from the database.
 */
interface TransactionRow {
  id: string;
  type: TransactionType;
  amount: number | string;
  category: string;
  description: string;
  date: string;
  account_id: string | null;
  original_amount: number | string | null;
  original_currency: 'USD' | null;
  exchange_rate: number | string | null;
  exchange_rate_date: string | null;
  exchange_rate_status: 'live' | 'stale' | 'manual' | null;
  verified: boolean | null;
}

const rowToTransaction = (row: TransactionRow): Transaction => ({
  id: row.id,
  type: row.type,
  amount: Number(row.amount),
  category: row.category,
  description: row.description,
  date: row.date,
  accountId: row.account_id,
  originalAmount: row.original_amount === null ? null : Number(row.original_amount),
  originalCurrency: row.original_currency,
  exchangeRate: row.exchange_rate === null ? null : Number(row.exchange_rate),
  exchangeRateDate: row.exchange_rate_date,
  exchangeRateStatus: row.exchange_rate_status,
  verified: Boolean(row.verified),
});

interface FxRateResponse {
  success: boolean;
  buy?: number;
  sell?: number;
  asOf?: string;
  stale?: boolean;
  error?: string;
}

interface TransferRow {
  id: string;
  from_account_id: string;
  to_account_id: string;
  amount: number | string;
  date: string;
  note: string;
  verified: boolean | null;
}

const rowToTransfer = (row: TransferRow): AccountTransfer => ({
  id: row.id,
  fromAccountId: row.from_account_id,
  toAccountId: row.to_account_id,
  amount: Number(row.amount),
  date: row.date,
  note: row.note,
  verified: Boolean(row.verified),
});

interface AdjustmentRow {
  id: string;
  account_id: string;
  amount: number | string;
  date: string;
  note: string;
  verified: boolean | null;
  created_at?: string;
}

const rowToAdjustment = (row: AdjustmentRow): BalanceAdjustment => ({
  id: row.id,
  accountId: row.account_id,
  amount: Number(row.amount),
  date: row.date,
  note: row.note,
  verified: Boolean(row.verified),
  createdAt: row.created_at,
});

/**
 * Standard classification for income streams.
 */
const INCOME_CATEGORIES = [
  'Salary',
  'Side Hustle',
  'Bonus / Allowance',
  'Dividend & Returns',
  'Freelance',
  'Other Income',
];

/**
 * Standard classification for monthly expense outflows.
 */
const EXPENSE_CATEGORIES = [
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

const ITEMS_PER_PAGE = 10;

/**
 * Heuristic helper to identify potential legacy fix-up transactions.
 */
function isPotentialFixup(tx: Transaction): boolean {
  if (tx.amount < 0) return true;
  const note = (tx.description || '').toLowerCase();
  const cat = (tx.category || '').toLowerCase();
  const keywords = ['adjust', 'fix', 'reconcil', 'correction', 'drawer', 'mismatch', 'opening', 'balance'];
  return keywords.some((k) => note.includes(k) || cat.includes(k));
}

const NO_ACCOUNTS: Account[] = [];
const NO_TRANSACTIONS: Transaction[] = [];
const NO_TRANSFERS: AccountTransfer[] = [];
const NO_ADJUSTMENTS: BalanceAdjustment[] = [];

export default function ExpensesPage() {
  const {
    guestTransactions,
    addGuestTransaction,
    updateGuestTransaction,
    deleteGuestTransaction,
    clearGuestTransactions,
    guestAccounts,
    guestTransfers,
    guestAdjustments,
    addGuestAccount,
    renameGuestAccount,
    deleteGuestAccount,
    addGuestTransfer,
    updateGuestTransfer,
    deleteGuestTransfer,
    addGuestAdjustment,
    updateGuestAdjustment,
    deleteGuestAdjustment,
  } = useGuestMode();

  const [dbTransactions, setDbTransactions] = useState<Transaction[]>([]);
  const [dbAccounts, setDbAccounts] = useState<Account[]>([]);
  const [dbTransfers, setDbTransfers] = useState<AccountTransfer[]>([]);
  const [dbAdjustments, setDbAdjustments] = useState<BalanceAdjustment[]>([]);

  // Filters & Pagination
  const [filterType, setFilterType] = useState<'all' | 'income' | 'expense' | 'fixups'>('all');
  const [filterAccount, setFilterAccount] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [currentPage, setCurrentPage] = useState<number>(1);

  // Auth + data loading state
  const [userId, setUserId] = useState<string | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [loadingTransactions, setLoadingTransactions] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Offline: when the book shown is the copy saved on this device, and entries
  // added offline that are waiting to be sent (see lib/offline).
  const [deviceCopyAt, setDeviceCopyAt] = useState<string | null>(null);
  const deviceCopyRef = useRef<string | null>(null);
  const [outbox, setOutbox] = useState<OutboxItem[]>([]);
  const [syncMessage, setSyncMessage] = useState<string | null>(null);

  // Form State for new transaction entries
  const [type, setType] = useState<TransactionType>('expense');
  const [amount, setAmount] = useState<string>('');
  const [category, setCategory] = useState<string>('Rent');
  const [description, setDescription] = useState<string>('');
  const [date, setDate] = useState<string>(new Date().toISOString().split('T')[0]);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [accountId, setAccountId] = useState<string>('');
  const [accountError, setAccountError] = useState<string | null>(null);
  const [accountMessage, setAccountMessage] = useState<string | null>(null);
  const [fxRate, setFxRate] = useState<FxRateResponse | null>(null);
  const [fxLoading, setFxLoading] = useState(false);
  const [manualUsdRate, setManualUsdRate] = useState('');

  // Modals for Transaction Editing, Unlocking, and Conversion
  const [editingTx, setEditingTx] = useState<Transaction | null>(null);
  const [editAmount, setEditAmount] = useState('');
  const [editCategory, setEditCategory] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [editDate, setEditDate] = useState('');
  const [editAccountId, setEditAccountId] = useState('');
  const [editError, setEditError] = useState<string | null>(null);

  const [unlockModalTx, setUnlockModalTx] = useState<Transaction | null>(null);
  const [convertModalTx, setConvertModalTx] = useState<Transaction | null>(null);
  const [convertTargetAccountId, setConvertTargetAccountId] = useState<string>('');
  const [convertDeltaAmount, setConvertDeltaAmount] = useState<string>('');
  const [importOpen, setImportOpen] = useState(false);

  // Guest (sample) data only once the auth check has finished with no user, so a
  // signed-in user never sees it flash before their own records load.
  const isGuest = authChecked && !userId;
  // Entries saved on this device and not yet in Supabase, shown and counted like the rest.
  const pending = useMemo(() => {
    const transactions: Transaction[] = [];
    const transfers: AccountTransfer[] = [];
    const adjustments: BalanceAdjustment[] = [];
    for (const item of outbox) {
      if (item.table === 'transactions') transactions.push(rowToTransaction(item.row as unknown as TransactionRow));
      else if (item.table === 'transfers') transfers.push(rowToTransfer(item.row as unknown as TransferRow));
      else adjustments.push(rowToAdjustment(item.row as unknown as AdjustmentRow));
    }
    return { transactions, transfers, adjustments, ids: new Set(outbox.map((item) => item.id)) };
  }, [outbox]);
  const withPending = <T extends { id: string; date: string }>(saved: T[], waiting: T[]): T[] => {
    if (waiting.length === 0) return saved;
    const have = new Set(saved.map((x) => x.id));
    return [...waiting.filter((x) => !have.has(x.id)), ...saved].sort((a, b) => b.date.localeCompare(a.date));
  };

  const activeAccounts = userId ? dbAccounts : isGuest ? guestAccounts : NO_ACCOUNTS;
  const activeTransactions = userId ? withPending(dbTransactions, pending.transactions) : isGuest ? guestTransactions : NO_TRANSACTIONS;
  const activeTransfers = userId ? withPending(dbTransfers, pending.transfers) : isGuest ? guestTransfers : NO_TRANSFERS;
  const activeAdjustments = userId ? withPending(dbAdjustments, pending.adjustments) : isGuest ? guestAdjustments : NO_ADJUSTMENTS;

  const selectedAccount = activeAccounts.find((account) => account.id === accountId);
  // Dollar Card FX applies the same way whether the entry is income (e.g. a USD
  // payment received) or an expense (USD spending) — currency is a property of
  // the account, not the transaction direction.
  const isDollarCardTx = selectedAccount?.type === 'dollar_card';

  /**
   * Loads user transactions from Supabase.
   */
  const loadTransactions = async () => {
    setLoadingTransactions(true);
    setLoadError(null);

    const { data, error } = await supabase
      .from('transactions')
      .select('id, type, amount, category, description, date, account_id, original_amount, original_currency, exchange_rate, exchange_rate_date, exchange_rate_status, verified')
      .order('date', { ascending: false });

    if (error) {
      setLoadingTransactions(false);
      if (isNetworkError(error)) return 'offline' as const;
      setLoadError('Could not load your transactions. Please try refreshing the page.');
      return 'error' as const;
    }

    setDbTransactions((data ?? []).map(rowToTransaction));
    setLoadingTransactions(false);
    return 'ok' as const;
  };

  /**
   * Loads accounts, transfers, and balance adjustments from Supabase.
   */
  const loadAccountData = async () => {
    const [accountsResult, transfersResult, adjustmentsResult] = await Promise.all([
      supabase.from('accounts').select('id, name, type').order('created_at'),
      supabase.from('transfers').select('id, from_account_id, to_account_id, amount, date, note, verified').order('date', { ascending: false }),
      supabase.from('balance_adjustments').select('id, account_id, amount, date, note, verified, created_at').order('date', { ascending: false }),
    ]);

    const failure = accountsResult.error || transfersResult.error || adjustmentsResult.error;
    if (failure) {
      if (isNetworkError(failure)) return 'offline' as const;
      setAccountError('Could not load accounts, transfers, or balance adjustments. Please refresh.');
      return 'error' as const;
    }

    setDbAccounts((accountsResult.data ?? []) as Account[]);
    setDbTransfers((transfersResult.data ?? []).map(rowToTransfer));
    setDbAdjustments((adjustmentsResult.data ?? []).map(rowToAdjustment));
    return 'ok' as const;
  };

  /**
   * Loads the whole book from Supabase, or, when the internet is down, the
   * copy last saved on this device.
   */
  const loadBook = async (uid: string) => {
    // No connection at all: use the device copy straight away. Otherwise give
    // Supabase 10 s (its client retries failed reads with growing waits, which
    // on Wi-Fi without internet would leave the page loading for a long time).
    const loads: ['ok' | 'offline' | 'error', 'ok' | 'offline' | 'error'] =
      typeof navigator !== 'undefined' && navigator.onLine === false
        ? ['offline', 'offline']
        : await Promise.race([
            Promise.all([loadTransactions(), loadAccountData()]),
            new Promise<['offline', 'offline']>((resolve) => setTimeout(() => resolve(['offline', 'offline']), 10_000)),
          ]);
    const [transactionsLoad, accountsLoad] = loads;
    if (transactionsLoad === 'offline' || accountsLoad === 'offline') {
      setLoadingTransactions(false);
      const snap = loadSnapshot(uid);
      if (snap) {
        setDbTransactions(snap.transactions);
        setDbAccounts(snap.accounts);
        setDbTransfers(snap.transfers);
        setDbAdjustments(snap.adjustments);
        setDeviceCopyAt(snap.savedAt);
        deviceCopyRef.current = snap.savedAt;
        setLoadError(null);
        setAccountError(null);
      } else {
        setLoadError("You're offline, and this device has no saved copy of your book yet. Open this page once with internet, then it works offline.");
      }
      return false;
    }
    setDeviceCopyAt(null);
    deviceCopyRef.current = null;
    return true;
  };

  // Auth & Lifecycle
  useEffect(() => {
    let isMounted = true;

    const init = async () => {
      // Offline-safe: the session saved on this device, confirmed by the server when reachable.
      const data = { user: await getSignedInUser() };
      if (!isMounted) return;

      const currentUserId = data.user?.id ?? null;
      setUserId(currentUserId);
      setAuthChecked(true);

      if (currentUserId) {
        await loadBook(currentUserId);
      }
    };

    init();

    const { data: listener } = supabase.auth.onAuthStateChange(async (_event, session) => {
      const currentUserId = session?.user?.id ?? null;
      setUserId(currentUserId);
      if (currentUserId) {
        await loadBook(currentUserId);
      } else {
        setDbTransactions([]);
        setDbAccounts([]);
        setDbTransfers([]);
        setDbAdjustments([]);
      }
    });

    return () => {
      isMounted = false;
      listener.subscription.unsubscribe();
    };
  }, []);

  // Keep a copy of the book on this device so the page opens offline.
  useEffect(() => {
    if (!userId || deviceCopyAt || loadingTransactions) return;
    if (dbTransactions.length === 0 && dbAccounts.length === 0) return;
    saveSnapshot(userId, { transactions: dbTransactions, accounts: dbAccounts, transfers: dbTransfers, adjustments: dbAdjustments });
  }, [userId, deviceCopyAt, loadingTransactions, dbTransactions, dbAccounts, dbTransfers, dbAdjustments]);

  // Send entries saved offline once the internet is back: on open, on reconnect,
  // when the app comes to the front (iPhone has no background sync), and every 30 s.
  useEffect(() => {
    if (!userId) {
      setOutbox([]);
      return;
    }
    const refresh = () => setOutbox(readOutbox(userId));
    refresh();
    const stop = onOutboxChange(refresh);
    const sync = async () => {
      if (!navigator.onLine) return;
      if (readOutbox(userId).some((item) => !item.error)) {
        const result = await flushOutbox(userId);
        if (result.sent > 0) {
          setSyncMessage(
            `${result.sent} ${result.sent === 1 ? 'entry' : 'entries'} saved on this device ${result.sent === 1 ? 'was' : 'were'} added to your account.`,
          );
          await loadBook(userId);
          return;
        }
      }
      // Back online after showing the device copy: load the real book.
      if (deviceCopyRef.current) await loadBook(userId);
    };
    sync();
    const onVisible = () => {
      if (document.visibilityState === 'visible') sync();
    };
    window.addEventListener('online', sync);
    document.addEventListener('visibilitychange', onVisible);
    const timer = window.setInterval(sync, 30_000);
    return () => {
      stop();
      window.removeEventListener('online', sync);
      document.removeEventListener('visibilitychange', onVisible);
      window.clearInterval(timer);
    };
    // loadBook only calls state setters and Supabase; re-subscribing per render is not wanted.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId]);

  /**
   * Saves a new row to Supabase, or keeps it on this device when the internet is
   * down (it is sent later with the same id, so it can never be added twice).
   */
  const insertOrQueue = async <R,>(
    table: OutboxTable,
    row: OutboxItem['row'],
    columns: string,
  ): Promise<{ status: 'saved'; data: R } | { status: 'queued' } | { status: 'failed' }> => {
    if (navigator.onLine) {
      const { data, error } = await supabase.from(table).insert(row).select(columns).single();
      if (!error && data) return { status: 'saved', data: data as R };
      if (!isNetworkError(error)) return { status: 'failed' };
    }
    if (!enqueue(row.user_id, table, row)) return { status: 'failed' };
    setSyncMessage("Saved on this device. It will be added to your account when you're back online.");
    return { status: 'queued' };
  };

  useEffect(() => {
    if (!isDollarCardTx) return;
    let cancelled = false;
    const loadFxRate = async () => {
      setFxLoading(true);
      try {
        const response = await fetch('/api/fx-rate');
        const data = await response.json() as FxRateResponse;
        if (!cancelled) setFxRate(data);
      } catch {
        if (!cancelled) {
          setFxRate({
            success: false,
            error: 'Could not reach the FinanceDealer FX service. Enter a manual NPR-per-USD rate to continue.',
          });
        }
      } finally {
        if (!cancelled) setFxLoading(false);
      }
    };
    loadFxRate();
    return () => {
      cancelled = true;
    };
  }, [isDollarCardTx]);

  useEffect(() => {
    setCurrentPage(1);
  }, [filterType, filterAccount, searchQuery]);

  // LIVE CALCULATED ACCOUNT BALANCES - derived fresh on every render
  const accountBalances = useMemo(() => {
    return calculateAccountBalances(activeAccounts, activeTransactions, activeTransfers, activeAdjustments);
  }, [activeAccounts, activeTransactions, activeTransfers, activeAdjustments]);

  const potentialFixupsCount = useMemo(() => {
    return activeTransactions.filter(isPotentialFixup).length;
  }, [activeTransactions]);

  const handleTypeChange = (newType: TransactionType) => {
    setType(newType);
    if (newType === 'income') {
      setCategory(INCOME_CATEGORIES[0]);
    } else {
      setCategory(EXPENSE_CATEGORIES[0]);
    }
  };

  /**
   * Add transaction handler
   */
  const handleAddTransaction = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    const enteredAmount = parseFloat(amount);
    if (!enteredAmount || isNaN(enteredAmount) || enteredAmount <= 0) {
      setFormError('Please enter a valid amount greater than 0.');
      return;
    }

    const txDate = date || new Date().toISOString().split('T')[0];
    const manualRate = Number(manualUsdRate);
    const hasLiveRate = Boolean(fxRate?.success && fxRate.buy && fxRate.buy > 0 && !fxRate.stale);
    const hasStaleRate = Boolean(fxRate?.success && fxRate.buy && fxRate.buy > 0 && fxRate.stale);
    const effectiveUsdRate = hasLiveRate || hasStaleRate ? fxRate!.buy! : manualRate > 0 ? manualRate : null;

    if (isDollarCardTx && !effectiveUsdRate) {
      setFormError('The NRB rate is unavailable. Enter a positive manual NPR-per-USD rate to log this Dollar Card expense.');
      return;
    }

    const parsedAmount = isDollarCardTx && effectiveUsdRate ? Number((enteredAmount * effectiveUsdRate).toFixed(2)) : enteredAmount;
    const exchangeRateStatus = isDollarCardTx ? (hasLiveRate ? 'live' : hasStaleRate ? 'stale' : 'manual') : null;
    const exchangeRateDate = isDollarCardTx ? (hasLiveRate || hasStaleRate ? fxRate?.asOf ?? txDate : txDate) : null;

    if (!description.trim()) {
      setFormError('Please provide a description or note for this transaction.');
      return;
    }

    if (userId) {
      setSubmitting(true);
      const saved = await insertOrQueue<TransactionRow>(
        'transactions',
        {
          id: newRowId(),
          user_id: userId,
          type,
          amount: parsedAmount,
          category,
          description: description.trim(),
          date: txDate,
          account_id: accountId || null,
          original_amount: isDollarCardTx ? enteredAmount : null,
          original_currency: isDollarCardTx ? 'USD' : null,
          exchange_rate: isDollarCardTx ? effectiveUsdRate : null,
          exchange_rate_date: exchangeRateDate,
          exchange_rate_status: exchangeRateStatus,
          verified: false,
        },
        'id, type, amount, category, description, date, account_id, original_amount, original_currency, exchange_rate, exchange_rate_date, exchange_rate_status, verified',
      );

      setSubmitting(false);

      if (saved.status === 'failed') {
        setFormError('Could not save the transaction. Please try again.');
        return;
      }

      if (saved.status === 'saved') setDbTransactions((prev) => [rowToTransaction(saved.data), ...prev]);
    } else {
      addGuestTransaction({
        type,
        amount: parsedAmount,
        category,
        description: description.trim(),
        date: txDate,
        accountId: accountId || null,
        originalAmount: isDollarCardTx ? enteredAmount : null,
        originalCurrency: isDollarCardTx ? 'USD' : null,
        exchangeRate: isDollarCardTx ? effectiveUsdRate : null,
        exchangeRateDate: exchangeRateDate,
        exchangeRateStatus,
        verified: false,
      });
    }

    setAmount('');
    setDescription('');
    setManualUsdRate('');
    setFormError(null);
    setCurrentPage(1);
  };

  /**
   * Saves rows the user confirmed on the statement-import review screen.
   * Signed in: Supabase (RLS-protected, all-or-nothing). Guest: memory only.
   */
  const handleImportStatement = async ({
    transactions: newTransactions,
    transfers: newTransfers,
    adjustments: newAdjustments,
    replaceTransactionIds,
    transferAmountFixes,
  }: StatementImportPayload): Promise<{ error?: string; warning?: string }> => {
    if (!userId) {
      // Guest mode: the in-memory sample book, never Supabase.
      newTransactions.forEach((tx) => addGuestTransaction(tx));
      newTransfers.forEach((tr) => addGuestTransfer(tr));
      newAdjustments.forEach((adj) => addGuestAdjustment(adj));
      transferAmountFixes.forEach((fix) => updateGuestTransfer(fix.id, { amount: fix.amount }));
      replaceTransactionIds.forEach((id) => deleteGuestTransaction(id));
      return {};
    }

    const txColumns =
      'id, type, amount, category, description, date, account_id, original_amount, original_currency, exchange_rate, exchange_rate_date, exchange_rate_status, verified';
    let insertedTx: Transaction[] = [];
    if (newTransactions.length) {
      const { data, error } = await supabase
        .from('transactions')
        .insert(
          newTransactions.map((tx) => ({
            user_id: userId,
            type: tx.type,
            amount: tx.amount,
            category: tx.category,
            description: tx.description,
            date: tx.date,
            account_id: tx.accountId ?? null,
            original_amount: tx.originalAmount ?? null,
            original_currency: tx.originalCurrency ?? null,
            exchange_rate: tx.exchangeRate ?? null,
            exchange_rate_date: tx.exchangeRateDate ?? null,
            exchange_rate_status: tx.exchangeRateStatus ?? null,
            verified: Boolean(tx.verified),
          })),
        )
        .select(txColumns);
      if (error || !data) {
        return { error: 'Could not save the imported entries. Nothing from this statement was saved; please try again.' };
      }
      insertedTx = data.map(rowToTransaction);
    }

    let insertedTransfers: AccountTransfer[] = [];
    if (newTransfers.length) {
      const { data, error } = await supabase
        .from('transfers')
        .insert(
          newTransfers.map((tr) => ({
            user_id: userId,
            from_account_id: tr.fromAccountId,
            to_account_id: tr.toAccountId,
            amount: tr.amount,
            date: tr.date,
            note: tr.note,
            verified: Boolean(tr.verified),
          })),
        )
        .select('id, from_account_id, to_account_id, amount, date, note, verified');
      if (error || !data) {
        // Keep the import all-or-nothing: take back the entries saved a moment ago.
        if (insertedTx.length) {
          const { error: undoError } = await supabase
            .from('transactions')
            .delete()
            .in('id', insertedTx.map((tx) => tx.id));
          if (undoError) {
            await loadTransactions();
            return {
              error: `The transfers could not be saved, and ${insertedTx.length} imported entries could not be removed again. Check the list before importing this statement again.`,
            };
          }
        }
        return { error: 'Could not save the imported transfers. Nothing from this statement was saved; please try again.' };
      }
      insertedTransfers = data.map(rowToTransfer);
    }

    let insertedAdjustments: BalanceAdjustment[] = [];
    if (newAdjustments.length) {
      const { data, error } = await supabase
        .from('balance_adjustments')
        .insert(
          newAdjustments.map((adj) => ({
            user_id: userId,
            account_id: adj.accountId,
            amount: adj.amount,
            date: adj.date,
            note: (adj.note ?? '').slice(0, 250),
            verified: Boolean(adj.verified),
          })),
        )
        .select('id, account_id, amount, date, note, verified, created_at');
      if (error || !data) {
        // All-or-nothing: take back the entries and transfers saved a moment ago.
        const undo = await Promise.all([
          insertedTx.length ? supabase.from('transactions').delete().in('id', insertedTx.map((tx) => tx.id)) : null,
          insertedTransfers.length ? supabase.from('transfers').delete().in('id', insertedTransfers.map((tr) => tr.id)) : null,
        ]);
        if (undo.some((r) => r?.error)) {
          await Promise.all([loadTransactions(), loadAccountData()]);
          return { error: 'The opening balance could not be saved, and some imported entries could not be removed again. Check the list before importing this statement again.' };
        }
        return { error: 'Could not save the opening balance. Nothing from this statement was saved; please try again.' };
      }
      insertedAdjustments = data.map(rowToAdjustment);
    }

    // Last: the other statement's entries that became transfers, and fee corrections.
    // Everything new is already saved, so a failure here is reported, not rolled back.
    let followUpError: string | undefined;
    for (const fix of transferAmountFixes) {
      const { error } = await supabase.from('transfers').update({ amount: fix.amount }).eq('id', fix.id);
      if (error) followUpError = 'Some transfer fees could not be corrected. Check transfers between your accounts.';
    }
    if (replaceTransactionIds.length) {
      const { error } = await supabase.from('transactions').delete().in('id', replaceTransactionIds).eq('verified', false);
      if (error) followUpError = 'Some entries that are now transfers could not be removed. Check for doubled entries.';
    }
    if (followUpError) {
      // The new entries are saved; reload so the list shows exactly what is stored.
      await Promise.all([loadTransactions(), loadAccountData()]);
      return { warning: followUpError };
    }

    const byDateDesc = <T extends { date: string }>(a: T, b: T) => b.date.localeCompare(a.date);
    const replaced = new Set(replaceTransactionIds);
    const fixed = new Map(transferAmountFixes.map((f) => [f.id, f.amount]));
    setDbTransactions((prev) => [...insertedTx, ...prev.filter((tx) => !replaced.has(tx.id))].sort(byDateDesc));
    setDbTransfers((prev) =>
      [...insertedTransfers, ...prev.map((tr) => (fixed.has(tr.id) ? { ...tr, amount: fixed.get(tr.id)! } : tr))].sort(byDateDesc),
    );
    setDbAdjustments((prev) => [...insertedAdjustments, ...prev].sort(byDateDesc));
    setCurrentPage(1);
    return {};
  };

  /**
   * Delete transaction handler (strictly for unverified transactions; verified transactions must be unlocked first)
   */
  const executeDeleteTransaction = async (id: string) => {
    // Not sent yet: just take it off this device.
    if (userId && pending.ids.has(id)) {
      removeFromOutbox(userId, [id]);
      return;
    }
    const target = activeTransactions.find((tx) => tx.id === id);
    if (target?.verified) {
      setAccountError('This transaction is verified and locked against deletion. Unlock it first to delete.');
      return;
    }
    if (userId) {
      const { error } = await supabase.from('transactions').delete().eq('id', id).eq('verified', false);
      if (error) {
        setLoadError('Could not delete that transaction. Please try again.');
        return;
      }
      setDbTransactions((prev) => prev.filter((item) => item.id !== id));
    } else {
      deleteGuestTransaction(id);
    }
    setAccountMessage('Transaction deleted.');
  };

  /**
   * Toggle Verification on Transaction
   */
  const handleToggleVerifyTransaction = async (tx: Transaction) => {
    if (tx.verified) {
      // Unlocking requires explicit confirmation prompt
      setUnlockModalTx(tx);
    } else {
      // Marking verified
      if (userId) {
        const { error } = await supabase.from('transactions').update({ verified: true }).eq('id', tx.id);
        if (error) {
          setAccountError('Could not verify transaction. Please try again.');
          return;
        }
        setDbTransactions((prev) => prev.map((t) => (t.id === tx.id ? { ...t, verified: true } : t)));
      } else {
        updateGuestTransaction(tx.id, { verified: true });
      }
      setAccountMessage('Transaction marked as verified and locked against accidental edits.');
    }
  };

  const confirmUnlockTransaction = async () => {
    if (!unlockModalTx) return;
    if (userId) {
      const { error } = await supabase.from('transactions').update({ verified: false }).eq('id', unlockModalTx.id);
      if (error) {
        setAccountError('Could not unlock transaction. Please try again.');
        return;
      }
      setDbTransactions((prev) => prev.map((t) => (t.id === unlockModalTx.id ? { ...t, verified: false } : t)));
    } else {
      updateGuestTransaction(unlockModalTx.id, { verified: false });
    }
    if (editingTx && editingTx.id === unlockModalTx.id) {
      setEditingTx({ ...editingTx, verified: false });
    }
    setUnlockModalTx(null);
    setAccountMessage('Transaction unlocked. Changes can now be made.');
  };

  /**
   * Edit Transaction handler
   */
  const openEditModal = (tx: Transaction) => {
    setEditingTx(tx);
    setEditAmount(String(tx.amount));
    setEditCategory(tx.category);
    setEditDescription(tx.description);
    setEditDate(tx.date);
    setEditAccountId(tx.accountId || '');
    setEditError(null);
  };

  const saveEditTransaction = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingTx) return;

    if (editingTx.verified) {
      setEditError('This transaction is verified and locked. Unlock it first to make changes.');
      return;
    }

    const parsed = parseFloat(editAmount);
    if (isNaN(parsed) || parsed <= 0) {
      setEditError('Please enter a valid amount greater than 0.');
      return;
    }
    if (!editDescription.trim()) {
      setEditError('Please enter a description.');
      return;
    }

    const updates = {
      amount: parsed,
      category: editCategory,
      description: editDescription.trim(),
      date: editDate || new Date().toISOString().split('T')[0],
      account_id: editAccountId || null,
    };

    if (userId) {
      const { error } = await supabase.from('transactions').update(updates).eq('id', editingTx.id);
      if (error) {
        setEditError('Could not update transaction. Please try again.');
        return;
      }
      setDbTransactions((prev) =>
        prev.map((t) =>
          t.id === editingTx.id
            ? {
                ...t,
                amount: parsed,
                category: editCategory,
                description: editDescription.trim(),
                date: updates.date,
                accountId: editAccountId || null,
              }
            : t
        )
      );
    } else {
      updateGuestTransaction(editingTx.id, {
        amount: parsed,
        category: editCategory,
        description: editDescription.trim(),
        date: updates.date,
        accountId: editAccountId || null,
      });
    }

    setEditingTx(null);
    setAccountMessage('Transaction updated. Account balances have been dynamically recalculated.');
  };

  /**
   * Balance Adjustment Handlers
   */
  const handleAdjustBalance = async (
    targetAccId: string,
    deltaAmount: number,
    adjDate: string,
    adjNote: string
  ): Promise<boolean> => {
    setAccountError(null);
    setAccountMessage(null);

    if (!targetAccId || deltaAmount === 0) {
      setAccountError('Choose an account and a non-zero adjustment amount.');
      return false;
    }

    if (!userId) {
      addGuestAdjustment({
        accountId: targetAccId,
        amount: deltaAmount,
        date: adjDate,
        note: adjNote,
        verified: false,
      });
      setAccountMessage('Balance adjustment recorded. Account balance has been updated.');
      return true;
    }

    const saved = await insertOrQueue<AdjustmentRow>(
      'balance_adjustments',
      {
        id: newRowId(),
        user_id: userId,
        account_id: targetAccId,
        amount: deltaAmount,
        date: adjDate,
        note: adjNote,
        verified: false,
      },
      'id, account_id, amount, date, note, verified, created_at',
    );

    if (saved.status === 'failed') {
      setAccountError('Could not save balance adjustment. Please try again.');
      return false;
    }

    if (saved.status === 'saved') setDbAdjustments((prev) => [rowToAdjustment(saved.data), ...prev]);
    setAccountMessage(
      saved.status === 'queued'
        ? "Balance adjustment saved on this device. It will be added when you're back online."
        : 'Balance adjustment recorded. Account balance has been updated.',
    );
    return true;
  };

  const handleToggleVerifyAdjustment = async (id: string, currentlyVerified: boolean) => {
    const nextVerified = !currentlyVerified;
    if (userId) {
      const { error } = await supabase.from('balance_adjustments').update({ verified: nextVerified }).eq('id', id);
      if (error) {
        setAccountError('Could not update adjustment verification.');
        return;
      }
      setDbAdjustments((prev) => prev.map((a) => (a.id === id ? { ...a, verified: nextVerified } : a)));
    } else {
      updateGuestAdjustment(id, { verified: nextVerified });
    }
  };

  const handleDeleteAdjustment = async (id: string) => {
    // Not sent yet: just take it off this device.
    if (userId && pending.ids.has(id)) {
      removeFromOutbox(userId, [id]);
      return;
    }
    const target = activeAdjustments.find((a) => a.id === id);
    if (target?.verified) {
      setAccountError('This balance adjustment is verified and locked against deletion. Unlock it first to delete.');
      return;
    }
    if (userId) {
      const { error } = await supabase.from('balance_adjustments').delete().eq('id', id).eq('verified', false);
      if (error) {
        setAccountError('Could not delete balance adjustment.');
        return;
      }
      setDbAdjustments((prev) => prev.filter((a) => a.id !== id));
    } else {
      deleteGuestAdjustment(id);
    }
    setAccountMessage('Balance adjustment deleted.');
  };

  /**
   * Transfer Verification & Deletion Handlers
   */
  const handleToggleVerifyTransfer = async (id: string, currentlyVerified: boolean) => {
    const nextVerified = !currentlyVerified;
    if (userId) {
      const { error } = await supabase.from('transfers').update({ verified: nextVerified }).eq('id', id);
      if (error) {
        setAccountError('Could not update transfer verification.');
        return;
      }
      setDbTransfers((prev) => prev.map((t) => (t.id === id ? { ...t, verified: nextVerified } : t)));
    } else {
      updateGuestTransfer(id, { verified: nextVerified });
    }
  };

  const handleDeleteTransfer = async (id: string) => {
    // Not sent yet: just take it off this device.
    if (userId && pending.ids.has(id)) {
      removeFromOutbox(userId, [id]);
      return;
    }
    const target = activeTransfers.find((t) => t.id === id);
    if (target?.verified) {
      setAccountError('This transfer is verified and locked against deletion. Unlock it first to delete.');
      return;
    }
    if (userId) {
      const { error } = await supabase.from('transfers').delete().eq('id', id).eq('verified', false);
      if (error) {
        setAccountError('Could not delete transfer.');
        return;
      }
      setDbTransfers((prev) => prev.filter((t) => t.id !== id));
    } else {
      deleteGuestTransfer(id);
    }
    setAccountMessage('Transfer deleted.');
  };

  /**
   * Convert Transaction to Balance Adjustment (Data Cleanup Flow)
   */
  const openConvertModal = (tx: Transaction) => {
    setConvertModalTx(tx);
    setConvertTargetAccountId(tx.accountId || (activeAccounts[0]?.id ?? ''));
    // If it was an expense, delta on account was -amount. If income, +amount.
    // Allow the user to review/change the signed delta
    const defaultDelta = tx.type === 'income' ? tx.amount : -tx.amount;
    setConvertDeltaAmount(String(defaultDelta));
  };

  const executeConvertToAdjustment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!convertModalTx || !convertTargetAccountId) return;

    const delta = parseFloat(convertDeltaAmount);
    if (isNaN(delta) || delta === 0) {
      setAccountError('Please enter a non-zero adjustment amount.');
      return;
    }

    const note = `Converted from: ${convertModalTx.description || convertModalTx.category} (${convertModalTx.type})`;
    const success = await handleAdjustBalance(
      convertTargetAccountId,
      delta,
      convertModalTx.date,
      note
    );

    if (success) {
      await executeDeleteTransaction(convertModalTx.id);
      setConvertModalTx(null);
      setAccountMessage('Transaction successfully converted to a dedicated Balance Adjustment! Income/expense totals have been restored.');
    }
  };

  // Account Management
  const handleAddAccount = async (accName: string, accountType: AccountType) => {
    setAccountError(null);
    setAccountMessage(null);
    if (!userId) {
      addGuestAccount({ name: accName, type: accountType });
      return true;
    }
    const { data: inserted, error } = await supabase
      .from('accounts')
      .insert({ user_id: userId, name: accName, type: accountType })
      .select('id, name, type')
      .single();
    if (error || !inserted) {
      setAccountError('Could not add that account. Please try again.');
      return false;
    }
    setDbAccounts((previous) => [...previous, inserted as Account]);
    return true;
  };

  const handleRenameAccount = async (id: string, newName: string) => {
    setAccountError(null);
    setAccountMessage(null);
    if (!userId) {
      renameGuestAccount(id, newName);
      return true;
    }
    const { error } = await supabase.from('accounts').update({ name: newName }).eq('id', id);
    if (error) {
      setAccountError('Could not rename that account. Please try again.');
      return false;
    }
    setDbAccounts((previous) => previous.map((account) => (account.id === id ? { ...account, name: newName } : account)));
    return true;
  };

  const handleDeleteAccount = async (id: string) => {
    setAccountError(null);
    setAccountMessage(null);
    const hasHistory =
      activeTransactions.some((tx) => tx.accountId === id) ||
      activeTransfers.some((tr) => tr.fromAccountId === id || tr.toAccountId === id) ||
      activeAdjustments.some((adj) => adj.accountId === id);

    if (hasHistory) {
      setAccountError('This account cannot be deleted because it has linked transactions, transfers, or balance adjustments.');
      return false;
    }
    if (!userId) {
      deleteGuestAccount(id);
      if (accountId === id) setAccountId('');
      return true;
    }
    const { error } = await supabase.from('accounts').delete().eq('id', id);
    if (error) {
      setAccountError('Could not delete that account. It may have linked history.');
      return false;
    }
    setDbAccounts((previous) => previous.filter((account) => account.id !== id));
    if (accountId === id) setAccountId('');
    return true;
  };

  const handleTransfer = async (
    fromId: string,
    toId: string,
    transferAmt: number,
    transferDt: string,
    transferNt: string
  ) => {
    setAccountError(null);
    setAccountMessage(null);
    if (fromId === toId || transferAmt <= 0) {
      setAccountError('Choose two different accounts and a positive transfer amount.');
      return false;
    }
    if (!userId) {
      addGuestTransfer({
        fromAccountId: fromId,
        toAccountId: toId,
        amount: transferAmt,
        date: transferDt,
        note: transferNt,
        verified: false,
      });
      setAccountMessage('Transfer recorded. It affects account balances only.');
      return true;
    }
    const saved = await insertOrQueue<TransferRow>(
      'transfers',
      {
        id: newRowId(),
        user_id: userId,
        from_account_id: fromId,
        to_account_id: toId,
        amount: transferAmt,
        date: transferDt,
        note: transferNt,
        verified: false,
      },
      'id, from_account_id, to_account_id, amount, date, note, verified',
    );

    if (saved.status === 'failed') {
      setAccountError('Could not record the transfer. Please try again.');
      return false;
    }
    if (saved.status === 'saved') setDbTransfers((previous) => [rowToTransfer(saved.data), ...previous]);
    setAccountMessage(
      saved.status === 'queued'
        ? "Transfer saved on this device. It will be added when you're back online."
        : 'Transfer recorded. It affects account balances only.',
    );
    return true;
  };

  const handleClearAll = async () => {
    setAccountError(null);
    setLoadError(null);

    const verifiedCount = activeTransactions.filter((tx) => tx.verified).length;
    const unverifiedCount = activeTransactions.length - verifiedCount;

    if (unverifiedCount === 0) {
      if (verifiedCount > 0) {
        setAccountMessage(
          `No unverified records to clear. All ${verifiedCount} transaction${
            verifiedCount === 1 ? '' : 's'
          } are verified and protected.`
        );
      } else {
        setAccountMessage('No records to clear.');
      }
      return;
    }

    if (userId) {
      const { error } = await supabase
        .from('transactions')
        .delete()
        .eq('user_id', userId)
        .eq('verified', false);

      if (error) {
        setLoadError('Could not clear your records. Please try again.');
        return;
      }
      setDbTransactions((prev) => prev.filter((item) => item.verified));
    } else {
      clearGuestTransactions();
    }

    if (verifiedCount > 0) {
      setAccountMessage(
        `Cleared ${unverifiedCount} unverified record${
          unverifiedCount === 1 ? '' : 's'
        }. ${verifiedCount} verified record${
          verifiedCount === 1 ? ' was' : 's were'
        } protected and kept intact.`
      );
    } else {
      setAccountMessage(
        `Cleared ${unverifiedCount} record${unverifiedCount === 1 ? '' : 's'}.`
      );
    }
  };

  // Pure cash flow aggregates (only from actual transactions, NEVER from adjustments or transfers)
  const totalIncome = calculateTotalByType(activeTransactions, 'income');
  const totalExpenses = calculateTotalByType(activeTransactions, 'expense');
  const netSurplus = calculateNetSavings(totalIncome, totalExpenses);
  const savingsRate = calculateSavingsRate(totalIncome, totalExpenses);

  const formatCurrency = formatNepaliNumber;

  // Filtered transactions
  const filteredTransactions = activeTransactions.filter((item) => {
    if (filterType === 'fixups') {
      if (!isPotentialFixup(item)) return false;
    } else if (filterType !== 'all' && item.type !== filterType) {
      return false;
    }

    if (filterAccount !== 'all') {
      if (filterAccount === 'unassigned') {
        if (item.accountId) return false;
      } else if (item.accountId !== filterAccount) {
        return false;
      }
    }

    const matchesSearch =
      item.description.toLowerCase().includes(searchQuery.toLowerCase()) ||
      item.category.toLowerCase().includes(searchQuery.toLowerCase());
    return matchesSearch;
  });

  const totalItems = filteredTransactions.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / ITEMS_PER_PAGE));
  const effectivePage = Math.min(currentPage, totalPages);
  const startIndex = (effectivePage - 1) * ITEMS_PER_PAGE;
  const endIndex = Math.min(startIndex + ITEMS_PER_PAGE, totalItems);
  const paginatedTransactions = filteredTransactions.slice(startIndex, endIndex);

  return (
    <PageShell>
      {/* Masthead */}
      <PageHeader
        title="Income & expenses"
        description={
          <>
            Write an entry, reconcile account balances against a statement, and record Dollar
            Card spending at the NRB rate.
          </>
        }
        actions={
          <>
            <Stamp
              label={activeTransactions.length}
              value={activeTransactions.length === 1 ? 'entry' : 'entries'}
            />
            <Button size="sm" type="button" onClick={() => setImportOpen(true)} disabled={!authChecked}>
              Import statement
            </Button>
            <ButtonLink size="sm" href="/">
              Overview
            </ButtonLink>
          </>
        }
      />

      {loadError && <Notice tone="loss">{loadError}</Notice>}
      {deviceCopyAt && (
        <Notice tone="warn">
          You&apos;re offline. Showing your book as saved on this device on{' '}
          {new Date(deviceCopyAt).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })}. New entries are kept on this
          device and added when you&apos;re back online; editing and deleting saved entries need internet.
        </Notice>
      )}
      {outbox.some((item) => !item.error) && (
        <Notice>
          {outbox.filter((item) => !item.error).length}{' '}
          {outbox.filter((item) => !item.error).length === 1 ? 'entry is' : 'entries are'} saved on this device, waiting for internet.
          They are added automatically when you&apos;re back online with this page open.
        </Notice>
      )}
      {outbox.some((item) => item.error) && (
        <Notice tone="loss">
          Some entries saved on this device could not be added to your account:
          <ul className="mt-1 list-disc pl-5">
            {outbox
              .filter((item) => item.error)
              .map((item) => (
                <li key={item.id}>
                  {String(item.row.date ?? '')} · {String(item.row.description ?? item.row.note ?? item.table)} · Rs{' '}
                  {String(item.row.amount ?? '')}: {item.error}{' '}
                  <Button variant="link" size="sm" type="button" onClick={() => userId && removeFromOutbox(userId, [item.id])}>
                    Discard
                  </Button>
                </li>
              ))}
          </ul>
        </Notice>
      )}
      {syncMessage && !loadError && (
        <Notice tone="gain" role="status">
          {syncMessage}{' '}
          <Button variant="link" size="sm" type="button" onClick={() => setSyncMessage(null)}>
            Dismiss
          </Button>
        </Notice>
      )}
      {accountError && <Notice tone="loss">{accountError}</Notice>}
      {accountMessage && (
        <Notice tone="gain">
          <span>{accountMessage}</span>
          <Button
            variant="link"
            size="sm"
            type="button"
            onClick={() => setAccountMessage(null)}
          >
            Dismiss
          </Button>
        </Notice>
      )}
      {loadingTransactions && <p className="fig fig-sm fig-mute">Reading the book&hellip;</p>}

      {/* Guest Mode Notice */}
      {!userId && authChecked && (
        <Notice tone="warn">
          <span>
            This is a <strong>sample book</strong>. Add, edit, verify or delete anything; entries,
            transfers and reconciliations stay in this tab and reset when you reload.
          </span>
          <ButtonLink variant="warn" size="sm" href="/login">
            Sign in to keep your own
          </ButtonLink>
        </Notice>
      )}

      {/* Monthly cash flow */}
      <Card as="section">
        <CardHeader>
          <CardTitle>
            Cash flow this month
          </CardTitle>
          <CardSubtitle as="span">{activeTransactions.length} recorded entries</CardSubtitle>
        </CardHeader>
        <CardBody>
          <div className="ledger">
            <LedgerRow
              label="Income"
              amount={totalIncome}
              unit="Rs"
              tone="gain"
              tag={`${activeTransactions.filter((t) => t.type === 'income').length} sources`}
              note="Salary, side work, freelance and returns."
            />
            <LedgerRow
              label="Expenses"
              amount={totalExpenses}
              unit="Rs"
              tone="loss"
              tag={`${activeTransactions.filter((t) => t.type === 'expense').length} logged`}
              note="Rent, living costs, bills and Dollar Card FX."
            />
            <LedgerRow
              label="Net investable surplus"
              amount={netSurplus}
              unit="Rs"
              tone={netSurplus >= 0 ? 'gain' : 'loss'}
              total
              large
              note={`${savingsRate}% savings rate. Unallocated capital, ready for NEPSE.`}
            />
          </div>
        </CardBody>
      </Card>

      {/* Data Cleanup Guidance Banner (Only shown when potential fix-ups are detected) */}
      {potentialFixupsCount > 0 && (
        <Notice tone="warn">
          <span>
            <strong>{potentialFixupsCount} past entries look like balance fix-ups</strong> —
            manual corrections such as negative cash transactions that distort your monthly
            income/expense totals. Use the &quot;Fix-ups&quot; tab below to convert them into
            dedicated balance adjustments.
          </span>
          <Button variant="warn" size="sm" type="button" onClick={() => setFilterType('fixups')}>
            Review fix-ups ({potentialFixupsCount})
          </Button>
        </Notice>
      )}

      {/* Accounts & Balance Adjustments Manager */}
      <AccountsManager
        accounts={activeAccounts}
        balances={accountBalances}
        transfers={activeTransfers}
        adjustments={activeAdjustments}
        onAdd={handleAddAccount}
        onRename={handleRenameAccount}
        onDelete={handleDeleteAccount}
        onTransfer={handleTransfer}
        onAdjustBalance={handleAdjustBalance}
        onToggleVerifyTransfer={handleToggleVerifyTransfer}
        onToggleVerifyAdjustment={handleToggleVerifyAdjustment}
        onDeleteTransfer={handleDeleteTransfer}
        onDeleteAdjustment={handleDeleteAdjustment}
      />

      {/* Transaction Input Form & Logged List */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        {/* Form */}
        <Card className="lg:col-span-5">
          <CardHeader>
            <div>
              <CardTitle>Write an entry</CardTitle>
              <CardSubtitle>
                {!userId && 'Guest mode. '}
                Link it to an account for a live balance.
              </CardSubtitle>
            </div>
          </CardHeader>
          <CardBody>
            {formError && <Notice tone="loss" className="mb-4">{formError}</Notice>}

            <form onSubmit={handleAddTransaction} className="space-y-4">
              {/* Type Switcher */}
              <div className="seg" role="group" aria-label="Transaction type">
                <button
                  type="button"
                  aria-pressed={type === 'income'}
                  onClick={() => handleTypeChange('income')}
                  className="flex-1"
                >
                  + Income
                </button>
                <button
                  type="button"
                  aria-pressed={type === 'expense'}
                  onClick={() => handleTypeChange('expense')}
                  className="flex-1"
                >
                  &minus; Expense
                </button>
              </div>

              {/* Account selection — first, so choosing a Dollar Card account
                  immediately switches the Amount field below to ask for USD,
                  instead of silently reinterpreting a number already typed. */}
              <div>
                <Label htmlFor="account">
                  Account <span className="text-ink-faint">(optional)</span>
                </Label>
                <Select
                  id="account"
                  value={accountId}
                  onChange={(e) => setAccountId(e.target.value)}
                >
                  <option value="">No account selected</option>
                  {activeAccounts.map((account) => (
                    <option key={account.id} value={account.id}>
                      {account.name} (Rs {formatCurrency(accountBalances[account.id] ?? 0)})
                    </option>
                  ))}
                </Select>
              </div>

              {/* Amount Field */}
              <div>
                <Label htmlFor="amount">
                  {isDollarCardTx ? 'Amount (USD)' : 'Amount (NPR)'}
                </Label>
                <AffixField prefix={isDollarCardTx ? 'USD' : 'Rs'}>
                  <Input
                    numeric
                    id="amount"
                    type="number"
                    step="any"
                    min="0"
                    placeholder={isDollarCardTx ? 'e.g. 12.99' : 'e.g. 5000'}
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    required
                  />
                </AffixField>
              </div>

              {isDollarCardTx && (
                <Notice tone={fxRate?.stale ? 'warn' : 'neutral'}>
                  {fxLoading ? (
                    <span>Loading the official NRB USD rate&hellip;</span>
                  ) : fxRate?.success && fxRate.buy ? (
                    <span>
                      <strong>{fxRate.stale ? 'Possibly stale NRB fallback: ' : 'Current NRB buying rate: '}</strong>
                      1 USD &asymp; Rs {formatCurrency(fxRate.buy)}
                      {fxRate.asOf ? `, rate date ${fxRate.asOf}` : ''}.{' '}
                      {fxRate.stale ? 'This is the last successfully fetched rate.' : `Used for this Dollar Card ${type === 'income' ? 'deposit' : 'expense'}.`}
                    </span>
                  ) : (
                    <div className="w-full space-y-2">
                      <p>
                        <strong>NRB rate unavailable: </strong>
                        {fxRate?.error ?? 'No rate could be loaded.'} Enter the manual rate below.
                      </p>
                      <div>
                        <Label>Manual NPR per USD</Label>
                        <Input
                          numeric
                          type="number"
                          min="0.000001"
                          step="0.000001"
                          value={manualUsdRate}
                          onChange={(event) => setManualUsdRate(event.target.value)}
                          placeholder="e.g. 154.56"
                        />
                      </div>
                    </div>
                  )}
                  {amount && !fxLoading && ((fxRate?.success && fxRate.buy) || Number(manualUsdRate) > 0) && (
                    <p className="w-full mt-1 fig fig-sm">
                      Converted total: Rs {formatCurrency(Number(amount) * (fxRate?.success && fxRate.buy ? fxRate.buy : Number(manualUsdRate)))}
                    </p>
                  )}
                </Notice>
              )}

              {/* Category Field */}
              <div>
                <Label htmlFor="category">
                  Category
                </Label>
                <Select
                  id="category"
                  value={category}
                  onChange={(e) => setCategory(e.target.value)}
                >
                  {(type === 'income' ? INCOME_CATEGORIES : EXPENSE_CATEGORIES).map((cat) => (
                    <option key={cat} value={cat}>
                      {cat}
                    </option>
                  ))}
                </Select>
              </div>

              {/* Description */}
              <div>
                <Label htmlFor="description">
                  Description
                </Label>
                <Input
                  id="description"
                  type="text"
                  placeholder={type === 'income' ? 'e.g. Monthly salary from company' : 'e.g. Groceries at Bhatbhateni'}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  required
                />
              </div>

              {/* Date */}
              <div>
                <Label htmlFor="date">
                  Date
                </Label>
                <Input
                  id="date"
                  type="date"
                  value={date}
                  onChange={(e) => setDate(e.target.value)}
                />
              </div>

              <Button variant="primary" block type="submit" disabled={submitting}>
                {submitting ? 'Saving…' : `Add ${type === 'income' ? 'income' : 'expense'} entry`}
              </Button>
            </form>
          </CardBody>
        </Card>

        {/* Logged Transactions Table */}
        <Card className="lg:col-span-7">
          {/* Table Header Controls */}
          <CardHeader className="flex-col items-stretch gap-3 sm:flex-col sm:items-stretch">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <CardTitle>Logged transactions</CardTitle>
                <CardSubtitle>
                  {totalItems === 0
                    ? '0 records'
                    : `Showing ${startIndex + 1}–${endIndex} of ${totalItems} records${
                        totalItems !== activeTransactions.length ? ` (filtered from ${activeTransactions.length})` : ''
                      }`}
                </CardSubtitle>
                {userId && (
                  <CardSubtitle>
                    Kept for this month and last. Older entries are cleared on the 1st, with
                    balances carried forward.{' '}
                    <ButtonLink variant="link" size="xs" href="/privacy#retention">
                      Details
                    </ButtonLink>
                  </CardSubtitle>
                )}
              </div>

              {/* Filter Tabs */}
              <div className="seg self-start sm:self-auto">
                <button type="button" aria-pressed={filterType === 'all'} onClick={() => setFilterType('all')}>
                  All ({activeTransactions.length})
                </button>
                <button type="button" aria-pressed={filterType === 'income'} onClick={() => setFilterType('income')}>
                  Income ({activeTransactions.filter((t) => t.type === 'income').length})
                </button>
                <button type="button" aria-pressed={filterType === 'expense'} onClick={() => setFilterType('expense')}>
                  Expenses ({activeTransactions.filter((t) => t.type === 'expense').length})
                </button>
                {potentialFixupsCount > 0 && (
                  <button type="button" aria-pressed={filterType === 'fixups'} onClick={() => setFilterType('fixups')}>
                    Fix-ups ({potentialFixupsCount})
                  </button>
                )}
              </div>
            </div>

            {/* Filters Row: Account Selector + Search */}
            <div className="grid grid-cols-1 sm:grid-cols-[180px_1fr] gap-2">
              <Select
                value={filterAccount}
                onChange={(e) => setFilterAccount(e.target.value)}
              >
                <option value="all">All accounts</option>
                <option value="unassigned">Unassigned (no account)</option>
                {activeAccounts.map((acc) => (
                  <option key={acc.id} value={acc.id}>
                    {acc.name}
                  </option>
                ))}
              </Select>
              <Input
                type="text"
                placeholder="Search by description or category&hellip;"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
            </div>
          </CardHeader>

          {/* Table */}
          {filteredTransactions.length === 0 ? (
            <EmptyState className="m-3.5">
              <EmptyMark>&mdash;</EmptyMark>
              <EmptyTitle as="h3">No transactions found</EmptyTitle>
              <EmptyBody>
                {activeTransactions.length === 0
                  ? 'Use the form to write your first income or expense entry.'
                  : 'No records match this filter.'}
              </EmptyBody>
            </EmptyState>
          ) : (
            <div className="scroll-x">
              <table className="floor min-w-[620px]">
                <thead>
                  <tr>
                    <th scope="col">Date</th>
                    <th scope="col">Description</th>
                    <th scope="col">Account / category</th>
                    <th scope="col" className="text-right">Amount</th>
                    <th scope="col" className="text-center">Status</th>
                    <th scope="col" className="text-center">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {paginatedTransactions.map((item) => {
                    const isIncome = item.type === 'income';
                    const account = activeAccounts.find((a) => a.id === item.accountId);
                    const isVerified = Boolean(item.verified);
                    const isFixup = isPotentialFixup(item);

                    return (
                      <tr key={item.id} className={isFixup && filterType === 'fixups' ? 'bg-sayapatri-wash/40' : undefined}>
                        {/* Date */}
                        <td className="fig fig-sm whitespace-nowrap">{item.date}</td>

                        {/* Description */}
                        <td>
                          <div className="max-w-[160px] truncate text-xs font-medium text-ink sm:max-w-none sm:text-body">
                            {item.description}
                          </div>
                          {isFixup && <Tag tone="warn" className="mt-1">Possible fix-up</Tag>}
                        </td>

                        {/* Account & Category */}
                        <td className="whitespace-nowrap">
                          <Tag tone={isIncome ? 'gain' : 'neutral'}>{item.category}</Tag>
                          {account ? (
                            <div className="mt-1 fig fig-sm fig-mute">{account.name}</div>
                          ) : (
                            <div className="mt-1 text-meta italic text-ink-faint">No account</div>
                          )}
                        </td>

                        {/* Amount */}
                        <td className="num">
                          {item.originalCurrency === 'USD' && item.originalAmount && item.exchangeRate ? (
                            <>
                              <span className={`fig fig-md ${isIncome ? 'fig-gain' : 'fig-loss'}`}>
                                {isIncome ? '+' : '−'} <span className="unit">USD</span>
                                {formatCurrency(item.originalAmount)}
                              </span>
                              <span className="block fig fig-sm fig-mute">
                                &asymp; Rs {formatCurrency(item.amount)} @ {formatCurrency(item.exchangeRate)}
                                {item.exchangeRateStatus === 'stale'
                                  ? ' (stale)'
                                  : item.exchangeRateStatus === 'manual'
                                  ? ' (manual)'
                                  : ''}
                              </span>
                            </>
                          ) : (
                            <span className={`fig fig-md ${isIncome ? 'fig-gain' : 'fig-loss'}`}>
                              {isIncome ? '+' : '−'} <span className="unit">Rs</span>
                              {formatCurrency(item.amount)}
                            </span>
                          )}
                        </td>

                        {/* Verification Status */}
                        <td className="text-center whitespace-nowrap">
                          {pending.ids.has(item.id) ? (
                            <Tag tone="warn" title="Saved on this device; added to your account when you're back online">
                              Waiting to sync
                            </Tag>
                          ) : isVerified ? (
                            <Tag tone="gain" title="Verified against statement, locked against accidental changes">
                              Verified
                            </Tag>
                          ) : (
                            <Button variant="link" size="sm" type="button" onClick={() => handleToggleVerifyTransaction(item)}>
                              Mark verified
                            </Button>
                          )}
                        </td>

                        {/* Actions */}
                        <td className="text-center whitespace-nowrap">
                          <div className="flex items-center justify-center gap-2.5">
                            {pending.ids.has(item.id) ? (
                              // Not in Supabase yet: it can only be taken off this device.
                              <Button variant="link" tone="danger" size="sm" type="button" onClick={() => executeDeleteTransaction(item.id)}>
                                Remove
                              </Button>
                            ) : (
                            <>
                            <Button variant="link" size="sm" type="button" onClick={() => openEditModal(item)}>
                              {isVerified ? 'View' : 'Edit'}
                            </Button>

                            {isVerified && (
                              <Button
                                variant="link"
                                tone="warn"
                                size="sm"
                                type="button"
                                onClick={() => setUnlockModalTx(item)}
                              >
                                Unlock
                              </Button>
                            )}

                            {isFixup && (
                              <Button
                                variant="link"
                                tone="warn"
                                size="sm"
                                type="button"
                                onClick={() => openConvertModal(item)}
                              >
                                Convert
                              </Button>
                            )}

                            {!isVerified && (
                              <Button
                                variant="link"
                                tone="danger"
                                size="sm"
                                type="button"
                                onClick={() => executeDeleteTransaction(item.id)}
                              >
                                Delete
                              </Button>
                            )}
                            </>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {/* Pagination */}
          {totalPages > 1 && (
            <CardFooter className="flex flex-col items-center justify-between gap-3 sm:flex-row">
              <div className="fig fig-sm fig-mute">
                Page {effectivePage} of {totalPages}
              </div>

              <div className="flex flex-wrap items-center justify-center gap-1.5">
                <Button
                  size="sm"
                  type="button"
                  onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                  disabled={effectivePage <= 1}
                >
                  Prev
                </Button>

                <div className="flex items-center gap-1">
                  {Array.from({ length: totalPages }, (_, i) => i + 1).map((pageNum) => (
                    <Button
                      key={pageNum}
                      variant={pageNum === effectivePage ? 'primary' : 'secondary'}
                      size="sm"
                      type="button"
                      onClick={() => setCurrentPage(pageNum)}
                      aria-current={pageNum === effectivePage ? 'page' : undefined}
                    >
                      {pageNum}
                    </Button>
                  ))}
                </div>

                <Button
                  size="sm"
                  type="button"
                  onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                  disabled={effectivePage >= totalPages}
                >
                  Next
                </Button>
              </div>
            </CardFooter>
          )}

          {/* Table Footer */}
          {filteredTransactions.length > 0 && (
            <CardFooter className="flex flex-wrap items-center justify-between gap-3">
              <span>
                Net for selected list:{' '}
                <span
                  className={`fig fig-sm ${
                    calculateNetSavings(
                      calculateTotalByType(filteredTransactions, 'income'),
                      calculateTotalByType(filteredTransactions, 'expense')
                    ) >= 0
                      ? 'fig-gain'
                      : 'fig-loss'
                  }`}
                >
                  Rs{' '}
                  {formatCurrency(
                    calculateNetSavings(
                      calculateTotalByType(filteredTransactions, 'income'),
                      calculateTotalByType(filteredTransactions, 'expense')
                    )
                  )}
                </span>
              </span>
              <Button variant="link" size="sm" onClick={handleClearAll}>
                Clear all records
              </Button>
            </CardFooter>
          )}
        </Card>
      </div>


      {importOpen && (
        <StatementImport
          accounts={activeAccounts}
          transactions={activeTransactions}
          transfers={activeTransfers}
          adjustments={activeAdjustments}
          isGuest={isGuest}
          onClose={() => setImportOpen(false)}
          onImport={handleImportStatement}
        />
      )}

      {/* Edit Transaction Modal */}
      {editingTx && (
        <ModalOverlay>
          <Modal>
            <ModalHeader>
              <div className="flex items-center gap-2">
                <h3>{editingTx.verified ? 'Locked transaction' : 'Edit transaction'}</h3>
                {editingTx.verified && <Tag tone="warn">Locked</Tag>}
              </div>
              <Button variant="link" size="sm" type="button" onClick={() => setEditingTx(null)}>
                Close
              </Button>
            </ModalHeader>

            <ModalBody className="space-y-4">
              {editingTx.verified && (
                <Notice tone="warn">
                  <span>
                    <strong>This transaction is verified</strong> against a statement. Its amount,
                    category, account, and date are read-only until unlocked.
                  </span>
                  <Button variant="warn" size="sm" type="button" onClick={() => setUnlockModalTx(editingTx)}>
                    Unlock to edit
                  </Button>
                </Notice>
              )}

              {editError && <Notice tone="loss">{editError}</Notice>}

              <form id="edit-tx-form" onSubmit={saveEditTransaction} className="space-y-4">
                <div>
                  <Label>Amount (NPR)</Label>
                  <Input
                    numeric
                    type="number"
                    step="any"
                    min="0.01"
                    disabled={editingTx.verified}
                    value={editAmount}
                    onChange={(e) => setEditAmount(e.target.value)}
                    required
                  />
                </div>

                <div>
                  <Label>Category</Label>
                  <Select
                    disabled={editingTx.verified}
                    value={editCategory}
                    onChange={(e) => setEditCategory(e.target.value)}
                  >
                    {(editingTx.type === 'income' ? INCOME_CATEGORIES : EXPENSE_CATEGORIES).map((cat) => (
                      <option key={cat} value={cat}>
                        {cat}
                      </option>
                    ))}
                  </Select>
                </div>

                <div>
                  <Label>Description</Label>
                  <Input
                    type="text"
                    disabled={editingTx.verified}
                    value={editDescription}
                    onChange={(e) => setEditDescription(e.target.value)}
                    required
                  />
                </div>

                <div>
                  <Label>Date</Label>
                  <Input
                    type="date"
                    disabled={editingTx.verified}
                    value={editDate}
                    onChange={(e) => setEditDate(e.target.value)}
                  />
                </div>

                <div>
                  <Label>Linked account</Label>
                  <Select
                    disabled={editingTx.verified}
                    value={editAccountId}
                    onChange={(e) => setEditAccountId(e.target.value)}
                  >
                    <option value="">No account selected</option>
                    {activeAccounts.map((account) => (
                      <option key={account.id} value={account.id}>
                        {account.name} (Rs {formatCurrency(accountBalances[account.id] ?? 0)})
                      </option>
                    ))}
                  </Select>
                </div>
              </form>
            </ModalBody>
            <ModalFooter>
              <Button size="sm" type="button" onClick={() => setEditingTx(null)}>
                Close
              </Button>
              {!editingTx.verified && (
                <Button variant="primary" size="sm" type="submit" form="edit-tx-form">
                  Save changes
                </Button>
              )}
            </ModalFooter>
          </Modal>
        </ModalOverlay>
      )}

      {/* Unlock Confirmation Modal */}
      {unlockModalTx && (
        <ModalOverlay>
          <Modal className="max-w-sm">
            <ModalHeader>
              <h3>Unlock verified transaction?</h3>
            </ModalHeader>
            <ModalBody className="space-y-3">
              <p className="text-body leading-relaxed text-ink-soft">
                This transaction is verified against a statement. Unlocking it will allow changes
                that affect your totals.
              </p>
              <Panel className="p-2.5">
                <p className="text-body font-medium text-ink">{unlockModalTx.description}</p>
                <p className="fig fig-sm fig-mute mt-0.5">
                  {unlockModalTx.date} &middot; Rs {formatCurrency(unlockModalTx.amount)}
                </p>
              </Panel>
            </ModalBody>
            <ModalFooter>
              <Button size="sm" type="button" onClick={() => setUnlockModalTx(null)}>
                Keep locked
              </Button>
              <Button variant="warn" size="sm" type="button" onClick={confirmUnlockTransaction}>
                Yes, unlock
              </Button>
            </ModalFooter>
          </Modal>
        </ModalOverlay>
      )}

      {/* Convert to Balance Adjustment Modal (Data Cleanup Flow) */}
      {convertModalTx && (
        <ModalOverlay>
          <Modal>
            <ModalHeader>
              <h3>Convert to balance adjustment</h3>
              <Button variant="link" size="sm" type="button" onClick={() => setConvertModalTx(null)}>
                Close
              </Button>
            </ModalHeader>

            <ModalBody className="space-y-4">
              <p className="text-body leading-relaxed text-ink-soft">
                Converting this transaction will remove it from your income/expenses and recreate
                it as a dedicated balance adjustment on the chosen account. This restores your
                monthly savings rate and cash flow figures.
              </p>

              <form id="convert-tx-form" onSubmit={executeConvertToAdjustment} className="space-y-4">
                <div>
                  <Label>Target account</Label>
                  <Select
                    required
                    value={convertTargetAccountId}
                    onChange={(e) => setConvertTargetAccountId(e.target.value)}
                  >
                    <option value="">Select account to adjust</option>
                    {activeAccounts.map((acc) => (
                      <option key={acc.id} value={acc.id}>
                        {acc.name} (current: Rs {formatCurrency(accountBalances[acc.id] ?? 0)})
                      </option>
                    ))}
                  </Select>
                </div>

                <div>
                  <Label>Signed balance correction (NPR)</Label>
                  <Input
                    numeric
                    type="number"
                    step="any"
                    required
                    value={convertDeltaAmount}
                    onChange={(e) => setConvertDeltaAmount(e.target.value)}
                  />
                  <FieldHint>Positive increases the account balance; negative decreases it.</FieldHint>
                </div>
              </form>
            </ModalBody>
            <ModalFooter>
              <Button size="sm" type="button" onClick={() => setConvertModalTx(null)}>
                Cancel
              </Button>
              <Button variant="warn" size="sm" type="submit" form="convert-tx-form" disabled={!convertTargetAccountId}>
                Confirm conversion
              </Button>
            </ModalFooter>
          </Modal>
        </ModalOverlay>
      )}
    </PageShell>
  );
}
