// lib/server/portfolio.js
// Single source of truth for portfolio snapshots, sector normalization,
// live Yahoo Finance quote fetching, and fuzzy holding lookup.

import { now } from './store.js';
import { SECTOR_DEFAULT_BETAS, computeBenchmarkStressForHolding } from './quant-engine.js';

const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);

const SECTOR_ALIASES = {
  energy: 'energy',
  'oil & gas': 'energy',
  'oil and gas': 'energy',
  petroleum: 'energy',
  airlines: 'airlines',
  aviation: 'airlines',
  banks: 'banks',
  bank: 'banks',
  banking: 'banks',
  financials: 'financials',
  'financial services': 'financials',
  finance: 'financials',
  nbfc: 'financials',
  auto: 'auto',
  autos: 'auto',
  automobile: 'auto',
  automobiles: 'auto',
  automotive: 'auto',
  it: 'it',
  'it services': 'it',
  tech: 'it',
  technology: 'it',
  software: 'it',
  pharma: 'pharma',
  pharmaceuticals: 'pharma',
  healthcare: 'healthcare',
  health: 'healthcare',
  fmcg: 'fmcg',
  'consumer defensive': 'fmcg',
  'consumer staples': 'fmcg',
  staples: 'fmcg',
  consumer: 'consumer',
  'consumer cyclical': 'consumer',
  'consumer discretionary': 'consumer',
  retail: 'consumer',
  industrials: 'industrials',
  industrial: 'industrials',
  capital_goods: 'industrials',
  infrastructure: 'industrials',
  metals: 'metals',
  mining: 'metals',
  steel: 'metals',
  realty: 'realty',
  'real estate': 'realty',
  telecom: 'telecom',
  telecommunications: 'telecom',
  utilities: 'utilities',
  power: 'utilities',
  other: 'other',
  unspecified: 'other',
};

export function normalizeSector(raw) {
  const clean = String(raw || 'other').trim().toLowerCase();
  return SECTOR_ALIASES[clean] || (SECTOR_DEFAULT_BETAS[clean] ? clean : 'other');
}

export function resolveBeta(sector, rawBeta) {
  const b = Number(rawBeta);
  if (Number.isFinite(b) && b > 0 && b !== 1) return b;
  const key = normalizeSector(sector);
  return SECTOR_DEFAULT_BETAS[key] ?? (Number.isFinite(b) && b > 0 ? b : 1.0);
}

export function buildPortfolioSnapshot(db) {
  const portfolios = Array.isArray(db?.portfolios) ? db.portfolios : [];
  const p = portfolios.find((x) => x.id === 'default') || { cash_balance: 0 };
  const cash = Math.max(0, num(p.cash_balance));
  const trades = (Array.isArray(db?.paper_trades) ? db.paper_trades : []).filter(
    (x) => x.portfolio_id === 'default'
  );
  const reservedCash = trades
    .filter((x) => x.status === 'PENDING' && x.side === 'buy')
    .reduce((s, x) => s + num(x.total_val), 0);

  const holdings = (Array.isArray(db?.holdings) ? db.holdings : [])
    .filter((h) => h.portfolio_id === 'default')
    .map((h) => {
      const hasCurrentPrice =
        Number.isFinite(Number(h.current_price)) &&
        h.current_price !== null &&
        h.current_price !== '' &&
        Number(h.current_price) > 0;
      const price = hasCurrentPrice ? num(h.current_price) : null;
      const avgBuyPrice =
        Number.isFinite(Number(h.avg_buy_price)) && Number(h.avg_buy_price) > 0
          ? num(h.avg_buy_price)
          : null;
      const quantity = Math.max(0, num(h.quantity));
      const val = price === null ? null : quantity * price;
      const investedValue = avgBuyPrice === null ? null : quantity * avgBuyPrice;
      const unrealizedPnl = val === null || investedValue === null ? null : val - investedValue;
      const reserved = trades
        .filter((x) => x.status === 'PENDING' && x.side === 'sell' && x.holding_id === h.id)
        .reduce((s, x) => s + num(x.quantity), 0);
      const sector = normalizeSector(h.sector);
      const beta = resolveBeta(sector, h.beta);
      const stressImpactPct = computeBenchmarkStressForHolding({ sector, beta });
      return {
        id: String(h.id),
        name: String(h.name || h.ticker || h.id),
        ticker: String(h.ticker || ''),
        sector,
        weight: 0,
        beta,
        day: num(h.day_change_pct, 0),
        day_change_pct: num(h.day_change_pct, 0),
        stress_impact_pct: stressImpactPct,
        quantity,
        reserved_quantity: reserved,
        available_quantity: Math.max(0, quantity - reserved),
        current_price: price,
        current_price_available: price !== null,
        avg_buy_price: avgBuyPrice,
        purchase_date: h.purchase_date || null,
        invested_value: investedValue === null ? null : Math.round(investedValue * 100) / 100,
        unrealized_pnl: unrealizedPnl === null ? null : Math.round(unrealizedPnl * 100) / 100,
        return_pct:
          unrealizedPnl === null || investedValue === null || investedValue <= 0
            ? null
            : Math.round((unrealizedPnl / investedValue) * 10000) / 100,
        value: val === null ? null : Math.round(val * 100) / 100,
      };
    });

  const equity = holdings.reduce((s, h) => s + (h.value ?? 0), 0);
  const investedKnown = holdings.every((h) => h.invested_value !== null);
  const invested = holdings.reduce((s, h) => s + (h.invested_value ?? 0), 0);
  const unrealizedPnl = holdings.every((h) => h.current_price_available && h.invested_value !== null)
    ? equity - invested
    : null;
  const total = equity + cash;

  holdings.forEach((h) => {
    h.weight =
      total > 0 && h.value !== null ? Math.round((h.value / total) * 10000) / 100 : 0;
    h.weight_pct = h.weight;
  });

  const isLive = p.price_status === 'live_yahoo_finance';
  const valuationComplete = holdings.every((h) => h.current_price_available);

  return {
    portfolio_id: 'default',
    portfolio_value: Math.round(total * 100) / 100,
    invested_amount: investedKnown ? Math.round(invested * 100) / 100 : null,
    unrealized_pnl: unrealizedPnl === null ? null : Math.round(unrealizedPnl * 100) / 100,
    return_pct:
      unrealizedPnl === null || !investedKnown || invested <= 0
        ? null
        : Math.round((unrealizedPnl / invested) * 10000) / 100,
    cash_balance: Math.round(cash * 100) / 100,
    reserved_cash: Math.round(reservedCash * 100) / 100,
    available_cash: Math.round(Math.max(0, cash - reservedCash) * 100) / 100,
    total_equity_value: Math.round(equity * 100) / 100,
    valuation_complete: valuationComplete,
    valuation_note: valuationComplete
      ? isLive
        ? `Quotes refreshed from market data as of ${p.price_as_of || 'recent check'}.`
        : 'All holdings have stored current prices; click Refresh Prices to pull latest market quotes.'
      : 'One or more holdings lack a current price. Portfolio totals exclude unpriced holdings and are incomplete.',
    holdings,
    pending_orders_count: trades.filter((x) => x.status === 'PENDING').length,
    last_updated: p.updated_at || now(),
    is_live: isLive,
    price_status: p.price_status || 'manual_or_imported',
    price_source: p.price_source || 'manual_or_imported',
    price_as_of: p.price_as_of || null,
  };
}

