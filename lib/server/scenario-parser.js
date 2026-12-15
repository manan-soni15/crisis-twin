// lib/server/scenario-parser.js
// Parses natural language scenario descriptions into structured shocks using Groq,
// with a rich deterministic rule-based parser when Groq is unavailable.

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const MODEL_PARSER = 'openai/gpt-oss-20b';

export async function parseScenarioWithLlama(text) {
  const clean = String(text || '').trim();
  if (!clean) return null;

  const apiKey = String(process.env.GROQ_API_KEY || '').trim();

  if (apiKey && !apiKey.includes('INSERT_YOUR_KEY_HERE')) {
    try {
      const response = await fetch(GROQ_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: MODEL_PARSER,
          temperature: 0.1,
          response_format: { type: 'json_object' },
          messages: [
            {
              role: 'system',
              content: `You are a financial crisis scenario parser. Convert the user's natural language scenario into a JSON object with:
{
  "scenario_name": "Concise headline (max 60 chars)",
  "shocks": [
    { "factor": "oil_price" | "policy_rate" | "usd_inr" | "volatility" | "geopolitical_risk" | "broad_equity", "change_pct"?: number, "change_bps"?: number, "confidence": number }
  ],
  "horizon_days": number (default 10)
}
Rules:
- For oil, factor is "oil_price", change_pct is positive for surge/spike, negative for drop.
- For rates/repo, factor is "policy_rate", change_bps is in basis points (+100 for 1% hike, negative for rate cuts).
- For rupee/dollar/forex, factor is "usd_inr", change_pct is positive for INR depreciation.
- For market panic/vix, factor is "volatility", change_pct is positive.
- For war/sanctions/conflict, factor is "geopolitical_risk", change_pct is positive.
- For broad stock market crash/nifty drop/recession, factor is "broad_equity", change_pct is negative for declines.
- If the text is not a financial/macro scenario, return {"shocks": []}.
Output ONLY valid JSON.`,
            },
            {
              role: 'user',
              content: clean,
            },
          ],
        }),
        signal: AbortSignal.timeout(8000),
      });

      if (response.ok) {
        const data = await response.json();
        const content = data?.choices?.[0]?.message?.content;
        if (content) {
          const parsed = JSON.parse(content);
          if (Array.isArray(parsed.shocks) && parsed.shocks.length > 0) {
            return {
              scenario_name: parsed.scenario_name || clean.slice(0, 80),
              shocks: parsed.shocks,
              horizon_days: Math.max(1, Math.min(90, Number(parsed.horizon_days) || 10)),
              parser_source: 'groq-live',
            };
          }
          return null;
        }
      }
    } catch {
      // Fallback below
    }
  }

  return parseScenarioRules(clean);
}

