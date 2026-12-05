'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { LedgerRow } from '@/components/LedgerRow';
import { Account, StockHolding } from '@/types';
import {
  calculateHoldingCost,
  calculatePortfolioAnalytics,
  formatNepaliCurrency,
  formatNepaliNumber,
} from '@/lib/calculations/finance';
import { supabase } from '@/lib/supabase';
import { getSignedInUser } from '@/lib/offline/session';
import { useGuestMode } from '@/context/GuestModeContext';
import { NepseCompanyMeta, NepsePricesApiResponse } from '@/lib/market-data';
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
  Notice,
  PageHeader,
  PageShell,
  Select,
  Tag,
  WeightBar,
} from '@/components/ui';

/**
 * NEPSE stock portfolio page. Authenticated users' holdings are read from and
 * written to the Supabase `holdings` table (RLS-scoped to their own user_id);
 * logged-out visitors use the in-memory guest context instead (see
 * GuestModeContext), same pattern as the expenses page.
 *
 * Live NEPSE market prices are periodically fetched server-side via /api/nepse-prices
 * and overlaid on client views for calculations without mutating the user's database.
 */

// Converts a raw Supabase `holdings` row (snake_case columns, possibly using
// legacy units/buy_price naming) into the app's StockHolding shape.
// See app/page.tsx's rowToHolding for the same mapping used on the dashboard.
const rowToHolding = (row: any): StockHolding => ({
  id: row.id,
  symbol: (row.symbol || '').toUpperCase(),
  companyName: row.company_name ?? row.companyName ?? row.symbol,
  shares: Number(row.shares ?? row.units ?? 0),
  averagePurchasePrice: Number(
    row.average_purchase_price ?? row.averagePurchasePrice ?? row.buy_price ?? row.buyPrice ?? 0
  ),
  currentPrice: Number(row.current_price ?? row.currentPrice ?? 0),
  sector: row.sector ?? undefined,
  totalCost: row.total_cost != null ? Number(row.total_cost) : undefined,
});

const NO_HOLDINGS: StockHolding[] = [];

