"use client";

import { useState, useEffect } from "react";
import PageHeader from "@/components/console/PageHeader";
import NextSteps from "@/components/console/NextSteps";
import AuditTable from "@/components/AuditTable";
import { Panel, Tag } from "@/components/ui";
import { inr } from "@/lib/sample";

export default function AuditExperience() {
  const [tab, setTab] = useState("runs");
  const [rows, setRows] = useState([]);
  const [trades, setTrades] = useState([]);
  const [drills, setDrills] = useState([]);
  const [loading, setLoading] = useState(true);
  const [deletingId, setDeletingId] = useState(null);
  const [actionError, setActionError] = useState("");

  async function deleteRun(runId) {
    if (
      typeof window !== "undefined" &&
      !window.confirm("Delete this saved run from Audit Trail and Report Card? This cannot be undone.")
    ) {
      return;
    }
    setDeletingId(runId);
    setActionError("");
    try {
      const response = await fetch(`/api/audit/runs/${encodeURIComponent(runId)}`, {
        method: "DELETE",
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data?.message || data?.detail || "Could not delete this saved run.");
      setRows((current) => current.filter((row) => row.id !== runId));
    } catch (error) {
      setActionError(error.message || "Could not delete this saved run.");
    } finally {
      setDeletingId(null);
    }
  }

  useEffect(() => {
    let ignore = false;
    fetch("/api/audit/activity")
      .then((r) => r.json())
      .then((data) => {
        if (ignore) return;
        const mapped = (Array.isArray(data?.runs) ? data.runs : []).map((r, i) => ({
          id: r.id || `run-${i + 1}`,
          scenario: r.scenario || "Saved analysis",
          when: r.when || (r.created_at ? String(r.created_at).slice(0, 10) : "Recent"),
          agents: Number(r.agents || (Array.isArray(r.log) ? r.log.length : 0)),
          confidence: r.confidence || "Unrated",
          model: r.methodology || "Quantitative scenario engine",
          shocks: typeof r.shocks === "string" ? r.shocks : JSON.stringify(r.shocks ?? {}, null, 2),
          log: Array.isArray(r.log) ? r.log : [],
        }));
        setRows(mapped);
        setTrades(Array.isArray(data?.paper_trades) ? data.paper_trades : []);
        setDrills(Array.isArray(data?.drill_results) ? data.drill_results : []);
      })
      .catch(() => {
        if (!ignore) {
          setRows([]);
          setTrades([]);
          setDrills([]);
        }
      })
      .finally(() => {
        if (!ignore) setLoading(false);
      });
    return () => {
      ignore = true;
    };
  }, []);

  return (
    <>
      <PageHeader
        title="Audit trail"
        description="Saved simulations, paper trades, and crisis drills include their inputs, available reasoning, calculation method, and timestamps."
      />
      <div className="mb-4 flex flex-wrap gap-2">
        {[
          { id: "runs", label: `Simulations (${rows.length})` },
          { id: "trades", label: `Paper trades (${trades.length})` },
          { id: "drills", label: `Crisis drills (${drills.length})` },
        ].map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => setTab(item.id)}
            className={`rounded-full px-4 py-1.5 text-sm font-semibold transition-colors ${
              tab === item.id ? "bg-ink text-white" : "border border-line bg-bone text-slate hover:text-ink"
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      <div className="grid gap-5 lg:grid-cols-12">
        <Panel
          className="lg:col-span-8"
          title={tab === "runs" ? "Simulation runs" : tab === "trades" ? "Paper trades log" : "Crisis drills log"}
          bodyClass="!px-0 !pb-0"
        >
          {actionError && <p role="alert" className="px-5 pt-4 text-sm text-ember-deep">{actionError}</p>}
          {loading ? (
            <p className="px-5 py-6 text-sm text-slate">Loading audit trail…</p>
          ) : tab === "runs" ? (
            rows.length ? (
              <AuditTable rows={rows} onDelete={deleteRun} deletingId={deletingId} />
            ) : (
              <div className="px-5 py-8 text-sm text-slate">
                <p className="font-semibold text-ink">No saved runs yet</p>
                <p className="mt-1">Run a simulation and save its completed result to see it here.</p>
              </div>
            )
          ) : tab === "trades" ? (
            trades.length ? (
              <div className="scroll-x">
                <table className="w-full min-w-[540px] text-left text-sm">
                  <thead className="border-b border-line text-xs text-slate">
                    <tr>
                      <th className="px-5 py-3 font-medium">Holding</th>
                      <th className="py-3 font-medium">Side / Type</th>
                      <th className="py-3 text-right font-medium">Qty</th>
                      <th className="py-3 text-right font-medium">Price</th>
                      <th className="py-3 text-right font-medium">Total</th>
                      <th className="px-5 py-3 text-center font-medium">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {trades.map((t) => (
                      <tr key={t.id} className="border-b border-line/60 last:border-0">
                        <td className="px-5 py-3 font-medium">
                          {t.holding_name || t.ticker}
                          <div className="text-xs text-slate">{String(t.created_at || "").slice(0, 10)}</div>
                        </td>
                        <td className="py-3 capitalize text-slate">{t.side} · {t.order_type}</td>
                        <td className="num py-3 text-right">{t.quantity}</td>
                        <td className="num py-3 text-right">{inr(t.executed_price || t.price || 0)}</td>
                        <td className="num py-3 text-right font-semibold">{inr(t.total_val || 0)}</td>
                        <td className="px-5 py-3 text-center">
                          <Tag tone={t.status === "EXECUTED" ? "gain" : t.status === "PENDING" ? "neutral" : "loss"}>
                            {t.status}
                          </Tag>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="px-5 py-8 text-sm text-slate">No paper trades recorded yet.</div>
            )
          ) : drills.length ? (
            <div className="divide-y divide-line">
              {drills.map((d) => (
                <div key={d.id} className="px-5 py-4 text-sm">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold capitalize">{String(d.drill_name || d.scenario_id).replace("-", " ")}</span>
                    <Tag tone={(d.average_score ?? 0) >= 80 ? "gain" : "neutral"}>
                      {d.average_score != null ? `${d.average_score}/100` : d.option_chosen}
                    </Tag>
                  </div>
                  <p className="mt-1 text-slate">{d.debrief_sentence}</p>
                  <p className="mt-1 text-xs text-slate">{String(d.created_at || "").slice(0, 10)} · Final choice: {d.option_chosen}</p>
                </div>
              ))}
            </div>
          ) : (
            <div className="px-5 py-8 text-sm text-slate">No crisis drills completed yet.</div>
          )}
        </Panel>
        <div className="space-y-5 lg:col-span-4">
          <Panel title="Saved result details">
            <p className="text-[0.95rem] text-slate">
              Saved simulation runs include their inputs, calculation method, available reasoning and returned metrics. Delete a run here to remove it from both Audit Trail and Report Card.
            </p>
          </Panel>
          <Panel title="What the confidence levels mean" tone="flat">
            <ul className="space-y-3 text-[0.95rem]">
              <li className="flex gap-3">
                <Tag tone="gain">High</Tag>
                <span className="text-slate">Inside the fitted data range, well covered.</span>
              </li>
              <li className="flex gap-3">
                <Tag>Medium</Tag>
                <span className="text-slate">Inside the range, but data is thin for one input.</span>
              </li>
              <li className="flex gap-3">
                <Tag tone="loss">Low</Tag>
                <span className="text-slate">Outside what the model has seen. Treat as a rough guide.</span>
              </li>
            </ul>
          </Panel>
        </div>
      </div>
      <NextSteps href="/audit" />
    </>
  );
}
