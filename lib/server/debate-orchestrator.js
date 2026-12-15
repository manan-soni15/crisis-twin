// lib/server/debate-orchestrator.js
// Multi-agent adversarial risk debate engine powered by Groq with a
// strictly grounded, zero-hallucination deterministic fallback and FinBERT sentiment scoring.

import { analyzeFinbertSentiment } from './finbert.js';
import { findHoldingForTrade, normalizeSector } from './portfolio.js';

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const PRIMARY_MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';

const MODELS_CASCADE = Array.from(
  new Set([PRIMARY_MODEL, 'qwen/qwen3.8-27b', 'openai/gpt-oss-20b'])
);

const DEFENSIVE_SECTORS = new Set(['pharma', 'fmcg', 'healthcare', 'consumer', 'it', 'utilities']);

const SECTOR_BULL_THESIS = {
  energy: 'upstream refining and gross refining margin (GRM) expansion act as a natural shock absorber',
  pharma: 'USD export realizations and inelastic healthcare demand provide defensive earnings stability',
  healthcare: 'defensive hospital and healthcare cash flows remain insulated from cyclical rate shocks',
  it: 'USD-denominated export revenues and rupee depreciation tailwinds cushion margin pressure',
  fmcg: 'staple pricing power and domestic institutional SIP inflows (~₹20,000+ Cr/month) anchor valuations',
  utilities: 'regulated cash flows dampen portfolio drawdown during macro risk-off episodes',
  telecom: 'recurring subscriber ARPU provides steady cash-flow visibility',
  banks: 'strong capital adequacy and net interest income resilience limit permanent impairment',
  financials: 'diversified fee income helps offset short-term funding cost volatility',
  auto: 'post-shock pent-up demand and easing input costs support medium-term recovery',
  airlines: 'market-share consolidation and capacity discipline support yields once fuel stabilizes',
  other: 'strong operating cash flows and domestic institutional liquidity support valuation recovery',
};

const SECTOR_BEAR_THESIS = {
  airlines: 'aviation turbine fuel (ATF) spikes and INR depreciation compress operating margins sharply',
  auto: 'higher borrowing costs and fuel inflation directly dampen retail vehicle demand',
  banks: 'deposit repricing, NIM compression, and retail credit stress weigh on earnings',
  financials: 'wholesale funding tightening and credit-cost spikes amplify cyclical downside',
  it: 'global enterprise IT budget caution and risk-off FII outflows weigh on multiples',
  fmcg: 'input, packaging, and rural freight cost inflation squeezes gross margins',
  consumer: 'discretionary spending slows when household budgets absorb higher fuel and EMIs',
  industrials: 'higher financing costs and input inflation delay project execution and compress margins',
  realty: 'rate hikes directly increase mortgage costs and developer funding spreads',
  metals: 'global growth deceleration and risk-off commodity pricing hit realizations',
  energy: 'demand destruction and sudden policy intervention can reverse near-term refining windfalls',
  other: 'correlated FII outflows and factor dispersion expose concentrated equity books to tail losses',
};

function round1(val) {
  return Math.round(Number(val || 0) * 10) / 10;
}

function attachTradeToAction(action, portfolioData) {
  const holdings = Array.isArray(portfolioData?.holdings) ? portfolioData.holdings : [];
  const availableCash = Number(portfolioData?.available_cash ?? portfolioData?.cash_balance ?? 0);
  const title = String(action?.t || '');
  const lowerTitle = title.toLowerCase();
  const isSell = /\b(trim|reduce|cut|sell)\b/.test(lowerTitle);
  const isAddDefensive = /\b(add defensive|defensives|buy)\b/.test(lowerTitle);

  if (isSell) {
    const matched = findHoldingForTrade(holdings, '', title);
    if (matched) {
      const avail = Math.floor(Number(matched.available_quantity ?? matched.quantity ?? 0));
      if (avail >= 1) {
        const qty = Math.max(1, Math.min(avail, Math.floor(avail * 0.25) || 1));
        return {
          ...action,
          trade: {
            holding_id: matched.id,
            ticker: matched.ticker,
            name: matched.name,
            side: 'sell',
            quantity: qty,
            action_title: title,
          },
        };
      }
      return {
        ...action,
        trade: null,
        trade_note: `No unreserved shares of ${matched.name} available to sell.`,
      };
    }
  }

  if (isAddDefensive) {
    const matched =
      findHoldingForTrade(holdings, '', title) ||
      holdings.find((h) => DEFENSIVE_SECTORS.has(normalizeSector(h.sector)));
    if (matched) {
      const price = Number(matched.current_price || matched.avg_buy_price || 0);
      if (price > 0 && availableCash >= price) {
        const targetBudget = Math.max(price, availableCash * 0.25);
        const maxAffordable = Math.floor(availableCash / price);
        const qty = Math.max(1, Math.min(maxAffordable, Math.floor(targetBudget / price) || 1));
        return {
          ...action,
          trade: {
            holding_id: matched.id,
            ticker: matched.ticker,
            name: matched.name,
            side: 'buy',
            quantity: qty,
            action_title: title,
          },
        };
      }
      return {
        ...action,
        trade: null,
        trade_note:
          price > 0
            ? `Requires at least ₹${Math.round(price).toLocaleString('en-IN')} available cash to buy ${matched.name}.`
            : 'Current price missing for defensive holding.',
      };
    }
    return {
      ...action,
      trade: null,
      trade_note: 'Add a defensive holding (Pharma, FMCG, or IT) on the Holdings page first.',
    };
  }

  return { ...action, trade: null };
}

