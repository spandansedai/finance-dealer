/**
 * @file lib/insights/generateInsights.ts
 * @description Deterministic, rule-based financial insights and observation engine.
 * Evaluates user transactions, savings summaries, and NEPSE portfolio analytics against
 * clearly defined financial thresholds.
 *
 * NOTE: This is a purely factual, math-based observational engine. It never makes
 * price predictions, buy/sell recommendations, tax advice, or legal/financial directives.
 */

import {
  Account,
  FinancialInsight,
  PortfolioAnalyticsSummary,
  SavingsSummary,
  StockHolding,
  Transaction,
} from '@/types';
import {
  calculateCategoryBreakdown,
  calculatePortfolioAnalytics,
  calculateSavingsSummary,
  calculateTotalByType,
  formatNepaliCurrency,
} from '@/lib/calculations/finance';

/**
 * Named threshold constants for rule-based financial observations.
 * Defined in one central configuration table for straightforward tuning and auditability.
 */
export const INSIGHT_THRESHOLDS = {
  /** Month-over-month category spending increase to trigger a surge observation (%) */
  MOM_SPENDING_INCREASE_PERCENT: 20,
  /** Minimum absolute spend in NPR required before month-over-month increase is flagged */
  MIN_CATEGORY_SPEND_FOR_MOM_ALERT: 1000,
  /** Proportion of total monthly expenses represented by a single category to flag share (%) */
  CATEGORY_EXPENSE_SHARE_PERCENT: 40,
  /** General personal finance baseline for low savings rate benchmark (%) */
  LOW_SAVINGS_RATE_PERCENT: 15,
  /** Baseline for healthy savings rate observation (%) */
  HEALTHY_SAVINGS_RATE_PERCENT: 20,
  /** Benchmark for excellent savings rate observation (%) */
  EXCELLENT_SAVINGS_RATE_PERCENT: 40,
  /** Proportion of total portfolio valuation in a single stock position to flag concentration (%) */
  HOLDING_CONCENTRATION_PERCENT: 30,
  /** Proportion of total portfolio valuation in a single industry sector to flag concentration (%) */
  SECTOR_CONCENTRATION_PERCENT: 40,
  /** Significant unrealized stock capital gain threshold (%) */
  LARGE_UNREALIZED_GAIN_PERCENT: 20,
  /** Significant unrealized stock capital loss threshold (%) */
  LARGE_UNREALIZED_LOSS_PERCENT: -20,
} as const;

/**
 * Parameters for the generateInsights engine.
 */
export interface GenerateInsightsParams {
  /** List of cash flow transactions (income and expense entries) */
  transactions: Transaction[];
  /** Optional pre-computed savings summary */
  savingsSummary?: SavingsSummary;
  /** Optional pre-computed portfolio analytics summary */
  portfolioSummary?: PortfolioAnalyticsSummary;
  /** Optional list of stock holdings (used if portfolioSummary is not supplied) */
  holdings?: StockHolding[];
  /** For net-worth observations: the user's accounts and their live balances. */
  accounts?: Account[];
  accountBalances?: Record<string, number>;
}