export function parseScenarioRules(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  const l = s.toLowerCase();
  const shocks = [];
  let m;

  // Oil / Crude
  m = l.match(/(?:oil|crude)(?:\s+prices?)?.{0,35}?([+-]?\d+(?:\.\d+)?)\s*%/);
  if (m || /\b(oil|crude)\b/.test(l)) {
    const rawNum = m ? Number(m[1]) : 25;
    const isDrop =
      rawNum < 0 ||
      /(?:oil|crude).{0,20}\b(?:fall|falls|drop|drops|slump|slumps|crash|crashes|decline|declines|down|lower)\b/.test(l) ||
      /\b(?:fall|drop|slump|crash|decline|lower)\b.{0,15}\b(?:oil|crude)\b/.test(l);
    shocks.push({
      factor: 'oil_price',
      change_pct: Math.round(Math.abs(rawNum) * (isDrop ? -1 : 1) * 10) / 10,
      confidence: 0.85,
    });
  }

  // Interest Rates / Repo / Fed
  m = l.match(/(?:interest\s+rates?|policy\s+rates?|repo\s+rates?|rates?)\s*(?:rise|rises|hike|hikes|cut|cuts|drop|drops|fall|falls|jump|jumps|up|down|by|of|to)?\s*([+-]?\d+(?:\.\d+)?)\s*(bps?|basis points?|%)/);
  if (!m) {
    m = l.match(/([+-]?\d+(?:\.\d+)?)\s*(bps?|basis points?|%)\s*(?:rate\s+)?(?:hike|cut|increase|decrease)/);
  }
  if (m) {
    const rawNum = Number(m[1]);
    const unit = m[2].toLowerCase();
    const isCut =
      rawNum < 0 ||
      /\b(?:rate|rates|repo|interest|rbi|fed).{0,25}\b(?:cut|cuts|ease|easing|lower|drop|drops|fall|falls|slash|slashed)\b/.test(l) ||
      /\b(?:cut|ease|lower|slash)\b.{0,15}\b(?:rate|rates|repo|interest)\b/.test(l);
    const bps = Math.round(Math.abs(rawNum) * (unit === '%' ? 100 : 1)) * (isCut ? -1 : 1);
    shocks.push({
      factor: 'policy_rate',
      change_bps: bps,
      confidence: 0.8,
    });
  } else if (/\b(rate|rates|repo|interest|rbi hike|fed hike|rate cut|rate hike)\b/.test(l)) {
    const isCut = /\b(cut|ease|easing|lower|slash)\b/.test(l);
    shocks.push({ factor: 'policy_rate', change_bps: isCut ? -75 : 100, confidence: 0.75 });
  }

  // FX / Rupee
  m = l.match(/(?:rupee|inr|fx|usd\/inr|dollar).{0,35}?([+-]?\d+(?:\.\d+)?)\s*%/);
  if (m) {
    const rawNum = Number(m[1]);
    const isStrengthen = /\b(strengthen|strengthens|appreciate|appreciates|gain|gains)\b/.test(l);
    shocks.push({
      factor: 'usd_inr',
      change_pct: Math.round(Math.abs(rawNum) * (isStrengthen ? -1 : 1) * 10) / 10,
      confidence: 0.8,
    });
  } else if (/\b(rupee|inr|currency|fx)\b/.test(l)) {
    const isStrengthen = /\b(strengthen|strengthens|appreciate|appreciates)\b/.test(l);
    shocks.push({ factor: 'usd_inr', change_pct: isStrengthen ? -4 : 5, confidence: 0.7 });
  }

  // Volatility / Scandal / Panic
  m = l.match(/(?:volatility|vix).{0,35}?([+-]?\d+(?:\.\d+)?)\s*%/);
  if (m) {
    shocks.push({ factor: 'volatility', change_pct: Number(m[1]), confidence: 0.8 });
  } else if (/\b(panic|selloff|sell-off|flash crash|scandal|accounting|fraud|bloodbath|turmoil|liquidity crisis)\b/.test(l)) {
    shocks.push({ factor: 'volatility', change_pct: 40, confidence: 0.8 });
  }

  // Broad Equity / Nifty / Sensex / Recession / Bank Crash
  m = l.match(/(?:market|nifty|sensex|equit(?:y|ies)|stocks?|index)\s*(?:fall|falls|drop|drops|crash|crashes|decline|declines|rally|rallies|rise|rises|up|down|by|of)?\s*([+-]?\d+(?:\.\d+)?)\s*%/);
  if (m) {
    const rawNum = Number(m[1]);
    const isRally = rawNum > 0 && /\b(rally|rallies|rise|rises|gain|gains|surge|surges|jump|jumps|up)\b/.test(l) && !/\b(fall|drop|crash|decline|selloff|down)\b/.test(l);
    shocks.push({
      factor: 'broad_equity',
      change_pct: Math.round(Math.abs(rawNum) * (isRally ? 1 : -1) * 10) / 10,
      confidence: 0.82,
    });
  } else if (/\b(recession|stagflation|market crash|equity crash|bear market|bank(?:ing)? crash|credit crunch|banking crisis)\b/.test(l)) {
    const isBankCrash = /\b(bank(?:ing)? crash|credit crunch|banking crisis)\b/.test(l);
    shocks.push({ factor: 'broad_equity', change_pct: isBankCrash ? -12 : -15, confidence: 0.75 });
    if (!shocks.some((x) => x.factor === 'volatility')) {
      shocks.push({ factor: 'volatility', change_pct: isBankCrash ? 45 : 35, confidence: 0.75 });
    }
    if (/\bstagflation\b/.test(l) && !shocks.some((x) => x.factor === 'oil_price')) {
      shocks.push({ factor: 'oil_price', change_pct: 20, confidence: 0.7 });
    }
  }

  // Inflation cue if no rate or oil shock matched yet
  if (/\binflation\b/.test(l) && !shocks.some((x) => x.factor === 'policy_rate')) {
    shocks.push({ factor: 'policy_rate', change_bps: 100, confidence: 0.72 });
  }

  // Geopolitical
  if (/\b(conflict|war|geopolitical|sanctions|strait|escalat\w*)\b/.test(l)) {
    shocks.push({ factor: 'geopolitical_risk', change_pct: 30, confidence: 0.75 });
    if (!shocks.some((x) => x.factor === 'volatility')) {
      shocks.push({ factor: 'volatility', change_pct: 30, confidence: 0.7 });
    }
  }

  if (!shocks.length) {
    return null;
  }

  // Parse horizon (days, weeks, months)
  let horizon = 10;
  const dayMatch = l.match(/(\d+)\s*(?:day|days|d)\b/);
  const weekMatch = l.match(/(\d+)\s*(?:week|weeks|wk|wks)\b/);
  const monthMatch = l.match(/(\d+)\s*(?:month|months|mo)\b/);
  if (dayMatch) horizon = Number(dayMatch[1]);
  else if (weekMatch) horizon = Number(weekMatch[1]) * 7;
  else if (monthMatch) horizon = Number(monthMatch[1]) * 30;
  horizon = Math.max(1, Math.min(90, horizon));

  return {
    scenario_name: s.slice(0, 80),
    shocks,
    horizon_days: horizon,
    parser_source: 'rule-based',
  };
}