export async function generateAdversarialDebate(simResult, options = {}) {
  const includeRebuttal = Boolean(options.includeRebuttal);
  const portfolioData = options.portfolioData || null;
  const scenarioName = simResult?.scenario_name || 'Stress Scenario';
  const expectedMove = Number(simResult?.expected_move_pct ?? 0);
  const holdings = Array.isArray(simResult?.per_holding) ? simResult.per_holding : [];

  const sentiment = await analyzeFinbertSentiment(scenarioName);

  const realLosers = [...holdings]
    .filter((h) => Number(h.impact_pct) < 0)
    .sort((a, b) => Number(a.impact_pct) - Number(b.impact_pct));
  const realGainers = [...holdings]
    .filter((h) => Number(h.impact_pct) >= 0)
    .sort((a, b) => Number(b.impact_pct) - Number(a.impact_pct));

  const advisorRecord = options.advisorStats || [
    { agent: 'bull', name: 'Bull', v: 54 },
    { agent: 'bear', name: 'Bear', v: 63 },
    { agent: 'audit', name: 'Risk Auditor', v: 71 },
  ];

  const apiKey = String(process.env.GROQ_API_KEY || '').trim();
  if (apiKey && !apiKey.includes('INSERT_YOUR_KEY_HERE') && holdings.length > 0) {
    const debatePrompt = buildSystemPrompt(simResult, sentiment, includeRebuttal);

    for (const modelCandidate of MODELS_CASCADE) {
      try {
        const res = await fetch(GROQ_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model: modelCandidate,
            temperature: 0.25,
            response_format: { type: 'json_object' },
            messages: [
              { role: 'system', content: debatePrompt },
              {
                role: 'user',
                content: `Generate the adversarial debate for scenario "${scenarioName}" using ONLY the holdings provided. ${
                  includeRebuttal ? 'Include a sharp 2nd round of rebuttals.' : ''
                }`,
              },
            ],
          }),
          signal: AbortSignal.timeout(20000),
        });

        if (res.ok) {
          const data = await res.json();
          const content = data?.choices?.[0]?.message?.content;
          if (content) {
            const parsed = JSON.parse(content);
            if (Array.isArray(parsed.messages) && parsed.messages.length >= 3) {
              const rawRecs = parsed.recommendations || {};
              const normalizedActions = (rawRecs.actions || []).map((a) =>
                attachTradeToAction(
                  {
                    t: a.t || a.title || 'Rebalance holding',
                    d: a.d || a.description || 'Adjust allocation',
                    e: a.e || a['+0.5 pts'] || a.expected_impact || '+0.4 pts',
                  },
                  portfolioData
                )
              );
              const fallbackRecs = generateFallbackRecommendations(
                holdings,
                realLosers,
                expectedMove,
                portfolioData
              );
              const normalizedRecs = {
                actions: normalizedActions.length ? normalizedActions : fallbackRecs.actions,
                before_move_pct: rawRecs.before_move_pct ?? expectedMove,
                after_move_pct:
                  rawRecs.after_move_pct ?? fallbackRecs.after_move_pct,
                dissent:
                  rawRecs.dissent ||
                  `The Bear argued for a deeper defensive buffer around ${
                    realLosers[0]?.name || holdings[0]?.name || 'the top risk holding'
                  }.`,
              };

              return {
                scenario_name: scenarioName,
                expected_move_pct: expectedMove,
                messages: parsed.messages,
                rebuttals: Array.isArray(parsed.rebuttals) ? parsed.rebuttals : [],
                recommendations: normalizedRecs,
                advisor_record: advisorRecord,
                sentiment,
                model: modelCandidate,
              };
            }
          }
        }
      } catch (e) {
        console.warn(`Groq debate generation attempt failed for ${modelCandidate}:`, e.message);
      }
    }
  }

  return buildCalibratedFallback(
    scenarioName,
    expectedMove,
    holdings,
    realGainers,
    realLosers,
    sentiment,
    includeRebuttal,
    portfolioData,
    advisorRecord
  );
}

