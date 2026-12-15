"use client";

import { useEffect, useState } from "react";
import PageHeader from "@/components/console/PageHeader";
import NextSteps from "@/components/console/NextSteps";
import Tabs from "@/components/Tabs";
import { Panel, Readout, Tag } from "@/components/ui";
import { LineChart } from "@/components/viz/Charts";
import { pct } from "@/lib/sample";

function ReplayView({ c }) {
  const raw = c.raw_curve || [];
  const adj = c.adj_curve || [];
  const lossRaw = c.loss_raw ?? c.raw;
  const lossAdj = c.loss_adj ?? c.adj;
  const predicted = c.predicted_loss ?? Math.max(0, lossRaw - c.miss);

  return (
    <div className="grid gap-5 lg:grid-cols-12">
      <Panel
        className="lg:col-span-8"
        title={c.label}
        aside={
          <div className="flex items-center gap-2">
            <span>{c.span}</span>
            <Tag tone={c.portfolio_customized ? "gain" : "neutral"}>
              {c.portfolio_customized ? "Portfolio-calibrated" : "Benchmark"}
            </Tag>
          </div>
        }
      >
        <div className="mb-2 flex flex-wrap gap-5 text-sm">
          <span className="inline-flex items-center gap-2">
            <span className="h-0.5 w-6 bg-ink" />
            Unprotected
          </span>
          <span className="inline-flex items-center gap-2">
            <span className="h-0.5 w-6 bg-ultra" />
            With Crisis Twin adjustments
          </span>
        </div>
        <LineChart
          series={[
            { values: raw, color: "#0e1433", width: 2 },
            { values: adj, color: "#1a2fd4", width: 2.8 },
          ]}
          xLabels={["Day 0", "Day 15", "Day 30", "Day 45", "Day 60"]}
          yMin={Math.min(50, Math.floor(Math.min(...raw, 50) - 5))}
          yMax={104}
          yTicks={[60, 70, 80, 90, 100]}
          h={320}
        />
        {c.mitigation_summary && (
          <p className="mt-4 rounded-lg bg-mist px-4 py-2.5 text-sm text-slate">
            {c.mitigation_summary}
          </p>
        )}
      </Panel>
      <div className="space-y-5 lg:col-span-4">
        <Panel title="At the low point">
          <div className="grid grid-cols-2 gap-5">
            <Readout label="Unprotected" value={`−${lossRaw}%`} tone="loss" />
            <Readout label="Adjusted" value={`−${lossAdj}%`} tone="ultra" />
          </div>
          <p className="mt-4 text-[0.95rem] text-slate">
            Adjustments are evaluated against your saved portfolio weights on day 0.
          </p>
        </Panel>
        <Panel
          title="Did the model see it coming?"
          aside={<Tag tone={c.miss > 3 ? "loss" : "gain"}>{c.miss > 3 ? "Underestimated" : "Close"}</Tag>}
        >
          <dl className="space-y-3 text-[0.97rem]">
            <div className="flex justify-between">
              <dt className="text-slate">Predicted loss</dt>
              <dd className="num font-semibold">−{predicted}%</dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-slate">Simulated worst</dt>
              <dd className="num font-semibold">−{lossRaw}%</dd>
            </div>
            <div className="flex justify-between border-t border-line pt-3">
              <dt className="text-slate">Miss</dt>
              <dd className="num font-semibold text-ember-deep">{c.miss} points</dd>
            </div>
          </dl>
        </Panel>
        {Array.isArray(c.top_losers) && c.top_losers.length > 0 && (
          <Panel title="Most exposed holdings">
            <ul className="space-y-2.5 text-sm">
              {c.top_losers.map((h) => (
                <li key={h.id} className="flex items-center justify-between gap-2">
                  <span className="truncate font-medium">
                    {h.name} <span className="text-xs text-slate">({h.weight}%)</span>
                  </span>
                  <span
                    className={`num font-semibold ${
                      h.impact_pct < 0 ? "text-ember-deep" : "text-mint-deep"
                    }`}
                  >
                    {pct(h.impact_pct)}
                  </span>
                </li>
              ))}
            </ul>
          </Panel>
        )}
      </div>
    </div>
  );
}

export default function ReplayExperience() {
  const [crises, setCrises] = useState([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let ignore = false;
    fetch("/api/replay")
      .then((r) => r.json())
      .then((data) => {
        if (!ignore && Array.isArray(data?.crises)) {
          setCrises(data.crises);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!ignore) setLoading(false);
      });
    return () => {
      ignore = true;
    };
  }, []);

  if (loading) {
    return (
      <>
        <PageHeader
          title="Regret replay"
          description="Re-running historical crashes against your saved portfolio weights."
        />
        <Panel title="Loading replay">Computing historical episode stress curves…</Panel>
      </>
    );
  }

  const panels = Object.fromEntries(
    crises.map((c) => [c.crisis, <ReplayView key={c.crisis} c={c} />])
  );

  return (
    <>
      <PageHeader
        title="Regret replay"
        description="Re-run historical crashes against your saved portfolio weights and compare unprotected drawdowns against counterfactual adjustments."
      />
      {crises.length > 0 ? (
        <Tabs
          label="Crisis"
          items={crises.map((c) => ({ id: c.crisis, label: c.label }))}
          panels={panels}
        />
      ) : (
        <Panel title="Replay unavailable">Could not load historical episodes.</Panel>
      )}
      <Panel className="mt-5" tone="flat" title="What a replay cannot tell you">
        <ul className="grid gap-x-10 gap-y-2 text-[0.97rem] text-slate md:grid-cols-2">
          <li>Linear factor models understate extreme tail events.</li>
          <li>Past sensitivities may not hold in the next crisis.</li>
          <li>Hand-curated links between companies are assumptions.</li>
          <li>Add or update holdings to calibrate these historical replays to your actual weights.</li>
        </ul>
      </Panel>
      <NextSteps href="/replay" />
    </>
  );
}
