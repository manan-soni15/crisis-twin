import { fetchYahooQuoteForTicker } from '@/lib/server/portfolio';

export async function GET(request) {
  const url = new URL(request.url);
  const symbol = String(url.searchParams.get('symbol') || '').trim();
  if (!symbol) {
    return Response.json({ error: 'Query parameter ?symbol= is required.' }, { status: 400 });
  }
  const quote = await fetchYahooQuoteForTicker(symbol);
  if (!quote) {
    return Response.json(
      { error: `No live quote found for '${symbol}'.`, symbol },
      { status: 404 }
    );
  }
  return Response.json({
    ...quote,
    source: 'Yahoo Finance (15m delayed/indicative)',
  });
}