function buildSystemPrompt(simResult, sentiment, includeRebuttal) {
  const holdingsSummary = (simResult?.per_holding || [])
    .map((h) => `${h.name} (ticker=${h.ticker || h.id}, sector=${h.sector}): weight=${h.weight}%, impact=${h.impact_pct}%`)
    .join('\n');

  return `You are an elite Dalal Street institutional risk debate orchestrator for Portfolio Crisis Twin.
Simulate a rigorous adversarial debate between three institutional practitioners grounded strictly in the user's actual portfolio below.

CRITICAL GROUNDING RULE:
- NEVER mention, reference, or recommend any stock or holding that is NOT listed in "Portfolio Holdings" below.
- Only cite the exact weights and impact percentages from "Portfolio Holdings".

Portfolio Holdings:
${holdingsSummary}

Scenario: ${simResult?.scenario_name}
Expected Portfolio Move: ${simResult?.expected_move_pct}%
Likely Range: ${simResult?.p05}% to ${simResult?.p95}%
News Sentiment: ${sentiment.dominant_label} (${Math.round(sentiment.confidence * 100)}% confidence)

Output ONLY valid JSON:
{
  "messages": [
    { "agent": "bull", "name": "Bull", "role": "Finds opportunity", "conf": 3, "evidence": "comma-separated fields", "text": "2-3 crisp sentences grounded in actual portfolio holdings." },
    { "agent": "bear", "name": "Bear", "role": "Attacks the plan", "conf": 4, "evidence": "comma-separated fields", "text": "2-3 sharp sentences attacking downside exposures in actual portfolio holdings." },
    { "agent": "audit", "name": "Risk Auditor", "role": "Checks hidden exposure", "conf": 4, "wide": true, "evidence": "risk_contribution, correlation_in_stress", "text": "2-3 sentences on concentration, correlation spikes, and defensive liquidity." }
  ],
  "rebuttals": [${
    includeRebuttal
      ? `{ "agent": "bear", "name": "Bear", "role": "Rebuttal round", "conf": 5, "evidence": "downside_tail, liquidity_drain", "text": "Sharp rebuttal challenging Bull complacency." },
         { "agent": "bull", "name": "Bull", "role": "Counter-rebuttal", "conf": 3, "evidence": "balance_sheet_strength, sip_inflows", "text": "Counter-rebuttal defending quality cash flows." }`
      : ''
  }],
  "recommendations": {
    "actions": [
      { "t": "Trim [actual holding name]", "d": "[weight]% to [lower weight]%", "e": "+0.5 pts" }
    ],
    "before_move_pct": ${simResult?.expected_move_pct},
    "after_move_pct": ${round1(Number(simResult?.expected_move_pct) * 0.82)},
    "dissent": "Concise note on the Bear's dissent."
  }
}`;
}

