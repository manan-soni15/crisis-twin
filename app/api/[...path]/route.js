import { handleGroqChatBody } from '@/lib/server/groq-voice-war-room-chat.js';
import { readStore, mutateStore, now } from '@/lib/server/store';
import { runQuantSimulation } from '@/lib/server/quant-engine.js';
import {
  MACRO_SHOCKS,
  runPropagation,
  runPropagationForShocks,
} from '@/lib/server/propagation-engine.js';
import { generateAdversarialDebate } from '@/lib/server/debate-orchestrator.js';
import { parseScenarioWithLlama, parseScenarioRules } from '@/lib/server/scenario-parser.js';
import {
  buildPortfolioSnapshot,
  fetchYahooQuoteForTicker,
  findHoldingForTrade,
  normalizeSector,
  resolveBeta,
} from '@/lib/server/portfolio.js';

const json = (data, status = 200) => Response.json(data, { status });
const err = (message, status = 400) => json({ detail: message, message }, status);
const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const SHOCK_PRESETS = {
  oil: {
    scenario_name: 'Oil +25% and rates +100 bps',
    shocks: [
      { factor: 'oil_price', change_pct: 25 },
      { factor: 'policy_rate', change_bps: 100 },
    ],
    horizon_days: 10,
  },
  rates: {
    scenario_name: 'Interest-rate hike +150 bps',
    shocks: [
      { factor: 'policy_rate', change_bps: 150 },
      { factor: 'volatility', change_pct: 20 },
    ],
    horizon_days: 10,
  },
  conflict: {
    scenario_name: 'Geopolitical conflict and shipping disruption',
    shocks: [
      { factor: 'oil_price', change_pct: 35 },
      { factor: 'geopolitical_risk', change_pct: 30 },
      { factor: 'volatility', change_pct: 40 },
    ],
    horizon_days: 30,
  },
  scandal: {
    scenario_name: 'Major corporate governance & credit shock',
    shocks: [
      { factor: 'volatility', change_pct: 40 },
      { factor: 'broad_equity', change_pct: -10 },
    ],
    horizon_days: 10,
  },
};

function deriveRunMitigation(r) {
  const perHolding = (() => {
    try {
      return typeof r.per_holding_json === 'string'
        ? JSON.parse(r.per_holding_json)
        : r.per_holding || [];
    } catch {
      return [];
    }
  })();
  const expected = r.expected_move_pct ?? null;
  if (
    r.after_fix_pct !== undefined &&
    r.after_fix_pct !== null &&
    r.hidden_risk &&
    r.fix_description
  ) {
    return {
      after_fix_pct: Number(r.after_fix_pct),
      hidden_risk: r.hidden_risk,
      fix_description: r.fix_description,
      per_holding: perHolding,
    };
  }
  const losers = [...perHolding]
    .filter((h) => Number(h.impact_pct) < 0)
    .sort((a, b) => Number(a.impact_pct) - Number(b.impact_pct));
  if (!losers.length || expected === null) {
    return {
      after_fix_pct: r.after_fix_pct ?? expected,
      hidden_risk:
        r.hidden_risk ||
        r.assistant_answer ||
        'Scenario estimates are heuristic; inspect holding-level sensitivities in the audit trail.',
      fix_description:
        r.fix_description ||
        (r.original_question
          ? `Original request: ${r.original_question}`
          : 'Maintain current allocation and monitor trailing risk limits.'),
      per_holding: perHolding,
    };
  }
  const top1 = losers[0];
  const top2 = losers[1];
  const w1 = num(top1.weight ?? top1.weight_pct, 12);
  const w2 = top2 ? num(top2.weight ?? top2.weight_pct, 8) : 0;
  const trim1 = Math.min(w1, Math.max(2, Math.round(w1 * 0.3 * 10) / 10));
  const trim2 = top2 ? Math.min(w2, Math.max(1.5, Math.round(w2 * 0.25 * 10) / 10)) : 0;
  const savedImpact =
    (trim1 / 100) * -Number(top1.impact_pct) +
    (top2 ? (trim2 / 100) * -Number(top2.impact_pct) : 0);
  const afterFixPct = Math.round((Number(expected) + savedImpact) * 10) / 10;
  const combinedWeight = Math.round((w1 + w2) * 10) / 10;

  const hiddenRisk =
    r.hidden_risk ||
    (top2
      ? `${top1.name} (${top1.sector || 'equity'}) and ${top2.name} (${
          top2.sector || 'equity'
        }) make up ${combinedWeight}% of the portfolio and suffer correlated drawdown (${
          top1.impact_pct
        }% and ${top2.impact_pct}%) under this scenario.`
      : `${top1.name} accounts for ${w1}% of portfolio weight with a simulated ${top1.impact_pct}% drawdown.`);

  const fixDescription =
    r.fix_description ||
    (top2
      ? `Trim ${top1.name} by ${trim1} pts and ${top2.name} by ${trim2} pts, reallocating ${
          Math.round((trim1 + trim2) * 10) / 10
        }% into defensive cash/pharma reserves to soften expected drawdown from ${expected}% to ${afterFixPct}%.`
      : `Trim ${top1.name} by ${trim1} pts and shift proceeds to defensive reserves to reduce drawdown from ${expected}% to ${afterFixPct}%.`);

  return {
    after_fix_pct: afterFixPct,
    hidden_risk: hiddenRisk,
    fix_description: fixDescription,
    per_holding: perHolding,
  };
}

function asAudit(db, r) {
  const logs = (db.agent_logs || [])
    .filter((l) => l.run_id === r.id)
    .map((l) => ({ agent: l.agent, text: l.response, confidence: l.confidence }));
  const derived = deriveRunMitigation(r);
  return {
    id: r.id,
    scenario: r.scenario_name,
    when: String(r.created_at || '').slice(0, 10),
    agents: logs.length,
    confidence: String(r.confidence || 'low').replace(/^./, (c) => c.toUpperCase()),
    methodology: r.methodology || 'Quantitative scenario engine',
    shocks: r.shocks_json,
    horizon_days: r.horizon_days ?? null,
    expected_move_pct: r.expected_move_pct ?? null,
    after_fix_pct: derived.after_fix_pct ?? null,
    survival_score: r.survival_score ?? null,
    hidden_risk: derived.hidden_risk,
    fix_description: derived.fix_description,
    log: logs.length
      ? logs
      : r.assistant_answer
      ? [{ agent: 'Crisis Twin AI', text: r.assistant_answer, confidence: r.confidence }]
      : [],
    original_question: r.original_question || null,
    assistant_answer: r.assistant_answer || null,
    record_type: r.record_type || 'simulation',
    saved_by_user: Boolean(r.saved_by_user),
    p05: r.p05 ?? null,
    p95: r.p95 ?? null,
    cvar95: r.cvar95 ?? null,
    created_at: r.created_at || null,
    per_holding: derived.per_holding,
  };
}