export async function fetchYahooQuoteForTicker(rawTicker) {
  const clean = String(rawTicker || '').trim().toUpperCase();
  if (!clean) return null;
  const candidates = /\.[A-Z]{1,4}$/.test(clean)
    ? [clean]
    : [`${clean}.NS`, `${clean}.BO`, clean];

  for (const symbol of candidates) {
    try {
      const endpoint = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
        symbol
      )}?interval=1d&range=5d`;
      const res = await fetch(endpoint, {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'CrisisTwin/1.0 market-refresh',
        },
        signal: AbortSignal.timeout(3500),
        cache: 'no-store',
      });
      if (!res.ok) continue;
      const data = await res.json();
      const result = data?.chart?.result?.[0];
      const meta = result?.meta;
      let regularPrice = Number(meta?.regularMarketPrice);
      const closes = result?.indicators?.quote?.[0]?.close;
      if ((!Number.isFinite(regularPrice) || regularPrice <= 0) && Array.isArray(closes)) {
        const validCloses = closes.filter((c) => Number.isFinite(Number(c)) && Number(c) > 0);
        if (validCloses.length) regularPrice = Number(validCloses[validCloses.length - 1]);
      }
      const prevClose = Number(meta?.chartPreviousClose ?? meta?.previousClose);
      if (Number.isFinite(regularPrice) && regularPrice > 0) {
        const dayChangePct =
          Number.isFinite(prevClose) && prevClose > 0
            ? Math.round(((regularPrice - prevClose) / prevClose) * 10000) / 100
            : 0;
        return {
          symbol,
          price: Math.round(regularPrice * 100) / 100,
          day_change_pct: dayChangePct,
          currency: meta?.currency || 'INR',
          as_of: meta?.regularMarketTime
            ? new Date(meta.regularMarketTime * 1000).toISOString()
            : now(),
        };
      }
    } catch {
      // Try next symbol candidate
    }
  }
  return null;
}

export function findHoldingForTrade(holdings, identifier, actionText = '') {
  if (!Array.isArray(holdings) || !holdings.length) return null;
  const raw = String(identifier || '').trim();
  const lower = raw.toLowerCase();

  // 1. Exact ID match
  let match = holdings.find((h) => h.id === raw);
  if (match) return match;

  // 2. Ticker or name fragment match
  if (lower) {
    match = holdings.find(
      (h) =>
        String(h.ticker || '').toLowerCase() === lower ||
        String(h.ticker || '').toLowerCase().includes(lower) ||
        String(h.name || '').toLowerCase().includes(lower)
    );
    if (match) return match;
  }

  // 3. Action text matching against actual holding names/tickers/sectors
  const actionLower = String(actionText || '').toLowerCase();
  if (actionLower) {
    match = holdings.find(
      (h) =>
        actionLower.includes(String(h.name || '').toLowerCase()) ||
        (h.ticker && actionLower.includes(String(h.ticker).replace(/\.[A-Z]+$/i, '').toLowerCase()))
    );
    if (match) return match;
  }

  // 4. Sector / keyword fallback ONLY when the holding exists in user's portfolio
  const sectorMap = {
    tata: 'auto',
    auto: 'auto',
    indigo: 'airlines',
    airlines: 'airlines',
    hdfc: 'banks',
    bank: 'banks',
    sun: 'pharma',
    pharma: 'pharma',
    itc: 'fmcg',
    fmcg: 'fmcg',
    reliance: 'energy',
    energy: 'energy',
    tcs: 'it',
    infy: 'it',
    infosys: 'it',
  };
  const mappedSector =
    sectorMap[lower] ||
    Object.entries(sectorMap).find(([k]) => actionLower.includes(k))?.[1];
  if (mappedSector) {
    match = holdings.find((h) => normalizeSector(h.sector) === mappedSector);
    if (match) return match;
  }
  return null;
}
