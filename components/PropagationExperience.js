"use client";

import { useState, useEffect, useCallback } from "react";
import PageHeader from "@/components/console/PageHeader";
import NextSteps from "@/components/console/NextSteps";
import ShockGraph from "@/components/viz/ShockGraph";
import { Panel, Path, Tag, TextLink } from "@/components/ui";
import { SHOCKS, SECTORS, HOLDINGS, SECTOR_IMPACT, HIDDEN_LINKS, holdingImpact, pct } from "@/lib/sample";

export default function PropagationExperience() {
  const [activeShockId, setActiveShockId] = useState("oil");
  const [activeRunId, setActiveRunId] = useState(null);
  const [propagationData, setPropagationData] = useState(null);
  const [loading, setLoading] = useState(false);

  const fetchPropagation = useCallback(async ({ shockId, runId } = {}) => {
    setLoading(true);
    try {
      const qs = runId
        ? `run_id=${encodeURIComponent(runId)}`
        : `shock_id=${encodeURIComponent(shockId || "oil")}`;
      const res = await fetch(`/api/propagate?${qs}`);
      if (res.ok) {
        const data = await res.json();
        setPropagationData(data);
        if (data?.shock?.id) {
          setActiveShockId(data.shock.id);
        }
      }
    } catch (e) {
      console.error("Propagation fetch error:", e);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let initialRunId = null;
    let initialShock = "oil";
    if (typeof window !== "undefined") {
      const params = new URLSearchParams(window.location.search);
      initialRunId = params.get("run_id");
      if (!initialRunId) {
        const storedScenario = window.sessionStorage?.getItem("crisis_twin_last_scenario");
        if (storedScenario) {
          const lower = storedScenario.toLowerCase();
          if (lower.includes("scandal") || lower.includes("accounting")) initialShock = "scandal";
          else if (lower.includes("conflict") || lower.includes("war") || lower.includes("geopolitical")) initialShock = "conflict";
          else if (lower.includes("rate") || lower.includes("repo") || lower.includes("inflation")) initialShock = "rates";
        }
      }
    }
    const timer = setTimeout(() => {
      if (initialRunId) setActiveRunId(initialRunId);
      else setActiveShockId(initialShock);
      void fetchPropagation({ shockId: initialShock, runId: initialRunId });
    }, 0);
    return () => clearTimeout(timer);
  }, [fetchPropagation]);

  const handleTabChange = (shockId) => {
    setActiveRunId(null);
    setActiveShockId(shockId);
    void fetchPropagation({ shockId });
  };

  const activeShockMeta =
    propagationData?.shock || SHOCKS.find((s) => s.id === activeShockId) || SHOCKS[0];

  const paths =
    propagationData?.strongest_paths ||
    HOLDINGS.map((h) => ({
      holding_id: h.id,
      name: h.name,
      sector: SECTORS.find((s) => s.id === h.sector)?.label || h.sector,
      path_nodes: [
        activeShockMeta.label || activeShockMeta.name,
        SECTORS.find((s) => s.id === h.sector)?.label || h.sector,
        h.name,
      ],
      impact_pct: holdingImpact(activeShockId, h),
    }))
      .filter((x) => Math.abs(x.impact_pct) >= 0.5)
      .sort((a, b) => Math.abs(b.impact_pct) - Math.abs(a.impact_pct))
      .slice(0, 4);

  const hidden =
    propagationData?.hidden_exposures ||
    HIDDEN_LINKS.filter((l) => Math.abs((SECTOR_IMPACT[activeShockId] || {})[l.from] || 0) >= 1).map((l) => ({
      from: l.from,
      to: l.to,
      path_nodes: [
        SECTORS.find((s) => s.id === l.from)?.label || l.from,
        HOLDINGS.find((h) => h.id === l.to)?.name || l.to,
      ],
      note: l.note,
    }));

  const vulnerabilities = propagationData?.sector_vulnerabilities || [];

  return (
    <>
      <PageHeader
        title="Propagation map"
        description="Follow a shock from its cause, through sectors, into the stocks you own. Dashed lines are links a sector view would miss."
      />

      <div role="tablist" aria-label="Shock" className="scroll-x mb-5 flex gap-1.5 pb-1">
        {SHOCKS.map((t) => {
          const on = !activeRunId && t.id === activeShockId;
          return (
            <button
              key={t.id}
              role="tab"
              aria-selected={on}
              type="button"
              onClick={() => handleTabChange(t.id)}
              className={`shrink-0 whitespace-nowrap rounded-full px-4 py-2 text-[0.92rem] font-semibold transition-colors ${
                on ? "bg-ink text-white" : "border border-line bg-bone text-slate hover:text-ink"
              }`}
            >
              {t.name}
            </button>
          );
        })}
        {activeRunId && (
          <span className="shrink-0 whitespace-nowrap rounded-full bg-ultra px-4 py-2 text-[0.92rem] font-semibold text-white">
            Custom Run: {activeShockMeta.name}
          </span>
        )}
      </div>

      <div className="grid gap-5 lg:grid-cols-12">
        <Panel
          className="lg:col-span-8"
          title={activeShockMeta.name}
          aside={loading ? "Updating…" : "Hover or focus a name to isolate its paths"}
        >
          <div className="scroll-x">
            <div className="min-w-[620px] pt-2">
              <ShockGraph
                scenario={activeShockId}
                holdingsData={propagationData?.holding_impacts}
                sectorImpactData={propagationData?.sector_impact}
                hiddenLinksData={propagationData?.hidden_exposures}
                sectorsData={propagationData?.sectors}
                interactive
                loss="#ff5a2c"
                gain="#1fa98a"
                className="text-ink"
                showRings={false}
              />
            </div>
          </div>
          <ul className="mt-4 flex flex-wrap gap-x-6 gap-y-2 border-t border-line pt-4 text-sm text-slate">
            <li className="flex items-center gap-2">
              <span className="h-1 w-6 rounded bg-ember" />
              Loss
            </li>
            <li className="flex items-center gap-2">
              <span className="h-1 w-6 rounded bg-mint" />
              Gain
            </li>
            <li className="flex items-center gap-2">
              <span className="w-6 border-t-2 border-dashed border-ember" />
              Indirect link
            </li>
            <li className="flex items-center gap-2">
              <span className="h-2 w-6 rounded bg-slate/50" />
              Thicker means stronger
            </li>
          </ul>
        </Panel>

        <div className="space-y-5 lg:col-span-4">
          <Panel title="Strongest paths">
            {paths.length ? (
              <ul className="space-y-4">
                {paths.map((p) => (
                  <li key={p.holding_id || p.name}>
                    <div className="flex items-baseline justify-between gap-3">
                      <Path nodes={p.path_nodes} className="text-[0.95rem]" />
                      <span
                        className={`num font-bold ${
                          p.impact_pct < 0 ? "text-ember-deep" : "text-mint-deep"
                        }`}
                      >
                        {pct(p.impact_pct)}
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-slate">
                Add holdings to see holding-level shock paths.
              </p>
            )}
          </Panel>

          <Panel title="Hidden exposures" tone="ink">
            {hidden.length ? (
              <ul className="space-y-4">
                {hidden.map((l, idx) => (
                  <li key={l.to + idx}>
                    <Path nodes={l.path_nodes} className="text-white" />
                    <p className="mt-1 text-[0.95rem] text-ice/80">{l.note}</p>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-ice/80">
                This shock has no indirect links across your current holdings.
              </p>
            )}
          </Panel>

          {vulnerabilities.length > 0 && (
            <Panel title="Sector contagion index" aside="0–100">
              <ul className="space-y-2.5 text-sm">
                {vulnerabilities.slice(0, 6).map((v) => (
                  <li key={v.id} className="flex items-center justify-between gap-2">
                    <span className="font-medium">{v.label}</span>
                    <div className="flex items-center gap-2">
                      <span className="num text-xs text-slate">{v.score}</span>
                      <Tag tone={v.tone === "ember" ? "loss" : v.tone === "mint" ? "gain" : "neutral"}>
                        {v.status}
                      </Tag>
                    </div>
                  </li>
                ))}
              </ul>
            </Panel>
          )}

          <TextLink href={activeRunId ? `/debate?run_id=${encodeURIComponent(activeRunId)}` : `/debate?shock=${encodeURIComponent(activeShockId)}`}>
            Ask the advisors about these paths
          </TextLink>
        </div>
      </div>

      <NextSteps href="/propagation" />
    </>
  );
}
