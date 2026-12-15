"use client";

import { useState, useEffect, useCallback } from "react";
import PageHeader from "@/components/console/PageHeader";
import NextSteps from "@/components/console/NextSteps";
import AgentMark from "@/components/AgentMark";
import { Panel, Button, Meter, Tag, TextLink } from "@/components/ui";

const RECORD = [
  { agent: "bull", name: "Bull", v: 54 },
  { agent: "bear", name: "Bear", v: 63 },
  { agent: "audit", name: "Risk Auditor", v: 71 },
];

export default function DebateExperience() {
  const [debateData, setDebateData] = useState(null);
  const [rebuttals, setRebuttals] = useState([]);
  const [loading, setLoading] = useState(true);
  const [rebuttalLoading, setRebuttalLoading] = useState(false);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [activeSpeakerIdx, setActiveSpeakerIdx] = useState(null);
  const [appliedActions, setAppliedActions] = useState({});
  const [actionFeedback, setActionFeedback] = useState({});
  const [applyingIdx, setApplyingIdx] = useState(null);

  useEffect(() => {
    return () => {
      if (typeof window !== "undefined" && "speechSynthesis" in window) {
        window.speechSynthesis.cancel();
      }
    };
  }, []);

  const fetchDebate = useCallback(async (includeRebuttal = false) => {
    if (includeRebuttal) setRebuttalLoading(true);
    else setLoading(true);

    try {
      let runId = null;
      let shock = null;
      if (typeof window !== "undefined") {
        const params = new URLSearchParams(window.location.search);
        runId = params.get("run_id") || window.sessionStorage?.getItem("crisis_twin_last_run_id");
        shock = params.get("shock");
      }

      const res = await fetch("/api/debate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          run_id: runId,
          shock,
          include_rebuttal: includeRebuttal,
        }),
      });

      if (res.ok) {
        const data = await res.json();
        setDebateData(data);
        if (Array.isArray(data.rebuttals) && data.rebuttals.length > 0) {
          setRebuttals(data.rebuttals);
        } else if (!includeRebuttal) {
          setRebuttals([]);
        }
      }
    } catch (e) {
      console.error("Debate fetch error:", e);
    } finally {
      setLoading(false);
      setRebuttalLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      void fetchDebate(false);
    }, 0);
    return () => clearTimeout(timer);
  }, [fetchDebate]);

  const handleApplyAction = async (action, idx) => {
    if (!action?.trade) {
      setActionFeedback((prev) => ({
        ...prev,
        [idx]: { ok: false, text: action?.trade_note || "No executable trade payload for this action." },
      }));
      return;
    }
    setApplyingIdx(idx);
    setActionFeedback((prev) => ({ ...prev, [idx]: null }));
    try {
      const res = await fetch("/api/paper/trade", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          holding_id: action.trade.holding_id,
          quantity: action.trade.quantity,
          side: action.trade.side,
          action_title: action.trade.action_title || action.t,
          confirmed: true,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data?.success) {
        setAppliedActions((prev) => ({ ...prev, [idx]: true }));
        setActionFeedback((prev) => ({
          ...prev,
          [idx]: {
            ok: true,
            text: `${action.trade.side.toUpperCase()} ${action.trade.quantity} ${action.trade.name} executed.`,
          },
        }));
      } else {
        setActionFeedback((prev) => ({
          ...prev,
          [idx]: { ok: false, text: data?.message || data?.detail || "Could not execute trade." },
        }));
      }
    } catch (err) {
      setActionFeedback((prev) => ({
        ...prev,
        [idx]: { ok: false, text: err.message || "Failed to execute paper trade." },
      }));
    } finally {
      setApplyingIdx(null);
    }
  };

  const handleToggleAudio = () => {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return;

    if (isSpeaking) {
      window.speechSynthesis.cancel();
      setIsSpeaking(false);
      setActiveSpeakerIdx(null);
      return;
    }

    const allMessages = [...(debateData?.messages || []), ...rebuttals];
    if (!allMessages.length) return;

    window.speechSynthesis.cancel();
    setIsSpeaking(true);

    const utterances = allMessages.map((m) => {
      const u = new SpeechSynthesisUtterance(`${m.name} says: ${m.text}`);
      if (m.agent === "bear") {
        u.pitch = 0.85;
        u.rate = 0.95;
      } else if (m.agent === "bull") {
        u.pitch = 1.15;
        u.rate = 1.05;
      } else {
        u.pitch = 1.0;
        u.rate = 1.0;
      }
      return u;
    });

    utterances.forEach((u, i) => {
      u.onstart = () => setActiveSpeakerIdx(i);
      u.onend = () => {
        if (i === utterances.length - 1) {
          setIsSpeaking(false);
          setActiveSpeakerIdx(null);
        }
      };
      u.onerror = () => {
        if (i === utterances.length - 1) {
          setIsSpeaking(false);
          setActiveSpeakerIdx(null);
        }
      };
      window.speechSynthesis.speak(u);
    });
  };

  const messages = debateData?.messages || [];
  const actions = debateData?.recommendations?.actions || [];
  const beforeMove = debateData?.recommendations?.before_move_pct ?? 0;
  const afterMove = debateData?.recommendations?.after_move_pct ?? 0;
  const dissentText = debateData?.recommendations?.dissent || "No dissent recorded yet.";
  const scenarioTitle = debateData?.scenario_name || "Loading scenario…";
  const expectedMove = debateData?.expected_move_pct ?? 0;

  return (
    <>
      <PageHeader
        title="Debate room"
        description="A Bull proposes, a Bear attacks, and an independent Risk Auditor checks the numbers with Dalal Street macro grounding."
        actions={
          <>
            <Button icon="play" onClick={() => void fetchDebate(false)}>
              {loading ? "Running..." : "Run debate"}
            </Button>
            <Button variant="ghost" onClick={() => void fetchDebate(true)}>
              {rebuttalLoading ? "Adding..." : "Add a rebuttal round"}
            </Button>
            <Button variant={isSpeaking ? "primary" : "ghost"} onClick={handleToggleAudio}>
              {isSpeaking ? "Pause audio 🔊" : "Listen to debate 🎙️"}
            </Button>
          </>
        }
      />

      <div className="mb-5 flex flex-wrap items-center gap-3 rounded-[10px] border border-line bg-bone px-5 py-3">
        <span className="text-slate">Scenario</span>
        <span className="font-semibold">{scenarioTitle}</span>
        <Tag tone={expectedMove < 0 ? "loss" : "gain"}>
          Expected move {expectedMove > 0 ? "+" : expectedMove < 0 ? "−" : ""}{Math.abs(expectedMove)}%
        </Tag>
        {debateData?.model && (
          <span className="rounded-full bg-mist px-2.5 py-0.5 text-xs text-slate">
            Engine: {debateData.model}
          </span>
        )}
        <span className="ml-auto">
          <TextLink href="/simulator">Change scenario</TextLink>
        </span>
      </div>

      <div className="grid gap-5 lg:grid-cols-12">
        <div className="space-y-5 lg:col-span-8">
          {loading && !messages.length ? (
            <Panel title="Loading debate">Generating portfolio-grounded adversarial debate…</Panel>
          ) : (
            messages.map((m, idx) => {
              const isActiveSpeaker = isSpeaking && activeSpeakerIdx === idx;
              return (
                <article
                  key={`${m.agent}-${m.name}-${idx}`}
                  className={`rounded-[10px] border p-5 transition-all duration-300 ${
                    isActiveSpeaker
                      ? "ring-2 ring-ultra shadow-lg shadow-ultra/20 border-ultra scale-[1.01]"
                      : m.wide
                      ? "border-mint/50 bg-mint-soft/60"
                      : "border-line bg-bone"
                  } ${m.agent === "bear" ? "sm:ml-12" : m.agent === "bull" ? "sm:mr-12" : ""}`}
                >
                  <header className="flex items-center gap-3">
                    <AgentMark agent={m.agent} />
                    <div>
                      <h2 className="head text-[1.15rem] flex items-center gap-2">
                        {m.name}
                        {isActiveSpeaker && (
                          <span className="inline-flex items-center gap-1 rounded-full border border-ultra/30 bg-ultra/10 px-2 py-0.5 text-ultra text-[0.7rem] font-bold uppercase tracking-wider">
                            <span className="inline-block h-2 w-1 animate-pulse rounded-full bg-ultra" />
                            <span className="inline-block h-3.5 w-1 animate-pulse rounded-full bg-ultra" />
                            <span className="inline-block h-1.5 w-1 animate-pulse rounded-full bg-ultra" />
                            <span>Speaking</span>
                          </span>
                        )}
                      </h2>
                      <p className="text-sm text-slate">{m.role}</p>
                    </div>
                    <div className="ml-auto flex items-center gap-2 text-sm text-slate">
                      Confidence{" "}
                      <Meter
                        value={m.conf}
                        tone={m.agent === "bear" ? "ember" : m.agent === "audit" ? "mint" : "ultra"}
                      />
                    </div>
                  </header>
                  <p className="serif mt-4 text-[1.22rem] leading-snug">{m.text}</p>
                  <p className="mt-3 text-sm text-slate">Evidence: {m.evidence}</p>
                </article>
              );
            })
          )}

          {rebuttals.map((r, idx) => {
            const rebuttalSpeakerIdx = messages.length + idx;
            const isActiveSpeaker = isSpeaking && activeSpeakerIdx === rebuttalSpeakerIdx;
            return (
              <article
                key={`rebuttal-${idx}`}
                className={`rounded-[10px] border p-5 border-ultra/40 bg-ice/40 transition-all duration-300 ${
                  isActiveSpeaker
                    ? "ring-2 ring-ultra shadow-lg shadow-ultra/20 border-ultra scale-[1.01]"
                    : ""
                } ${r.agent === "bear" ? "sm:ml-12" : "sm:mr-12"}`}
              >
                <header className="flex items-center gap-3">
                  <AgentMark agent={r.agent} />
                  <div>
                    <h2 className="head text-[1.15rem] flex items-center gap-2">
                      {r.name}
                      {isActiveSpeaker && (
                        <span className="inline-flex items-center gap-1 rounded-full border border-ultra/30 bg-ultra/10 px-2 py-0.5 text-ultra text-[0.7rem] font-bold uppercase tracking-wider">
                          <span>Speaking</span>
                        </span>
                      )}
                    </h2>
                    <p className="text-sm text-slate">{r.role}</p>
                  </div>
                  <div className="ml-auto flex items-center gap-2 text-sm text-slate">
                    Confidence{" "}
                    <Meter value={r.conf} tone={r.agent === "bear" ? "ember" : "ultra"} />
                  </div>
                </header>
                <p className="serif mt-4 text-[1.22rem] leading-snug">{r.text}</p>
                <p className="mt-3 text-sm text-slate">Evidence: {r.evidence}</p>
              </article>
            );
          })}
        </div>

        <div className="space-y-5 lg:col-span-4">
          <Panel tone="ink" title="Portfolio Manager recommends">
            {actions.length ? (
              <ul className="divide-y divide-white/10">
                {actions.map((a, i) => (
                  <li key={i} className="py-3">
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="head text-[1.1rem] text-white">{a.t}</span>
                          {appliedActions[i] ? (
                            <span className="rounded-full bg-mint/20 px-2 py-0.5 text-xs font-semibold text-mint">
                              Applied ✓
                            </span>
                          ) : a.trade ? (
                            <button
                              type="button"
                              onClick={() => void handleApplyAction(a, i)}
                              disabled={applyingIdx === i}
                              className="rounded-full border border-white/20 px-2 py-0.5 text-xs text-ice/80 transition-colors hover:border-white hover:text-white"
                            >
                              {applyingIdx === i
                                ? "Applying..."
                                : `Apply (${a.trade.side.toUpperCase()} ${a.trade.quantity})`}
                            </button>
                          ) : null}
                        </div>
                        <div className="text-[0.95rem] text-ice/75">{a.d}</div>
                        {a.trade_note && !a.trade && (
                          <div className="mt-1 text-xs text-ice/60">{a.trade_note}</div>
                        )}
                        {actionFeedback[i] && (
                          <div
                            className={`mt-1 text-xs ${
                              actionFeedback[i].ok ? "text-mint" : "text-ember"
                            }`}
                          >
                            {actionFeedback[i].text}
                          </div>
                        )}
                      </div>
                      <span className="num font-semibold text-white shrink-0">{a.e}</span>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-ice/75">
                Add holdings to generate actionable rebalancing trades.
              </p>
            )}
            <div className="mt-4 rounded-lg bg-white/10 p-3.5 text-[0.95rem]">
              Expected move changes from{" "}
              <b className="text-white">
                {beforeMove > 0 ? "+" : beforeMove < 0 ? "−" : ""}
                {Math.abs(beforeMove)}%
              </b>{" "}
              to{" "}
              <b className="text-white">
                {afterMove > 0 ? "+" : afterMove < 0 ? "−" : ""}
                {Math.abs(afterMove)}%
              </b>
              .
            </div>
            <div className="mt-4 text-[0.95rem]">
              <span className="font-semibold text-white">Dissent on record.</span> {dissentText}
            </div>
          </Panel>

          <Panel title="Advisor track record" aside="Audit-backed">
            <ul className="space-y-4">
              {(debateData?.advisor_record || RECORD).map((r) => (
                <li key={r.agent}>
                  <div className="mb-1.5 flex items-center justify-between text-[0.95rem]">
                    <span className="flex items-center gap-2">
                      <AgentMark agent={r.agent} size={26} />
                      {r.name}
                    </span>
                    <span className="num font-semibold">{r.v}%</span>
                  </div>
                  <div className="h-2 rounded-full bg-mist">
                    <div className="h-full rounded-full bg-ink" style={{ width: `${r.v}%` }} />
                  </div>
                </li>
              ))}
            </ul>
            <p className="mt-4 text-sm text-slate">
              Share of logged crisis calls aligned with replay outcomes.
            </p>
          </Panel>
        </div>
      </div>

      <NextSteps href="/debate" />
    </>
  );
}
