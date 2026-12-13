import { useEffect, useMemo, useState } from "react";
import { api, usePoll, type PlanRequest, type Signal, type TradePlan } from "../api";
import { fmtNum, fmtPct, fmtPrice, fmtTime, fmtUsd } from "../format";
import { EmptyState, ErrorBanner, Panel, Skeleton, Stat } from "../components/bits";
import CandleChart, { type PriceLineSpec } from "../components/CandleChart";

interface Props {
  symbol: string;
  preset: Signal | null;
}

export default function Planner({ symbol, preset }: Props) {
  const deep = usePoll(() => api.deepdive(symbol), 30_000, [symbol]);
  const [mode, setMode] = useState<"signal" | "manual">("signal");
  const [signalIdx, setSignalIdx] = useState(0);
  const [manualDir, setManualDir] = useState<"long" | "short">("short");
  const [account, setAccount] = useState(10_000);
  const [riskPct, setRiskPct] = useState(1);
  const [plan, setPlan] = useState<TradePlan | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);
  const [planLoading, setPlanLoading] = useState(false);
  const [saveMsg, setSaveMsg] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedTick, setSavedTick] = useState(0);

  const saved = usePoll(() => api.listPlans(), 60_000, [savedTick]);
  const directional = useMemo(
    () => (deep.data?.signals ?? []).filter((s) => s.direction === "long" || s.direction === "short"),
    [deep.data]);

  // Deep-link from a signal ("Plan this trade") pre-selects it.
  useEffect(() => {
    if (preset) { setMode("signal"); setSignalIdx(0); }
  }, [preset]);

  const chosen: Signal | null = mode === "signal" && directional.length
    ? directional[Math.min(signalIdx, directional.length - 1)]
    : null;
  const direction: "long" | "short" = chosen ? (chosen.direction as "long" | "short") : manualDir;
  const body: PlanRequest = {
    symbol, direction, account_size: account, risk_pct: riskPct,
    source: chosen ? "signal" : "manual",
    signal_kind: chosen?.kind ?? `manual_${direction}`,
    score: chosen?.score ?? null,
  };
  const bodyKey = JSON.stringify(body);

  useEffect(() => {
    let cancelled = false;
    setPlanLoading(true);
    const t = window.setTimeout(() => {
      api.createPlan(JSON.parse(bodyKey) as PlanRequest)
        .then((p) => { if (!cancelled) { setPlan(p); setPlanError(null); setPlanLoading(false); } })
        .catch((e: unknown) => { if (!cancelled) { setPlanError(e instanceof Error ? e.message : String(e)); setPlanLoading(false); } });
    }, 200);
    return () => { cancelled = true; window.clearTimeout(t); };
  }, [bodyKey]);

  const save = async () => {
    setSaving(true); setSaveMsg(null);
    try {
      const res = await api.savePlan(body);
      setSaveMsg(`Plan #${res.id} saved to the log below.`);
      setSavedTick((n) => n + 1);
    } catch (e) {
      setSaveMsg(`Save failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally { setSaving(false); }
  };

  const lines: PriceLineSpec[] = plan ? [
    { price: plan.entry_price, title: `Entry ${fmtPrice(plan.entry_price)}`, color: "#6ea8fe", width: 2 },
    { price: plan.stop_loss, title: `Stop ${fmtPrice(plan.stop_loss)}`, color: "#e5534b", width: 2 },
    ...plan.take_profits.map((tp, i) => ({ price: tp.price, title: `TP${i + 1} ${tp.r_multiple}R`, color: "#3fb68b", dashed: true })),
  ] : [];
  const chartKlines = plan?.klines?.length ? plan.klines : (deep.data?.klines ?? []).slice(-120);
  const entry = plan?.entry_price;

  return (
    <>
      <Panel title="Plan parameters">
        <div className="form-grid">
          <div>
            <span className="field-label">Source</span>
            <span className="seg" role="group" aria-label="Plan source">
              <button className={mode === "signal" ? "active" : ""} onClick={() => setMode("signal")}>Latest signal</button>
              <button className={mode === "manual" ? "active" : ""} onClick={() => setMode("manual")}>Manual</button>
            </span>
          </div>
          <div>
            <span className="field-label">Direction</span>
            {mode === "signal" && directional.length ? (
              <select className="input" value={signalIdx} onChange={(e) => setSignalIdx(Number(e.target.value))} aria-label="Signal">
                {directional.map((s, i) => (
                  <option key={i} value={i}>{s.kind} → {s.direction} ({Math.round(s.score)})</option>
                ))}
              </select>
            ) : (
              <span className="seg" role="group" aria-label="Direction">
                <button className={manualDir === "long" ? "active" : ""} onClick={() => setManualDir("long")}>Long</button>
                <button className={manualDir === "short" ? "active" : ""} onClick={() => setManualDir("short")}>Short</button>
              </span>
            )}
          </div>
          <div>
            <label className="field-label" htmlFor="acct">Account size (USD)</label>
            <input id="acct" className="input" type="number" min={100} step={500} value={account}
              onChange={(e) => setAccount(Math.max(0, Number(e.target.value) || 0))} style={{ width: 150 }} />
          </div>
          <div>
            <label className="field-label" htmlFor="risk">Risk per trade: {riskPct.toFixed(2)}%</label>
            <input id="risk" type="range" min={0.25} max={3} step={0.25} value={riskPct}
              onChange={(e) => setRiskPct(Number(e.target.value))} />
          </div>
          <div>
            <button className="btn btn-primary" onClick={save} disabled={!plan || saving}>
              {saving ? "Saving…" : "Save plan to log"}
            </button>
          </div>
        </div>
        {mode === "signal" && !directional.length && (
          <p className="caption" style={{ marginTop: 12 }}>
            No live directional signal for {symbol} right now — the planner is using Manual direction instead.
            Check the Symbol view for live signals.
          </p>
        )}
        {chosen && (
          <ul className="reason-list" style={{ marginTop: 12 }}>
            {chosen.reasons.map((r, i) => <li key={i}>{r}</li>)}
          </ul>
        )}
        {saveMsg && <p style={{ color: saveMsg.startsWith("Plan #") ? "var(--up)" : "var(--down)", marginTop: 10 }}>{saveMsg}</p>}
      </Panel>

      {planError && <ErrorBanner message={`Plan failed: ${planError}`} />}
      {planLoading && !plan && <Skeleton rows={5} />}
      {!plan && !planLoading && !planError && <EmptyState title="Building your plan…">Pulling structure and pools for {symbol}.</EmptyState>}

      {plan && entry != null && (
        <>
          <div className="stat-grid">
            <Stat label="Entry (mark)" value={fmtPrice(plan.entry_price)} sub={`zone ${fmtPrice(plan.entry_zone[0])}–${fmtPrice(plan.entry_zone[1])}`} />
            <Stat label="Stop loss" value={fmtPrice(plan.stop_loss)} tone="down"
              sub={`${fmtPct(((plan.stop_loss - entry) / entry) * 100)} · 1R = ${fmtPrice(plan.risk_distance)}`} />
            {plan.take_profits.map((tp, i) => (
              <Stat key={i} label={`TP${i + 1} · ${tp.r_multiple}R`} value={fmtPrice(tp.price)} tone="up"
                sub={`${fmtPct(tp.pct_from_entry)} · exit ${tp.exit_pct}%`} />
            ))}
          </div>

          <Panel title="Plan chart — entry, stop, targets">
            <CandleChart klines={chartKlines} height={480} priceLines={lines} showVolume liveSymbol={symbol} />
            <div className="panel-body" style={{ paddingTop: 0 }}>
              <span className="caption">
                {direction.toUpperCase()} from {plan.signal_kind ?? plan.source}
                {plan.score != null ? ` (score ${Math.round(plan.score)})` : ""}. Targets anchor to liquidity pools, falling back to R-multiples.
              </span>
            </div>
          </Panel>

          <div className="grid-2">
            <Panel title="Levels" flush>
              <div className="tbl-wrap">
                <table className="tbl">
                  <thead><tr><th>Level</th><th className="r">Price</th><th className="r">Dist %</th><th className="r">R</th><th className="r">Exit</th></tr></thead>
                  <tbody>
                    <tr>
                      <td>Entry</td><td className="r mono">{fmtPrice(plan.entry_price)}</td>
                      <td className="r mono">0.00</td><td className="r mono">0.00</td><td className="r muted">—</td>
                    </tr>
                    <tr>
                      <td style={{ color: "var(--down)" }}>Stop loss</td><td className="r mono">{fmtPrice(plan.stop_loss)}</td>
                      <td className="r mono">{fmtPct(((plan.stop_loss - entry) / entry) * 100)}</td>
                      <td className="r mono">-1.00</td><td className="r muted">exit all</td>
                    </tr>
                    {plan.take_profits.map((tp, i) => (
                      <tr key={i}>
                        <td>TP{i + 1}</td><td className="r mono">{fmtPrice(tp.price)}</td>
                        <td className="r mono">{fmtPct(tp.pct_from_entry)}</td>
                        <td className="r mono">{tp.r_multiple.toFixed(2)}</td>
                        <td className="r mono">{tp.exit_pct}%</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Panel>
            <Panel title="Position size & logic">
              <dl className="kv">
                <dt>Risk amount</dt><dd>{fmtUsd(plan.risk_amount)}</dd>
                <dt>Quantity</dt><dd>{fmtNum(plan.qty, 4)} {symbol.replace("USDT", "")}</dd>
                <dt>Notional</dt><dd>{fmtUsd(plan.notional_usd)}</dd>
                <dt>ATR(14)</dt><dd>{fmtPrice(plan.atr)}</dd>
                <dt>Invalidation</dt><dd style={{ fontFamily: "var(--font-ui)" }}>{plan.invalidation}</dd>
              </dl>
              <ul className="reason-list" style={{ marginTop: 12 }}>
                {plan.reasons.map((r, i) => <li key={i}>{r}</li>)}
              </ul>
              <p className="caption" style={{ marginTop: 12 }}>
                Suggested exits: {plan.take_profits.map((tp, i) => `close ${tp.exit_pct}% at TP${i + 1}`).join(", ")}. Estimates for paper trading — confirm with your own setup. Not financial advice.
              </p>
            </Panel>
          </div>
        </>
      )}

      <Panel title="Saved plans" flush>
        {saved.data?.plans.length ? (
          <div className="tbl-wrap">
            <table className="tbl">
              <thead><tr><th>Saved (UTC)</th><th>Symbol</th><th>Direction</th><th className="r">Entry</th><th className="r">Stop</th><th className="r">TP1</th><th className="r">TP2</th><th className="r">TP3</th><th className="r">Qty</th><th></th></tr></thead>
              <tbody>
                {saved.data.plans.map((p) => (
                  <tr key={p.id}>
                    <td className="mono muted">{fmtTime(p.ts_ms)}</td>
                    <td>{p.symbol}</td>
                    <td><span className={`chip ${p.direction === "long" ? "chip-long" : "chip-short"}`}>{p.direction}</span></td>
                    <td className="r mono">{fmtPrice(p.entry_price)}</td>
                    <td className="r mono">{fmtPrice(p.stop_loss)}</td>
                    <td className="r mono">{fmtPrice(p.tp1)}</td>
                    <td className="r mono">{fmtPrice(p.tp2)}</td>
                    <td className="r mono">{fmtPrice(p.tp3)}</td>
                    <td className="r mono">{fmtNum(p.qty, 4)}</td>
                    <td className="r">
                      <button className="btn" title="Delete this saved plan (stops its entry alert)"
                        onClick={async () => { try { await api.deletePlan(p.id); saved.refetch(); } catch { /* next poll resyncs */ } }}>
                        Delete
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <EmptyState title="No saved plans yet">Generate a plan above and choose “Save plan to log”.</EmptyState>
        )}
      </Panel>
    </>
  );
}