function buildCalibratedFallback(
  scenarioName,
  expectedMove,
  holdings,
  gainers,
  losers,
  sentiment,
  includeRebuttal,
  portfolioData,
  advisorRecord
) {
  if (!holdings.length) {
    return {
      scenario_name: scenarioName,
      expected_move_pct: 0,
      messages: [
        {
          agent: 'audit',
          name: 'Risk Auditor',
          role: 'Portfolio check',
          conf: 5,
          wide: true,
          evidence: 'empty_portfolio',
          text: 'Your portfolio has no holdings yet. Import or add positions on the Holdings page to generate a portfolio-grounded adversarial debate.',
        },
      ],
      rebuttals: [],
      recommendations: {
        actions: [],
        before_move_pct: 0,
        after_move_pct: 0,
        dissent: 'No holdings available to evaluate.',
      },
      advisor_record: advisorRecord,
      sentiment,
      model: 'grounded-quant-fallback',
    };
  }

  const byWeight = [...holdings].sort((a, b) => Number(b.weight || 0) - Number(a.weight || 0));
  const top1 = byWeight[0];
  const top2 = byWeight[1];
  const g1 = gainers[0] || top1;
  const g2 = gainers[1] || null;
  const l1 = losers[0] || null;
  const l2 = losers[1] || null;

  const combinedLoserWeight = round1(
    losers.slice(0, 3).reduce((s, h) => s + Number(h.weight || 0), 0)
  );
  const topTwoWeight = round1(Number(top1?.weight || 0) + Number(top2?.weight || 0));

  const g1BullThesis =
    SECTOR_BULL_THESIS[normalizeSector(g1.sector)] || SECTOR_BULL_THESIS.other;

  const bullText = l1
    ? g2
      ? `${g1.name} (${g1.impact_pct >= 0 ? '+' : ''}${g1.impact_pct}%) and ${g2.name} (${g2.impact_pct >= 0 ? '+' : ''}${g2.impact_pct}%) offset cyclical pressure because ${g1BullThesis}. Domestic institutional SIP inflows (~₹20,000+ Cr/month) cushion quality large-caps, so panic-selling ${l1.name} locks in transient factor drawdowns.`
      : `${g1.name} moves ${g1.impact_pct >= 0 ? '+' : ''}${g1.impact_pct}% (${g1.weight}% weight) because ${g1BullThesis}. With expected portfolio move at ${expectedMove >= 0 ? '+' : ''}${expectedMove}%, domestic SIP liquidity argues against indiscriminate liquidation.`
    : `Every position in your book holds flat or positive in this scenario (led by ${g1.name} at ${g1.impact_pct >= 0 ? '+' : ''}${g1.impact_pct}%), because ${g1BullThesis}. Stay disciplined rather than over-trading.`;

  const l1BearThesis = l1
    ? SECTOR_BEAR_THESIS[normalizeSector(l1.sector)] || SECTOR_BEAR_THESIS.other
    : SECTOR_BEAR_THESIS[normalizeSector(top1.sector)] || SECTOR_BEAR_THESIS.other;

  const bearText = l1
    ? l2
      ? `${l1.name} drops ${l1.impact_pct}% and ${l2.name} slides ${l2.impact_pct}% because ${l1BearThesis}. Those losing positions account for ${combinedLoserWeight}% of the portfolio, and correlated FII risk-off flows can amplify tail drawdowns.`
      : `${l1.name} alone carries ${l1.weight}% weight and suffers a ${l1.impact_pct}% hit because ${l1BearThesis}. Even if ${g1.name} cushions the headline number today, relying on a single offset leaves the book vulnerable if cross-sector correlations spike.`
    : `Do not mistake a +${expectedMove}% headline result for safety: ${top1.name} sits at ${top1.weight}% concentration, and ${l1BearThesis}. A reversal in ${top1.sector} would quickly swing the portfolio negative.`;

  const auditText =
    top2
      ? `${top1.name} (${top1.weight}%) and ${top2.name} (${top2.weight}%) together represent ${topTwoWeight}% of total portfolio capital. During acute macro stress, cross-asset correlations climb toward 0.80, reducing nominal diversification. Pre-committing modest trims on concentrated sleeves preserves dry powder.`
      : `${top1.name} accounts for ${top1.weight}% of your portfolio—single-name concentration dominates total risk regardless of factor direction. Diversifying across defensive sectors or maintaining a cash buffer reduces tail risk.`;

  const messages = [
    {
      agent: 'bull',
      name: 'Bull',
      role: 'Finds opportunity',
      conf: g1.impact_pct >= 0 ? 4 : 3,
      evidence: `holding_impact.${g1.id || g1.ticker}, dii_sip_support`,
      text: bullText,
    },
    {
      agent: 'bear',
      name: 'Bear',
      role: 'Attacks the plan',
      conf: losers.length ? 4 : 3,
      evidence: l1
        ? `holding_impact.${l1.id || l1.ticker}, loser_weight_${combinedLoserWeight}pct`
        : `concentration.${top1.id || top1.ticker}`,
      text: bearText,
    },
    {
      agent: 'audit',
      name: 'Risk Auditor',
      role: 'Checks hidden exposure',
      conf: 4,
      wide: true,
      evidence: `top_weight_${topTwoWeight}pct, correlation_in_stress`,
      text: auditText,
    },
  ];

  const rebuttals = includeRebuttal
    ? [
        {
          agent: 'bear',
          name: 'Bear',
          role: 'Rebuttal round',
          conf: 5,
          evidence: 'fat_tail_dispersion, liquidity_drain',
          text: `The Bull understates secondary contagion: when volatility spikes, margin calls force correlated selling across even defensive holdings like ${
            l1?.name || top1.name
          }. Leaving ${top1.weight}% in ${top1.name} keeps tail variance elevated.`,
        },
        {
          agent: 'bull',
          name: 'Bull',
          role: 'Counter-rebuttal',
          conf: 3,
          evidence: 'valuation_support, operating_cashflow',
          text: `Reacting emotionally to a short-horizon factor shock destroys compounding. ${g1.name}'s cash-generation profile and domestic institutional flows support recovery without forced liquidations.`,
        },
      ]
    : [];

  const recommendations = generateFallbackRecommendations(
    holdings,
    losers,
    expectedMove,
    portfolioData
  );

  return {
    scenario_name: scenarioName,
    expected_move_pct: expectedMove,
    messages,
    rebuttals,
    recommendations,
    advisor_record: advisorRecord,
    sentiment,
    model: 'grounded-quant-fallback',
  };
}

