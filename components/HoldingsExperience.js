"use client";

import { useState, useEffect } from "react";
import PageHeader from "@/components/console/PageHeader";
import NextSteps from "@/components/console/NextSteps";
import { Panel, Button, Tag } from "@/components/ui";
import { DivergingBar } from "@/components/viz/Charts";
import PortfolioSetup from "@/components/PortfolioSetup";
import { SECTORS, inr, pct, holdingImpact } from "@/lib/sample";
import {
  getPortfolio,
  submitPaperTrade,
  getPaperOrders,
  cancelPaperOrder,
  processPendingOrders,
  refreshPortfolioPrices,
  updateCashBalance,
  deleteHolding,
} from "@/lib/api";

const stress = (h) => {
  if (Number.isFinite(Number(h?.stress_impact_pct))) {
    return Number(h.stress_impact_pct);
  }
  const fallback = holdingImpact("oil", h) + holdingImpact("rates", h);
  return Number.isFinite(fallback) ? Math.round(fallback * 10) / 10 : 0;
};

export default function HoldingsExperience() {
  const [portfolio, setPortfolio] = useState(null);
  const [persistenceUnavailable, setPersistenceUnavailable] = useState(false);
  const [orders, setOrders] = useState([]);
  const [loading, setLoading] = useState(true);
  const [side, setSide] = useState("Buy");
  const [selectedHoldingId, setSelectedHoldingId] = useState("");
  const [quantity, setQuantity] = useState(1);
  const [orderType, setOrderType] = useState("Market");
  const [customLimitPrice, setCustomLimitPrice] = useState("");
  const [tradeStatus, setTradeStatus] = useState(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [cancellingOrderId, setCancellingOrderId] = useState(null);
  const [isProcessing, setIsProcessing] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [showHoldingEditor, setShowHoldingEditor] = useState(false);
  const [editingHoldingId, setEditingHoldingId] = useState(null);
  const [holdingForm, setHoldingForm] = useState({
    ticker: "",
    name: "",
    sector: "other",
    quantity: "1",
    avg_buy_price: "",
    current_price: "",
    purchase_date: "",
  });
  const [holdingSaveBusy, setHoldingSaveBusy] = useState(false);
  const [holdingSaveMessage, setHoldingSaveMessage] = useState(null);
  const [deletingHoldingId, setDeletingHoldingId] = useState(null);
  const [showCashEditor, setShowCashEditor] = useState(false);
  const [cashInput, setCashInput] = useState("");
  const [cashBusy, setCashBusy] = useState(false);

  function openHoldingEditor(holding = null) {
    setEditingHoldingId(holding?.id || null);
    setHoldingForm(
      holding
        ? {
            ticker: holding.ticker || "",
            name: holding.name || "",
            sector: holding.sector || "other",
            quantity: String(holding.quantity ?? "1"),
            avg_buy_price: holding.avg_buy_price == null ? "" : String(holding.avg_buy_price),
            current_price: holding.current_price == null ? "" : String(holding.current_price),
            purchase_date: holding.purchase_date || "",
          }
        : {
            ticker: "",
            name: "",
            sector: "other",
            quantity: "1",
            avg_buy_price: "",
            current_price: "",
            purchase_date: "",
          }
    );
    setHoldingSaveMessage(null);
    setShowHoldingEditor(true);
  }

  async function saveHolding(e) {
    e.preventDefault();
    const quantityValue = Number(holdingForm.quantity);
    const avgValue = Number(holdingForm.avg_buy_price);
    const currentValue = Number(holdingForm.current_price);
    if (
      !holdingForm.name.trim() ||
      !Number.isFinite(quantityValue) ||
      quantityValue <= 0 ||
      !Number.isFinite(avgValue) ||
      avgValue <= 0 ||
      !Number.isFinite(currentValue) ||
      currentValue <= 0
    ) {
      setHoldingSaveMessage({
        type: "error",
        text: "Enter a company name, positive quantity, average purchase price, and current price.",
      });
      return;
    }
    setHoldingSaveBusy(true);
    setHoldingSaveMessage(null);
    try {
      const response = await fetch(
        editingHoldingId
          ? `/api/portfolio/holdings/${encodeURIComponent(editingHoldingId)}`
          : "/api/portfolio/holdings",
        {
          method: editingHoldingId ? "PUT" : "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...holdingForm,
            quantity: quantityValue,
            avg_buy_price: avgValue,
            current_price: currentValue,
          }),
        }
      );
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data?.success === false) {
        throw new Error(data?.message || data?.detail || "Unable to save this holding.");
      }
      setShowHoldingEditor(false);
      setHoldingSaveMessage({
        type: "success",
        text: editingHoldingId ? "Holding updated." : "Holding added.",
      });
      await reloadPortfolio();
    } catch (error) {
      setHoldingSaveMessage({
        type: "error",
        text: error.message || "Unable to save this holding.",
      });
    } finally {
      setHoldingSaveBusy(false);
    }
  }

  async function handleDeleteHolding(holding) {
    if (
      typeof window !== "undefined" &&
      !window.confirm(`Remove ${holding.name} from your portfolio? Pending orders for this holding will also be cleared.`)
    ) {
      return;
    }
    setDeletingHoldingId(holding.id);
    setHoldingSaveMessage(null);
    try {
      const res = await deleteHolding(holding.id);
      if (res?.success) {
        if (selectedHoldingId === holding.id) setSelectedHoldingId("");
        setHoldingSaveMessage({ type: "success", text: `${holding.name} removed from portfolio.` });
        await reloadPortfolio();
      } else {
        setHoldingSaveMessage({ type: "error", text: res?.message || "Failed to delete holding." });
      }
    } finally {
      setDeletingHoldingId(null);
    }
  }

  async function handleSaveCash(e) {
    e.preventDefault();
    const val = Number(cashInput);
    if (!Number.isFinite(val) || val < 0) {
      setHoldingSaveMessage({ type: "error", text: "Enter a non-negative cash balance." });
      return;
    }
    setCashBusy(true);
    setHoldingSaveMessage(null);
    try {
      const res = await updateCashBalance({ cash_balance: val });
      if (res?.success) {
        setShowCashEditor(false);
        setHoldingSaveMessage({ type: "success", text: `Cash balance updated to ${inr(val)}.` });
        await reloadPortfolio();
      } else {
        setHoldingSaveMessage({ type: "error", text: res?.message || "Could not update cash balance." });
      }
    } finally {
      setCashBusy(false);
    }
  }

  async function reloadPortfolio() {
    setLoading(true);
    try {
      const [portData, ordersData] = await Promise.all([getPortfolio(), getPaperOrders()]);
      if (portData?.api_unavailable) {
        setPersistenceUnavailable(true);
        setPortfolio(null);
      } else if (portData) {
        setPersistenceUnavailable(false);
        setPortfolio(portData);
        if (portData.holdings?.length > 0) {
          const stillExists = portData.holdings.some((h) => h.id === selectedHoldingId);
          if (!selectedHoldingId || !stillExists) {
            setSelectedHoldingId(portData.holdings[0].id);
          }
        }
      }
      if (Array.isArray(ordersData)) {
        setOrders(ordersData);
      }
    } catch (e) {
      console.error("Failed to load portfolio:", e);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    let ignore = false;
    Promise.all([getPortfolio(), getPaperOrders()])
      .then(([portData, ordersData]) => {
        if (!ignore) {
          if (portData?.api_unavailable) {
            setPersistenceUnavailable(true);
            setPortfolio(null);
          } else if (portData) {
            setPersistenceUnavailable(false);
            setPortfolio(portData);
            if (portData.holdings?.length > 0) {
              setSelectedHoldingId((prev) => prev || portData.holdings[0].id);
            }
          }
          if (Array.isArray(ordersData)) setOrders(ordersData);
          setLoading(false);
        }
      })
      .catch((e) => {
        console.error(e);
        if (!ignore) setLoading(false);
      });
    return () => {
      ignore = true;
    };
  }, []);

  const holdings = portfolio?.holdings || [];
  const totalValue = portfolio?.portfolio_value || 0;
  const cashBalance = portfolio?.cash_balance ?? 0;
  const reservedCash = portfolio?.reserved_cash ?? 0;
  const availableCash = portfolio?.available_cash ?? Math.max(0, cashBalance - reservedCash);
  const isLive = portfolio?.is_live ?? false;

  if (loading) {
    return (
      <>
        <PageHeader title="Holdings" description="Set up your portfolio to begin." />
        <Panel title="Loading portfolio">Loading your saved portfolio…</Panel>
      </>
    );
  }
  if (persistenceUnavailable) {
    return (
      <>
        <PageHeader title="Holdings" description="Saved portfolio status could not be verified." />
        <Panel title="Unable to load saved portfolio">
          <p className="text-sm text-slate">
            {portfolio?.error_message || "The server did not return your saved portfolio."} Your
            existing data has not been replaced. Check the server connection and retry.
          </p>
          <div className="mt-4">
            <Button onClick={() => void reloadPortfolio()}>Retry loading</Button>
          </div>
        </Panel>
      </>
    );
  }
  if (holdings.length === 0) {
    return (
      <>
        <PageHeader
          title="Holdings"
          description="Your portfolio is empty until you add or import your own holdings."
        />
        <PortfolioSetup onImported={reloadPortfolio} />
      </>
    );
  }

  const top3 = [...holdings].sort((a, b) => b.weight - a.weight).slice(0, 3);
  const selectedHolding = holdings.find((h) => h.id === selectedHoldingId) || holdings[0];
  const currentMarketPrice = selectedHolding?.current_price || 0;

  const effectivePrice =
    orderType === "Limit"
      ? customLimitPrice !== "" && !isNaN(parseFloat(customLimitPrice))
        ? parseFloat(customLimitPrice)
        : currentMarketPrice
      : currentMarketPrice;

  const estTotal = quantity > 0 ? quantity * effectivePrice : 0;

  function handleHoldingSelect(e) {
    const newId = e.target.value;
    setSelectedHoldingId(newId);
    const target = holdings.find((h) => h.id === newId);
    if (target?.current_price) {
      setCustomLimitPrice(target.current_price.toString());
    }
  }

  const projectedStatus = (() => {
    if (orderType === "Market") {
      return {
        label: "Immediate execution",
        tone: "gain",
        desc: `Executes immediately at current market price (${inr(currentMarketPrice)}).`,
      };
    }
    const lim = parseFloat(customLimitPrice) || 0;
    if (lim <= 0) {
      return {
        label: "Specify limit price",
        tone: "neutral",
        desc: "Please enter a valid limit price greater than ₹0.",
      };
    }
    if (side === "Buy") {
      if (currentMarketPrice <= lim) {
        return {
          label: "Immediate execution eligible",
          tone: "gain",
          desc: `Market (${inr(currentMarketPrice)}) ≤ Limit (${inr(lim)}). Will execute immediately upon placement.`,
        };
      }
      return {
        label: "Will be PENDING",
        tone: "neutral",
        desc: `Market (${inr(currentMarketPrice)}) > Limit (${inr(lim)}). Order will queue as PENDING and await lower price.`,
      };
    }
    if (currentMarketPrice >= lim) {
      return {
        label: "Immediate execution eligible",
        tone: "gain",
        desc: `Market (${inr(currentMarketPrice)}) ≥ Limit (${inr(lim)}). Will execute immediately upon placement.`,
      };
    }
    return {
      label: "Will be PENDING",
      tone: "neutral",
      desc: `Market (${inr(currentMarketPrice)}) < Limit (${inr(lim)}). Order will queue as PENDING and await higher price.`,
    };
  })();

  const pendingOrders = orders.filter((o) => o.status?.toUpperCase() === "PENDING");
  const pastOrders = orders.filter((o) => o.status?.toUpperCase() !== "PENDING");

  async function handleRefreshPrices() {
    setLoading(true);
    setHoldingSaveMessage(null);
    try {
      const res = await refreshPortfolioPrices();
      if (res?.message) {
        setHoldingSaveMessage({
          type: res.updated_count > 0 ? "success" : "info",
          text: res.message,
        });
      }
      await reloadPortfolio();
    } catch (e) {
      console.error(e);
    } finally {
      setLoading(false);
    }
  }

  async function handleProcessPendingOrders() {
    setIsProcessing(true);
    try {
      const res = await processPendingOrders();
      if (res && res.executed_count > 0) {
        setTradeStatus({
          type: "success",
          message: `${res.executed_count} pending order(s) reached limit price and executed!`,
        });
      } else {
        setTradeStatus({
          type: "pending",
          message: "Checked pending orders: current market prices have not met limit triggers yet.",
        });
      }
      await reloadPortfolio();
    } catch (err) {
      setTradeStatus({ type: "error", message: err.message || "Failed to process orders." });
    } finally {
      setIsProcessing(false);
    }
  }

  async function handleCancelOrder(orderId) {
    setCancellingOrderId(orderId);
    try {
      const res = await cancelPaperOrder(orderId);
      if (res && res.success) {
        setTradeStatus({
          type: "pending",
          message: `Order #${orderId} was cancelled. Reserved cash/shares have been freed.`,
        });
        await reloadPortfolio();
      } else {
        setTradeStatus({
          type: "error",
          message: res?.message || "Failed to cancel order.",
        });
      }
    } catch (err) {
      setTradeStatus({ type: "error", message: err.message || "Failed to cancel order." });
    } finally {
      setCancellingOrderId(null);
    }
  }

  async function handleTradeSubmit(e) {
    e.preventDefault();
    const targetId = selectedHoldingId || selectedHolding?.id;
    if (!targetId || quantity <= 0) return;

    setIsSubmitting(true);
    setTradeStatus(null);

    try {
      const payload = {
        holding_id: targetId,
        side: side.toLowerCase(),
        quantity: parseInt(quantity, 10),
        order_type: orderType.toLowerCase(),
        confirmed: true,
      };

      if (orderType === "Limit") {
        const lim = parseFloat(customLimitPrice);
        payload.limit_price = lim;
        payload.price = lim;
      } else {
        payload.price = currentMarketPrice;
      }

      const res = await submitPaperTrade(payload);

      if (res && res.success) {
        if (res.status === "PENDING") {
          setTradeStatus({
            type: "pending",
            message: res.message || "Limit order placed and awaiting execution.",
          });
        } else {
          setTradeStatus({
            type: "success",
            message: res.message || `Order executed at ${inr(res.executed_price || res.price)}.`,
          });
        }
        await reloadPortfolio();
      } else {
        setTradeStatus({
          type: "error",
          message: res?.message || res?.detail || "Order could not be executed.",
        });
      }
    } catch (err) {
      setTradeStatus({ type: "error", message: err.message || "Failed to submit trade." });
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <>
      <PageHeader
        title="Holdings"
        description="What the portfolio owns, real-time stress reaction, and an interactive paper trading ticket."
        actions={
          <div className="flex flex-wrap items-center gap-3">
            <Tag tone={isLive ? "gain" : "neutral"}>
              {isLive ? "Live Market Data" : "Manual / Imported Prices"}
            </Tag>
            <Button onClick={() => openHoldingEditor()}>Add holding</Button>
            <Button
              variant="ghost"
              onClick={() => {
                setCashInput(String(cashBalance));
                setShowCashEditor((v) => !v);
              }}
            >
              Manage Cash ({inr(cashBalance)})
            </Button>
            <Button variant="ghost" onClick={handleRefreshPrices} disabled={loading}>
              {loading ? "Refreshing..." : "Refresh Prices"}
            </Button>
          </div>
        }
      />

      {holdingSaveMessage && (
        <div
          role="status"
          className={`mb-4 rounded-lg border p-3 text-sm ${
            holdingSaveMessage.type === "error"
              ? "border-ember/40 bg-ember-soft text-ember-deep"
              : "border-mint/40 bg-mint-soft text-mint-deep"
          }`}
        >
          {holdingSaveMessage.text}
        </div>
      )}

      {showCashEditor && (
        <Panel
          className="mb-5"
          title="Manage paper cash balance"
          aside={
            <button
              type="button"
              className="text-sm text-slate hover:text-ink"
              onClick={() => setShowCashEditor(false)}
            >
              Close
            </button>
          }
        >
          <form onSubmit={handleSaveCash} className="flex flex-wrap items-end gap-4">
            <label className="block text-sm font-medium text-ink">
              Cash balance (₹)
              <input
                type="number"
                min={reservedCash}
                step="any"
                value={cashInput}
                onChange={(e) => setCashInput(e.target.value)}
                className="mt-1 block w-56 rounded-lg border border-line bg-white px-3 py-2 font-normal outline-none focus:border-ultra"
                required
              />
            </label>
            <Button type="submit" disabled={cashBusy}>
              {cashBusy ? "Updating..." : "Save cash balance"}
            </Button>
            <Button
              type="button"
              variant="ghost"
              onClick={() => setCashInput(String(Math.round(cashBalance + 100000)))}
            >
              + ₹1,00,000
            </Button>
            <span className="text-xs text-slate">
              Available after pending buy orders: {inr(availableCash)}
            </span>
          </form>
        </Panel>
      )}

      {showHoldingEditor && (
        <Panel
          className="mb-5"
          title={editingHoldingId ? "Edit holding" : "Add holding"}
          aside={
            <button
              type="button"
              className="text-sm text-slate hover:text-ink"
              onClick={() => setShowHoldingEditor(false)}
            >
              Close
            </button>
          }
        >
          <form onSubmit={saveHolding} className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {[
              ["ticker", "Ticker symbol", "e.g. RELIANCE"],
              ["name", "Company name", "e.g. Reliance Industries"],
              ["sector", "Sector", "e.g. energy"],
              ["quantity", "Quantity / shares", "e.g. 10"],
              ["avg_buy_price", "Average purchase price (₹)", "e.g. 1250"],
              ["current_price", "Current price per share (₹)", "e.g. 1380"],
            ].map(([key, label, placeholder]) => (
              <label key={key} className="block text-sm font-medium text-ink">
                {label}
                <input
                  name={key}
                  value={holdingForm[key] ?? ""}
                  onChange={(event) =>
                    setHoldingForm((current) => ({ ...current, [key]: event.target.value }))
                  }
                  placeholder={placeholder}
                  type={["quantity", "avg_buy_price", "current_price"].includes(key) ? "number" : "text"}
                  min={["quantity", "avg_buy_price", "current_price"].includes(key) ? "0.01" : undefined}
                  step={["quantity", "avg_buy_price", "current_price"].includes(key) ? "any" : undefined}
                  required={["name", "quantity", "avg_buy_price", "current_price"].includes(key)}
                  className="mt-1 w-full rounded-lg border border-line bg-white px-3 py-2.5 font-normal outline-none focus:border-ultra"
                />
              </label>
            ))}
            <label className="block text-sm font-medium text-ink">
              Purchase date (optional)
              <input
                type="date"
                value={holdingForm.purchase_date}
                onChange={(event) =>
                  setHoldingForm((current) => ({ ...current, purchase_date: event.target.value }))
                }
                className="mt-1 w-full rounded-lg border border-line bg-white px-3 py-2.5 font-normal"
              />
            </label>
            <div className="flex items-end gap-2">
              <Button type="submit" disabled={holdingSaveBusy}>
                {holdingSaveBusy ? "Saving..." : editingHoldingId ? "Save changes" : "Add holding"}
              </Button>
              <Button type="button" variant="ghost" onClick={() => setShowHoldingEditor(false)}>
                Cancel
              </Button>
            </div>
          </form>
        </Panel>
      )}

      <div className="grid gap-5 lg:grid-cols-12">
        <div className="space-y-5 lg:col-span-8">
          <Panel bodyClass="!px-0 !pb-2 !pt-1">
            <div className="scroll-x">
              <table className="w-full min-w-[1220px] table-fixed text-left text-[0.95rem]">
                <thead className="text-sm text-slate">
                  <tr className="border-b border-line">
                    <th className="w-[230px] px-5 py-3 font-medium">Holding</th>
                    <th className="w-[145px] px-3 py-3 font-medium">Weight</th>
                    <th className="w-[105px] px-3 py-3 text-right font-medium whitespace-nowrap">Shares</th>
                    <th className="w-[125px] px-3 py-3 text-right font-medium whitespace-nowrap">Price</th>
                    <th className="w-[155px] px-3 py-3 text-right font-medium whitespace-nowrap">Value</th>
                    <th className="w-[100px] px-3 py-3 text-right font-medium whitespace-nowrap">Today</th>
                    <th className="w-[170px] px-4 py-3 font-medium whitespace-nowrap">Under shock</th>
                    <th className="w-[160px] px-4 py-3 text-right font-medium">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {holdings.map((h) => {
                    const secObj = SECTORS.find((s) => s.id === h.sector);
                    return (
                      <tr key={h.id} className="border-b border-line/70 last:border-0 hover:bg-mist/30 transition-colors">
                        <td className="px-5 py-4 align-middle">
                          <div className="break-words font-semibold leading-6">{h.name}</div>
                          <div className="text-sm text-slate">{secObj ? secObj.label : h.sector}</div>
                        </td>
                        <td className="px-3 py-4 align-middle">
                          <div className="flex items-center gap-2 whitespace-nowrap">
                            <div className="h-1.5 w-16 overflow-hidden rounded-full bg-mist">
                              <div className="h-full rounded-full bg-ultra" style={{ width: `${Math.min(100, h.weight * 4)}%` }} />
                            </div>
                            <span className="num w-9 text-xs text-slate">{h.weight}%</span>
                          </div>
                        </td>
                        <td className="num whitespace-nowrap px-3 py-4 text-right font-mono text-sm align-middle">
                          <div>{h.quantity.toLocaleString("en-IN")}</div>
                          {h.reserved_quantity > 0 && (
                            <div className="text-[10px] text-slate font-sans">
                              {h.reserved_quantity} reserved
                            </div>
                          )}
                        </td>
                        <td className="num whitespace-nowrap px-3 py-4 text-right font-medium align-middle">{inr(h.current_price || 0)}</td>
                        <td className="num whitespace-nowrap px-3 py-4 text-right font-semibold align-middle">{inr(h.value || (totalValue * h.weight) / 100)}</td>
                        <td className={`num whitespace-nowrap px-3 py-4 text-right font-semibold align-middle ${h.day < 0 ? "text-ember-deep" : "text-mint-deep"}`}>
                          {pct(h.day)}
                        </td>
                        <td className="px-4 py-4 align-middle">
                          <div className="min-w-[130px]"><DivergingBar value={stress(h)} max={12} /></div>
                        </td>
                        <td className="px-4 py-4 text-right align-middle">
                          <div className="inline-flex items-center gap-1.5">
                            <Button variant="ghost" className="!px-3 !py-1.5 text-xs" onClick={() => openHoldingEditor(h)}>
                              Edit
                            </Button>
                            <button
                              type="button"
                              disabled={deletingHoldingId === h.id}
                              onClick={() => void handleDeleteHolding(h)}
                              className="rounded-lg border border-ember/30 px-2.5 py-1.5 text-xs font-semibold text-ember-deep hover:bg-ember-soft disabled:opacity-50"
                            >
                              {deletingHoldingId === h.id ? "…" : "Delete"}
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Panel>

          <Panel
            title="Pending Limit Orders"
            aside={
              <div className="flex items-center gap-2">
                <Tag tone={pendingOrders.length > 0 ? "ultra" : "neutral"}>
                  {pendingOrders.length} Pending
                </Tag>
                {pendingOrders.length > 0 && (
                  <Button
                    variant="ghost"
                    className="!px-3 !py-1 text-xs"
                    onClick={handleProcessPendingOrders}
                    disabled={isProcessing}
                  >
                    {isProcessing ? "Checking..." : "Check & Execute"}
                  </Button>
                )}
              </div>
            }
            bodyClass="!px-0 !pb-2 !pt-1"
          >
            <div className="px-5 py-2.5 text-xs text-slate border-b border-line bg-mist/30 flex items-center justify-between">
              <span>
                Pending limit orders are saved in the database and execute when market prices reach your limit condition.
              </span>
              {pastOrders.length > 0 && (
                <button
                  type="button"
                  onClick={() => setShowHistory(!showHistory)}
                  className="font-medium text-ultra hover:underline ml-2 whitespace-nowrap"
                >
                  {showHistory ? "Hide order history" : `View past trades (${pastOrders.length})`}
                </button>
              )}
            </div>

            {pendingOrders.length === 0 ? (
              <div className="p-6 text-center text-sm text-slate">
                No pending orders awaiting execution. Limit orders that cannot immediately fill at current market price are queued here.
              </div>
            ) : (
              <div className="scroll-x">
                <table className="w-full min-w-[640px] text-left text-[0.9rem]">
                  <thead className="text-xs text-slate border-b border-line">
                    <tr>
                      <th className="px-5 py-2.5 font-medium">Order</th>
                      <th className="py-2.5 font-medium">Side</th>
                      <th className="py-2.5 text-right font-medium">Shares</th>
                      <th className="py-2.5 text-right font-medium">Limit</th>
                      <th className="py-2.5 text-right font-medium">Market</th>
                      <th className="py-2.5 text-right font-medium">Committed</th>
                      <th className="py-2.5 text-center font-medium">Condition</th>
                      <th className="px-5 py-2.5 text-right font-medium">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pendingOrders.map((o) => {
                      const isBuy = o.side.toLowerCase() === "buy";
                      const canExecuteNow =
                        typeof o.eligible_now === "boolean"
                          ? o.eligible_now
                          : o.market_price != null &&
                            (isBuy ? o.market_price <= o.limit_price : o.market_price >= o.limit_price);
                      return (
                        <tr key={o.id} className="border-b border-line/70 last:border-0 hover:bg-mist/30 transition-colors">
                          <td className="px-5 py-3">
                            <div className="font-semibold text-ink">{o.holding_name || o.ticker}</div>
                            <div className="text-xs text-slate font-mono">{o.ticker}</div>
                          </td>
                          <td className="py-3">
                            <span
                              className={`inline-block px-2 py-0.5 rounded text-xs font-semibold ${
                                isBuy ? "bg-mint-soft text-mint-deep" : "bg-ember-soft text-ember-deep"
                              }`}
                            >
                              {o.side.toUpperCase()}
                            </span>
                          </td>
                          <td className="num py-3 text-right font-mono text-xs">{o.quantity.toLocaleString("en-IN")}</td>
                          <td className="num py-3 text-right font-medium">{inr(o.limit_price || o.price)}</td>
                          <td className="num py-3 text-right font-medium text-slate">
                            {o.market_price ? inr(o.market_price) : "—"}
                          </td>
                          <td className="num py-3 text-right font-semibold">{inr(o.total_val)}</td>
                          <td className="py-3 text-center">
                            <Tag tone={canExecuteNow ? "gain" : "neutral"}>
                              {canExecuteNow
                                ? "Eligible"
                                : isBuy
                                ? `≤ ${inr(o.limit_price)}`
                                : `≥ ${inr(o.limit_price)}`}
                            </Tag>
                          </td>
                          <td className="px-5 py-3 text-right">
                            <button
                              type="button"
                              onClick={() => handleCancelOrder(o.id)}
                              disabled={cancellingOrderId === o.id}
                              className="text-xs font-medium text-ember-deep hover:underline disabled:opacity-50"
                            >
                              {cancellingOrderId === o.id ? "Cancelling..." : "Cancel"}
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {showHistory && pastOrders.length > 0 && (
              <div className="border-t border-line mt-2">
                <div className="px-5 py-2 text-xs font-semibold text-slate uppercase tracking-wider bg-mist/40">
                  Past Executed / Cancelled Orders
                </div>
                <div className="scroll-x">
                  <table className="w-full min-w-[640px] text-left text-[0.85rem]">
                    <thead className="text-xs text-slate border-b border-line">
                      <tr>
                        <th className="px-5 py-2 font-medium">Holding</th>
                        <th className="py-2 font-medium">Side / Type</th>
                        <th className="py-2 text-right font-medium">Shares</th>
                        <th className="py-2 text-right font-medium">Price</th>
                        <th className="py-2 text-right font-medium">Total</th>
                        <th className="px-5 py-2 text-center font-medium">Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pastOrders.slice(0, 10).map((po) => (
                        <tr key={po.id} className="border-b border-line/50 last:border-0 hover:bg-mist/20">
                          <td className="px-5 py-2 font-medium">{po.holding_name || po.ticker}</td>
                          <td className="py-2 capitalize text-slate">
                            {po.side} • {po.order_type}
                          </td>
                          <td className="num py-2 text-right">{po.quantity}</td>
                          <td className="num py-2 text-right">{inr(po.executed_price || po.price)}</td>
                          <td className="num py-2 text-right font-medium">{inr(po.total_val)}</td>
                          <td className="px-5 py-2 text-center">
                            <Tag tone={po.status === "EXECUTED" ? "gain" : "loss"}>
                              {po.status}
                            </Tag>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </Panel>
        </div>

        <div className="space-y-5 lg:col-span-4">
          <Panel title="Paper trade" aside={<Tag tone="gain">Simulated</Tag>}>
            <form onSubmit={handleTradeSubmit} className="space-y-4">
              <div>
                <label className="mb-1.5 block text-xs font-semibold text-slate uppercase tracking-wider">Side</label>
                <div className="flex rounded-lg border border-line p-1 bg-bone">
                  {["Buy", "Sell"].map((s) => (
                    <button
                      key={s}
                      type="button"
                      onClick={() => setSide(s)}
                      className={`flex-1 rounded-md py-1.5 text-sm font-semibold transition-all ${
                        side === s ? "bg-ultra text-white shadow-sm" : "text-slate hover:text-ink"
                      }`}
                    >
                      {s}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <label htmlFor="sym" className="mb-1.5 block text-sm text-slate">Holding</label>
                <select
                  id="sym"
                  value={selectedHolding?.id || ""}
                  onChange={handleHoldingSelect}
                  className="w-full rounded-lg border border-line bg-white px-3 py-2.5 text-sm font-medium focus:border-ultra focus:outline-none"
                >
                  {holdings.map((h) => (
                    <option key={h.id} value={h.id}>
                      {h.name} ({inr(h.current_price || 0)})
                    </option>
                  ))}
                </select>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="qty" className="mb-1.5 block text-sm text-slate">Quantity</label>
                  <input
                    id="qty"
                    type="number"
                    min="1"
                    value={quantity}
                    onChange={(e) => setQuantity(Math.max(1, parseInt(e.target.value || "1", 10)))}
                    className="num w-full rounded-lg border border-line bg-white px-3 py-2.5 text-sm font-medium focus:border-ultra focus:outline-none"
                  />
                </div>
                <div>
                  <label htmlFor="ot" className="mb-1.5 block text-sm text-slate">Order</label>
                  <select
                    id="ot"
                    value={orderType}
                    onChange={(e) => setOrderType(e.target.value)}
                    className="w-full rounded-lg border border-line bg-white px-3 py-2.5 text-sm font-medium focus:border-ultra focus:outline-none"
                  >
                    <option>Market</option>
                    <option>Limit</option>
                  </select>
                </div>
              </div>

              {orderType === "Limit" && (
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label htmlFor="lprice" className="text-sm font-medium text-ink">Limit Price (₹)</label>
                    <span className="text-xs text-slate">Market: {inr(currentMarketPrice)}</span>
                  </div>
                  <div className="relative">
                    <span className="absolute left-3 top-2.5 text-slate font-medium text-sm">₹</span>
                    <input
                      id="lprice"
                      type="number"
                      step="0.01"
                      min="0.01"
                      value={customLimitPrice !== "" ? customLimitPrice : (selectedHolding?.current_price?.toString() || "")}
                      onChange={(e) => setCustomLimitPrice(e.target.value)}
                      placeholder={currentMarketPrice?.toString() || "0"}
                      className="num w-full rounded-lg border border-line bg-white pl-7 pr-3 py-2.5 text-sm font-medium focus:border-ultra focus:outline-none"
                    />
                  </div>
                </div>
              )}

              <div className="rounded-lg bg-mist/60 border border-line p-3 text-xs space-y-2">
                <div className="flex justify-between items-center text-slate">
                  <span>Order Type</span>
                  <span className="font-semibold text-ink">
                    {orderType === "Limit" ? `Limit @ ${inr(effectivePrice)}` : "Market Order"}
                  </span>
                </div>

                <div className="flex justify-between items-center text-slate">
                  <span>Market Reference</span>
                  <span className="font-mono text-ink">{inr(currentMarketPrice)}</span>
                </div>

                <div className="flex justify-between items-center text-slate">
                  <span>Quantity</span>
                  <span className="font-medium text-ink">{quantity.toLocaleString("en-IN")} shares</span>
                </div>

                <div className="flex justify-between items-center text-slate border-t border-line/60 pt-1.5">
                  <div>
                    <span className="block font-medium">Estimated Total</span>
                    <span className="text-[10px] text-slate/80">Est. value; actual price may vary</span>
                  </div>
                  <span className="font-semibold text-ink text-sm">{inr(estTotal)}</span>
                </div>

                <div className="flex justify-between items-center text-slate border-t border-line/60 pt-1.5">
                  <div>
                    <span>Available Cash</span>
                    {reservedCash > 0 && (
                      <span className="block text-[10px] text-slate/75">
                        ({inr(reservedCash)} reserved for pending)
                      </span>
                    )}
                  </div>
                  <span className="font-semibold text-ink">{inr(availableCash)}</span>
                </div>

                <div className="border-t border-line/60 pt-1.5">
                  <div className="flex items-center justify-between mb-1">
                    <span className="text-slate">Execution Status:</span>
                    <Tag tone={projectedStatus.tone}>{projectedStatus.label}</Tag>
                  </div>
                  <p className="text-[11px] text-slate leading-tight">{projectedStatus.desc}</p>
                </div>
              </div>

              {tradeStatus && (
                <div
                  className={`rounded-lg p-3 text-xs flex items-start gap-2.5 ${
                    tradeStatus.type === "success"
                      ? "bg-mint-soft text-mint-deep border border-mint/40"
                      : tradeStatus.type === "pending"
                      ? "bg-mist text-ink border border-line"
                      : "bg-ember-soft text-ember-deep border border-ember/40"
                  }`}
                >
                  <div className="pt-0.5">
                    {tradeStatus.type === "success" && <Tag tone="gain">Executed</Tag>}
                    {tradeStatus.type === "pending" && <Tag tone="neutral">Pending</Tag>}
                    {tradeStatus.type === "error" && <Tag tone="loss">Rejected</Tag>}
                  </div>
                  <div className="flex-1 leading-snug font-medium">{tradeStatus.message}</div>
                </div>
              )}

              <Button type="submit" className="w-full" disabled={isSubmitting}>
                {isSubmitting
                  ? "Placing Order..."
                  : orderType === "Limit"
                  ? `Place Paper ${side} (Limit @ ${inr(effectivePrice)})`
                  : `Place Paper ${side} (Market @ ${inr(currentMarketPrice)})`}
              </Button>

              <p className="text-xs text-slate leading-relaxed">
                No real money moves. Confirmed simulated orders are immediately logged to the audit trail.
              </p>
            </form>
          </Panel>

          <Panel title="Concentration" tone="flat">
            <p className="text-[0.95rem] text-slate leading-relaxed">
              Your three largest holdings are{" "}
              <span className="font-medium text-ink">
                {top3.map((h) => h.name).join(", ")}
              </span>
              , together representing{" "}
              <span className="font-semibold text-ultra">
                {top3.reduce((s, h) => s + h.weight, 0).toFixed(1)}%
              </span>{" "}
              of the portfolio equity.
            </p>
          </Panel>
        </div>
      </div>

      <NextSteps href="/holdings" />
    </>
  );
}
