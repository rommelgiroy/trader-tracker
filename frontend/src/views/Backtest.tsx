import { useEffect, useState } from "react";
import { api, type BacktestData, type BtDataset } from "../api";
import { fmtNum, fmtPrice, fmtTime } from "../format";
import { DirChip, EmptyState, ErrorBanner, Panel, Skeleton, Stat } from "../components/bits";
import LineChart from "../components/LineChart";

export default function Backtest() {
  const [data, setData] = useState<BacktestData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [mode, setMode] = useState<"seq" | "all">("seq");

  const load = (fresh = false) => {
    setLoading(true);
    api.backtest(fresh)
      .then((d) => { setData(d); setError(null); })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setLoading(false));
  };
  useEffect(() => { load(false); }, []);

  if (loading && !data) {
    return (
      <>
        <Skeleton rows={4} />
        <p className="caption">Running causal backtest over stored history — first computation takes ~10s, then cached for 10 minutes.</p>
      </>
    );
  }
  if (error && !data) return <ErrorBanner message={error} onRetry={() => load(false)} />;
  if (!data) return <EmptyState title="No backtest data">Run the collector first so there is history to test against.</EmptyState>;

  const ds: BtDataset = mode === "seq" ? data.sequential : data;
  const o = ds.overall;
  const ranges = Object.values(data.ranges);
  const fromTs = ranges.length ? Math.min(...ranges.map((r) => r.from_ts)) : null;
  const toTs = ranges.length ? Math.max(...ranges.map((r) => r.to_ts)) : null;
  const finalCum = ds.equity.length ? ds.equity[ds.equity.length - 1].cum_r : 0;

  return (
    <>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16, flexWrap: "wrap", gap: 12 }}>
        <span className="seg" role="group" aria-label="Backtest mode">
          <button className={mode === "seq" ? "active" : ""} onClick={() => setMode("seq")}>One position per symbol</button>
          <button className={mode === "all" ? "active" : ""} onClick={() => setMode("all")}>All signals</button>
        </span>
        <button className="btn" onClick={() => load(true)} disabled={loading}>
          {loading ? "Running…" : "Re-run backtest"}
        </button>
      </div>

      <div className="stat-grid">
        <Stat label="Trades" value={o.trades.toLocaleString()} sub={`of ${ds.trades_total.toLocaleString()} total in mode`} />
        <Stat label="Win rate" value={`${o.win_rate_pct}%`} tone={o.win_rate_pct >= 50 ? "up" : "down"} />
        <Stat label="Avg R (net)" value={`${o.avg_r_net >= 0 ? "+" : ""}${o.avg_r_net.toFixed(3)}R`}
          sub={`gross ${o.total_r_gross >= 0 ? "+" : ""}${o.total_r_gross}R total`} tone={o.avg_r_net >= 0 ? "up" : "down"} />
        <Stat label="Total R (net)" value={`${o.total_r_net >= 0 ? "+" : ""}${o.total_r_net}R`} tone={o.total_r_net >= 0 ? "up" : "down"} />
        <Stat label="Profit factor" value={o.profit_factor != null ? o.profit_factor.toFixed(2) : "—"} />
        <Stat label="Max drawdown" value={`${o.max_drawdown_r}R`} tone="down" sub={`avg hold ${o.avg_hold_candles} candles`} />
      </div>

      <Panel title={`Equity curve (cumulative net R, by exit) — ${mode === "seq" ? "one position per symbol" : "all signals"}`}>
        {ds.equity.length > 1 ? (
          <LineChart
            times={ds.equity.map((e) => e.ts)}
            baseline={0}
            height={240}
            valueFormat={(v) => `${v.toFixed(0)}R`}
            series={[{ name: "Cumulative net R", color: finalCum >= 0 ? "#3fb68b" : "#e5534b", values: ds.equity.map((e) => e.cum_r) }]}
          />
        ) : (
          <EmptyState title="No trades in this mode">No signals passed the entry filters over the available history.</EmptyState>
        )}
      </Panel>

      <div className="grid-2">
        <Panel title="By signal kind" flush>
          <div className="tbl-wrap">
            <table className="tbl">
              <thead><tr><th>Kind</th><th className="r">Trades</th><th className="r">Win %</th><th className="r">Avg R</th><th className="r">Total R</th><th className="r">PF</th></tr></thead>
              <tbody>
                {ds.by_kind.map((k) => (
                  <tr key={k.kind}>
                    <td><DirChip kind={k.kind} direction={k.direction} /></td>
                    <td className="r mono">{k.trades}</td>
                    <td className="r mono">{k.win_rate_pct}</td>
                    <td className="r mono" style={{ color: k.avg_r_net >= 0 ? "var(--up)" : "var(--down)" }}>{`${k.avg_r_net >= 0 ? "+" : ""}${k.avg_r_net.toFixed(3)}`}</td>
                    <td className="r mono">{`${k.total_r_net >= 0 ? "+" : ""}${k.total_r_net}`}</td>
                    <td className="r mono">{k.profit_factor ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
        <Panel title="By symbol" flush>
          <div className="tbl-wrap">
            <table className="tbl">
              <thead><tr><th>Symbol</th><th className="r">Trades</th><th className="r">Win %</th><th className="r">Avg R</th><th className="r">Total R</th></tr></thead>
              <tbody>
                {(ds.by_symbol ?? []).map((s) => (
                  <tr key={s.symbol}>
                    <td>{s.symbol}</td>
                    <td className="r mono">{s.trades}</td>
                    <td className="r mono">{s.win_rate_pct}</td>
                    <td className="r mono" style={{ color: s.avg_r_net >= 0 ? "var(--up)" : "var(--down)" }}>{`${s.avg_r_net >= 0 ? "+" : ""}${s.avg_r_net.toFixed(3)}`}</td>
                    <td className="r mono">{`${s.total_r_net >= 0 ? "+" : ""}${s.total_r_net}`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      </div>

      <Panel title={`Trades (latest ${ds.trades.length} of ${ds.trades_total})`} flush>
        {ds.trades.length ? (
          <div className="tbl-wrap">
            <table className="tbl">
              <thead><tr><th>Entry (UTC)</th><th>Symbol</th><th>Signal</th><th className="r">Entry</th><th>Exit</th><th className="r">TP hits</th><th className="r">Hold</th><th className="r">Net R</th></tr></thead>
              <tbody>
                {ds.trades.map((t, i) => (
                  <tr key={i}>
                    <td className="mono muted">{fmtTime(t.entry_ts)}</td>
                    <td>{t.symbol}</td>
                    <td><DirChip kind={t.kind} direction={t.direction} score={t.score} /></td>
                    <td className="r mono">{fmtPrice(t.entry_price)}</td>
                    <td><span className={`chip ${t.exit_reason === "stop" ? "chip-short" : t.exit_reason === "target" ? "chip-long" : ""}`}>{t.exit_reason}</span></td>
                    <td className="r mono">{t.tp_hits}</td>
                    <td className="r mono muted">{t.hold_candles}c</td>
                    <td className="r mono" style={{ color: t.r_net >= 0 ? "var(--up)" : "var(--down)" }}>{`${t.r_net >= 0 ? "+" : ""}${fmtNum(t.r_net, 2)}`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <EmptyState title="No trades recorded" />
        )}
      </Panel>

      <Panel title="Methodology — read before trusting any number here">
        <ul className="reason-list">
          <li>Sample: {fromTs ? `${fmtTime(fromTs)} → ${fmtTime(toTs)} UTC` : "stored history"} across {data.symbols.length} symbols ({Object.values(data.ranges).map((r) => `${r.snapshots} snaps`).slice(0, 1).join("")} per major symbol). Short samples mislead — treat as directional evidence, not proof.</li>
          <li>Causal signals only: fade/flush from forward-filled snapshots, sweeps from closed 15m candles; live 15-minute dedupe replicated.</li>
          <li>Entry at the next 15m candle open after the signal. Levels from the same Trade Planner code as the live app, computed on pre-entry candles.</li>
          <li>Exits: 50% / 30% / 20% at TP1/TP2/TP3, remainder at stop; if stop and target touch in the same candle, the stop fills first. Max hold {data.max_hold_candles} candles (24h).</li>
          <li>Costs: {(data.cost_pct * 100).toFixed(2)}% round-trip (fees + slippage) deducted per trade. “All signals” mode stacks overlapping trades in one symbol; “One position per symbol” skips signals while a position is open.</li>
          <li>Signals by kind over the sample: {Object.entries(data.signal_counts).map(([k, v]) => `${k} ${v}`).join(" · ")}. Skipped (no entry candle / neutral): {data.skipped_signals}.</li>
        </ul>
      </Panel>
    </>
  );
}