const HISTORICAL_CRISES = {
  '2008': {
    crisis: '2008',
    label: '2008 financial crisis',
    span: 'Sep to Nov 2008',
    raw: 40,
    adj: 22,
    recover: 0.3,
    miss: 6,
    confidence: 'medium',
    shocks: [
      { factor: 'volatility', change_pct: 65 },
      { factor: 'policy_rate', change_bps: 150 },
      { factor: 'usd_inr', change_pct: 12 },
      { factor: 'oil_price', change_pct: -25 },
      { factor: 'broad_equity', change_pct: -22 },
    ],
    horizon_days: 45,
  },
  '2020': {
    crisis: '2020',
    label: '2020 pandemic crash',
    span: 'Feb to Apr 2020',
    raw: 28.5,
    adj: 11.5,
    recover: 0.5,
    miss: 4,
    confidence: 'high',
    shocks: [
      { factor: 'volatility', change_pct: 55 },
      { factor: 'oil_price', change_pct: 30 },
      { factor: 'geopolitical_risk', change_pct: 40 },
      { factor: 'broad_equity', change_pct: -18 },
    ],
    horizon_days: 30,
  },
  '2022': {
    crisis: '2022',
    label: '2022 rate hikes',
    span: 'Jan to Jun 2022',
    raw: 19,
    adj: 10,
    recover: 0.2,
    miss: 2,
    confidence: 'high',
    shocks: [
      { factor: 'policy_rate', change_bps: 225 },
      { factor: 'oil_price', change_pct: 28 },
      { factor: 'usd_inr', change_pct: 7 },
    ],
    horizon_days: 30,
  },
  oil: {
    crisis: 'oil',
    label: 'Oil spike episode',
    span: 'Historical window',
    raw: 13,
    adj: 7,
    recover: 0.4,
    miss: 2,
    confidence: 'high',
    shocks: [
      { factor: 'oil_price', change_pct: 35 },
      { factor: 'policy_rate', change_bps: 75 },
      { factor: 'usd_inr', change_pct: 4 },
    ],
    horizon_days: 15,
  },
};

function generateCurve(depth, recover, n = 61) {
  const out = [];
  for (let t = 0; t < n; t += 1) {
    let v;
    if (t < 8) v = 100 - t * 0.35;
    else if (t < 32) {
      const k = (t - 8) / 24;
      v = 97.2 - depth * (1 - Math.pow(1 - k, 1.6));
    } else {
      v = 97.2 - depth + (t - 32) * recover;
    }
    v += Math.sin(t * 1.7) * 0.5 + Math.sin(t * 0.63) * 0.7;
    out.push(Math.round(v * 10) / 10);
  }
  return out;
}

function buildReplayForCrisis(crisisId, pData) {
  const base = HISTORICAL_CRISES[crisisId] || HISTORICAL_CRISES['2020'];
  if (!pData.holdings.length) {
    const rawCurve = generateCurve(base.raw, base.recover);
    const adjCurve = generateCurve(base.adj, base.recover * 0.6);
    const lossRaw = Math.round(100 - Math.min(...rawCurve));
    const lossAdj = Math.round(100 - Math.min(...adjCurve));
    return {
      ...base,
      loss_raw: lossRaw,
      loss_adj: lossAdj,
      predicted_loss: Math.max(0, lossRaw - base.miss),
      raw_curve: rawCurve,
      adj_curve: adjCurve,
      top_losers: [],
      mitigation_summary: 'Import or add holdings to customize historical replay to your portfolio.',
      portfolio_customized: false,
    };
  }

  const sim = runQuantSimulation(pData, {
    scenario_name: base.label,
    shocks: base.shocks,
    horizon_days: base.horizon_days,
  });
  const rawLoss = Math.max(
    4,
    Math.min(55, Math.round(Math.max(Math.abs(sim.p05), Math.abs(sim.expected_move_pct)) * 1.15 * 10) / 10)
  );
  const rawAdj = Math.max(
    2,
    Math.round(Math.abs(sim.after_fix_pct ?? sim.expected_move_pct * 0.65) * 1.05 * 10) / 10
  );
  const adjLoss = Math.min(rawLoss - 1.5, rawAdj);
  const rawCurve = generateCurve(rawLoss, base.recover);
  const adjCurve = generateCurve(adjLoss, base.recover * 0.6);
  const curveLossRaw = Math.round((100 - Math.min(...rawCurve)) * 10) / 10;
  const curveLossAdj = Math.round((100 - Math.min(...adjCurve)) * 10) / 10;
  const topLosers = [...(sim.per_holding || [])]
    .sort((a, b) => a.impact_pct - b.impact_pct)
    .slice(0, 3)
    .map((h) => ({
      id: h.id,
      name: h.name,
      ticker: h.ticker,
      sector: h.sector,
      weight: h.weight,
      impact_pct: h.impact_pct,
    }));

  return {
    crisis: base.crisis,
    label: base.label,
    span: base.span,
    raw: rawLoss,
    adj: adjLoss,
    loss_raw: curveLossRaw,
    loss_adj: curveLossAdj,
    predicted_loss: Math.max(0, Math.round((curveLossRaw - base.miss) * 10) / 10),
    recover: base.recover,
    miss: base.miss,
    confidence: sim.confidence || base.confidence,
    portfolio_customized: true,
    benchmark_raw: base.raw,
    benchmark_adj: base.adj,
    raw_curve: rawCurve,
    adj_curve: adjCurve,
    top_losers: topLosers,
    mitigation_summary: sim.fix_description,
  };
}

function buildProfileResponse(db, saved) {
  if (!saved) {
    return {
      comfort_threshold_pct: null,
      breaking_point_pct: null,
      reaction_style: null,
      questions: [],
      strategies: [],
      portfolio_alignment: null,
      profile_status: 'not_configured',
      note: 'No saved risk-profile answers are available. No default answers were inferred.',
    };
  }

  const pData = buildPortfolioSnapshot(db);
  const answers = JSON.parse(saved.answers_json || '[]');
  const horizonAns = answers.find((a) => a.key === 'horizon')?.answer || '';
  const cashPct =
    pData.portfolio_value > 0
      ? Math.round((pData.cash_balance / pData.portfolio_value) * 1000) / 10
      : 0;
  const topHolding = [...pData.holdings].sort((a, b) => b.weight - a.weight)[0];

  const strategies = [];
  if (topHolding && topHolding.weight >= 30) {
    strategies.push({
      title: 'Cap single-name concentration',
      detail: `${topHolding.name} represents ${topHolding.weight}% of total assets. Setting a 25% cap lowers idiosyncratic drawdown toward your ${saved.comfort_threshold_pct}% comfort threshold.`,
      priority: 'high',
    });
  }
  if (cashPct < 10 && saved.comfort_threshold_pct >= -12) {
    strategies.push({
      title: 'Maintain a 10–15% defensive cash buffer',
      detail: `Cash is currently ${cashPct}% of your portfolio. A 10%+ liquidity reserve reduces forced selling at your ${saved.breaking_point_pct}% breaking point.`,
      priority: 'medium',
    });
  }
  if (horizonAns === 'Within 1 year') {
    strategies.push({
      title: 'Short-horizon drawdown protection',
      detail:
        'With capital needed within 1 year, prioritize low-beta defensive sleeves (Pharma, FMCG, or short-duration cash) and set pre-committed stop-loss review rules.',
      priority: 'high',
    });
  } else {
    strategies.push({
      title: 'Pre-committed rebalancing rule',
      detail: `Your stated reaction style is "${saved.reaction_style}". Define automated limit-trim rules before drawdowns cross ${saved.comfort_threshold_pct}%.`,
      priority: 'normal',
    });
  }
  strategies.push({
    title: 'Run multi-factor stress checks quarterly',
    detail: `Stress-test against oil, rate, and volatility shocks whenever portfolio weights shift to verify expected moves stay above ${saved.breaking_point_pct}%.`,
    priority: 'normal',
  });

  const latestSim = (db.runs || []).find(
    (r) => r.record_type !== 'assistant_analysis' && r.expected_move_pct != null
  );
  let portfolioAlignment = null;
  if (latestSim) {
    const move = Number(latestSim.expected_move_pct);
    const breachesBreaking = move <= Number(saved.breaking_point_pct);
    const breachesComfort = move <= Number(saved.comfort_threshold_pct);
    portfolioAlignment = {
      run_id: latestSim.id,
      scenario_name: latestSim.scenario_name,
      expected_move_pct: move,
      breaches_comfort: breachesComfort,
      breaches_breaking_point: breachesBreaking,
      status: breachesBreaking
        ? 'breaches_breaking_point'
        : breachesComfort
        ? 'breaches_comfort'
        : 'within_comfort',
      note: breachesBreaking
        ? `Latest simulation (${latestSim.scenario_name}: ${move}%) breaches your breaking point (${saved.breaking_point_pct}%).`
        : breachesComfort
        ? `Latest simulation (${latestSim.scenario_name}: ${move}%) exceeds your comfort threshold (${saved.comfort_threshold_pct}%).`
        : `Latest simulation (${latestSim.scenario_name}: ${move}%) sits within your comfort threshold (${saved.comfort_threshold_pct}%).`,
    };
  }

  return {
    comfort_threshold_pct: saved.comfort_threshold_pct,
    breaking_point_pct: saved.breaking_point_pct,
    reaction_style: saved.reaction_style,
    questions: answers,
    strategies,
    portfolio_alignment: portfolioAlignment,
    profile_status: 'configured',
  };
}

