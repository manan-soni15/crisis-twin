import { readStore, now } from '@/lib/server/store';
import { buildPortfolioSnapshot } from '@/lib/server/portfolio';
import { runQuantSimulation } from '@/lib/server/quant-engine';

const SCENARIO_SHOCKS = {
  'oil-rate': [
    [
      { factor: 'oil_price', change_pct: 25 },
      { factor: 'policy_rate', change_bps: 100 },
    ],
    [
      { factor: 'oil_price', change_pct: 35 },
      { factor: 'policy_rate', change_bps: 125 },
      { factor: 'volatility', change_pct: 30 },
    ],
    [
      { factor: 'oil_price', change_pct: 20 },
      { factor: 'policy_rate', change_bps: 75 },
    ],
  ],
  recession: [
    [
      { factor: 'broad_equity', change_pct: -7 },
      { factor: 'volatility', change_pct: 25 },
    ],
    [
      { factor: 'broad_equity', change_pct: -12 },
      { factor: 'volatility', change_pct: 40 },
    ],
    [
      { factor: 'broad_equity', change_pct: -5 },
      { factor: 'policy_rate', change_bps: -50 },
    ],
  ],
  'flash-crash': [
    [
      { factor: 'broad_equity', change_pct: -11 },
      { factor: 'volatility', change_pct: 60 },
    ],
    [
      { factor: 'broad_equity', change_pct: -15 },
      { factor: 'volatility', change_pct: 75 },
    ],
    [
      { factor: 'broad_equity', change_pct: -7 },
      { factor: 'volatility', change_pct: 35 },
    ],
  ],
};

const SCENARIO_IDS = new Set(Object.keys(SCENARIO_SHOCKS));

export async function GET() {
  const db = readStore();
  const history = Array.isArray(db.drill_results) ? db.drill_results.slice(0, 20) : [];
  return Response.json({
    history,
    total: Array.isArray(db.drill_results) ? db.drill_results.length : 0,
  });
}

export async function POST(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'A JSON request body is required.' }, { status: 400 });
  }
  const scenarioId = String(body?.scenario_id || '');
  if (!SCENARIO_IDS.has(scenarioId)) {
    return Response.json({ error: 'Choose a supported crisis drill scenario.' }, { status: 400 });
  }

  const db = readStore();
  const snapshot = buildPortfolioSnapshot(db);
  if (snapshot.holdings.length === 0 && snapshot.cash_balance <= 0) {
    return Response.json(
      { error: 'No saved portfolio data is available. Add holdings or cash before starting a drill.' },
      { status: 409 }
    );
  }

  const largest = [...snapshot.holdings].sort((a, b) => (b.value || 0) - (a.value || 0))[0];
  const roundLosses = SCENARIO_SHOCKS[scenarioId].map((shocks) => {
    if (!snapshot.holdings.length) return -3.5;
    const sim = runQuantSimulation(snapshot, {
      scenario_name: scenarioId,
      shocks,
      horizon_days: 10,
    });
    return sim?.expected_move_pct ?? -4.0;
  });

  return Response.json({
    drill_id: `drill-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    scenario_id: scenarioId,
    started_at: now(),
    round_losses: roundLosses,
    portfolio: {
      portfolio_value: snapshot.portfolio_value,
      cash_balance: snapshot.cash_balance,
      largest_holding: largest?.name || null,
      largest_holding_weight_pct: largest?.weight ?? 0,
      holding_count: snapshot.holdings.length,
      price_status: snapshot.price_status,
      price_as_of: snapshot.price_as_of,
      price_note: snapshot.valuation_note,
    },
    data_quality: snapshot.price_status,
    scoring_method: 'transparent-decision-rubric-v1',
  });
}
