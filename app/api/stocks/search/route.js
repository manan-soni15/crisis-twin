import { normalizeSector } from '@/lib/server/portfolio';

// Server-side symbol lookup using Yahoo Finance's public search endpoint,
// with a curated NSE/US fallback directory when Yahoo Finance is unreachable or rate limited.
const CACHE_TTL_MS = 5 * 60 * 1000;
const MIN_INTERVAL_MS = 250;
const cache = new Map();
let lastRequestAt = 0;

const FALLBACK_CATALOG = [
  { symbol: 'RELIANCE.NS', name: 'Reliance Industries Ltd', exchange: 'NSI', market: 'India', sector: 'energy', currency: 'INR' },
  { symbol: 'TCS.NS', name: 'Tata Consultancy Services Ltd', exchange: 'NSI', market: 'India', sector: 'it', currency: 'INR' },
  { symbol: 'HDFCBANK.NS', name: 'HDFC Bank Ltd', exchange: 'NSI', market: 'India', sector: 'banks', currency: 'INR' },
  { symbol: 'ICICIBANK.NS', name: 'ICICI Bank Ltd', exchange: 'NSI', market: 'India', sector: 'banks', currency: 'INR' },
  { symbol: 'INFY.NS', name: 'Infosys Ltd', exchange: 'NSI', market: 'India', sector: 'it', currency: 'INR' },
  { symbol: 'SBIN.NS', name: 'State Bank of India', exchange: 'NSI', market: 'India', sector: 'banks', currency: 'INR' },
  { symbol: 'TATAMOTORS.NS', name: 'Tata Motors Ltd', exchange: 'NSI', market: 'India', sector: 'auto', currency: 'INR' },
  { symbol: 'INDIGO.NS', name: 'InterGlobe Aviation Ltd (IndiGo)', exchange: 'NSI', market: 'India', sector: 'airlines', currency: 'INR' },
  { symbol: 'SUNPHARMA.NS', name: 'Sun Pharmaceutical Industries Ltd', exchange: 'NSI', market: 'India', sector: 'pharma', currency: 'INR' },
  { symbol: 'ITC.NS', name: 'ITC Ltd', exchange: 'NSI', market: 'India', sector: 'fmcg', currency: 'INR' },
  { symbol: 'HINDUNILVR.NS', name: 'Hindustan Unilever Ltd', exchange: 'NSI', market: 'India', sector: 'fmcg', currency: 'INR' },
  { symbol: 'LT.NS', name: 'Larsen & Toubro Ltd', exchange: 'NSI', market: 'India', sector: 'industrials', currency: 'INR' },
  { symbol: 'BHARTIARTL.NS', name: 'Bharti Airtel Ltd', exchange: 'NSI', market: 'India', sector: 'telecom', currency: 'INR' },
  { symbol: 'BAJFINANCE.NS', name: 'Bajaj Finance Ltd', exchange: 'NSI', market: 'India', sector: 'financials', currency: 'INR' },
  { symbol: 'MARUTI.NS', name: 'Maruti Suzuki India Ltd', exchange: 'NSI', market: 'India', sector: 'auto', currency: 'INR' },
  { symbol: 'DRREDDY.NS', name: "Dr. Reddy's Laboratories Ltd", exchange: 'NSI', market: 'India', sector: 'pharma', currency: 'INR' },
  { symbol: 'WIPRO.NS', name: 'Wipro Ltd', exchange: 'NSI', market: 'India', sector: 'it', currency: 'INR' },
  { symbol: 'TATASTEEL.NS', name: 'Tata Steel Ltd', exchange: 'NSI', market: 'India', sector: 'metals', currency: 'INR' },
  { symbol: 'NTPC.NS', name: 'NTPC Ltd', exchange: 'NSI', market: 'India', sector: 'utilities', currency: 'INR' },
  { symbol: 'TITAN.NS', name: 'Titan Company Ltd', exchange: 'NSI', market: 'India', sector: 'consumer', currency: 'INR' },
  { symbol: 'AAPL', name: 'Apple Inc.', exchange: 'NMS', market: 'US', sector: 'it', currency: 'USD' },
  { symbol: 'MSFT', name: 'Microsoft Corporation', exchange: 'NMS', market: 'US', sector: 'it', currency: 'USD' },
  { symbol: 'NVDA', name: 'NVIDIA Corporation', exchange: 'NMS', market: 'US', sector: 'it', currency: 'USD' },
  { symbol: 'SPY', name: 'SPDR S&P 500 ETF Trust', exchange: 'PCX', market: 'US', sector: 'other', currency: 'USD' },
  { symbol: 'NIFTYBEES.NS', name: 'Nippon India ETF Nifty 50 BeES', exchange: 'NSI', market: 'India', sector: 'other', currency: 'INR' },
];

