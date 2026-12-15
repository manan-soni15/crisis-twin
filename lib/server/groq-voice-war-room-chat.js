import { readStore } from './store.js';
import { buildPortfolioSnapshot } from './portfolio.js';
import { runQuantSimulation } from './quant-engine.js';
import { parseScenarioRules } from './scenario-parser.js';

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const MODEL_DEFAULT = 'openai/gpt-oss-20b';
const MAX_TOOL_ROUNDS = 4;
const json = (data, status = 200) => Response.json(data, { status });
const numeric = (value, fallback = 0) => {
  const valueAsNumber = Number(value);
  return Number.isFinite(valueAsNumber) ? valueAsNumber : fallback;
};
const money = (value) => `₹${Math.round(value).toLocaleString('en-IN')}`;
const fmtPct = (value) => `${Number(value) >= 0 ? '+' : ''}${Number(value).toFixed(2)}%`;

const MODELS_CASCADE = Array.from(
  new Set([process.env.GROQ_MODEL || MODEL_DEFAULT, 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-120b'])
);

function compactContext(portfolio, db) {
  const recentRuns = (Array.isArray(db?.runs) ? db.runs : []).slice(0, 5).map((run) => ({
    id: run.id,
    scenario: run.scenario_name,
    horizon_days: run.horizon_days,
    estimated_portfolio_move_pct: run.expected_move_pct,
    p05: run.p05,
    p95: run.p95,
    confidence: run.confidence || 'low',
    model: run.model_version,
    created_at: run.created_at,
  }));
  const savedProfile = (Array.isArray(db?.profiles) ? db.profiles : []).find(
    (x) => x.user_id === 'user_default'
  );
  return {
    portfolio,
    recent_simulations: recentRuns,
    risk_profile: savedProfile
      ? {
          comfort_threshold_pct: savedProfile.comfort_threshold_pct,
          breaking_point_pct: savedProfile.breaking_point_pct,
          reaction_style: savedProfile.reaction_style,
        }
      : null,
  };
}

function toolSpecs() {
  return [
    {
      type: 'function',
      function: {
        name: 'get_portfolio_summary',
        description:
          'Return the current saved portfolio value, cash, equity value, unrealized P/L, and allocation. Use for questions about the user portfolio.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
      },
    },
    {
      type: 'function',
      function: {
        name: 'get_holding_details',
        description: 'Get exact details of a holding by ticker or name fragment from the saved portfolio.',
        parameters: {
          type: 'object',
          properties: { query: { type: 'string', description: 'Holding name or ticker to look up' } },
          required: ['query'],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'get_sector_exposure',
        description: 'Calculate portfolio exposure by the saved sector labels, using stored market values.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
      },
    },
    {
      type: 'function',
      function: {
        name: 'get_simulation_history',
        description: 'Return recent saved crisis simulation runs and their methodology/confidence.',
        parameters: {
          type: 'object',
          properties: { limit: { type: 'integer', minimum: 1, maximum: 5 } },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'get_risk_profile',
        description: 'Return the user saved risk tolerance thresholds and reaction style.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
      },
    },
    {
      type: 'function',
      function: {
        name: 'run_stress_test',
        description:
          'Run a transparent heuristic stress test against the current holdings. Use when the user asks what-if/scenario-impact questions. Results are illustrative and not forecasts.',
        parameters: {
          type: 'object',
          properties: {
            factor: {
              type: 'string',
              enum: ['oil_price', 'policy_rate', 'usd_inr', 'volatility', 'geopolitical_risk', 'broad_equity'],
            },
            change_pct: {
              type: 'number',
              description:
                'Percent change for oil_price, usd_inr, volatility, geopolitical_risk, or broad_equity.',
            },
            change_bps: {
              type: 'number',
              description: 'Basis-point change for policy_rate. Positive means rates rise.',
            },
            horizon_days: { type: 'integer', minimum: 1, maximum: 90 },
          },
          required: ['factor'],
          additionalProperties: false,
        },
      },
    },
  ];
}

function runTool(name, args, portfolio, db) {
  if (name === 'get_portfolio_summary') {
    return {
      ...portfolio,
      allocation_pct: {
        equities: portfolio.portfolio_value
          ? Number(((portfolio.total_equity_value / portfolio.portfolio_value) * 100).toFixed(2))
          : 0,
        cash: portfolio.portfolio_value
          ? Number(((portfolio.cash_balance / portfolio.portfolio_value) * 100).toFixed(2))
          : 0,
      },
      currency: 'INR',
      price_warning: portfolio.valuation_note,
    };
  }
  if (name === 'get_holding_details') {
    const query = String(args.query || '').toLowerCase().trim();
    const matches = portfolio.holdings.filter(
      (h) => h.name.toLowerCase().includes(query) || h.ticker.toLowerCase().includes(query)
    );
    return {
      matches,
      message: matches.length
        ? portfolio.valuation_note
        : `No saved holding matched '${query}'.`,
    };
  }
  if (name === 'get_sector_exposure') {
    const buckets = new Map();
    for (const h of portfolio.holdings) {
      buckets.set(h.sector, (buckets.get(h.sector) || 0) + Number(h.value || 0));
    }
    return {
      sectors: [...buckets.entries()]
        .map(([sector, value]) => ({
          sector,
          market_value: Number(value.toFixed(2)),
          pct_of_total: portfolio.portfolio_value
            ? Number(((value / portfolio.portfolio_value) * 100).toFixed(2))
            : 0,
        }))
        .sort((a, b) => b.market_value - a.market_value),
      price_warning: portfolio.valuation_note,
    };
  }
  if (name === 'get_simulation_history') {
    const limit = Math.max(1, Math.min(5, Math.floor(numeric(args.limit, 5))));
    return {
      simulations: (Array.isArray(db.runs) ? db.runs : []).slice(0, limit).map((run) => ({
        id: run.id,
        scenario: run.scenario_name,
        horizon_days: run.horizon_days,
        expected_move_pct: run.expected_move_pct,
        p05: run.p05,
        p95: run.p95,
        confidence: run.confidence || 'low',
        model: run.model_version,
        created_at: run.created_at,
        per_holding: safeJson(run.per_holding_json),
      })),
      note: 'Saved results use sector-sensitivity heuristics, not calibrated forecasts.',
    };
  }
  if (name === 'get_risk_profile') {
    const saved = (Array.isArray(db.profiles) ? db.profiles : []).find(
      (p) => p.user_id === 'user_default'
    );
    return saved
      ? {
          configured: true,
          comfort_threshold_pct: saved.comfort_threshold_pct,
          breaking_point_pct: saved.breaking_point_pct,
          reaction_style: saved.reaction_style,
        }
      : {
          configured: false,
          note: 'No risk profile has been saved yet.',
        };
  }
  if (name === 'run_stress_test') return runStressTest(args, portfolio, db);
  return { error: `Unknown tool: ${name}` };
}

function safeJson(value) {
  if (typeof value !== 'string') return value ?? null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function runStressTest(args, portfolio, db) {
  if (!portfolio.holdings.length) {
    return { error: 'Your portfolio has no holdings yet. Import or add holdings first.' };
  }
  const horizon = Math.max(1, Math.min(90, Math.floor(numeric(args.horizon_days, 10))));
  const riskProfile = (Array.isArray(db?.profiles) ? db.profiles : []).find(
    (p) => p.user_id === 'user_default'
  );

  // Support multi-factor shocks array when invoked locally
  if (Array.isArray(args.shocks) && args.shocks.length > 0) {
    const primary = args.shocks[0];
    const factor = String(primary.factor || 'multi_factor');
    const changeVal =
      factor === 'policy_rate' ? numeric(primary.change_bps, 0) : numeric(primary.change_pct, 0);
    const sim = runQuantSimulation(
      portfolio,
      {
        scenario_name: args.scenario_name || 'Multi-factor stress test',
        shocks: args.shocks,
        horizon_days: horizon,
      },
      { riskProfile }
    );
    return formatSimToStressSummary(factor, changeVal, horizon, portfolio, sim, 'Applies Crisis Twin multi-factor sector sensitivities and horizon scaling.');
  }

  const factor = args.factor;
  let shockEntry = null;
  let changeVal = 0;
  let assumption = '';

  if (factor === 'policy_rate') {
    if (args.change_bps === undefined || !Number.isFinite(Number(args.change_bps))) {
      return { error: 'Provide change_bps for a policy-rate scenario.' };
    }
    changeVal = Number(args.change_bps);
    shockEntry = { factor: 'policy_rate', change_bps: changeVal };
    assumption =
      'Uses the calibrated Crisis Twin factor-sensitivity engine for policy-rate transmission across sectors.';
  } else if (
    ['oil_price', 'usd_inr', 'volatility', 'geopolitical_risk', 'broad_equity'].includes(factor)
  ) {
    if (args.change_pct === undefined || !Number.isFinite(Number(args.change_pct))) {
      return { error: `Provide change_pct for a ${factor} scenario.` };
    }
    changeVal = Number(args.change_pct);
    shockEntry = { factor, change_pct: changeVal };
    assumption =
      factor === 'broad_equity'
        ? 'Applies a beta-weighted broad-equity shock to each saved equity holding; cash is unchanged.'
        : `Uses the calibrated Crisis Twin factor-sensitivity engine for ${factor} across sectors.`;
  } else {
    return { error: 'Unsupported factor. No stress test was executed.' };
  }

  const sim = runQuantSimulation(
    portfolio,
    {
      scenario_name: `${factor.replace('_', ' ')} (${
        factor === 'policy_rate' ? `${changeVal} bps` : `${changeVal}%`
      })`,
      shocks: [shockEntry],
      horizon_days: horizon,
    },
    { riskProfile }
  );

  return formatSimToStressSummary(factor, changeVal, horizon, portfolio, sim, assumption);
}

function formatSimToStressSummary(factor, changeVal, horizon, portfolio, sim, assumption) {
  const holdingResults = sim.per_holding.map((h) => ({
    id: h.id,
    name: h.name,
    ticker: h.ticker,
    sector: h.sector,
    weight: h.weight,
    weight_pct: Number(Number(h.weight || 0).toFixed(2)),
    beta: h.beta,
    current_value: h.current_value,
    impact_pct: h.impact_pct,
    estimated_pnl_inr: Number(h.value_delta.toFixed(2)),
  }));

  const summary = stressSummary(factor, changeVal, horizon, portfolio, holdingResults, assumption);
  return {
    ...summary,
    confidence: sim.confidence || 'low',
    scenario_name: sim.scenario_name,
    expected_move_pct: sim.expected_move_pct,
    after_fix_pct: sim.after_fix_pct,
    p05: sim.p05,
    p95: sim.p95,
    cvar95: sim.cvar95,
    survival_score: sim.survival_score,
    hidden_risk: sim.hidden_risk,
    fix_description: sim.fix_description,
    in_fitted_range: sim.in_fitted_range,
    profile_check: sim.profile_check || null,
  };
}

function stressSummary(factor, change, horizon, portfolio, holdings, assumption) {
  const changeKey = factor === 'policy_rate' ? `${change} bps` : `${change}%`;
  const delta = holdings.reduce((sum, h) => sum + h.estimated_pnl_inr, 0);
  const resultingValue = portfolio.portfolio_value + delta;
  const totalMovePct = portfolio.portfolio_value ? (delta / portfolio.portfolio_value) * 100 : 0;
  return {
    factor,
    shock: changeKey,
    horizon_days: horizon,
    current_portfolio_value_inr: Number(portfolio.portfolio_value.toFixed(2)),
    estimated_pnl_inr: Number(delta.toFixed(2)),
    estimated_portfolio_move_pct: Number(totalMovePct.toFixed(3)),
    estimated_portfolio_value_after_scenario_inr: Number(resultingValue.toFixed(2)),
    largest_negative_contributors: [...holdings]
      .sort((a, b) => a.estimated_pnl_inr - b.estimated_pnl_inr)
      .slice(0, 3),
    holding_impacts: holdings,
    confidence: 'low',
    methodology: 'heuristic_scenario_not_forecast',
    assumption,
    price_warning: portfolio.valuation_note,
  };
}

function answerLocallyWithTools(rawMessage, portfolio, db) {
  const message = String(rawMessage || '').trim();
  const lower = message.toLowerCase();

  // 1. Stress test / what-if scenario parsing
  const parsedScenario = parseScenarioRules(message);
  if (
    parsedScenario &&
    /\b(simulat|stress|scenario|what if|what happens|if |drop|rise|surge|spike|crash|hike|cut|shock|recession|stagflation|oil|crude|rate|rupee|vix|war|conflict|sanctions|bank)\b/i.test(
      lower
    )
  ) {
    const stressResult = runStressTest(
      {
        shocks: parsedScenario.shocks,
        horizon_days: parsedScenario.horizon_days,
        scenario_name: parsedScenario.scenario_name,
      },
      portfolio,
      db
    );
    if (stressResult.error) {
      return {
        who: 'Crisis Twin AI',
        text: stressResult.error,
        source: 'local-engine',
        model: 'deterministic-quant-engine',
        portfolio_context_loaded: true,
        price_status: portfolio.price_status,
        tool_calls: ['run_stress_test'],
      };
    }
    const sorted = [...stressResult.holding_impacts].sort(
      (a, b) => a.estimated_pnl_inr - b.estimated_pnl_inr
    );
    const moversText = sorted
      .slice(0, 4)
      .map((h) => `${h.name} (${fmtPct(h.impact_pct)}, ${money(h.estimated_pnl_inr)})`)
      .join('; ');
    const profileLine = stressResult.profile_check
      ? ` Risk profile check: ${stressResult.profile_check.status_note}`
      : '';
    const text = [
      `Scenario: ${stressResult.scenario_name} over ${stressResult.horizon_days} days.`,
      `Estimated portfolio move is ${fmtPct(stressResult.expected_move_pct)} (${money(
        stressResult.estimated_pnl_inr
      )}), taking portfolio value from ${money(
        stressResult.current_portfolio_value_inr
      )} to ${money(stressResult.estimated_portfolio_value_after_scenario_inr)}.`,
      `Likely 5th to 95th percentile range is ${fmtPct(stressResult.p05)} to ${fmtPct(
        stressResult.p95
      )} with a survival score of ${stressResult.survival_score}/100 (${stressResult.confidence} confidence).`,
      moversText ? `Key holding impacts: ${moversText}.` : '',
      stressResult.fix_description ? `Suggested mitigation: ${stressResult.fix_description}` : '',
      profileLine,
      'Note: Uses Crisis Twin deterministic sector-sensitivity heuristics, not a live forecast.',
    ]
      .filter(Boolean)
      .join(' ');

    return {
      who: 'Crisis Twin AI',
      text,
      source: 'local-engine',
      model: 'deterministic-quant-engine',
      portfolio_context_loaded: true,
      price_status: portfolio.price_status,
      tool_calls: ['run_stress_test'],
      result: stressResult,
    };
  }

  // 2. Holding specific lookup
  const matchedHolding = portfolio.holdings.find(
    (h) =>
      lower.includes(h.name.toLowerCase()) ||
      (h.ticker && lower.includes(h.ticker.replace(/\.[A-Z]+$/i, '').toLowerCase()))
  );
  if (matchedHolding) {
    const details = runTool('get_holding_details', { query: matchedHolding.ticker || matchedHolding.name }, portfolio, db);
    const h = details.matches[0];
    const pnlText =
      h.unrealized_pnl === null
        ? 'unrealized P/L unavailable'
        : `unrealized P/L ${money(h.unrealized_pnl)} (${fmtPct(h.return_pct || 0)})`;
    return {
      who: 'Crisis Twin AI',
      text: `${h.name} (${h.ticker}) is in the ${h.sector} sector: ${h.quantity} shares (${h.available_quantity} available), current price ${money(h.current_price || 0)}, market value ${money(h.value || 0)} (${h.weight}% of portfolio), ${pnlText}, beta ${h.beta}. ${portfolio.valuation_note}`,
      source: 'local-engine',
      model: 'deterministic-quant-engine',
      portfolio_context_loaded: true,
      price_status: portfolio.price_status,
      tool_calls: ['get_holding_details'],
    };
  }

  // 3. Sector / concentration / risk analysis
  if (/\b(concentration|sector|diversif|biggest risk|hidden risk|overweight|exposure)\b/i.test(lower)) {
    const exposure = runTool('get_sector_exposure', {}, portfolio, db);
    if (!exposure.sectors.length) {
      return {
        who: 'Crisis Twin AI',
        text: 'Your portfolio currently has no equity holdings to evaluate concentration risk. Add or import holdings on the Holdings page.',
        source: 'local-engine',
        model: 'deterministic-quant-engine',
        portfolio_context_loaded: true,
        price_status: portfolio.price_status,
        tool_calls: ['get_sector_exposure'],
      };
    }
    const topSector = exposure.sectors[0];
    const topHolding = portfolio.holdings[0];
    const sectorList = exposure.sectors
      .map((s) => `${s.sector}: ${s.pct_of_total}% (${money(s.market_value)})`)
      .join('; ');
    return {
      who: 'Crisis Twin AI',
      text: `Your largest sector concentration is ${topSector.sector} at ${topSector.pct_of_total}% of total portfolio (${money(topSector.market_value)}), and your largest single holding is ${topHolding.name} at ${topHolding.weight}% (${money(topHolding.value || 0)}). Full breakdown: ${sectorList}. ${topSector.pct_of_total >= 35 ? 'Consider trimming concentrated weights or adding uncorrelated defensive exposure.' : 'Sector weights are reasonably distributed.'}`,
      source: 'local-engine',
      model: 'deterministic-quant-engine',
      portfolio_context_loaded: true,
      price_status: portfolio.price_status,
      tool_calls: ['get_sector_exposure', 'get_portfolio_summary'],
    };
  }

  // 4. Simulation history / comparison
  if (/\b(history|previous|last run|last simulation|compare|audit|saved runs)\b/i.test(lower)) {
    const history = runTool('get_simulation_history', { limit: 3 }, portfolio, db);
    if (!history.simulations.length) {
      return {
        who: 'Crisis Twin AI',
        text: 'No crisis simulations have been saved yet. Ask me to run an oil, rate, or market-crash shock against your portfolio.',
        source: 'local-engine',
        model: 'deterministic-quant-engine',
        portfolio_context_loaded: true,
        price_status: portfolio.price_status,
        tool_calls: ['get_simulation_history'],
      };
    }
    const items = history.simulations
      .map(
        (s) =>
          `${s.scenario} (${s.horizon_days || 10}d): expected ${
            s.expected_move_pct == null ? 'N/A' : fmtPct(s.expected_move_pct)
          }, confidence ${s.confidence}`
      )
      .join('; ');
    return {
      who: 'Crisis Twin AI',
      text: `Here are your most recent saved runs: ${items}.`,
      source: 'local-engine',
      model: 'deterministic-quant-engine',
      portfolio_context_loaded: true,
      price_status: portfolio.price_status,
      tool_calls: ['get_simulation_history'],
    };
  }

  // 5. Risk profile query
  if (/\b(risk profile|tolerance|breaking point|comfort|reaction)\b/i.test(lower)) {
    const prof = runTool('get_risk_profile', {}, portfolio, db);
    return {
      who: 'Crisis Twin AI',
      text: prof.configured
        ? `Your saved risk profile sets a comfort threshold of ${prof.comfort_threshold_pct}%, a breaking point of ${prof.breaking_point_pct}%, and a stated reaction style of "${prof.reaction_style}".`
        : 'You have not configured a risk profile yet. Visit the Risk Profile page to save your comfort and breaking-point thresholds.',
      source: 'local-engine',
      model: 'deterministic-quant-engine',
      portfolio_context_loaded: true,
      price_status: portfolio.price_status,
      tool_calls: ['get_risk_profile'],
    };
  }

  // 6. Default portfolio overview + capabilities guidance
  const summary = runTool('get_portfolio_summary', {}, portfolio, db);
  const holdingsLine = summary.holdings.length
    ? summary.holdings
        .slice(0, 4)
        .map((h) => `${h.name} (${h.weight}%, ${money(h.value || 0)})`)
        .join('; ')
    : 'no holdings saved yet';
  return {
    who: 'Crisis Twin AI',
    text: `Your portfolio totals ${money(summary.portfolio_value)} (${money(
      summary.total_equity_value
    )} in equities and ${money(summary.cash_balance)} in cash). Top positions: ${holdingsLine}. You can ask me to simulate any macro shock (such as "what if oil jumps 25% and rates rise 100 bps?"), inspect sector concentration, or review recent runs.`,
    source: 'local-engine',
    model: 'deterministic-quant-engine',
    portfolio_context_loaded: true,
    price_status: portfolio.price_status,
    tool_calls: ['get_portfolio_summary'],
  };
}

function makeMessages(body, portfolio, db) {
  const context = compactContext(portfolio, db);
  const system = `You are Crisis Twin's institutional portfolio intelligence strategist in the Voice War Room. Answer in concise spoken-friendly language.
Formatting rules: do not output Markdown tables or vertical-pipe table syntax; explain comparisons with short spoken bullet points or clear phrases that sound natural when read aloud. Avoid decorative Markdown asterisks or bold spam.

INDIAN MACROECONOMIC INSIGHTS:
- Dalal Street & NIFTY dynamics: Indian equity markets are heavily influenced by crude oil (India imports ~85% of crude in USD, widening CAD and pressuring INR), RBI MPC repo rate decisions (affecting auto retail loans and bank NIMs), and domestic institutional SIP support (~₹20,000+ Cr monthly domestic mutual fund inflows).
- Export hedges: IT (Infosys, TCS) and US-generic pharma (Sun Pharma) benefit from rupee depreciation, offering natural hedges against imported inflation.
- Upstream energy: Reliance Industries captures Gross Refining Margin (GRM) expansion when global crack spreads widen.

You may call server-side tools to retrieve portfolio data, risk profile, and run deterministic illustrative stress tests. Use tool results as the authority for numbers; never invent holdings, prices, allocations, P&L, historical returns, correlations, market news, or live quotes. Current saved portfolio context: ${JSON.stringify(context)}. Portfolio currency is INR. Never execute trades or claim to access brokers.`;
  const prior = (Array.isArray(body?.history) ? body.history : [])
    .slice(-10)
    .map((item) => ({
      role:
        item?.role === 'assistant' || item?.who === 'Crisis Twin AI' || item?.who === 'Crisis Twin'
          ? 'assistant'
          : 'user',
      content: String(item?.text || '').slice(0, 1800),
    }))
    .filter((item) => item.content.trim());
  return [
    { role: 'system', content: system },
    ...prior,
    { role: 'user', content: String(body?.message || '').trim().slice(0, 4000) },
  ];
}

async function callGroq(messages, tools, apiKey, model) {
  const response = await fetch(GROQ_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      messages,
      ...(Array.isArray(tools) && tools.length ? { tools, tool_choice: 'auto' } : {}),
      temperature: 0.2,
      max_tokens: 900,
    }),
    signal: AbortSignal.timeout(25000),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = String(payload?.error?.message || `HTTP ${response.status}`);
    const status = response.status === 429 ? 429 : 502;
    throw Object.assign(new Error(`Groq returned HTTP ${response.status}: ${detail}`), { status });
  }
  const message = payload?.choices?.[0]?.message;
  if (!message) throw Object.assign(new Error('Groq returned an empty response.'), { status: 502 });
  return { message, model: payload.model || model };
}

export async function answerWithGroq(body) {
  if (!String(body?.message || '').trim()) return json({ error: 'Please provide a question.' }, 400);
  let db;
  try {
    db = readStore();
  } catch (error) {
    console.error('[voice-war-room] portfolio store read failed:', error);
    return json(
      {
        error:
          'Crisis Twin could not read data/crisis-twin.json. Check the file is valid JSON and writable.',
      },
      500
    );
  }
  const portfolio = buildPortfolioSnapshot(db);
  const apiKey = String(process.env.GROQ_API_KEY || '').trim();

  if (!apiKey || apiKey.includes('INSERT_YOUR_KEY_HERE')) {
    return json(answerLocallyWithTools(body.message, portfolio, db));
  }

  const tools = toolSpecs();

  for (const modelCandidate of MODELS_CASCADE) {
    const messages = makeMessages(body, portfolio, db);
    try {
      let modelUsed = modelCandidate;
      let portfolioStressResult = null;
      const executedToolNames = [];
      for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
        const result = await callGroq(messages, tools, apiKey, modelCandidate);
        modelUsed = result.model;
        const assistantMessage = result.message;
        messages.push({
          role: 'assistant',
          content: assistantMessage.content || null,
          ...(assistantMessage.tool_calls?.length
            ? { tool_calls: assistantMessage.tool_calls }
            : {}),
        });
        if (!assistantMessage.tool_calls?.length) {
          const answer = String(assistantMessage.content || '').trim();
          if (!answer) throw new Error('Groq returned no text.');
          return json({
            who: 'Crisis Twin AI',
            text: answer,
            source: 'groq',
            model: modelUsed,
            portfolio_context_loaded: true,
            price_status: portfolio.price_status,
            tool_calls: [...executedToolNames],
            ...(portfolioStressResult ? { result: portfolioStressResult } : {}),
          });
        }
        for (const call of assistantMessage.tool_calls.slice(0, 4)) {
          const name = call?.function?.name;
          let args = {};
          try {
            args = JSON.parse(call?.function?.arguments || '{}');
          } catch {
            args = {};
          }
          const toolResult = runTool(name, args, portfolio, db);
          executedToolNames.push(name);
          if (
            name === 'run_stress_test' &&
            toolResult &&
            toolResult.methodology === 'heuristic_scenario_not_forecast' &&
            !toolResult.error
          ) {
            portfolioStressResult = toolResult;
          }
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            name,
            content: JSON.stringify(toolResult),
          });
        }
      }
      messages.push({
        role: 'system',
        content:
          'Tool call limit reached. Summarize only the tool results already returned. Do not call more tools or invent missing data.',
      });
      const final = await callGroq(messages, [], apiKey, modelCandidate);
      const answer = String(final.message.content || '').trim();
      if (!answer) throw new Error('Groq reached its tool-call limit without returning a final answer.');
      return json({
        who: 'Crisis Twin AI',
        text: answer,
        source: 'groq',
        model: final.model || modelCandidate,
        portfolio_context_loaded: true,
        price_status: portfolio.price_status,
        tool_calls: [...executedToolNames],
        tool_round_limit_reached: true,
        ...(portfolioStressResult ? { result: portfolioStressResult } : {}),
      });
    } catch (error) {
      console.warn(
        `[voice-war-room] Attempt with ${modelCandidate} failed:`,
        error?.message || error
      );
    }
  }

  // Deterministic local fallback when all remote LLM attempts fail
  return json(answerLocallyWithTools(body.message, portfolio, db));
}

export async function handleGroqVoiceWarRoomChat(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Request body must be valid JSON.' }, 400);
  }
  return answerWithGroq(body);
}

export async function handleGroqChatBody(body) {
  return answerWithGroq(body);
}