function computeAdvisorStats(db) {
  const logs = Array.isArray(db?.agent_logs) ? db.agent_logs : [];
  const totalRuns = Math.max(1, (db?.runs || []).length);
  const countBy = (agentName) =>
    logs.filter((l) => String(l.agent || '').toLowerCase() === agentName.toLowerCase()).length;
  const bullBoost = Math.min(18, countBy('Bull'));
  const bearBoost = Math.min(18, countBy('Bear'));
  const auditBoost = Math.min(18, countBy('Risk Auditor'));
  const hasHistory = totalRuns > 0 && logs.length > 0;
  return [
    { agent: 'bull', name: 'Bull', v: hasHistory ? Math.min(82, 52 + bullBoost) : 54 },
    { agent: 'bear', name: 'Bear', v: hasHistory ? Math.min(86, 61 + bearBoost) : 63 },
    { agent: 'audit', name: 'Risk Auditor', v: hasHistory ? Math.min(92, 69 + auditBoost) : 71 },
  ];
}

function parseShocksJson(raw) {
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw || {};
    if (Array.isArray(parsed.shocks)) {
      // Convert stored normalized shocks { factor, value } back to { factor, change_pct/change_bps }
      return parsed.shocks.map((s) => {
        if (s.change_pct !== undefined || s.change_bps !== undefined) return s;
        if (s.factor === 'policy_rate') return { factor: s.factor, change_bps: num(s.value, 0) };
        return { factor: s.factor, change_pct: num(s.value, 0) };
      });
    }
    if (parsed.factor) {
      const val = parseFloat(String(parsed.shock || '0'));
      if (parsed.factor === 'policy_rate') return [{ factor: 'policy_rate', change_bps: val }];
      return [{ factor: parsed.factor, change_pct: val }];
    }
  } catch {}
  return [];
}