function searchLocalCatalog(q) {
  const lower = q.toLowerCase();
  return FALLBACK_CATALOG.filter(
    (item) =>
      item.symbol.toLowerCase().includes(lower) || item.name.toLowerCase().includes(lower)
  ).map((item) => ({
    ...item,
    source: 'Local reference directory',
    quote_available: false,
    note: 'Catalog fallback metadata; confirm listing and current price.',
  }));
}

function normalizeResult(item) {
  const symbol = String(item?.symbol || '').trim().toUpperCase();
  const name = String(item?.shortname || item?.longname || '').trim();
  if (!symbol || !name) return null;
  const exchange = String(item?.exchDisp || item?.exchange || '').trim();
  const type = String(item?.quoteType || '').toUpperCase();
  if (type && !['EQUITY', 'ETF'].includes(type)) return null;
  let market = 'Other';
  if (/NSE|BSE|NSI|BOM/i.test(`${symbol} ${exchange}`)) market = 'India';
  else if (/NASDAQ|NYSE|NYSE ARCA|NYSE AMERICAN|NMS|NGM|NCM/i.test(exchange)) market = 'US';
  const rawSector = item?.sectorDisp || item?.sector || '';
  const sector = rawSector ? normalizeSector(rawSector) : null;
  return {
    symbol,
    name,
    exchange: exchange || 'Unknown exchange',
    market,
    sector,
    currency: item?.currency || null,
    source: 'Yahoo Finance symbol search (unofficial endpoint)',
    quote_available: false,
    note: 'Search metadata only; no live price is supplied or implied.',
  };
}

export async function GET(request) {
  const url = new URL(request.url);
  const q = String(url.searchParams.get('q') || '').trim().slice(0, 80);
  if (q.length < 2) {
    return Response.json({ results: [], source: 'Yahoo Finance symbol search (unofficial endpoint)' });
  }
  const key = q.toLowerCase();
  const cached = cache.get(key);
  if (cached && cached.expires > Date.now()) {
    return Response.json({
      results: cached.results,
      cached: true,
      source: 'Yahoo Finance symbol search (unofficial endpoint)',
    });
  }
  const nowMs = Date.now();
  if (nowMs - lastRequestAt < MIN_INTERVAL_MS) {
    await new Promise((resolve) => setTimeout(resolve, MIN_INTERVAL_MS - (nowMs - lastRequestAt)));
  }
  lastRequestAt = Date.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4500);
  try {
    const endpoint = new URL('https://query1.finance.yahoo.com/v1/finance/search');
    endpoint.searchParams.set('q', q);
    endpoint.searchParams.set('quotesCount', '10');
    endpoint.searchParams.set('newsCount', '0');
    endpoint.searchParams.set('enableFuzzyQuery', 'false');
    const response = await fetch(endpoint, {
      signal: controller.signal,
      headers: { Accept: 'application/json', 'User-Agent': 'CrisisTwin/1.0 symbol-search' },
      cache: 'no-store',
    });
    if (!response.ok) {
      const localMatches = searchLocalCatalog(q);
      if (localMatches.length) {
        return Response.json({
          results: localMatches,
          cached: false,
          fallback: true,
          source: 'Local reference directory',
          note: 'Yahoo Finance search unavailable; showing local directory matches.',
        });
      }
      const status = response.status === 429 ? 429 : 502;
      return Response.json(
        {
          error:
            status === 429
              ? 'Stock search is rate limited. Enter the ticker manually or try again shortly.'
              : 'Stock search provider is temporarily unavailable.',
          results: [],
          fallback: true,
        },
        { status }
      );
    }
    const data = await response.json();
    const results = (Array.isArray(data?.quotes) ? data.quotes : [])
      .map(normalizeResult)
      .filter(Boolean)
      .slice(0, 10);
    if (!results.length) {
      const localMatches = searchLocalCatalog(q);
      if (localMatches.length) {
        return Response.json({
          results: localMatches,
          cached: false,
          fallback: true,
          source: 'Local reference directory',
        });
      }
    }
    cache.set(key, { results, expires: Date.now() + CACHE_TTL_MS });
    if (cache.size > 250) {
      const firstKey = cache.keys().next().value;
      if (firstKey) cache.delete(firstKey);
    }
    return Response.json({
      results,
      cached: false,
      source: 'Yahoo Finance symbol search (unofficial endpoint)',
      note: 'Coverage is not guaranteed. Confirm the exchange and symbol before saving.',
    });
  } catch (error) {
    const localMatches = searchLocalCatalog(q);
    if (localMatches.length) {
      return Response.json({
        results: localMatches,
        cached: false,
        fallback: true,
        source: 'Local reference directory',
      });
    }
    return Response.json(
      {
        error:
          error?.name === 'AbortError'
            ? 'Stock search timed out. Enter the ticker manually.'
            : 'Stock search failed. Enter the ticker manually.',
        results: [],
        fallback: true,
      },
      { status: 502 }
    );
  } finally {
    clearTimeout(timeout);
  }
}