const rs = (n: number) => formatNepaliCurrency(Math.round(n * 100) / 100);
const pct = (part: number, whole: number) => (whole > 0 ? (part / whole) * 100 : 0);
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthLabel = (ym: string) => `${MONTH_NAMES[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;
const dayGap = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;

/**
 * Who or what a payment was for, from a bank/wallet description:
 * "Paid for Foodmandu 30519" -> "Foodmandu", "Fund Trf to A/C PAYABLE IBFT (IN-...)" -> "Bank transfers (IBFT)".
 */
export function payeeOf(description: string): string {
  const d = description.toLowerCase();
  if (/ibft|a\/c payable/.test(d)) return 'Bank transfers (IBFT)';
  if (/ncell|\bntc\b|top ?up|recharge/.test(d)) return 'Mobile top-up';
  if (/\bnea\b|nea_|electric/.test(d)) return 'Electricity (NEA)';
  if (/transfer charge|transfer fee|\bfee\b|\bchrg\b|charge on payment|\bcharges?\b/.test(d)) return 'Fees and charges';
  if (/wtax|withholding|\btax\b/.test(d)) return 'Tax';
  if (/esew/.test(d) && !/paid (for|to)/.test(d)) return 'eSewa';
  if (/khalti/.test(d) && !/paid (for|to)/.test(d)) return 'Khalti';
  const cleaned = description
    .replace(/\(.*?\)|\[|\]/g, ' ')
    .replace(/\b(paid (for|to)|paid by|fund (transferred|trf) (to|by|frm|from)|money transferred (to|from)|transfer (to|from)|sent (to|from)|pos trn from:?|scan and pay to|qr payment-?)\b/gi, ' ');
  const words = cleaned
    .split(/[\s:/,|;*~-]+/)
    .filter((w) => w.length > 1 && !/\d/.test(w))
    .slice(0, 3)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());
  return words.join(' ') || 'Other';
}

/**
 * Helper to extract unique Year-Month keys ('YYYY-MM') from transactions sorted chronologically.
 */
function getSortedMonthKeys(transactions: Transaction[]): string[] {
  const months = new Set<string>();
  for (const t of transactions) {
    if (t.date && t.date.length >= 7) {
      const ym = t.date.substring(0, 7);
      if (/^\d{4}-\d{2}$/.test(ym)) {
        months.add(ym);
      }
    }
  }
  return Array.from(months).sort();
}

/**
 * Generates rule-based financial observations from cash flow and investment data.
 *
 * @param params - Dataset containing transactions, savings summary, and portfolio analytics.
 * @returns Array of factual, structured FinancialInsight objects.
 */
export function generateInsights({
  transactions,
  savingsSummary,
  portfolioSummary,
  holdings = [],
  accounts = [],
  accountBalances = {},
}: GenerateInsightsParams): FinancialInsight[] {
  const insights: FinancialInsight[] = [];

  const txList = Array.isArray(transactions) ? transactions : [];
  const totalIncome = calculateTotalByType(txList, 'income');
  const totalExpenses = calculateTotalByType(txList, 'expense');

  // Compute or consume savings summary
  const effectiveSavings: SavingsSummary =
    savingsSummary ?? calculateSavingsSummary(totalIncome, totalExpenses);

  // Compute or consume portfolio summary
  const effectivePortfolio: PortfolioAnalyticsSummary =
    portfolioSummary ?? calculatePortfolioAnalytics(holdings);

  /* ==========================================================================
     1. SPENDING & BUDGETING OBSERVATIONS
     ========================================================================== */

  // A. Month-over-Month Category Spending Surges
  const expenseTxs = txList.filter((t) => t.type === 'expense');
  const monthKeys = getSortedMonthKeys(expenseTxs);

  if (monthKeys.length >= 2) {
    const latestMonth = monthKeys[monthKeys.length - 1];
    const prevMonth = monthKeys[monthKeys.length - 2];

    const latestMonthTxs = expenseTxs.filter((t) => t.date.startsWith(latestMonth));
    const prevMonthTxs = expenseTxs.filter((t) => t.date.startsWith(prevMonth));

    const latestBreakdown = calculateCategoryBreakdown(latestMonthTxs, 'expense');
    const prevBreakdown = calculateCategoryBreakdown(prevMonthTxs, 'expense');

    for (const [cat, currAmount] of Object.entries(latestBreakdown)) {
      const prevAmount = prevBreakdown[cat] || 0;
      if (
        prevAmount > 0 &&
        currAmount >= INSIGHT_THRESHOLDS.MIN_CATEGORY_SPEND_FOR_MOM_ALERT
      ) {
        const increasePct = ((currAmount - prevAmount) / prevAmount) * 100;
        if (increasePct >= INSIGHT_THRESHOLDS.MOM_SPENDING_INCREASE_PERCENT) {
          insights.push({
            id: `spending-mom-increase-${cat.toLowerCase().replace(/\s+/g, '-')}`,
            type: 'warning',
            category: 'spending',
            title: `${cat} Spending Surge`,
            message: `${cat} spending is up ${increasePct.toFixed(0)}% vs last month, from ${formatNepaliCurrency(prevAmount)} to ${formatNepaliCurrency(currAmount)}.`,
            metricTag: `+${increasePct.toFixed(0)}% MoM`,
          });
        }
      }
    }
  }

  // B. Outsized Single Category Share
  if (effectiveSavings.monthlyExpenses > 0) {
    const categoryTotals = calculateCategoryBreakdown(txList, 'expense');
    for (const [cat, catAmount] of Object.entries(categoryTotals)) {
      const sharePct = (catAmount / effectiveSavings.monthlyExpenses) * 100;
      if (sharePct >= INSIGHT_THRESHOLDS.CATEGORY_EXPENSE_SHARE_PERCENT) {
        insights.push({
          id: `spending-category-share-${cat.toLowerCase().replace(/\s+/g, '-')}`,
          type: 'neutral',
          category: 'spending',
          title: `High ${cat} Spending Share`,
          message: `${cat} accounts for ${sharePct.toFixed(1)}% of your total logged expenses (${formatNepaliCurrency(catAmount)} of ${formatNepaliCurrency(effectiveSavings.monthlyExpenses)}).`,
          metricTag: `${sharePct.toFixed(1)}% of total expenses`,
        });
      }
    }
  }

  // C. Monthly Cash Flow Deficit
  if (
    effectiveSavings.monthlyExpenses > effectiveSavings.monthlyIncome &&
    effectiveSavings.monthlyExpenses > 0
  ) {
    const deficitAmount =
      effectiveSavings.monthlyExpenses - effectiveSavings.monthlyIncome;
    insights.push({
      id: 'spending-cash-flow-deficit',
      type: 'warning',
      category: 'spending',
      title: 'Monthly Cash Flow Deficit',
      message: `Total monthly expenses (${formatNepaliCurrency(effectiveSavings.monthlyExpenses)}) exceed income (${formatNepaliCurrency(effectiveSavings.monthlyIncome)}) by ${formatNepaliCurrency(deficitAmount)}.`,
      metricTag: `-${formatNepaliCurrency(deficitAmount)} net`,
    });
  }

  /* ==========================================================================
     2. SAVINGS RATE OBSERVATIONS
     ========================================================================== */

  if (effectiveSavings.monthlyIncome > 0) {
    if (
      effectiveSavings.monthlySavings >= 0 &&
      effectiveSavings.savingsRate < INSIGHT_THRESHOLDS.LOW_SAVINGS_RATE_PERCENT
    ) {
      insights.push({
        id: 'savings-rate-below-benchmark',
        type: 'neutral',
        category: 'savings',
        title: 'Savings Rate Below Benchmark',
        message: `Your current savings rate is ${effectiveSavings.savingsRate.toFixed(1)}% (${formatNepaliCurrency(effectiveSavings.monthlySavings)} saved from ${formatNepaliCurrency(effectiveSavings.monthlyIncome)} income). General guidelines often suggest aiming for a 15%–20% savings rate when possible.`,
        metricTag: `${effectiveSavings.savingsRate.toFixed(1)}% rate`,
      });
    } else if (
      effectiveSavings.savingsRate >=
      INSIGHT_THRESHOLDS.EXCELLENT_SAVINGS_RATE_PERCENT
    ) {
      insights.push({
        id: 'savings-rate-excellent',
        type: 'positive',
        category: 'savings',
        title: 'Strong Monthly Savings Rate',
        message: `Your current savings rate of ${effectiveSavings.savingsRate.toFixed(1)}% (${formatNepaliCurrency(effectiveSavings.monthlySavings)} surplus) reflects substantial cash retention for investing.`,
        metricTag: `${effectiveSavings.savingsRate.toFixed(1)}% rate`,
      });
    } else if (
      effectiveSavings.savingsRate >=
      INSIGHT_THRESHOLDS.HEALTHY_SAVINGS_RATE_PERCENT
    ) {
      insights.push({
        id: 'savings-rate-healthy',
        type: 'positive',
        category: 'savings',
        title: 'Healthy Savings Rate',
        message: `Your savings rate of ${effectiveSavings.savingsRate.toFixed(1)}% (${formatNepaliCurrency(effectiveSavings.monthlySavings)} surplus) is above the standard 20% savings benchmark.`,
        metricTag: `${effectiveSavings.savingsRate.toFixed(1)}% rate`,
      });
    }
  }

  /* ==========================================================================
     3. PORTFOLIO OBSERVATIONS
     ========================================================================== */

  const analyzedHoldings = effectivePortfolio.holdings || [];
  const totalValuation = effectivePortfolio.totalCurrentValue;

  if (totalValuation > 0 && analyzedHoldings.length > 0) {
    // A. Single Holding Concentration
    if (analyzedHoldings.length > 1) {
      for (const h of analyzedHoldings) {
        if (
          h.portfolioWeightPercentage >=
          INSIGHT_THRESHOLDS.HOLDING_CONCENTRATION_PERCENT
        ) {
          insights.push({
            id: `portfolio-concentration-${h.symbol.toLowerCase()}`,
            type: 'warning',
            category: 'portfolio',
            title: `${h.symbol} Portfolio Concentration`,
            message: `${h.symbol} accounts for ${h.portfolioWeightPercentage.toFixed(1)}% of your equity portfolio (${formatNepaliCurrency(h.currentValue)} of ${formatNepaliCurrency(totalValuation)}). A high single-holding allocation increases exposure to company-specific fluctuations.`,
            metricTag: `${h.portfolioWeightPercentage.toFixed(1)}% weight`,
          });
        }
      }
    }

    // B. Sector Concentration
    const sectorTotals: Record<string, number> = {};
    for (const h of analyzedHoldings) {
      if (h.sector && h.sector.trim()) {
        const sec = h.sector.trim();
        sectorTotals[sec] = (sectorTotals[sec] || 0) + (h.currentValue || 0);
      }
    }

    const uniqueSectors = Object.keys(sectorTotals);
    if (uniqueSectors.length >= 1) {
      for (const [sec, val] of Object.entries(sectorTotals)) {
        const secShare = (val / totalValuation) * 100;
        if (secShare >= INSIGHT_THRESHOLDS.SECTOR_CONCENTRATION_PERCENT) {
          insights.push({
            id: `portfolio-sector-concentration-${sec.toLowerCase().replace(/\s+/g, '-')}`,
            type: 'neutral',
            category: 'portfolio',
            title: `${sec} Sector Weight`,
            message: `The ${sec} sector represents ${secShare.toFixed(1)}% of your total equity portfolio (${formatNepaliCurrency(val)} of ${formatNepaliCurrency(totalValuation)}).`,
            metricTag: `${secShare.toFixed(1)}% sector`,
          });
        }
      }
    }

    // C. Large Unrealized Gains and Losses
    for (const h of analyzedHoldings) {
      if (h.investedAmount > 0) {
        if (
          h.profitLossPercentage >=
          INSIGHT_THRESHOLDS.LARGE_UNREALIZED_GAIN_PERCENT
        ) {
          insights.push({
            id: `portfolio-gain-${h.symbol.toLowerCase()}`,
            type: 'positive',
            category: 'portfolio',
            title: `Unrealized Gain on ${h.symbol}`,
            message: `${h.symbol} position has an unrealized gain of +${h.profitLossPercentage.toFixed(1)}% (+${formatNepaliCurrency(h.profitLoss)}) against an invested cost basis of ${formatNepaliCurrency(h.investedAmount)}.`,
            metricTag: `+${h.profitLossPercentage.toFixed(1)}%`,
          });
        } else if (
          h.profitLossPercentage <=
          INSIGHT_THRESHOLDS.LARGE_UNREALIZED_LOSS_PERCENT
        ) {
          insights.push({
            id: `portfolio-loss-${h.symbol.toLowerCase()}`,
            type: 'warning',
            category: 'portfolio',
            title: `Unrealized Loss on ${h.symbol}`,
            message: `${h.symbol} position has an unrealized loss of ${h.profitLossPercentage.toFixed(1)}% (${formatNepaliCurrency(h.profitLoss)}) against an invested cost basis of ${formatNepaliCurrency(h.investedAmount)}.`,
            metricTag: `${h.profitLossPercentage.toFixed(1)}%`,
          });
        }
      }
    }
  }

  /* ==========================================================================
     4. DETAILED OBSERVATIONS
     ========================================================================== */
  insights.push(...detailedObservations(txList, effectivePortfolio, accounts, accountBalances));

  return insights;
}

/**
 * Detailed observations: month-by-month figures, where the money went, money
 * that only passed through, fees, the largest entries, spending pace, what net
 * worth is made of, and every holding's position. Each carries detail lines.
 */
function detailedObservations(
  txList: Transaction[],
  portfolio: PortfolioAnalyticsSummary,
  accounts: Account[],
  balances: Record<string, number>,
): FinancialInsight[] {
  const out: FinancialInsight[] = [];
  const incomes = txList.filter((t) => t.type === 'income');
  const expenses = txList.filter((t) => t.type === 'expense');
  const totalOut = expenses.reduce((s, t) => s + t.amount, 0);

  // A. Month by month: in, out, net and savings rate for the latest months.
  const months = getSortedMonthKeys(txList).slice(-4);
  if (months.length >= 1) {
    const rows = months.map((m) => {
      const inn = incomes.filter((t) => t.date.startsWith(m)).reduce((s, t) => s + t.amount, 0);
      const outM = expenses.filter((t) => t.date.startsWith(m)).reduce((s, t) => s + t.amount, 0);
      return { m, inn, out: outM, net: inn - outM };
    });
    const last = rows[rows.length - 1];
    const prev = rows[rows.length - 2];
    const kept = (n: number) => (n >= 0 ? `kept ${rs(n)}` : `was short by ${rs(-n)}`);
    out.push({
      id: 'cashflow-month-by-month',
      type: last.net >= 0 ? 'positive' : 'warning',
      category: 'cashflow',
      title: 'Month by month',
      message: prev
        ? `${monthLabel(last.m)} so far: ${rs(last.inn)} in, ${rs(last.out)} out, so it ${kept(last.net)}. ${monthLabel(prev.m)} ${kept(prev.net)}.`
        : `${monthLabel(last.m)}: ${rs(last.inn)} in, ${rs(last.out)} out, so it ${kept(last.net)}.`,
      metricTag: `${last.net >= 0 ? '+' : '−'}${rs(Math.abs(last.net))}`,
      details: rows.map(
        (r) =>
          `${monthLabel(r.m)}: in ${rs(r.inn)} · out ${rs(r.out)} · net ${r.net >= 0 ? '+' : '−'}${rs(Math.abs(r.net))}${r.inn > 0 ? ` · savings rate ${pct(r.net, r.inn).toFixed(1)}%` : ''}`,
      ),
    });
  }

  // B. Where the money went: top payees, then top categories.
  if (expenses.length >= 3 && totalOut > 0) {
    const byPayee = new Map<string, { amount: number; count: number }>();
    for (const t of expenses) {
      const key = payeeOf(t.description || t.category);
      const cur = byPayee.get(key) ?? { amount: 0, count: 0 };
      byPayee.set(key, { amount: cur.amount + t.amount, count: cur.count + 1 });
    }
    const top = [...byPayee.entries()].sort((a, b) => b[1].amount - a[1].amount).slice(0, 6);
    out.push({
      id: 'spending-top-payees',
      type: 'info',
      category: 'spending',
      title: 'Where the money went',
      message: `Your biggest outflow is ${top[0][0]}: ${rs(top[0][1].amount)} over ${top[0][1].count} ${top[0][1].count === 1 ? 'payment' : 'payments'}, ${pct(top[0][1].amount, totalOut).toFixed(1)}% of everything that went out.`,
      metricTag: `${byPayee.size} payees`,
      details: top.map(([name, v]) => `${name}: ${rs(v.amount)} · ${v.count}× · ${pct(v.amount, totalOut).toFixed(1)}%`),
    });

    const cats = Object.entries(calculateCategoryBreakdown(txList, 'expense')).sort((a, b) => b[1] - a[1]);
    if (cats.length >= 2) {
      const other = cats.find(([c]) => c === 'Other Expense');
      out.push({
        id: 'spending-top-categories',
        type: 'info',
        category: 'spending',
        title: 'Spending by category',
        message: `${cats[0][0]} is your largest category at ${pct(cats[0][1], totalOut).toFixed(1)}% of spending.${other && pct(other[1], totalOut) > 30 ? ` ${pct(other[1], totalOut).toFixed(0)}% is still "Other Expense"; giving those entries a category makes this breakdown more useful.` : ''}`,
        details: cats.slice(0, 6).map(([c, v]) => `${c}: ${rs(v)} (${pct(v, totalOut).toFixed(1)}%)`),
      });
    }
  }

  // C. Money that only passed through (came in and went out again within a day).
  const used = new Set<string>();
  const passes: { inn: Transaction; out: Transaction }[] = [];
  for (const i of incomes) {
    const o = expenses.find(
      (e) =>
        !used.has(e.id) && !!e.accountId && e.accountId === i.accountId && Math.abs(e.amount - i.amount) < 0.01 && dayGap(e.date, i.date) <= 1,
    );
    if (o) {
      used.add(o.id);
      passes.push({ inn: i, out: o });
    }
  }
  const passTotal = passes.reduce((s, p) => s + p.inn.amount, 0);
  if (passTotal >= 1000) {
    out.push({
      id: 'cashflow-pass-through',
      type: 'info',
      category: 'cashflow',
      title: 'Money that only passed through',
      message: `${rs(passTotal)} arrived and left again within a day (${passes.length} ${passes.length === 1 ? 'time' : 'times'}). It raises income and expenses by the same amount, so it doesn't change what you kept.`,
      metricTag: rs(passTotal),
      details: [...passes]
        .sort((a, b) => b.inn.amount - a.inn.amount)
        .slice(0, 4)
        .map((p) => `${p.inn.date}: ${rs(p.inn.amount)} · ${payeeOf(p.inn.description)} → ${payeeOf(p.out.description)}`),
    });
  }

  // D. Fees and charges.
  const fees = expenses.filter((t) => payeeOf(t.description || '') === 'Fees and charges');
  const feeTotal = fees.reduce((s, t) => s + t.amount, 0);
  if (fees.length >= 2) {
    out.push({
      id: 'spending-fees',
      type: feeTotal > 500 ? 'warning' : 'neutral',
      category: 'spending',
      title: 'Fees and charges',
      message: `You paid ${rs(feeTotal)} in fees and charges across ${fees.length} entries (about ${rs(feeTotal / fees.length)} each). Fewer, larger transfers cut these.`,
      metricTag: rs(feeTotal),
    });
  }

  // E. Largest single entries.
  if (expenses.length && incomes.length) {
    const bigOut = expenses.reduce((a, b) => (b.amount > a.amount ? b : a));
    const bigIn = incomes.reduce((a, b) => (b.amount > a.amount ? b : a));
    out.push({
      id: 'cashflow-largest',
      type: 'info',
      category: 'cashflow',
      title: 'Largest single entries',
      message: `Biggest payment out: ${rs(bigOut.amount)} on ${bigOut.date} (${payeeOf(bigOut.description)}). Biggest money in: ${rs(bigIn.amount)} on ${bigIn.date} (${payeeOf(bigIn.description)}).`,
    });
  }

  // F. Spending pace this month against the same days last month.
  const spendMonths = getSortedMonthKeys(expenses);
  if (spendMonths.length >= 2) {
    const cur = spendMonths[spendMonths.length - 1];
    const prev = spendMonths[spendMonths.length - 2];
    const curTx = expenses.filter((t) => t.date.startsWith(cur));
    const lastDay = Math.max(...curTx.map((t) => Number(t.date.slice(8, 10))));
    const curSpend = curTx.reduce((s, t) => s + t.amount, 0);
    const prevSameDays = expenses
      .filter((t) => t.date.startsWith(prev) && Number(t.date.slice(8, 10)) <= lastDay)
      .reduce((s, t) => s + t.amount, 0);
    if (prevSameDays > 0 && lastDay < 28) {
      const change = pct(curSpend - prevSameDays, prevSameDays);
      out.push({
        id: 'spending-pace',
        type: change > 15 ? 'warning' : change < -15 ? 'positive' : 'neutral',
        category: 'spending',
        title: 'Spending pace this month',
        message: `By day ${lastDay} of ${monthLabel(cur)} you spent ${rs(curSpend)}, ${Math.abs(change).toFixed(0)}% ${change >= 0 ? 'more' : 'less'} than in the first ${lastDay} days of ${monthLabel(prev)} (${rs(prevSameDays)}).`,
        metricTag: `${change >= 0 ? '+' : '−'}${Math.abs(change).toFixed(0)}%`,
      });
    }
  }

  // G. Net worth: what it's made of, and any account below zero.
  if (accounts.length) {
    const money = accounts.reduce((s, a) => s + (balances[a.id] ?? 0), 0);
    const invested = portfolio.totalCurrentValue;
    const worth = money + invested;
    if (worth > 0) {
      const ranked = accounts
        .map((a) => ({ a, bal: balances[a.id] ?? 0 }))
        .filter((x) => Math.abs(x.bal) >= 0.01)
        .sort((x, y) => y.bal - x.bal);
      out.push({
        id: 'networth-composition',
        type: 'info',
        category: 'networth',
        title: 'What your net worth is made of',
        message: `Net worth ${rs(worth)}: ${rs(money)} as money in your accounts (${pct(money, worth).toFixed(1)}%) and ${rs(invested)} in shares at today's prices (${pct(invested, worth).toFixed(1)}%).`,
        metricTag: rs(worth),
        details: [
          ...ranked.slice(0, 6).map((x) => `${x.a.name}: ${rs(x.bal)} (${pct(x.bal, worth).toFixed(1)}%)`),
          ...(invested > 0
            ? [
                `Shares: ${rs(invested)} (cost ${rs(portfolio.totalInvested)}, ${portfolio.totalProfitLoss >= 0 ? 'up' : 'down'} ${rs(Math.abs(portfolio.totalProfitLoss))})`,
              ]
            : []),
        ],
      });
    }
    for (const a of accounts) {
      const bal = balances[a.id] ?? 0;
      if (bal < -0.009) {
        out.push({
          id: `networth-negative-${a.id}`,
          type: 'warning',
          category: 'networth',
          title: `${a.name} is below zero`,
          message: `${a.name} shows ${rs(bal)}, which a real account can't be. An entry is probably missing or on the wrong account; reconcile it against a statement.`,
          metricTag: rs(bal),
        });
      }
    }
  }

  // H. Every holding's position, best to worst.
  const held = (portfolio.holdings || []).filter((h) => h.investedAmount > 0);
  if (held.length >= 2) {
    const sorted = [...held].sort((a, b) => b.profitLossPercentage - a.profitLossPercentage);
    out.push({
      id: 'portfolio-positions',
      type: portfolio.totalProfitLoss >= 0 ? 'positive' : 'warning',
      category: 'portfolio',
      title: 'Each holding, best to worst',
      message: `Across ${held.length} holdings you are ${portfolio.totalProfitLoss >= 0 ? 'up' : 'down'} ${rs(Math.abs(portfolio.totalProfitLoss))} (${portfolio.totalProfitLossPercentage.toFixed(2)}%). Best: ${sorted[0].symbol}; weakest: ${sorted[sorted.length - 1].symbol}.`,
      details: sorted.map(
        (h) =>
          `${h.symbol}: ${h.profitLossPercentage >= 0 ? '+' : ''}${h.profitLossPercentage.toFixed(1)}% (${h.profitLoss >= 0 ? '+' : '−'}${rs(Math.abs(h.profitLoss))}) · worth ${rs(h.currentValue)}`,
      ),
    });
  }

  return out;
}
