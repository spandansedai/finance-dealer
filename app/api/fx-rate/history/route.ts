/**
 * @file app/api/fx-rate/history/route.ts
 * @description NRB's official USD buy/sell rates for each day in a range, so a
 * Dollar Card statement can be converted at the rate of each transaction's
 * date. Banks load the card near NRB's selling rate. Public data only; no user
 * data is sent to NRB.
 */

import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

const NRB_RATES_ENDPOINT = 'https://www.nrb.org.np/api/forex/v1/rates';
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
// NRB returns at most 100 days per request.
const MAX_DAYS = 95;

interface NrbRate {
  currency?: { unit?: string | number; ISO3?: string; iso3?: string };
  buy?: string | number;
  sell?: string | number;
}

const num = (value: string | number | undefined) => {
  const parsed = Number(String(value ?? '').replace(/,/g, ''));
  return Number.isFinite(parsed) ? parsed : null;
};

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const from = params.get('from') ?? '';
  const to = params.get('to') ?? '';
  const span = (Date.parse(to) - Date.parse(from)) / 86_400_000;
  if (!ISO_DATE.test(from) || !ISO_DATE.test(to) || !(span >= 0) || span > MAX_DAYS) {
    return NextResponse.json({ success: false, error: `Give from and to dates (YYYY-MM-DD), at most ${MAX_DAYS} days apart.` }, { status: 400 });
  }

  const url = new URL(NRB_RATES_ENDPOINT);
  url.searchParams.set('page', '1');
  url.searchParams.set('per_page', '100');
  url.searchParams.set('from', from);
  url.searchParams.set('to', to);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'FinanceDealer/1.0' },
      signal: controller.signal,
      // Past days' rates never change.
      next: { revalidate: 86_400 },
    });
    if (!response.ok) return NextResponse.json({ success: false }, { status: 502 });
    const body = (await response.json()) as { data?: { payload?: { date?: string; rates?: NrbRate[] }[] } };
    const rates: Record<string, { buy: number; sell: number }> = {};
    for (const day of body.data?.payload ?? []) {
      const usd = day.rates?.find((r) => (r.currency?.iso3 || r.currency?.ISO3 || '').toUpperCase() === 'USD');
      const unit = num(usd?.currency?.unit) ?? 1;
      const buy = num(usd?.buy);
      const sell = num(usd?.sell);
      if (!day.date || !usd || !buy || !sell || unit <= 0) continue;
      rates[day.date] = { buy: buy / unit, sell: sell / unit };
    }
    return NextResponse.json(
      { success: true, rates },
      { headers: { 'Cache-Control': 'public, s-maxage=86400, stale-while-revalidate=3600' } },
    );
  } catch {
    return NextResponse.json({ success: false }, { status: 502 });
  } finally {
    clearTimeout(timeout);
  }
}
