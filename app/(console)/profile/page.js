"use client";

import { useEffect, useState } from "react";
import PageHeader from "@/components/console/PageHeader";
import NextSteps from "@/components/console/NextSteps";
import { Panel, Button, Tag } from "@/components/ui";

const QUESTIONS = [
  { key: "reaction", q: "If your portfolio fell 15% in a week, what would you most likely do?", options: ["Hold and review", "Trim some positions", "Move mostly to cash"] },
  { key: "horizon", q: "When might you need this money?", options: ["Within 1 year", "In 1–5 years", "In 5+ years"] },
  { key: "loss", q: "What temporary portfolio loss could you tolerate before changing your plan?", options: ["Up to 5%", "About 10–15%", "More than 15%"] },
];

export default function Page() {
  const [answers, setAnswers] = useState({});
  const [profileMeta, setProfileMeta] = useState(null);
  const [saved, setSaved] = useState(false);
  const [loading, setLoading] = useState(false);
  const [status, setStatus] = useState("");

  useEffect(() => {
    let ignore = false;
    fetch("/api/profile")
      .then((r) => r.json())
      .then((data) => {
        if (ignore) return;
        setProfileMeta(data);
        if (Array.isArray(data.questions)) {
          const mapped = {};
          data.questions.forEach((item) => {
            if (item.key) mapped[item.key] = item.answer;
          });
          setAnswers(mapped);
          setSaved(Object.keys(mapped).length > 0);
        }
      })
      .catch(() => {});
    return () => {
      ignore = true;
    };
  }, []);

  async function saveProfile() {
    if (QUESTIONS.some((q) => !answers[q.key])) {
      setStatus("Please answer all three questions first.");
      return;
    }
    setLoading(true);
    setStatus("");
    const comfort = answers.loss === "Up to 5%" ? -5 : answers.loss === "About 10–15%" ? -12 : -20;
    const breaking = answers.loss === "Up to 5%" ? -10 : answers.loss === "About 10–15%" ? -18 : -30;
    try {
      const response = await fetch("/api/profile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          comfort_threshold_pct: comfort,
          breaking_point_pct: breaking,
          reaction_style: answers.reaction,
          answers: QUESTIONS.map((q) => ({ key: q.key, question: q.q, answer: answers[q.key] })),
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || data.detail || "Could not save profile.");
      setProfileMeta(data);
      setSaved(true);
      setStatus("Your risk profile has been saved.");
    } catch (error) {
      setStatus(error.message || "Could not save profile.");
    } finally {
      setLoading(false);
    }
  }

  const strategies = Array.isArray(profileMeta?.strategies) ? profileMeta.strategies : [];
  const alignment = profileMeta?.portfolio_alignment || null;

  return (
    <>
      <PageHeader
        title="Risk profile"
        description="Answer a few questions to establish your stated risk tolerance. This is compared directly against your stress simulations and portfolio concentration."
      />
      <div className="grid gap-5 lg:grid-cols-12">
        <Panel className="lg:col-span-8" title="Your risk preferences">
          <div className="space-y-6">
            {QUESTIONS.map((question) => (
              <fieldset key={question.key} className="border-b border-line pb-5 last:border-0">
                <legend className="font-medium">{question.q}</legend>
                <div className="mt-3 grid gap-2 sm:grid-cols-3">
                  {question.options.map((option) => (
                    <label
                      key={option}
                      className={`cursor-pointer rounded-xl border p-3 text-sm ${
                        answers[question.key] === option ? "border-ultra bg-ultra/5" : "border-line"
                      }`}
                    >
                      <input
                        type="radio"
                        name={question.key}
                        checked={answers[question.key] === option}
                        onChange={() => {
                          setAnswers((current) => ({ ...current, [question.key]: option }));
                          setSaved(false);
                        }}
                        className="mr-2"
                      />
                      {option}
                    </label>
                  ))}
                </div>
              </fieldset>
            ))}
            <Button onClick={saveProfile} disabled={loading}>
              {loading ? "Saving…" : saved ? "Update risk profile" : "Save risk profile"}
            </Button>
            {status && (
              <p role="status" className="text-sm text-slate">
                {status}
              </p>
            )}
          </div>
        </Panel>

        <div className="space-y-5 lg:col-span-4">
          <Panel title="Thresholds & alignment">
            {saved && profileMeta?.comfort_threshold_pct != null ? (
              <div className="space-y-3 text-sm">
                <div className="flex justify-between">
                  <span className="text-slate">Comfort threshold</span>
                  <strong className="num">{profileMeta.comfort_threshold_pct}%</strong>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate">Breaking point</span>
                  <strong className="num text-ember-deep">{profileMeta.breaking_point_pct}%</strong>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate">Reaction style</span>
                  <strong>{profileMeta.reaction_style}</strong>
                </div>
                {alignment && (
                  <div className="mt-3 rounded-lg border border-line bg-mist p-3">
                    <div className="mb-1 flex items-center justify-between">
                      <span className="font-semibold">Simulation check</span>
                      <Tag
                        tone={
                          alignment.status === "breaches_breaking_point"
                            ? "loss"
                            : alignment.status === "breaches_comfort"
                            ? "neutral"
                            : "gain"
                        }
                      >
                        {alignment.status.replaceAll("_", " ")}
                      </Tag>
                    </div>
                    <p className="text-xs text-slate leading-relaxed">{alignment.note}</p>
                  </div>
                )}
              </div>
            ) : (
              <p className="text-sm leading-relaxed text-slate">
                Your answers are stored locally and checked against simulation drawdowns. The app
                will not invent answers on your behalf.
              </p>
            )}
          </Panel>

          {strategies.length > 0 && (
            <Panel title="Tailored guardrails">
              <ul className="space-y-3">
                {strategies.map((s, idx) => (
                  <li key={idx} className="rounded-lg border border-line bg-white p-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-sm">{s.title}</span>
                      <Tag tone={s.priority === "high" ? "loss" : "neutral"}>{s.priority}</Tag>
                    </div>
                    <p className="mt-1 text-xs leading-relaxed text-slate">{s.detail}</p>
                  </li>
                ))}
              </ul>
            </Panel>
          )}
        </div>
      </div>
      <NextSteps href="/profile" />
    </>
  );
}