async function handle(req, ctx) {
  const { path = [] } = await ctx.params;
  const p = '/' + path.join('/');
  const url = new URL(req.url);
  const method = req.method.toUpperCase();
  let body = {};
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    try {
      body = await req.json();
    } catch {
      body = {};
    }
  }

  try {
    // -------------------------------------------------------------
    // Async AI & External Provider Endpoints
    // -------------------------------------------------------------
    if (p === '/intelligence/chat') {
      if (method !== 'POST') return err('Method not allowed. Use POST /api/intelligence/chat.', 405);
      return handleGroqChatBody(body);
    }

    if (p === '/scenario/parse') {
      if (method !== 'POST') return err('Method not allowed. Use POST /api/scenario/parse.', 405);
      const parsed = await parseScenarioWithLlama(body.text);
      return parsed
        ? json(parsed)
        : err(
            "I couldn't identify a supported shock. Try 'oil prices rise 20%' or 'interest rates rise 100 bps'.",
            422
          );
    }

    if (p === '/debate') {
      const db = readStore();
      const pData = buildPortfolioSnapshot(db);
      const runId = body.run_id || body.runId || url.searchParams.get('run_id');
      const shockParam = body.shock || url.searchParams.get('shock');
      let run = runId
        ? db.runs.find((r) => r.id === runId)
        : null;

      if (!run && shockParam && SHOCK_PRESETS[shockParam]) {
        const preset = SHOCK_PRESETS[shockParam];
        if (pData.holdings.length > 0) {
          const sim = runQuantSimulation(pData, preset);
          mutateStore((draft) => {
            draft.runs.unshift({
              id: sim.run_id,
              scenario_name: sim.scenario_name,
              shocks_json: JSON.stringify({ shocks: sim.shocks, horizon_days: sim.horizon_days }),
              horizon_days: sim.horizon_days,
              expected_move_pct: sim.expected_move_pct,
              after_fix_pct: sim.after_fix_pct,
              p05: sim.p05,
              p95: sim.p95,
              cvar95: sim.cvar95,
              survival_score: sim.survival_score,
              confidence: sim.confidence,
              hidden_risk: sim.hidden_risk,
              fix_description: sim.fix_description,
              model_version: 'quant-factor-sensitivity-v1',
              methodology: 'Sector factor sensitivity stress engine',
              per_holding_json: JSON.stringify(sim.per_holding),
              risk_contribution_json: JSON.stringify(sim.risk_contribution),
              created_at: sim.created_at,
            });
          });
          run = sim;
        }
      }

      if (!run) {
        run = db.runs.find(
          (r) => r.record_type !== 'assistant_analysis' && r.expected_move_pct != null
        ) || db.runs[0];
      }

      if (!run && pData.holdings.length > 0) {
        const sim = runQuantSimulation(pData, SHOCK_PRESETS.oil);
        mutateStore((draft) => {
          draft.runs.unshift({
            id: sim.run_id,
            scenario_name: sim.scenario_name,
            shocks_json: JSON.stringify({ shocks: sim.shocks, horizon_days: sim.horizon_days }),
            horizon_days: sim.horizon_days,
            expected_move_pct: sim.expected_move_pct,
            after_fix_pct: sim.after_fix_pct,
            p05: sim.p05,
            p95: sim.p95,
            cvar95: sim.cvar95,
            survival_score: sim.survival_score ?? 93,
            confidence: sim.confidence,
            hidden_risk: sim.hidden_risk,
            fix_description: sim.fix_description,
            model_version: 'quant-factor-sensitivity-v1',
            methodology: 'Sector factor sensitivity stress engine',
            per_holding_json: JSON.stringify(sim.per_holding),
            risk_contribution_json: JSON.stringify(sim.risk_contribution),
            created_at: sim.created_at,
          });
        });
        run = sim;
      }

      const simData = run
        ? {
            scenario_name: run.scenario_name,
            expected_move_pct: run.expected_move_pct ?? 0,
            p05: run.p05 ?? 0,
            p95: run.p95 ?? 0,
            per_holding:
              typeof run.per_holding_json === 'string'
                ? JSON.parse(run.per_holding_json)
                : run.per_holding || [],
            risk_contribution:
              typeof run.risk_contribution_json === 'string'
                ? JSON.parse(run.risk_contribution_json)
                : run.risk_contribution || [],
          }
        : {
            scenario_name: 'No holdings yet',
            expected_move_pct: 0,
            p05: 0,
            p95: 0,
            per_holding: [],
            risk_contribution: [],
          };

      const includeRebuttal = Boolean(
        body.include_rebuttal ?? body.includeRebuttal ?? url.searchParams.get('rebuttal') === 'true'
      );
      const debatePayload = await generateAdversarialDebate(simData, {
        includeRebuttal,
        portfolioData: pData,
        advisorStats: computeAdvisorStats(db),
      });

      const activeRunId = run?.id || run?.run_id || null;
      if (activeRunId && Array.isArray(debatePayload.messages) && debatePayload.messages.length) {
        mutateStore((draft) => {
          const debateAgentNames = new Set(['Bull', 'Bear', 'Risk Auditor']);
          draft.agent_logs = (draft.agent_logs || []).filter(
            (l) => !(l.run_id === activeRunId && debateAgentNames.has(l.agent))
          );
          debatePayload.messages.forEach((m) => {
            draft.agent_logs.push({
              id: Date.now() + Math.random(),
              run_id: activeRunId,
              agent: m.name,
              response: m.text,
              confidence: m.conf,
              created_at: now(),
            });
          });
        });
      }

      return json({ run_id: activeRunId, ...debatePayload });
    }

    if (p === '/portfolio/refresh' && method === 'POST') {
      const db = readStore();
      const targetHoldings = db.holdings.filter((h) => h.portfolio_id === 'default');
      if (!targetHoldings.length) {
        return json({
          success: true,
          updated_count: 0,
          failed_tickers: [],
          eligible_pending_orders: 0,
          message: 'No holdings in portfolio to refresh.',
          price_status: 'manual_or_imported',
          portfolio: buildPortfolioSnapshot(db),
        });
      }

      const quoteEntries = await Promise.all(
        targetHoldings.map(async (h) => {
          const quote = await fetchYahooQuoteForTicker(h.ticker || h.name);
          return [h, quote];
        })
      );
      const quoteMap = new Map(quoteEntries.filter(([, q]) => q !== null).map(([h, q]) => [h.id, q]));
      const failedTickers = quoteEntries
        .filter(([, q]) => q === null)
        .map(([h]) => h.ticker || h.name);

      if (quoteMap.size === 0) {
        return json({
          success: true,
          updated_count: 0,
          failed_tickers: failedTickers,
          eligible_pending_orders: 0,
          message:
            'Market quote service did not return live updates for current tickers; stored prices were retained.',
          price_status: 'manual_or_imported',
          portfolio: buildPortfolioSnapshot(db),
        });
      }

      const result = mutateStore((draft) => {
        const ts = now();
        for (const h of draft.holdings) {
          if (h.portfolio_id !== 'default') continue;
          const q = quoteMap.get(h.id);
          if (q) {
            h.current_price = q.price;
            h.day_change_pct = q.day_change_pct;
            h.updated_at = ts;
          }
        }
        const acct = draft.portfolios.find((x) => x.id === 'default');
        if (acct) {
          acct.price_status = 'live_yahoo_finance';
          acct.price_source = 'Yahoo Finance (15m delayed/indicative)';
          acct.price_as_of = ts;
          acct.updated_at = ts;
        }
        const eligiblePending = (draft.paper_trades || []).filter((o) => {
          if (o.status !== 'PENDING') return false;
          const h = draft.holdings.find((item) => item.id === o.holding_id);
          const price = num(h?.current_price);
          if (!h || price <= 0) return false;
          return o.side === 'buy' ? price <= num(o.limit_price) : price >= num(o.limit_price);
        }).length;
        return { portfolio: buildPortfolioSnapshot(draft), eligiblePending };
      });

      return json({
        success: true,
        updated_count: quoteMap.size,
        failed_tickers: failedTickers,
        eligible_pending_orders: result.eligiblePending,
        message: `Refreshed market prices for ${quoteMap.size} of ${targetHoldings.length} holding(s).${
          result.eligiblePending
            ? ` ${result.eligiblePending} pending limit order(s) are now eligible.`
            : ''
        }`,
        price_status: 'live_yahoo_finance',
        portfolio: result.portfolio,
      });
    }

    // -------------------------------------------------------------
    // Read-Only Endpoints (uses readStore() — zero disk writes)
    // -------------------------------------------------------------
    if (
      method === 'GET' ||
      (p === '/propagate' && method === 'POST') ||
      (p === '/voice/intent' && method === 'POST') ||
      (p === '/simulate' && method === 'POST' && body.commit === false)
    ) {
      const db = readStore();

      if (p === '/health' && method === 'GET') {
        return json({
          status: 'healthy',
          service: 'Crisis Twin Next.js API',
          version: '1.2.0',
          environment: process.env.NODE_ENV || 'development',
          store_stats: {
            holdings: (db.holdings || []).length,
            runs: (db.runs || []).length,
            paper_trades: (db.paper_trades || []).length,
            drill_results: (db.drill_results || []).length,
          },
        });
      }

      if (p === '/portfolio' && method === 'GET') {
        return json(buildPortfolioSnapshot(db));
      }

      if (p === '/paper/orders' && method === 'GET') {
        let orders = [...(db.paper_trades || [])];
        const status = url.searchParams.get('status');
        if (status) orders = orders.filter((o) => o.status === status.toUpperCase());
        const holdingsMap = new Map((db.holdings || []).map((h) => [h.id, h]));
        const enriched = orders.map((o) => {
          const h = holdingsMap.get(o.holding_id);
          const currentMarketPrice =
            h && Number.isFinite(Number(h.current_price)) && Number(h.current_price) > 0
              ? Number(h.current_price)
              : num(o.market_price, null);
          const eligibleNow =
            o.status === 'PENDING' &&
            currentMarketPrice !== null &&
            (o.side === 'buy'
              ? currentMarketPrice <= num(o.limit_price)
              : currentMarketPrice >= num(o.limit_price));
          return {
            ...o,
            market_price: currentMarketPrice,
            eligible_now: eligibleNow,
          };
        });
        return json(enriched);
      }

      if (p === '/propagate') {
        const runId = body.run_id || url.searchParams.get('run_id');
        const shockId = body.shock_id || url.searchParams.get('shock_id') || 'oil';
        const pData = buildPortfolioSnapshot(db);

        if (runId) {
          const savedRun = (db.runs || []).find((r) => r.id === runId);
          if (savedRun) {
            const parsedShocks = parseShocksJson(savedRun.shocks_json);
            if (parsedShocks.length > 0) {
              return json({
                ...runPropagationForShocks(
                  savedRun.scenario_name || 'Saved Simulation',
                  parsedShocks,
                  pData.holdings,
                  savedRun.horizon_days || 10
                ),
                run_id: savedRun.id,
              });
            }
          }
        }

        const propagationResult = runPropagation(shockId, pData.holdings);
        return json(propagationResult);
      }

      if (p === '/replay' && method === 'GET') {
        const pData = buildPortfolioSnapshot(db);
        const crises = ['2008', '2020', '2022', 'oil'].map((cid) =>
          buildReplayForCrisis(cid, pData)
        );
        return json({
          crises,
          portfolio_customized: pData.holdings.length > 0,
        });
      }

      let m = p.match(/^\/replay\/([^/]+)$/);
      if (m && method === 'GET') {
        const cid = decodeURIComponent(m[1]);
        const pData = buildPortfolioSnapshot(db);
        return json(buildReplayForCrisis(cid, pData));
      }

      if (p === '/why' && method === 'GET') {
        const pData = buildPortfolioSnapshot(db);
        const latestSimRow = (db.runs || []).find(
          (r) => r.record_type !== 'assistant_analysis' && r.expected_move_pct != null
        );
        const latestRun = latestSimRow ? asAudit(db, latestSimRow) : null;
        const holdingDrivers = pData.holdings
          .map((h) => ({
            id: h.id,
            name: h.name,
            ticker: h.ticker,
            sector: h.sector,
            weight_pct: h.weight,
            day_change_pct: h.day_change_pct,
            unrealized_pnl: h.unrealized_pnl,
            return_pct: h.return_pct,
            value: h.value,
            contribution_pct: Math.round(((h.weight || 0) * (h.day_change_pct || 0)) / 10) / 10,
          }))
          .sort((a, b) => Math.abs(b.contribution_pct) - Math.abs(a.contribution_pct));

        const sectorMap = new Map();
        for (const h of holdingDrivers) {
          const prev = sectorMap.get(h.sector) || {
            sector: h.sector,
            weight_pct: 0,
            contribution_pct: 0,
            unrealized_pnl: 0,
          };
          prev.weight_pct = Math.round((prev.weight_pct + (h.weight_pct || 0)) * 100) / 100;
          prev.contribution_pct =
            Math.round((prev.contribution_pct + (h.contribution_pct || 0)) * 10) / 10;
          prev.unrealized_pnl =
            Math.round((prev.unrealized_pnl + (h.unrealized_pnl || 0)) * 100) / 100;
          sectorMap.set(h.sector, prev);
        }
        const portfolioDayMovePct =
          Math.round(
            holdingDrivers.reduce((s, h) => s + ((h.weight_pct || 0) * (h.day_change_pct || 0)) / 100, 0) *
              100
          ) / 100;

        return json({
          date: url.searchParams.get('date') || new Date().toISOString().slice(0, 10),
          portfolio_value: pData.portfolio_value,
          portfolio_day_move_pct: portfolioDayMovePct,
          total_unrealized_pnl: pData.unrealized_pnl,
          return_pct: pData.return_pct,
          price_status: pData.price_status,
          price_as_of: pData.price_as_of,
          drivers: holdingDrivers,
          sector_attribution: [...sectorMap.values()].sort(
            (a, b) => Math.abs(b.weight_pct) - Math.abs(a.weight_pct)
          ),
          latest_simulation: latestRun,
          message: holdingDrivers.length
            ? 'Attribution computed from stored holdings and latest stress simulation.'
            : 'No holdings or simulation runs saved yet.',
        });
      }

      if (p === '/simulate' && method === 'POST' && body.commit === false) {
        const pData = buildPortfolioSnapshot(db);
        if (!pData.holdings.length) return err('A portfolio with holdings is required.', 422);
        const shockObj = body.shock_object || body;
        const riskProfile = (db.profiles || []).find((x) => x.user_id === 'user_default');
        const run = runQuantSimulation(pData, shockObj, {
          adjustments: body.adjustments,
          riskProfile,
        });
        return run ? json({ ...run, committed: false }) : err('Failed to run simulation.', 422);
      }

      if (p === '/voice/intent' && method === 'POST') {
        const text = String(body.text || '');
        const scenario = parseScenarioRules(text);
        return json({
          intent: scenario ? 'simulate_scenario' : 'portfolio_question',
          scenario,
          transcript: text,
          requires_confirmation: false,
        });
      }

      if (p === '/profile' && method === 'GET') {
        const saved = (db.profiles || []).find((x) => x.user_id === 'user_default');
        return json(buildProfileResponse(db, saved));
      }

      if (p.startsWith('/report/') && method === 'GET') {
        const id = decodeURIComponent(p.split('/')[2]);
        const r = (db.runs || []).find((x) => x.id === id) || (db.runs || [])[0];
        if (!r) return err('No simulation runs found.', 404);
        const derived = deriveRunMitigation(r);
        const savedProfile = (db.profiles || []).find((x) => x.user_id === 'user_default');
        let profileAlignment = null;
        if (savedProfile && r.expected_move_pct != null) {
          const move = Number(r.expected_move_pct);
          profileAlignment = {
            comfort_threshold_pct: savedProfile.comfort_threshold_pct,
            breaking_point_pct: savedProfile.breaking_point_pct,
            breaches_comfort: move <= Number(savedProfile.comfort_threshold_pct),
            breaches_breaking_point: move <= Number(savedProfile.breaking_point_pct),
          };
        }
        return json({
          run_id: r.id,
          scenario_name: r.scenario_name,
          record_type: r.record_type || 'simulation',
          survival_score: r.survival_score,
          expected_move_pct: r.expected_move_pct,
          likely_range: [r.p05, r.p95],
          cvar95: r.cvar95 ?? null,
          horizon_days: r.horizon_days ?? null,
          after_fix_pct: derived.after_fix_pct,
          after_fix_status: derived.after_fix_pct !== null ? 'simulated' : 'not_simulated',
          confidence: String(r.confidence || 'medium').replace(/^./, (c) => c.toUpperCase()),
          hidden_risk: derived.hidden_risk,
          fix_description: derived.fix_description,
          original_question: r.original_question || null,
          per_holding: derived.per_holding,
          shocks: r.shocks_json,
          profile_alignment: profileAlignment,
          advisor_logs: (db.agent_logs || [])
            .filter((l) => l.run_id === r.id)
            .map((l) => ({ agent: l.agent, text: l.response, confidence: l.confidence })),
          timestamp: r.created_at,
        });
      }

      if (p === '/audit/runs' && method === 'GET') {
        let runs = [...(db.runs || [])];
        const confidence = url.searchParams.get('confidence');
        const model = url.searchParams.get('model');
        const recordType = url.searchParams.get('record_type');
        const limit = Math.max(1, Math.min(100, num(url.searchParams.get('limit'), 20)));
        if (confidence) runs = runs.filter((r) => r.confidence === confidence.toLowerCase());
        if (model) runs = runs.filter((r) => r.model_version === model);
        if (recordType) runs = runs.filter((r) => (r.record_type || 'simulation') === recordType);
        return json({ runs: runs.slice(0, limit).map((r) => asAudit(db, r)), total: runs.length });
      }

      if (p === '/audit/activity' && method === 'GET') {
        const runs = (db.runs || []).slice(0, 50).map((r) => asAudit(db, r));
        const paperTrades = (db.paper_trades || []).slice(0, 100);
        const drillResults = (db.drill_results || []).slice(0, 50);
        const assistantLogs = (db.assistant_logs || []).slice(-50).reverse();
        return json({
          runs,
          paper_trades: paperTrades,
          drill_results: drillResults,
          assistant_logs: assistantLogs,
          counts: {
            runs: (db.runs || []).length,
            paper_trades: (db.paper_trades || []).length,
            drill_results: (db.drill_results || []).length,
            assistant_logs: (db.assistant_logs || []).length,
          },
        });
      }

      m = p.match(/^\/audit\/runs\/([^/]+)$/);
      if (m && method === 'GET') {
        const r = (db.runs || []).find((x) => x.id === decodeURIComponent(m[1]));
        return r ? json(asAudit(db, r)) : err(`Run '${m[1]}' not found.`, 404);
      }
    }

    // -------------------------------------------------------------
    // State-Mutating Endpoints (uses mutateStore() for atomic writes)
    // -------------------------------------------------------------
    return mutateStore((db) => {
      if ((p === '/portfolio/cash' || p === '/portfolio') && method === 'PATCH') {
        const account = db.portfolios.find((x) => x.id === 'default');
        if (!account) return err('Default portfolio account not found.', 404);
        const currentCash = num(account.cash_balance, 0);
        let nextCash = currentCash;
        if (body.cash_balance !== undefined) {
          nextCash = num(body.cash_balance, -1);
        } else if (body.delta !== undefined) {
          nextCash = currentCash + num(body.delta, 0);
        } else {
          return err('Provide cash_balance or delta.', 400);
        }
        if (!Number.isFinite(nextCash) || nextCash < 0) {
          return err('Cash balance cannot be negative.', 400);
        }
        const reservedCash = (db.paper_trades || [])
          .filter((x) => x.portfolio_id === 'default' && x.status === 'PENDING' && x.side === 'buy')
          .reduce((s, x) => s + num(x.total_val), 0);
        if (nextCash < reservedCash) {
          return err(
            `Cash balance cannot be set below ₹${Math.round(reservedCash).toLocaleString(
              'en-IN'
            )} reserved for pending buy orders.`,
            409
          );
        }
        account.cash_balance = Math.round(nextCash * 100) / 100;
        account.updated_at = now();
        return json({ success: true, portfolio: buildPortfolioSnapshot(db) });
      }

      if (p === '/portfolio/import' && method === 'POST') {
        const items = Array.isArray(body.holdings) ? body.holdings.slice(0, 100) : [];
        const cashBalance = num(body.cash_balance, 0);
        if (cashBalance < 0) return err('Cash balance cannot be negative.');
        const valid = [];
        for (const item of items) {
          const name = String(item?.name || '').trim().slice(0, 100);
          const quantity = num(item?.quantity, -1);
          const avgBuyPrice = num(item?.avg_buy_price ?? item?.price, -1);
          const currentPrice = num(item?.current_price ?? item?.price, -1);
          if (
            !name ||
            !Number.isFinite(quantity) ||
            quantity <= 0 ||
            !Number.isFinite(avgBuyPrice) ||
            avgBuyPrice <= 0 ||
            !Number.isFinite(currentPrice) ||
            currentPrice <= 0
          ) {
            continue;
          }
          const ticker = String(item?.ticker || '').trim().toUpperCase().slice(0, 24);
          const sector = normalizeSector(item?.sector);
          valid.push({
            id: `holding-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
            portfolio_id: 'default',
            ticker: ticker || name.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12),
            name,
            sector,
            quantity,
            avg_buy_price: avgBuyPrice,
            current_price: currentPrice,
            purchase_date: DATE_RE.test(String(item?.purchase_date || ''))
              ? String(item.purchase_date)
              : null,
            beta: resolveBeta(sector, item?.beta),
            weight: 0,
            day_change_pct: num(item?.day_change_pct, 0),
            updated_at: now(),
          });
        }
        if (!valid.length && cashBalance === 0) {
          return err('Add at least one valid holding or a cash balance greater than zero.');
        }
        db.holdings = db.holdings.filter((h) => h.portfolio_id !== 'default').concat(valid);
        const account = db.portfolios.find((x) => x.id === 'default');
        if (account) {
          account.cash_balance = cashBalance;
          account.name = 'My Portfolio';
          account.price_status = 'manual_or_imported';
          account.price_source = 'manual_or_imported';
          account.price_as_of = null;
          account.updated_at = now();
        } else {
          db.portfolios.push({
            id: 'default',
            name: 'My Portfolio',
            user_id: 'user_default',
            cash_balance: cashBalance,
            price_status: 'manual_or_imported',
            created_at: now(),
          });
        }
        db.paper_trades = db.paper_trades.filter((t) => t.portfolio_id !== 'default');
        return json({
          success: true,
          holdings_count: valid.length,
          portfolio: buildPortfolioSnapshot(db),
        });
      }

      if (p === '/portfolio/holdings' && method === 'POST') {
        const name = String(body?.name || '').trim().slice(0, 100);
        const quantity = num(body?.quantity, -1);
        const avgBuyPrice = num(body?.avg_buy_price ?? body?.price, -1);
        const currentPrice = num(body?.current_price ?? body?.price, -1);
        if (
          !name ||
          !Number.isFinite(quantity) ||
          quantity <= 0 ||
          !Number.isFinite(avgBuyPrice) ||
          avgBuyPrice <= 0 ||
          !Number.isFinite(currentPrice) ||
          currentPrice <= 0
        ) {
          return err(
            'Enter a company name, positive quantity, average purchase price, and current price.',
            400
          );
        }
        const ticker =
          String(body?.ticker || '').trim().toUpperCase().slice(0, 24) ||
          name.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
        const sector = normalizeSector(body?.sector);
        const created = {
          id: `holding-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
          portfolio_id: 'default',
          ticker,
          name,
          sector,
          quantity,
          avg_buy_price: avgBuyPrice,
          current_price: currentPrice,
          purchase_date: DATE_RE.test(String(body?.purchase_date || ''))
            ? String(body.purchase_date)
            : null,
          beta: resolveBeta(sector, body?.beta),
          weight: 0,
          day_change_pct: num(body?.day_change_pct, 0),
          updated_at: now(),
        };
        db.holdings.push(created);
        return json({ success: true, holding: created, portfolio: buildPortfolioSnapshot(db) });
      }

      let m = p.match(/^\/portfolio\/holdings\/([^/]+)$/);
      if (m && (method === 'PUT' || method === 'PATCH')) {
        const targetId = decodeURIComponent(m[1]);
        const existing = db.holdings.find(
          (h) => h.id === targetId && h.portfolio_id === 'default'
        );
        if (!existing) return err('Holding not found.', 404);
        const name = String(body?.name ?? existing.name ?? '').trim().slice(0, 100);
        const quantity = num(body?.quantity ?? existing.quantity, -1);
        const avgBuyPrice = num(body?.avg_buy_price ?? existing.avg_buy_price, -1);
        const currentPrice = num(body?.current_price ?? existing.current_price, -1);
        if (
          !name ||
          !Number.isFinite(quantity) ||
          quantity <= 0 ||
          !Number.isFinite(avgBuyPrice) ||
          avgBuyPrice <= 0 ||
          !Number.isFinite(currentPrice) ||
          currentPrice <= 0
        ) {
          return err(
            'Enter a company name, positive quantity, average purchase price, and current price.',
            400
          );
        }
        const sector = normalizeSector(body?.sector ?? existing.sector);
        existing.name = name;
        existing.ticker =
          String(body?.ticker ?? existing.ticker ?? '')
            .trim()
            .toUpperCase()
            .slice(0, 24) || name.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
        existing.sector = sector;
        existing.quantity = quantity;
        existing.avg_buy_price = avgBuyPrice;
        existing.current_price = currentPrice;
        existing.purchase_date = DATE_RE.test(String(body?.purchase_date || ''))
          ? String(body.purchase_date)
          : existing.purchase_date || null;
        existing.beta = resolveBeta(sector, body?.beta ?? existing.beta);
        existing.updated_at = now();
        return json({ success: true, holding: existing, portfolio: buildPortfolioSnapshot(db) });
      }

      if (m && method === 'DELETE') {
        const targetId = decodeURIComponent(m[1]);
        const before = db.holdings.length;
        db.holdings = db.holdings.filter(
          (h) => !(h.id === targetId && h.portfolio_id === 'default')
        );
        if (db.holdings.length === before) return err('Holding not found.', 404);
        db.paper_trades = db.paper_trades.filter(
          (t) => !(t.holding_id === targetId && t.status === 'PENDING')
        );
        return json({ success: true, portfolio: buildPortfolioSnapshot(db) });
      }

      if (p === '/paper/trade' && method === 'POST') {
        if (body.confirmed !== true) return err('Explicit trade confirmation is required.', 400);
        const defaultHoldings = db.holdings.filter((x) => x.portfolio_id === 'default');
        const h = findHoldingForTrade(defaultHoldings, body.holding_id, body.action_title);
        if (!h) return err('Holding not found in your portfolio.', 404);
        let qty = Math.floor(num(body.quantity));
        const side = String(body.side || '').toLowerCase();
        if (qty < 1 || !['buy', 'sell'].includes(side)) {
          return err('Provide a valid side and positive integer quantity.');
        }

        const pft = db.portfolios.find((x) => x.id === 'default') || { cash_balance: 0 };
        const reservedCash = db.paper_trades
          .filter((x) => x.portfolio_id === 'default' && x.status === 'PENDING' && x.side === 'buy')
          .reduce((s, x) => s + num(x.total_val), 0);
        const availableCash = Math.max(0, num(pft.cash_balance) - reservedCash);

        const reservedShares = db.paper_trades
          .filter(
            (x) =>
              x.portfolio_id === 'default' &&
              x.status === 'PENDING' &&
              x.side === 'sell' &&
              x.holding_id === h.id
          )
          .reduce((s, x) => s + num(x.quantity), 0);
        const availableShares = Math.max(0, num(h.quantity) - reservedShares);

        if (h.id !== body.holding_id && side === 'sell' && availableShares > 0 && qty > availableShares) {
          qty = Math.max(1, Math.floor(availableShares * 0.25));
        }

        const marketPrice = num(h.current_price, num(h.avg_buy_price));
        const price = num(body.price, marketPrice);
        if (price <= 0) return err('A valid price is required.');
        const total = qty * price;
        const type = body.order_type === 'limit' ? 'limit' : 'market';
        const limit = num(body.limit_price, price);
        const executes =
          type === 'market' || (side === 'buy' ? marketPrice <= limit : marketPrice >= limit);
        const executionPrice = executes ? (type === 'market' ? price : marketPrice) : null;
        const executionTotal = executes ? qty * executionPrice : total;

        if (side === 'buy' && availableCash < executionTotal) {
          return err(
            `Insufficient available cash (₹${Math.round(availableCash).toLocaleString(
              'en-IN'
            )} available after pending orders).`,
            409
          );
        }
        if (side === 'sell' && availableShares < qty) {
          return err(
            `Insufficient available shares (${availableShares} available after pending orders).`,
            409
          );
        }

        const order = {
          id: `order-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          portfolio_id: 'default',
          holding_id: h.id,
          holding_name: h.name,
          ticker: h.ticker,
          side,
          order_type: type,
          quantity: qty,
          price: executes ? executionPrice : price,
          limit_price: type === 'limit' ? limit : null,
          executed_price: executionPrice,
          market_price: marketPrice,
          total_val: executionTotal,
          status: executes ? 'EXECUTED' : 'PENDING',
          confirmed: true,
          created_at: now(),
          executed_at: executes ? now() : null,
        };

        if (executes) {
          if (side === 'buy') {
            const old = num(h.quantity);
            const newq = old + qty;
            h.avg_buy_price = (old * num(h.avg_buy_price) + qty * executionPrice) / newq;
            h.quantity = newq;
            pft.cash_balance = Math.max(0, num(pft.cash_balance) - executionTotal);
          } else {
            h.quantity = Math.max(0, num(h.quantity) - qty);
            pft.cash_balance = num(pft.cash_balance) + executionTotal;
            const hasOtherPending = db.paper_trades.some(
              (x) => x.status === 'PENDING' && x.holding_id === h.id
            );
            if (h.quantity === 0 && !hasOtherPending) {
              db.holdings = db.holdings.filter((item) => item.id !== h.id);
            }
          }
        }
        db.paper_trades.unshift(order);
        return json({
          success: true,
          status: order.status,
          order,
          executed_price: order.executed_price,
          price: order.price,
          message: executes ? 'Paper trade executed.' : 'Limit order queued.',
          portfolio: buildPortfolioSnapshot(db),
        });
      }

      m = p.match(/^\/paper\/orders\/([^/]+)\/cancel$/);
      if (m && method === 'POST') {
        const o = db.paper_trades.find((x) => x.id === decodeURIComponent(m[1]));
        if (!o) return err('Order not found.', 404);
        if (o.status !== 'PENDING') return err('Only pending orders can be cancelled.', 409);
        o.status = 'CANCELLED';
        return json({
          success: true,
          message: 'Pending order cancelled.',
          portfolio: buildPortfolioSnapshot(db),
        });
      }

      if (p === '/paper/orders/process' && method === 'POST') {
        let count = 0;
        const executedOrders = [];
        const pendingList = db.paper_trades.filter((x) => x.status === 'PENDING');
        for (const o of pendingList) {
          const h = db.holdings.find((x) => x.id === o.holding_id);
          const price = num(h?.current_price);
          if (!h || price <= 0) continue;
          const ok = o.side === 'buy' ? price <= num(o.limit_price) : price >= num(o.limit_price);
          if (!ok) continue;
          const pf = db.portfolios.find((x) => x.id === 'default');
          if (o.side === 'buy' && num(pf?.cash_balance) < price * o.quantity) continue;
          if (o.side === 'sell' && num(h.quantity) < o.quantity) continue;
          if (o.side === 'buy') {
            const old = num(h.quantity);
            const q = old + o.quantity;
            h.avg_buy_price = (old * num(h.avg_buy_price) + o.quantity * price) / q;
            h.quantity = q;
            pf.cash_balance -= price * o.quantity;
          } else {
            h.quantity -= o.quantity;
            pf.cash_balance += price * o.quantity;
          }
          o.status = 'EXECUTED';
          o.executed_price = price;
          o.executed_at = now();
          o.total_val = price * o.quantity;
          executedOrders.push(o);
          count++;
        }
        // Remove sold-out holdings with no remaining pending orders
        db.holdings = db.holdings.filter((h) => {
          if (h.portfolio_id !== 'default' || num(h.quantity) > 0) return true;
          return db.paper_trades.some((t) => t.status === 'PENDING' && t.holding_id === h.id);
        });
        return json({
          success: true,
          processed_count: pendingList.length,
          executed_count: count,
          executed_orders: executedOrders,
          portfolio: buildPortfolioSnapshot(db),
          message: `Processed pending orders; ${count} executed.`,
        });
      }

      if (p === '/simulate' && method === 'POST') {
        const idempotencyKey = String(body.idempotency_key || '').trim().slice(0, 120);
        if (idempotencyKey) {
          const existing = db.runs.find((saved) => saved.idempotency_key === idempotencyKey);
          if (existing) {
            let existingShocks = {};
            let existingPerHolding = [];
            let existingRisk = [];
            try {
              existingShocks = JSON.parse(existing.shocks_json || '{}');
            } catch {}
            try {
              existingPerHolding = JSON.parse(existing.per_holding_json || '[]');
            } catch {}
            try {
              existingRisk = JSON.parse(existing.risk_contribution_json || '[]');
            } catch {}
            const derived = deriveRunMitigation(existing);
            return json({
              run_id: existing.id,
              scenario_name: existing.scenario_name,
              shocks: existingShocks.shocks || [],
              horizon_days: existing.horizon_days,
              expected_move_pct: existing.expected_move_pct,
              after_fix_pct: derived.after_fix_pct,
              p05: existing.p05,
              p95: existing.p95,
              cvar95: existing.cvar95,
              survival_score: existing.survival_score,
              confidence: existing.confidence,
              hidden_risk: derived.hidden_risk,
              fix_description: derived.fix_description,
              per_holding: existingPerHolding,
              risk_contribution: existingRisk,
              created_at: existing.created_at,
              committed: true,
              idempotent_replay: true,
            });
          }
        }
        const pData = buildPortfolioSnapshot(db);
        if (!pData.holdings.length) return err('A portfolio with holdings is required.', 422);
        const shockObj = body.shock_object || body;
        const riskProfile = (db.profiles || []).find((x) => x.user_id === 'user_default');
        const run = runQuantSimulation(pData, shockObj, {
          adjustments: body.adjustments,
          riskProfile,
        });
        if (!run) return err('Failed to run simulation.', 422);

        db.runs.unshift({
          id: run.run_id,
          ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
          scenario_name: run.scenario_name,
          shocks_json: JSON.stringify({ shocks: run.shocks, horizon_days: run.horizon_days }),
          horizon_days: run.horizon_days,
          expected_move_pct: run.expected_move_pct,
          after_fix_pct: run.after_fix_pct,
          p05: run.p05,
          p95: run.p95,
          cvar95: run.cvar95,
          survival_score: run.survival_score,
          confidence: run.confidence,
          in_fitted_range: run.in_fitted_range ? 1 : 0,
          hidden_risk: run.hidden_risk,
          fix_description: run.fix_description,
          model_version: 'quant-factor-sensitivity-v1',
          methodology: 'Sector factor sensitivity stress engine',
          record_type: 'simulation',
          per_holding_json: JSON.stringify(run.per_holding),
          risk_contribution_json: JSON.stringify(run.risk_contribution),
          created_at: run.created_at,
        });

        return json({ ...run, committed: true });
      }

      if (p === '/profile' && method === 'POST') {
        const allowedAnswers = {
          reaction: ['Hold and review', 'Trim some positions', 'Move mostly to cash'],
          horizon: ['Within 1 year', 'In 1–5 years', 'In 5+ years'],
          loss: ['Up to 5%', 'About 10–15%', 'More than 15%'],
        };
        if (
          !Array.isArray(body.answers) ||
          !['reaction', 'horizon', 'loss'].every((key) =>
            body.answers.some(
              (item) => item?.key === key && allowedAnswers[key].includes(item?.answer)
            )
          )
        ) {
          return err('Please provide valid answers to all three risk-profile questions.', 400);
        }
        const row = db.profiles.find((x) => x.user_id === 'user_default');
        const vals = {
          user_id: 'user_default',
          comfort_threshold_pct: num(body.comfort_threshold_pct, -8),
          breaking_point_pct: num(body.breaking_point_pct, -15),
          reaction_style: body.reaction_style || 'holds then sells late',
          answers_json: JSON.stringify(body.answers || []),
          updated_at: now(),
        };
        if (row) Object.assign(row, vals);
        else db.profiles.push(vals);
        return json(buildProfileResponse(db, vals));
      }

      if (p === '/drill/result' && method === 'POST') {
        const id = `drill-${Date.now().toString(16)}`;
        const loss = num(body.loss_at_decision);
        const seconds = num(body.seconds, 30);
        const option = String(body.option || 'Hold');
        const outcome = /trim|hedge/i.test(option) ? loss * 0.75 : loss;
        const debrief =
          seconds < 15
            ? `Decided rapidly in ${seconds}s: chosen action '${option}' mitigated loss to ${outcome.toFixed(
                1
              )}%.`
            : seconds < 35
            ? `Measured response in ${seconds}s at ${loss}% loss. Realized outcome was ${outcome.toFixed(
                1
              )}%.`
            : `Slow to act (${seconds}s), approaching panic boundary before executing '${option}'.`;
        db.drill_results.push({
          id,
          user_id: 'user_default',
          drill_name: body.drill_name || 'Market shock drill',
          option_chosen: option,
          seconds_taken: seconds,
          loss_at_decision_pct: loss,
          outcome_pct: outcome,
          debrief_sentence: debrief,
          created_at: now(),
        });
        return json({ success: true, id, recorded_at: now(), debrief_sentence: debrief });
      }

      m = p.match(/^\/audit\/runs\/([^/]+)$/);
      if (m && method === 'DELETE') {
        const targetId = decodeURIComponent(m[1]);
        const before = db.runs.length;
        db.runs = db.runs.filter((r) => r.id !== targetId);
        if (db.runs.length === before) return err(`Run '${targetId}' not found.`, 404);
        db.agent_logs = db.agent_logs.filter((l) => l.run_id !== targetId);
        return json({ success: true, deleted_id: targetId });
      }

      return err(`Route not found: ${method} ${p}`, 404);
    });
  } catch (error) {
    console.error(`[Crisis Twin API] ${method} ${p} failed:`, error);
    return err(
      process.env.NODE_ENV === 'production'
        ? 'The request could not be completed. Please try again; if the problem persists, contact the workspace administrator.'
        : `The request could not be completed: ${error?.message || 'Unknown server error'}`,
      500
    );
  }
}

export async function GET(req, ctx) {
  return handle(req, ctx);
}
export async function POST(req, ctx) {
  return handle(req, ctx);
}
export async function PUT(req, ctx) {
  return handle(req, ctx);
}
export async function PATCH(req, ctx) {
  return handle(req, ctx);
}
export async function DELETE(req, ctx) {
  return handle(req, ctx);
}