export default function PortfolioPage() {
  const {
    guestHoldings,
    buyGuestHolding,
    sellGuestHolding,
    updateGuestHoldingPrice,
    deleteGuestHolding,
    clearGuestHoldings,
    guestAccounts,
    addGuestAdjustment,
  } = useGuestMode();

  const [dbHoldings, setDbHoldings] = useState<StockHolding[]>([]);
  const [searchQuery, setSearchQuery] = useState<string>('');

  // Auth + data loading state
  const [userId, setUserId] = useState<string | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [loadingHoldings, setLoadingHoldings] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Live price tracking state
  const [livePrices, setLivePrices] = useState<Record<string, number>>({});
  const [liveMeta, setLiveMeta] = useState<Record<string, NepseCompanyMeta>>({});
  const [liveUpdatedAt, setLiveUpdatedAt] = useState<Date | null>(null);
  const [liveStatus, setLiveStatus] = useState<'idle' | 'loading' | 'live' | 'fallback'>('idle');
  const [isRefreshingPrices, setIsRefreshingPrices] = useState(false);
  const [timeAgoText, setTimeAgoText] = useState<string>('');

  // Buy / Sell mode
  const [mode, setMode] = useState<'buy' | 'sell'>('buy');
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // Buy form state
  const [symbol, setSymbol] = useState<string>('');
  const [companyName, setCompanyName] = useState<string>('');
  const [companyNameTouched, setCompanyNameTouched] = useState(false);
  const [shares, setShares] = useState<string>('');
  const [pricePerShare, setPricePerShare] = useState<string>('');
  const [totalPurchasePrice, setTotalPurchasePrice] = useState<string>('');

  // Sell form state
  const [sellHoldingId, setSellHoldingId] = useState<string>('');
  const [sellShares, setSellShares] = useState<string>('');
  const [sellPricePerShare, setSellPricePerShare] = useState<string>('');
  const [sellProceeds, setSellProceeds] = useState<string>('');
  const [sellConfirmation, setSellConfirmation] = useState<{
    symbol: string;
    sharesSold: number;
    realizedGain: number;
    /** Where the sale money was logged, or why it wasn't. */
    loggedTo?: string;
    logError?: string;
  } | null>(null);
  // The account the sale money went into ('' = not chosen yet, 'none' = not into one of my accounts).
  const [sellAccountId, setSellAccountId] = useState<string>('');
  const [dbAccounts, setDbAccounts] = useState<Account[]>([]);

  // Inline Current Price Editing State
  const [editingPriceId, setEditingPriceId] = useState<string | null>(null);
  const [tempPriceInput, setTempPriceInput] = useState<string>('');

  const loadHoldings = async () => {
    setLoadingHoldings(true);
    setLoadError(null);

    const { data, error } = await supabase
      .from('holdings')
      .select('*');

    if (error) {
      setLoadError('Could not load your stock holdings. Please try refreshing the page.');
      setLoadingHoldings(false);
      return;
    }

    setDbHoldings((data ?? []).map(rowToHolding));
    setLoadingHoldings(false);

    // The user's accounts, so a sale can be logged to the one the money went into.
    const accountsRes = await supabase.from('accounts').select('id, name, type').order('created_at');
    if (!accountsRes.error) setDbAccounts((accountsRes.data ?? []) as Account[]);
  };

  // Check auth session, then load this user's holdings from Supabase.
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
        await loadHoldings();
      }
    };

    init();

    const { data: listener } = supabase.auth.onAuthStateChange(async (_event, session) => {
      const currentUserId = session?.user?.id ?? null;
      setUserId(currentUserId);
      if (currentUserId) {
        await loadHoldings();
      } else {
        setDbHoldings([]);
      }
    });

    return () => {
      isMounted = false;
      listener.subscription.unsubscribe();
    };
  }, []);

  const formatTimeAgo = (date: Date | null): string => {
    if (!date) return '';
    const diffSeconds = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1000));
    if (diffSeconds < 60) return 'just now';
    const diffMinutes = Math.floor(diffSeconds / 60);
    if (diffMinutes < 60) return `${diffMinutes}m ago`;
    const diffHours = Math.floor(diffMinutes / 60);
    return `${diffHours}h ago`;
  };

  // Internal live price polling helper
  const fetchLivePrices = async (isManual = false) => {
    if (isManual) setIsRefreshingPrices(true);
    try {
      const res = await fetch('/api/nepse-prices');
      if (!res.ok) {
        setLiveStatus((prev) => (prev === 'live' ? 'live' : 'fallback'));
        return;
      }
      const data: NepsePricesApiResponse = await res.json();
      if (data && data.prices && Object.keys(data.prices).length > 0) {
        setLivePrices(data.prices);
        if (data.meta) setLiveMeta(data.meta);
        const updateDate = data.updatedAt ? new Date(data.updatedAt) : new Date();
        setLiveUpdatedAt(updateDate);
        setTimeAgoText(formatTimeAgo(updateDate));
        setLiveStatus('live');
      } else {
        setLiveStatus((prev) => (prev === 'live' ? 'live' : 'fallback'));
      }
    } catch {
      setLiveStatus((prev) => (prev === 'live' ? 'live' : 'fallback'));
    } finally {
      if (isManual) setIsRefreshingPrices(false);
    }
  };

  // Poll internal live price API every 3 minutes, update time ago label every 30s
  useEffect(() => {
    fetchLivePrices();

    const pollInterval = setInterval(() => {
      fetchLivePrices();
    }, 3 * 60 * 1000); // 3 minutes

    const timeAgoInterval = setInterval(() => {
      setLiveUpdatedAt((curr) => {
        if (curr) {
          setTimeAgoText(formatTimeAgo(curr));
        }
        return curr;
      });
    }, 30 * 1000);

    return () => {
      clearInterval(pollInterval);
      clearInterval(timeAgoInterval);
    };
  }, []);

  // Active holdings set (Supabase if authenticated, in-memory if guest)
  // Guest (sample) holdings only once the auth check has finished with no user.
  const activeHoldings = userId ? dbHoldings : authChecked ? guestHoldings : NO_HOLDINGS;
  // Sale money lands in rupees, so a USD Dollar Card can't receive it.
  const saleAccounts = (userId ? dbAccounts : authChecked ? guestAccounts : []).filter((a) => a.type !== 'dollar_card');

  // Overlay live prices on top of stored holdings for calculation and display
  const effectiveHoldings = useMemo(() => {
    return activeHoldings.map((holding) => {
      const sym = (holding.symbol || '').toUpperCase().trim();
      const livePrice = livePrices[sym];
      const hasLivePrice = typeof livePrice === 'number' && livePrice > 0;

      return {
        ...holding,
        currentPrice: hasLivePrice ? livePrice : holding.currentPrice,
        isLivePrice: hasLivePrice,
        savedPrice: holding.currentPrice,
      };
    });
  }, [activeHoldings, livePrices]);

  // Run pure calculations with effective holdings
  const portfolioSummary = calculatePortfolioAnalytics(effectiveHoldings);
  const {
    totalInvested,
    totalCurrentValue,
    totalProfitLoss,
    totalProfitLossPercentage,
    holdings: analyzedHoldings,
  } = portfolioSummary;

  const isOverallProfit = totalProfitLoss > 0;
  const isOverallLoss = totalProfitLoss < 0;

  // Add new holding handler
  /**
   * Records a buy. Tops up an existing same-symbol position with a correctly
   * blended weighted-average cost rather than creating a duplicate row.
   */
  const handleBuy = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setSellConfirmation(null);

    const cleanSymbol = symbol.trim().toUpperCase();
    if (!cleanSymbol) {
      setFormError('Please enter a valid stock symbol (e.g. NABIL).');
      return;
    }

    const parsedShares = parseFloat(shares);
    if (!parsedShares || isNaN(parsedShares) || parsedShares <= 0) {
      setFormError('Please enter a valid number of shares greater than 0.');
      return;
    }

    const parsedPricePerShare = parseFloat(pricePerShare);
    if (!parsedPricePerShare || isNaN(parsedPricePerShare) || parsedPricePerShare <= 0) {
      setFormError('Please enter the price per share you actually traded at.');
      return;
    }

    const parsedTotalPrice = parseFloat(totalPurchasePrice);
    if (isNaN(parsedTotalPrice) || parsedTotalPrice < 0) {
      setFormError('Please enter what you paid in total, including all charges (Rs. >= 0).');
      return;
    }

    const meta = liveMeta[cleanSymbol];
    const finalCompanyName = companyName.trim() || meta?.companyName || `${cleanSymbol} Security`;
    const finalSector = meta?.sector || undefined;
    const seedCurrentPrice = livePrices[cleanSymbol] ?? parsedPricePerShare;
    const existing = activeHoldings.find((h) => h.symbol === cleanSymbol);

    if (userId) {
      setSubmitting(true);

      if (existing) {
        const combinedShares = existing.shares + parsedShares;
        // Buy price stays a per-share trade price (blended by quantity); cost is
        // what was actually paid, charges included.
        const combinedAvgPrice =
          (existing.shares * existing.averagePurchasePrice + parsedShares * parsedPricePerShare) / combinedShares;
        const combinedCost = calculateHoldingCost(existing) + parsedTotalPrice;

        const { error } = await supabase
          .from('holdings')
          .update({
            shares: combinedShares,
            average_purchase_price: combinedAvgPrice,
            total_cost: combinedCost,
            current_price: seedCurrentPrice,
            sector: existing.sector ?? finalSector,
          })
          .eq('id', existing.id);

        setSubmitting(false);
        if (error) {
          setFormError('Could not update that position. Please try again.');
          return;
        }

        setDbHoldings((prev) =>
          prev.map((h) =>
            h.id === existing.id
              ? {
                  ...h,
                  shares: combinedShares,
                  averagePurchasePrice: combinedAvgPrice,
                  totalCost: combinedCost,
                  currentPrice: seedCurrentPrice,
                  sector: h.sector ?? finalSector,
                }
              : h
          )
        );
      } else {
        const { data, error } = await supabase
          .from('holdings')
          .insert({
            user_id: userId,
            symbol: cleanSymbol,
            company_name: finalCompanyName,
            shares: parsedShares,
            average_purchase_price: parsedPricePerShare,
            total_cost: parsedTotalPrice,
            current_price: seedCurrentPrice,
            sector: finalSector,
          })
          .select()
          .single();

        setSubmitting(false);
        if (error || !data) {
          setFormError('Could not save the holding. Please try again.');
          return;
        }

        setDbHoldings((prev) => [rowToHolding(data), ...prev]);
      }
    } else {
      buyGuestHolding({
        symbol: cleanSymbol,
        companyName: finalCompanyName,
        shares: parsedShares,
        totalPurchasePrice: parsedTotalPrice,
        pricePerShare: parsedPricePerShare,
        currentPrice: seedCurrentPrice,
        sector: finalSector,
      });
    }

    // Reset form
    setSymbol('');
    setCompanyName('');
    setCompanyNameTouched(false);
    setShares('');
    setPricePerShare('');
    setTotalPurchasePrice('');
    setFormError(null);
  };

  /**
   * Records a sell against an existing holding. The weighted-average cost per
   * share of the remaining position is unchanged by a partial sell — only the
   * quantity shrinks — so this only reduces shares, or removes the row
   * entirely on a full exit, and reports the realized gain/loss inline.
   */
  const handleSell = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setSellConfirmation(null);

    const holding = activeHoldings.find((h) => h.id === sellHoldingId);
    if (!holding) {
      setFormError('Please choose which holding you are selling.');
      return;
    }

    const parsedShares = parseFloat(sellShares);
    if (!parsedShares || isNaN(parsedShares) || parsedShares <= 0) {
      setFormError('Please enter a valid number of shares greater than 0.');
      return;
    }
    if (parsedShares > holding.shares) {
      setFormError(
        `You only hold ${formatNepaliNumber(holding.shares, 0)} shares of ${holding.symbol}.`
      );
      return;
    }

    const parsedSellPricePerShare = parseFloat(sellPricePerShare);
    if (!parsedSellPricePerShare || isNaN(parsedSellPricePerShare) || parsedSellPricePerShare <= 0) {
      setFormError('Please enter the price per share you actually sold at.');
      return;
    }

    const parsedProceeds = parseFloat(sellProceeds);
    if (isNaN(parsedProceeds) || parsedProceeds < 0) {
      setFormError('Please enter what you received in total, after all charges (Rs. >= 0).');
      return;
    }
    const receivingAccount = saleAccounts.find((a) => a.id === sellAccountId) ?? null;
    if (saleAccounts.length > 0 && !sellAccountId) {
      setFormError('Choose which account the sale money went into.');
      return;
    }

    // The shares sold carry their proportional share of the holding's cost.
    const costPerShare = calculateHoldingCost(holding) / holding.shares;
    const realizedGain = parsedProceeds - parsedShares * costPerShare;
    const remainingShares = holding.shares - parsedShares;
    const remainingCost = costPerShare * remainingShares;

    if (userId) {
      setSubmitting(true);

      if (remainingShares <= 0) {
        const { error } = await supabase.from('holdings').delete().eq('id', holding.id);
        setSubmitting(false);
        if (error) {
          setFormError('Could not record that sale. Please try again.');
          return;
        }
        setDbHoldings((prev) => prev.filter((h) => h.id !== holding.id));
      } else {
        const { error } = await supabase
          .from('holdings')
          .update({ shares: remainingShares, total_cost: remainingCost })
          .eq('id', holding.id);
        setSubmitting(false);
        if (error) {
          setFormError('Could not record that sale. Please try again.');
          return;
        }
        setDbHoldings((prev) =>
          prev.map((h) =>
            h.id === holding.id ? { ...h, shares: remainingShares, totalCost: remainingCost } : h
          )
        );
      }
    } else {
      sellGuestHolding(sellHoldingId, parsedShares, parsedProceeds);
    }

    // Log the sale money to the account it went into. It is a balance adjustment,
    // not income: selling shares turns an investment into money you already owned,
    // so it must not inflate income or the savings rate.
    let loggedTo: string | undefined;
    let logError: string | undefined;
    if (receivingAccount && parsedProceeds > 0) {
      const today = new Date(Date.now() + (5 * 60 + 45) * 60_000).toISOString().slice(0, 10);
      const note = `NEPSE sale: ${formatNepaliNumber(parsedShares, 0)} ${holding.symbol} @ Rs ${parsedSellPricePerShare} (realised ${
        realizedGain >= 0 ? 'gain' : 'loss'
      } Rs ${formatNepaliNumber(Math.abs(realizedGain))})`.slice(0, 250);
      if (userId) {
        const { error } = await supabase.from('balance_adjustments').insert({
          user_id: userId,
          account_id: receivingAccount.id,
          amount: Math.round(parsedProceeds * 100) / 100,
          date: today,
          note,
          verified: false,
        });
        if (error) logError = `The sale is recorded, but adding Rs ${formatNepaliNumber(parsedProceeds)} to ${receivingAccount.name} failed. Add it there with Reconcile on the Income & expenses page.`;
        else loggedTo = receivingAccount.name;
      } else {
        addGuestAdjustment({ accountId: receivingAccount.id, amount: Math.round(parsedProceeds * 100) / 100, date: today, note, verified: false });
        loggedTo = receivingAccount.name;
      }
    }

    setSellConfirmation({ symbol: holding.symbol, sharesSold: parsedShares, realizedGain, loggedTo, logError });
    setSellAccountId('');
    setSellHoldingId('');
    setSellShares('');
    setSellPricePerShare('');
    setSellProceeds('');
    setFormError(null);
  };

  // Delete Holding
  const handleDeleteHolding = async (id?: string) => {
    if (!id) return;

    if (userId) {
      const { error } = await supabase.from('holdings').delete().eq('id', id);

      if (error) {
        setLoadError('Could not delete that holding. Please try again.');
        return;
      }

      setDbHoldings((prev) => prev.filter((h) => h.id !== id));
    } else {
      deleteGuestHolding(id);
    }
  };

  // Start inline price edit (editing the stored fallback price)
  const handleStartPriceEdit = (id: string, currentVal: number) => {
    setEditingPriceId(id);
    setTempPriceInput(currentVal.toString());
  };

  // Save inline price edit
  const handleSavePriceEdit = async (id: string) => {
    const parsed = parseFloat(tempPriceInput);
    if (!isNaN(parsed) && parsed >= 0) {
      if (userId) {
        const { error } = await supabase
          .from('holdings')
          .update({ current_price: parsed })
          .eq('id', id);

        if (error) {
          setLoadError('Could not update stock price. Please try again.');
          return;
        }

        setDbHoldings((prev) =>
          prev.map((h) => (h.id === id ? { ...h, currentPrice: parsed } : h))
        );
      } else {
        updateGuestHoldingPrice(id, parsed);
      }
    }
    setEditingPriceId(null);
    setTempPriceInput('');
  };

  // Cancel inline price edit
  const handleCancelPriceEdit = () => {
    setEditingPriceId(null);
    setTempPriceInput('');
  };

  const handleClearAll = async () => {
    if (userId) {
      const { error } = await supabase.from('holdings').delete().eq('user_id', userId);

      if (error) {
        setLoadError('Could not clear your holdings. Please try again.');
        return;
      }

      setDbHoldings([]);
    } else {
      clearGuestHoldings();
    }
  };

  // Charges implied by price-per-share vs. the total actually debited/received —
  // shown so a typo or an unexpected brokerage fee is visible before submitting,
  // not silently blended into the average price.
  const buyCharges = (() => {
    const s = parseFloat(shares);
    const p = parseFloat(pricePerShare);
    const t = parseFloat(totalPurchasePrice);
    if (isNaN(s) || isNaN(p) || isNaN(t) || s <= 0) return null;
    return t - s * p;
  })();

  const sellCharges = (() => {
    const s = parseFloat(sellShares);
    const p = parseFloat(sellPricePerShare);
    const t = parseFloat(sellProceeds);
    if (isNaN(s) || isNaN(p) || isNaN(t) || s <= 0) return null;
    return s * p - t;
  })();

  // Filtered Holdings
  const filteredHoldings = analyzedHoldings.filter((item) => {
    const q = searchQuery.toLowerCase().trim();
    if (!q) return true;
    return (
      item.symbol.toLowerCase().includes(q) ||
      item.companyName.toLowerCase().includes(q)
    );
  });

  return (
    <PageShell>
      {/* Masthead */}
      <PageHeader
        title="Floor sheet"
        description={
          <>
            Every scrip you hold, what it cost, what it is worth now, and how much of the
            portfolio it accounts for.
          </>
        }
        actions={
          <>
            {liveStatus === 'live' ? (
              <Tag tone="gain">
                <span
                  className="pulse-live inline-block h-1.5 w-1.5 shrink-0 bg-current"
                  aria-hidden="true"
                />
                Live, {timeAgoText || 'just now'}
              </Tag>
            ) : (
              <Tag>Saved prices</Tag>
            )}
            <Button
              size="sm"
              type="button"
              onClick={() => fetchLivePrices(true)}
              disabled={isRefreshingPrices}
            >
              {isRefreshingPrices ? 'Refreshing…' : 'Refresh prices'}
            </Button>
          </>
        }
      />

      {loadError && <Notice tone="loss">{loadError}</Notice>}
      {loadingHoldings && <p className="fig fig-sm fig-mute">Reading the book&hellip;</p>}

      {!userId && authChecked && (
        <Notice tone="warn">
          <span>
            These are <strong>sample holdings</strong>. Buy, sell or reprice anything; it stays in
            this tab and resets when you reload.
          </span>
          <ButtonLink variant="warn" size="sm" href="/login">
            Sign in to keep your own
          </ButtonLink>
        </Notice>
      )}

      {/* Position totals */}
      <Card as="section">
        <CardHeader>
          <CardTitle>
            Position
          </CardTitle>
          <CardSubtitle as="span">
            {activeHoldings.length} {activeHoldings.length === 1 ? 'scrip' : 'scrips'} held,
            valued in NPR
          </CardSubtitle>
        </CardHeader>
        <div className="grid grid-cols-1 lg:grid-cols-2">
          <CardBody className="border-b border-rule lg:border-b-0 lg:border-r">
            <div className="ledger">
              <LedgerRow label="Cost basis" amount={totalInvested} unit="Rs" tone="mute" />
              <LedgerRow label="Market value" amount={totalCurrentValue} unit="Rs" large />
            </div>
          </CardBody>
          <CardBody>
            <div className="ledger">
              <LedgerRow
                label={isOverallLoss ? 'Unrealised loss' : 'Unrealised gain'}
                amount={totalProfitLoss}
                unit="Rs"
                signed
                tone={isOverallLoss ? 'loss' : isOverallProfit ? 'gain' : 'mute'}
                large
              />
              <LedgerRow
                label="Return on cost"
                value={
                  totalInvested > 0
                    ? `${totalProfitLossPercentage >= 0 ? '+' : '−'}${Math.abs(
                        totalProfitLossPercentage
                      ).toFixed(2)}%`
                    : '0.00%'
                }
                tone={isOverallLoss ? 'loss' : isOverallProfit ? 'gain' : 'mute'}
              />
            </div>
          </CardBody>
        </div>
      </Card>

      <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-12">
        {/* Buy / Sell */}
        <Card className="lg:col-span-4">
          <CardHeader>
            <CardTitle>{mode === 'buy' ? 'Buy' : 'Sell'}</CardTitle>
            {!userId && <Tag tone="warn">Scratch</Tag>}
          </CardHeader>
          <CardBody className="space-y-3">
            <div className="seg" role="group" aria-label="Buy or sell">
              <button
                type="button"
                aria-pressed={mode === 'buy'}
                onClick={() => {
                  setMode('buy');
                  setFormError(null);
                }}
                className="flex-1"
              >
                Buy
              </button>
              <button
                type="button"
                aria-pressed={mode === 'sell'}
                onClick={() => {
                  setMode('sell');
                  setFormError(null);
                }}
                className="flex-1"
                disabled={activeHoldings.length === 0}
              >
                Sell
              </button>
            </div>

            {formError && <Notice tone="loss">{formError}</Notice>}
            {sellConfirmation && (
              <Notice tone={sellConfirmation.realizedGain >= 0 ? 'gain' : 'loss'}>
                Sold {formatNepaliNumber(sellConfirmation.sharesSold, 0)} {sellConfirmation.symbol} —
                realized {sellConfirmation.realizedGain >= 0 ? 'gain' : 'loss'} of{' '}
                {formatNepaliCurrency(Math.abs(sellConfirmation.realizedGain))}.
                {sellConfirmation.loggedTo && ` The sale money was added to ${sellConfirmation.loggedTo}.`}
              </Notice>
            )}
            {sellConfirmation?.logError && <Notice tone="warn">{sellConfirmation.logError}</Notice>}

            {mode === 'buy' ? (
              <form onSubmit={handleBuy} className="space-y-3">
                <div>
                  <Label htmlFor="symbol">
                    Scrip
                  </Label>
                  <Input
                    id="symbol"
                    type="text"
                    placeholder="NABIL"
                    list="live-symbols"
                    value={symbol}
                    onChange={(e) => {
                      const next = e.target.value.toUpperCase();
                      setSymbol(next);
                      const meta = liveMeta[next];
                      if (meta && !companyNameTouched) setCompanyName(meta.companyName);
                      const livePrice = livePrices[next];
                      if (livePrice && !pricePerShare) setPricePerShare(String(livePrice));
                    }}
                    required
                    className="font-mono uppercase tracking-wider"
                  />
                  <datalist id="live-symbols">
                    {Object.keys(liveMeta).map((sym) => (
                      <option key={sym} value={sym} />
                    ))}
                  </datalist>
                  <FieldHint>
                    {activeHoldings.some((h) => h.symbol === symbol.trim().toUpperCase())
                      ? `You already hold this — buying will add to that position at a blended average cost.`
                      : 'The NEPSE ticker, e.g. NABIL, GBIME, HDL.'}
                  </FieldHint>
                </div>

                <div>
                  <Label htmlFor="companyName">
                    Company name
                  </Label>
                  <Input
                    id="companyName"
                    type="text"
                    placeholder="Nabil Bank Limited"
                    value={companyName}
                    onChange={(e) => {
                      setCompanyName(e.target.value);
                      setCompanyNameTouched(true);
                    }}
                  />
                  <FieldHint>Filled in automatically for scrips traded today.</FieldHint>
                </div>

                <div>
                  <Label htmlFor="shares">
                    Shares
                  </Label>
                  <Input
                    numeric
                    id="shares"
                    type="number"
                    step="any"
                    min="0.001"
                    placeholder="100"
                    value={shares}
                    onChange={(e) => setShares(e.target.value)}
                    required
                  />
                </div>

                <div>
                  <Label htmlFor="pricePerShare">
                    Price per share
                  </Label>
                  <AffixField prefix="Rs">
                    <Input
                      numeric
                      id="pricePerShare"
                      type="number"
                      step="any"
                      min="0"
                      placeholder="565"
                      value={pricePerShare}
                      onChange={(e) => setPricePerShare(e.target.value)}
                      required
                    />
                  </AffixField>
                  <FieldHint>The traded price per share, before any charges.</FieldHint>
                </div>

                <div>
                  <Label htmlFor="totalPrice">
                    Total purchase price
                  </Label>
                  <AffixField prefix="Rs">
                    <Input
                      numeric
                      id="totalPrice"
                      type="number"
                      step="any"
                      min="0"
                      placeholder="50350"
                      value={totalPurchasePrice}
                      onChange={(e) => setTotalPurchasePrice(e.target.value)}
                      required
                    />
                  </AffixField>
                  <FieldHint>
                    Everything actually debited — shares &times; price per share, plus broker
                    commission, DP and SEBON fees. This is recorded as the holding&rsquo;s cost.
                  </FieldHint>
                </div>

                {buyCharges !== null && (
                  <Notice tone={buyCharges < 0 ? 'warn' : 'neutral'}>
                    {buyCharges < 0
                      ? `Total is Rs ${formatNepaliNumber(
                          Math.abs(buyCharges)
                        )} less than shares × price per share — double-check the figures.`
                      : `Implied charges: Rs ${formatNepaliNumber(buyCharges)}.`}
                  </Notice>
                )}

                <Button variant="primary" block type="submit" disabled={submitting}>
                  {submitting ? 'Saving…' : 'Buy shares'}
                </Button>
              </form>
            ) : (
              <form onSubmit={handleSell} className="space-y-3">
                <div>
                  <Label htmlFor="sellSymbol">
                    Holding
                  </Label>
                  <Select
                    id="sellSymbol"
                    value={sellHoldingId}
                    onChange={(e) => {
                      const id = e.target.value;
                      setSellHoldingId(id);
                      setSellShares('');
                      const holding = activeHoldings.find((h) => h.id === id);
                      const livePrice = holding ? livePrices[holding.symbol] : undefined;
                      if (livePrice) setSellPricePerShare(String(livePrice));
                    }}
                    required
                  >
                    <option value="">Choose a holding</option>
                    {activeHoldings.map((h) => (
                      <option key={h.id} value={h.id}>
                        {h.symbol} — {formatNepaliNumber(h.shares, 0)} shares
                      </option>
                    ))}
                  </Select>
                </div>

                <div>
                  <div className="flex items-baseline justify-between">
                    <Label htmlFor="sellShares">
                      Shares to sell
                    </Label>
                    {sellHoldingId && (
                      <Button
                        variant="link"
                        size="xs"
                        type="button"
                        onClick={() =>
                          setSellShares(
                            String(activeHoldings.find((h) => h.id === sellHoldingId)?.shares ?? '')
                          )
                        }
                      >
                        Sell all
                      </Button>
                    )}
                  </div>
                  <Input
                    numeric
                    id="sellShares"
                    type="number"
                    step="any"
                    min="0.001"
                    placeholder="50"
                    value={sellShares}
                    onChange={(e) => setSellShares(e.target.value)}
                    required
                  />
                </div>

                <div>
                  <Label htmlFor="sellPricePerShare">
                    Price per share
                  </Label>
                  <AffixField prefix="Rs">
                    <Input
                      numeric
                      id="sellPricePerShare"
                      type="number"
                      step="any"
                      min="0"
                      placeholder="565"
                      value={sellPricePerShare}
                      onChange={(e) => setSellPricePerShare(e.target.value)}
                      required
                    />
                  </AffixField>
                  <FieldHint>The traded price per share, before any charges.</FieldHint>
                </div>

                <div>
                  <Label htmlFor="sellProceeds">
                    Total sale proceeds
                  </Label>
                  <AffixField prefix="Rs">
                    <Input
                      numeric
                      id="sellProceeds"
                      type="number"
                      step="any"
                      min="0"
                      placeholder="32500"
                      value={sellProceeds}
                      onChange={(e) => setSellProceeds(e.target.value)}
                      required
                    />
                  </AffixField>
                  <FieldHint>
                    What actually landed in your account — shares &times; price per share, minus
                    broker commission, DP and capital gains tax.
                  </FieldHint>
                </div>

                <div>
                  <Label htmlFor="sellAccount">Money went into</Label>
                  {saleAccounts.length > 0 ? (
                    <>
                      <Select id="sellAccount" value={sellAccountId} onChange={(e) => setSellAccountId(e.target.value)} required>
                        <option value="">Choose an account</option>
                        {saleAccounts.map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.name}
                          </option>
                        ))}
                        <option value="none">Not into one of my accounts</option>
                      </Select>
                      <FieldHint>
                        The total sale proceeds are added to this account&apos;s balance. It is not counted as income, so it
                        doesn&apos;t change your savings rate.
                      </FieldHint>
                    </>
                  ) : (
                    <FieldHint>Add your bank account on the Income &amp; expenses page to have sales logged to it automatically.</FieldHint>
                  )}
                </div>

                {sellCharges !== null && (
                  <Notice tone={sellCharges < 0 ? 'warn' : 'neutral'}>
                    {sellCharges < 0
                      ? `Proceeds are Rs ${formatNepaliNumber(
                          Math.abs(sellCharges)
                        )} more than shares × price per share — double-check the figures.`
                      : `Implied charges: Rs ${formatNepaliNumber(sellCharges)}.`}
                  </Notice>
                )}

                <Button variant="primary" block type="submit" disabled={submitting}>
                  {submitting ? 'Saving…' : 'Sell shares'}
                </Button>
              </form>
            )}
          </CardBody>
        </Card>

        {/* Floor sheet */}
        <Card className="lg:col-span-8">
          <CardHeader>
            <div>
              <CardTitle>Holdings</CardTitle>
              <CardSubtitle>
                Showing {filteredHoldings.length} of {activeHoldings.length}
              </CardSubtitle>
            </div>
            <Input
              type="text"
              placeholder="Filter by scrip or company"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full sm:w-56"
              aria-label="Filter holdings"
            />
          </CardHeader>

          {filteredHoldings.length === 0 ? (
            <CardBody>
              <EmptyState>
                <EmptyMark>[ NO ENTRIES ]</EmptyMark>
                <EmptyTitle>Nothing on the sheet</EmptyTitle>
                <EmptyBody>
                  {activeHoldings.length === 0
                    ? 'Add a scrip on the left to start tracking your NEPSE portfolio.'
                    : 'No holding matches that filter.'}
                </EmptyBody>
              </EmptyState>
            </CardBody>
          ) : (
            <div className="scroll-x">
              <table className="floor min-w-[46rem]">
                <thead>
                  <tr>
                    <th scope="col">Scrip</th>
                    <th scope="col" className="text-right">
                      Qty
                    </th>
                    <th scope="col" className="text-right">
                      Buy
                    </th>
                    <th scope="col" className="text-right">
                      LTP
                    </th>
                    <th scope="col" className="text-right">
                      Cost
                    </th>
                    <th scope="col" className="text-right">
                      Value
                    </th>
                    <th scope="col" className="text-right">
                      P/L
                    </th>
                    <th scope="col" className="text-right">
                      Weight
                    </th>
                    <th scope="col" className="text-right">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {filteredHoldings.map((item) => {
                    const isProfit = item.profitLoss > 0;
                    const isLoss = item.profitLoss < 0;
                    const isEditingThis = editingPriceId === item.id;
                    const plClass = isProfit ? 'fig-gain' : isLoss ? 'fig-loss' : 'fig-mute';

                    return (
                      <tr key={item.id}>
                        <td>
                          <span className="ticker">{item.symbol}</span>
                          <span className="mt-1 block max-w-[10rem] truncate text-meta text-ink-faint">
                            {item.companyName}
                          </span>
                        </td>

                        <td className="num">{formatNepaliNumber(item.shares, 0)}</td>

                        <td className="num fig-mute">
                          {formatNepaliNumber(item.averagePurchasePrice)}
                        </td>

                        <td className="num">
                          {isEditingThis ? (
                            <span className="inline-flex items-center gap-1">
                              <Input
                                numeric
                                type="number"
                                step="any"
                                min="0"
                                value={tempPriceInput}
                                onChange={(e) => setTempPriceInput(e.target.value)}
                                className="w-24 !py-0.5"
                                autoFocus
                                aria-label={`Saved price for ${item.symbol}`}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') handleSavePriceEdit(item.id);
                                  if (e.key === 'Escape') handleCancelPriceEdit();
                                }}
                              />
                              <Button
                                variant="primary"
                                size="sm"
                                type="button"
                                onClick={() => handleSavePriceEdit(item.id)}
                              >
                                Save
                              </Button>
                              <Button
                                size="sm"
                                type="button"
                                onClick={handleCancelPriceEdit}
                              >
                                Cancel
                              </Button>
                            </span>
                          ) : (
                            <button
                              type="button"
                              onClick={() =>
                                handleStartPriceEdit(item.id, item.savedPrice ?? item.currentPrice)
                              }
                              className="inline-flex items-center gap-1.5 font-mono tabular-nums hover:text-khata"
                              title={
                                item.isLivePrice
                                  ? `Live ${item.currentPrice}. Saved fallback ${
                                      item.savedPrice ?? item.currentPrice
                                    }. Click to edit the fallback.`
                                  : 'Click to edit the saved price'
                              }
                            >
                              {formatNepaliNumber(item.currentPrice)}
                              {item.isLivePrice && (
                                <span
                                  className="pulse-live inline-block h-1.5 w-1.5 shrink-0 bg-gain"
                                  aria-label="live price"
                                />
                              )}
                            </button>
                          )}
                        </td>

                        <td className="num fig-mute">
                          {formatNepaliNumber(item.investedAmount)}
                        </td>

                        <td className="num font-medium">
                          {formatNepaliNumber(item.currentValue)}
                        </td>

                        <td className={`num ${plClass}`}>
                          {isProfit ? '+' : isLoss ? '−' : ''}
                          {formatNepaliNumber(Math.abs(item.profitLoss))}
                          <span className="mt-0.5 block text-meta">
                            {item.profitLossPercentage > 0 ? '+' : ''}
                            {item.profitLossPercentage.toFixed(2)}%
                          </span>
                        </td>

                        <td className="num">
                          {item.portfolioWeightPercentage.toFixed(1)}%
                          <WeightBar percent={item.portfolioWeightPercentage} />
                        </td>

                        <td className="num whitespace-nowrap">
                          <div className="flex items-center justify-end gap-2.5">
                            <Button
                              variant="link"
                              size="xs"
                              type="button"
                              onClick={() => {
                                setMode('sell');
                                setSellHoldingId(item.id);
                                setSellPricePerShare(item.currentPrice ? String(item.currentPrice) : '');
                                setFormError(null);
                                setSellConfirmation(null);
                              }}
                            >
                              Sell
                            </Button>
                            <Button
                              variant="link"
                              tone="quiet"
                              size="xs"
                              type="button"
                              onClick={() => handleDeleteHolding(item.id)}
                            >
                              Remove
                            </Button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {filteredHoldings.length > 0 && (
            <CardFooter className="flex flex-wrap items-center justify-between gap-3">
              <span>
                Cost <span className="fig fig-sm">{formatNepaliCurrency(totalInvested)}</span>
                <span className="mx-2 inline-block h-3 w-px translate-y-0.5 bg-rule-strong" />
                Value{' '}
                <span className="fig fig-sm">{formatNepaliCurrency(totalCurrentValue)}</span>
                <span className="mx-2 inline-block h-3 w-px translate-y-0.5 bg-rule-strong" />
                <span
                  className={`fig fig-sm ${
                    isOverallProfit ? 'fig-gain' : isOverallLoss ? 'fig-loss' : ''
                  }`}
                >
                  {isOverallProfit ? '+' : ''}
                  {formatNepaliCurrency(totalProfitLoss)} (
                  {totalProfitLossPercentage >= 0 ? '+' : ''}
                  {totalProfitLossPercentage.toFixed(2)}%)
                </span>
              </span>
              <Button
                variant="link"
                tone="quiet"
                size="xs"
                type="button"
                onClick={handleClearAll}
              >
                Clear all holdings
              </Button>
            </CardFooter>
          )}
        </Card>
      </div>

      {/* How each column is worked out */}
      <Card as="section">
        <CardHeader>
          <CardTitle>How these are worked out</CardTitle>
          <CardSubtitle as="span">lib/calculations/finance.ts</CardSubtitle>
        </CardHeader>
        <CardBody>
          <dl className="ledger">
            <div className="ledger-row">
              <dt className="lbl">Buy price</dt>
              <span className="leader" aria-hidden="true" />
              <dd className="fig fig-sm">price per share you traded at</dd>
            </div>
            <div className="ledger-row">
              <dt className="lbl">Cost</dt>
              <span className="leader" aria-hidden="true" />
              <dd className="fig fig-sm">total purchase price, charges included</dd>
            </div>
            <div className="ledger-row">
              <dt className="lbl">Value</dt>
              <span className="leader" aria-hidden="true" />
              <dd className="fig fig-sm">shares &times; latest price</dd>
            </div>
            <div className="ledger-row">
              <dt className="lbl">Unrealised P/L</dt>
              <span className="leader" aria-hidden="true" />
              <dd className="fig fig-sm">value &minus; cost</dd>
            </div>
            <div className="ledger-row">
              <dt className="lbl">Return</dt>
              <span className="leader" aria-hidden="true" />
              <dd className="fig fig-sm">P/L &divide; cost &times; 100</dd>
            </div>
            <div className="ledger-row">
              <dt className="lbl">Realised P/L on a sale</dt>
              <span className="leader" aria-hidden="true" />
              <dd className="fig fig-sm">sale proceeds &minus; cost of the shares sold</dd>
            </div>
          </dl>
        </CardBody>
      </Card>

    </PageShell>
  );
}
