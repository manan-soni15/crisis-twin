"use client";

import { useEffect, useState } from "react";
import PageHeader from "@/components/console/PageHeader";
import NextSteps from "@/components/console/NextSteps";
import { Panel, Readout, Tag } from "@/components/ui";
import { pct, inr } from "@/lib/sample";

export default function Page() {
  const [whyData, setWhyData] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let ignore = false;
    fetch("/api/why")
      .then((response) => response.json())
      .then((data) => {
        if (!ignore) setWhyData(data);
      })
      .catch(() => {
        if (!ignore) setWhyData(null);
      })
      .finally(() => {
        if (!ignore) setLoading(false);
      });
    return () => {
      ignore = true;
    };
  }, []);

  const drivers = Array.isArray(whyData?.drivers) ? whyData.drivers : [];
  const sectors = Array.isArray(whyData?.sector_attribution) ? whyData.sector_attribution : [];
  const run = whyData?.latest_simulation || null;
  const simHoldings = Array.isArray(run?.per_holding)
    ? [...run.per_holding].sort((a, b) => Number(a.impact_pct || 0) - Number(b.impact_pct || 0))
    : [];

  return (
    <>
      <PageHeader
        title="Why it moved"
        description="Inspect daily portfolio drivers, unrealized P/L attribution by sector, and the holding-level breakdown from your latest saved stress simulation."
      />

      {loading ? (
        <Panel title="Attribution">Loading portfolio attribution…</Panel>
      ) : (
        <div className="space-y-5">
          <Panel bodyClass="!p-0">
            <div className="grid divide-y divide-line sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x">
              <Readout
                className="p-5"
                label="Portfolio value"
                value={inr(Number(whyData?.portfolio_value || 0))}
                note={whyData?.price_status === "live_yahoo_finance" ? "Live quotes" : "Stored prices"}
              />
              <Readout
                className="p-5"
                label="Day move"
                value={pct(Number(whyData?.portfolio_day_move_pct || 0), 2)}
                tone={Number(whyData?.portfolio_day_move_pct || 0) < 0 ? "loss" : "gain"}
                note={whyData?.date || "Today"}
              />
              <Readout
                className="p-5"
                label="Unrealized P/L"
                value={
                  whyData?.total_unrealized_pnl == null
                    ? "—"
                    : inr(Number(whyData.total_unrealized_pnl))
                }
                tone={Number(whyData?.total_unrealized_pnl || 0) < 0 ? "loss" : "gain"}
                note={whyData?.return_pct == null ? "Cost unavailable" : pct(Number(whyData.return_pct))}
              />
              <Readout
                className="p-5"
                label="Latest stress estimate"
                value={run?.expected_move_pct == null ? "—" : pct(Number(run.expected_move_pct))}
                tone={Number(run?.expected_move_pct || 0) < 0 ? "loss" : "gain"}
                note={run?.scenario ? run.scenario.slice(0, 26) : "No simulation saved"}
              />
            </div>
          </Panel>

          <div className="grid gap-5 lg:grid-cols-12">
            <Panel className="lg:col-span-6" title="Holdings attribution" aside={`${drivers.length} positions`}>
              {drivers.length ? (
                <div className="divide-y divide-line">
                  {drivers.map((d) => (
                    <div key={d.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                      <div>
                        <p className="font-medium">
                          {d.name} <span className="text-xs text-slate">({d.weight_pct}%)</span>
                        </p>
                        <p className="text-xs text-slate">
                          Day: {pct(Number(d.day_change_pct || 0), 2)} · Unrealized P/L:{" "}
                          {d.unrealized_pnl == null ? "N/A" : inr(Number(d.unrealized_pnl))}
                        </p>
                      </div>
                      <div
                        className={`num font-semibold ${
                          Number(d.contribution_pct) < 0 ? "text-ember-deep" : "text-mint-deep"
                        }`}
                      >
                        {pct(Number(d.contribution_pct || 0), 2)} contrib
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-sm text-slate">No holdings saved yet.</p>
              )}
            </Panel>

            <Panel
              className="lg:col-span-6"
              title="Latest saved stress simulation"
              aside={run ? <Tag>{run.confidence || "Unrated"} confidence</Tag> : null}
            >
              {!run ? (
                <div className="py-4">
                  <p className="font-semibold">No saved simulation yet</p>
                  <p className="mt-1 text-sm text-slate">
                    Run a stress test in the Simulator to inspect factor-level holding impacts here.
                  </p>
                </div>
              ) : (
                <>
                  <h2 className="head text-xl">{run.scenario || "Stress scenario"}</h2>
                  <p className="mt-2 text-sm text-slate">
                    Scenario estimate:{" "}
                    <strong>
                      {run.expected_move_pct == null ? "Not available" : pct(Number(run.expected_move_pct))}
                    </strong>
                    .
                  </p>
                  {simHoldings.length ? (
                    <div className="mt-4 divide-y divide-line">
                      {simHoldings.map((holding) => (
                        <div
                          key={holding.id || holding.ticker || holding.name}
                          className="flex flex-wrap items-center justify-between gap-3 py-3"
                        >
                          <div>
                            <p className="font-medium">{holding.name || holding.ticker || "Holding"}</p>
                            <p className="text-xs text-slate">
                              Current value{" "}
                              {holding.current_value == null
                                ? "not provided"
                                : inr(Number(holding.current_value))}
                            </p>
                          </div>
                          <div
                            className={`num font-semibold ${
                              Number(holding.impact_pct) < 0 ? "text-ember-deep" : "text-mint-deep"
                            }`}
                          >
                            {holding.impact_pct == null ? "N/A" : pct(Number(holding.impact_pct))}
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="mt-4 text-sm text-slate">
                      The saved run did not include holding-level impact data.
                    </p>
                  )}
                </>
              )}
            </Panel>
          </div>

          {sectors.length > 0 && (
            <Panel title="Sector exposure & P/L attribution">
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                {sectors.map((s) => (
                  <div key={s.sector} className="rounded-xl border border-line bg-white p-4">
                    <div className="text-sm font-semibold capitalize">{s.sector}</div>
                    <div className="mt-1 text-xs text-slate">Weight: {s.weight_pct}%</div>
                    <div
                      className={`num mt-2 text-sm font-semibold ${
                        s.unrealized_pnl < 0 ? "text-ember-deep" : "text-mint-deep"
                      }`}
                    >
                      P/L: {inr(s.unrealized_pnl)}
                    </div>
                  </div>
                ))}
              </div>
            </Panel>
          )}
        </div>
      )}
      <NextSteps href="/why" />
    </>
  );
}
