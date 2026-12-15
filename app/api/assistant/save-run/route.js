import { mutateStore, now } from '@/lib/server/store';

const text = (value, max = 5000) => String(value ?? '').trim().slice(0, max);
const finiteOrNull = (value) =>
  Number.isFinite(Number(value)) && value !== null && value !== '' ? Number(value) : null;

export async function POST(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return Response.json({ ok: false, error: 'Invalid JSON body.' }, { status: 400 });
  }

  const question = text(body?.question, 1000);
  const answer = text(body?.answer, 8000);
  if (!question || !answer) {
    return Response.json(
      { ok: false, error: 'Both the original question and answer are required.' },
      { status: 400 }
    );
  }

  const result = body?.result && typeof body.result === 'object' ? body.result : null;
  const toolCalls = Array.isArray(body?.tool_calls) ? body.tool_calls.map((item) => String(item)) : [];
  const validSource = ['groq', 'local-engine', 'local', 'assistant'].includes(body?.source);

  const isCompletedStressTest =
    Boolean(result) &&
    ['groq', 'local-engine'].includes(body?.source) &&
    toolCalls.includes('run_stress_test') &&
    typeof result.factor === 'string' &&
    result.methodology === 'heuristic_scenario_not_forecast' &&
    finiteOrNull(result.estimated_pnl_inr) !== null &&
    finiteOrNull(result.estimated_portfolio_move_pct) !== null &&
    Array.isArray(result.holding_impacts);

  if (!validSource && !isCompletedStressTest) {
    return Response.json(
      { ok: false, error: 'Only verified assistant outputs or simulations can be saved.' },
      { status: 422 }
    );
  }

  const createdAt = now();
  const isStress = isCompletedStressTest;
  const runId = isStress
    ? `voice-simulation-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
    : `assistant-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

  const expected = isStress
    ? finiteOrNull(result.expected_move_pct ?? result.expectedMovePct ?? result.estimated_portfolio_move_pct)
    : null;
  const p05 = isStress ? finiteOrNull(result.p05 ?? result.likely_range?.[0]) : null;
  const p95 = isStress ? finiteOrNull(result.p95 ?? result.likely_range?.[1]) : null;
  const survival = isStress ? finiteOrNull(result.survival_score ?? result.survivalScore) : null;
  const scenario = isStress
    ? text(result.scenario_name || result.scenario || `${result.factor} stress test`, 240)
    : text(question, 240);

  try {
    const saved = mutateStore((db) => {
      if (!Array.isArray(db.runs)) db.runs = [];
      if (!Array.isArray(db.agent_logs)) db.agent_logs = [];
      const run = {
        id: runId,
        scenario_name: scenario,
        shocks_json: JSON.stringify(
          isStress
            ? {
                source: 'voice_assistant',
                factor: result.factor,
                shock: result.shock,
                horizon_days: result.horizon_days,
                assumption: result.assumption,
                methodology: result.methodology,
                question,
                answer,
                tool_calls: toolCalls,
              }
            : {
                source: 'voice_assistant',
                question,
                answer,
                tool_calls: toolCalls,
              }
        ),
        horizon_days: isStress ? finiteOrNull(result.horizon_days ?? result.horizonDays) : null,
        expected_move_pct: expected,
        after_fix_pct: isStress ? finiteOrNull(result.after_fix_pct) : null,
        p05,
        p95,
        cvar95: isStress ? finiteOrNull(result.cvar95) : null,
        survival_score: survival,
        confidence: isStress
          ? text(result.confidence || 'low', 30).toLowerCase()
          : 'unrated',
        in_fitted_range: isStress && result.in_fitted_range ? 1 : 0,
        model_version: isStress
          ? body?.source === 'local-engine'
            ? 'voice-stress-quant-v1'
            : 'voice-stress-heuristic-v1'
          : 'assistant-local',
        methodology: isStress ? 'Voice War Room stress test' : 'Saved assistant analysis',
        hidden_risk: isStress && result.hidden_risk ? text(result.hidden_risk, 1000) : null,
        fix_description:
          isStress && result.fix_description ? text(result.fix_description, 1000) : null,
        per_holding_json: JSON.stringify(
          isStress
            ? Array.isArray(result.per_holding)
              ? result.per_holding
              : Array.isArray(result.holding_impacts)
              ? result.holding_impacts
              : []
            : []
        ),
        risk_contribution_json: JSON.stringify(
          isStress && Array.isArray(result.risk_contribution) ? result.risk_contribution : []
        ),
        created_at: createdAt,
        saved_by_user: true,
        record_type: isStress ? 'simulation' : 'assistant_analysis',
        original_question: question,
        assistant_answer: answer,
      };
      db.runs.unshift(run);
      db.agent_logs.push({
        id: Date.now() + Math.random(),
        run_id: runId,
        agent: 'Crisis Twin AI',
        response: answer,
        confidence: run.confidence,
        created_at: createdAt,
      });
      return { id: run.id, scenario_name: run.scenario_name, record_type: run.record_type, created_at: run.created_at };
    });
    return Response.json({ ok: true, run: saved });
  } catch (error) {
    console.error('[assistant-save-run] persistence failed:', error);
    return Response.json(
      { ok: false, error: 'Could not save this result to the local JSON store.' },
      { status: 500 }
    );
  }
}