function generateFallbackRecommendations(holdings, losers, expectedMove, portfolioData) {
  const byWeight = [...holdings].sort((a, b) => Number(b.weight || 0) - Number(a.weight || 0));
  const actions = [];

  if (losers.length >= 1) {
    const l1 = losers[0];
    const w1 = round1(l1.weight);
    const trim1 = Math.min(w1, Math.max(2, round1(w1 * 0.25)));
    const newW1 = round1(Math.max(0, w1 - trim1));
    const saved1 = round1((trim1 / 100) * -Number(l1.impact_pct));
    actions.push(
      attachTradeToAction(
        {
          t: `Trim ${l1.name}`,
          d: `${w1}% to ${newW1}%`,
          e: `+${saved1.toFixed(1)} pts`,
        },
        portfolioData
      )
    );
  }

  if (losers.length >= 2) {
    const l2 = losers[1];
    const w2 = round1(l2.weight);
    const trim2 = Math.min(w2, Math.max(1.5, round1(w2 * 0.25)));
    const newW2 = round1(Math.max(0, w2 - trim2));
    const saved2 = round1((trim2 / 100) * -Number(l2.impact_pct));
    actions.push(
      attachTradeToAction(
        {
          t: `Trim ${l2.name}`,
          d: `${w2}% to ${newW2}%`,
          e: `+${saved2.toFixed(1)} pts`,
        },
        portfolioData
      )
    );
  } else if (byWeight[0] && Number(byWeight[0].weight) >= 35) {
    const top = byWeight[0];
    const w = round1(top.weight);
    const targetW = round1(Math.max(25, w - 10));
    actions.push(
      attachTradeToAction(
        {
          t: `Trim ${top.name}`,
          d: `Reduce single-name concentration ${w}% to ${targetW}%`,
          e: 'Lower tail risk',
        },
        portfolioData
      )
    );
  }

  const defensiveHolding = holdings.find((h) =>
    DEFENSIVE_SECTORS.has(normalizeSector(h.sector))
  );
  actions.push(
    attachTradeToAction(
      {
        t: defensiveHolding ? `Add defensive (${defensiveHolding.name})` : 'Add defensives',
        d: defensiveHolding
          ? `Deploy cash into ${defensiveHolding.name} (${defensiveHolding.sector})`
          : 'Reallocate into Pharma / FMCG / Cash reserves (+5 pts)',
        e: 'Buffer',
      },
      portfolioData
    )
  );

  const savedTotal = losers.slice(0, 2).reduce((sum, h) => {
    const w = Number(h.weight || 0);
    const trim = Math.min(w, Math.max(1.5, w * 0.25));
    return sum + (trim / 100) * -Number(h.impact_pct || 0);
  }, 0);
  const afterMove = round1(Number(expectedMove) + savedTotal);
  const primaryRisk = losers[0] || byWeight[0];

  return {
    actions,
    before_move_pct: expectedMove,
    after_move_pct: afterMove,
    dissent: primaryRisk
      ? `The Bear wanted a larger reduction in ${primaryRisk.name} (${primaryRisk.weight}% weight).`
      : 'The Bear favored holding higher cash reserves.',
  };
}
