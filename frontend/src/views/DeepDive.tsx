import { useEffect, useState } from "react";
import { api, triggerRefresh, usePoll, type Signal } from "../api";
import { fmtNum, fmtPrice, fmtTime } from "../format";
import { DirChip, EmptyState, ErrorBanner, Panel, Skeleton, Stat } from "../components/bits";
import CandleChart, { type MarkerSpec } from "../components/CandleChart";
import LineChart from "../components/LineChart";

interface Props {
  symbol: string;
  planSignal: (s: Signal) => void;
  trackedSymbols?: string[];
}

export default function DeepDive({ symbol, planSignal, trackedSymbols }: Props) {
  const { data, error, loading, refetch } = usePoll(() => api.deepdive(symbol), 20_000, [symbol]);
  const liq = usePoll(() => api.liquidityPools(symbol), 60_000, [symbol]);
  const [added, setAdded] = useState(false);
  const [removed, setRemoved] = useState(false);
  const [tracking, setTracking] = useState(false);
  const [untracking, setUntracking] = useState(false);
  useEffect(() => { setAdded(false); setRemoved(false); }, [symbol]);

  const isTracked = trackedSymbols ? trackedSymbols.includes(symbol) : (data?.tracked ?? false);
  const effectiveTracked = removed ? false : added ? true : isTracked;
  const isCore = data?.core ?? false;
  const track = async () => {
    setTracking(true); setAdded(true); setRemoved(false); // optimistic: banner flips on click
    try { await api.trackSymbol(symbol); triggerRefresh(); }
    catch { setAdded(false); }
    finally { setTracking(false); }
  };
  const untrack = async () => {
    setUntracking(true); setRemoved(true); setAdded(false); // optimistic
    try { await api.untrackSymbol(symbol); triggerRefresh(); }
    catch { setRemoved(false); }
    finally { setUntracking(false); }
  };

  if (loading && !data) return <Skeleton rows={8} />;
  if (error && !data) return <ErrorBanner message={error} onRetry={refetch} />;
  if (!data) return <EmptyState title="No data for this symbol yet">Start the collector and wait for the first cycle.</EmptyState>;

  const latest = data.latest;
  const snaps = data.snapshots;
  const times = snaps.map((s) => s.ts_ms);
  const poolMarkers: MarkerSpec[] = (liq.data?.pools ?? [])
    .filter((p) => data.klines.some((k) => Math.floor(k.ts_ms / 1000) === Math.floor(p.last_ts_ms / 1000)))
    .map((p) => ({
      timeSec: Math.floor(p.last_ts_ms / 1000),
      position: p.kind === "high" ? "aboveBar" : "belowBar",
      color: p.kind === "high" ? "#e8944a" : "#5ea8ff",
      text: `$${fmtPrice(p.price)}`,
    }));

  const retailDelta = latest.retail_long_short != null ? latest.retail_long_short - 1 : null;

  return (
    <>
      {!effectiveTracked && (
        <div className="banner banner-info">
          <span>
            <strong style={{ color: "var(--text-1)" }}>{symbol}</strong> is not in the tracked list — showing live
            on-demand data. Track it to store its history and include it in Overview, Top 10 and signals
            (collector picks it up within ~60s, no restart).
          </span>
          <button className="btn btn-primary" onClick={track} disabled={tracking || added}>
            {added ? "Tracked" : tracking ? "Adding…" : "Track this symbol"}
          </button>
        </div>
      )}
      {effectiveTracked && !isCore && (
        <div className="banner banner-info">
          <span>
            <strong style={{ color: "var(--text-1)" }}>{symbol}</strong> is tracked (added from movers).
            Untrack to stop storing its history — it stays viewable anytime with live data, and its
            stored history is kept in the database.
          </span>
          <button className="btn" onClick={untrack} disabled={untracking}
            style={{ borderColor: "rgba(229,83,75,0.5)", color: "var(--down)" }}>
            {untracking ? "Removing…" : "Untrack this symbol"}
          </button>
        </div>
      )}
      <div className="stat-grid">
        <Stat label="Mark price" value={fmtPrice(latest.mark_price)} />
        <Stat label="Funding %/8h" value={latest.funding_rate != null ? (latest.funding_rate * 100).toFixed(3) : "—"}
          sub={latest.funding_rate != null && Math.abs(latest.funding_rate) >= 0.0005 ? "extreme — crowded side pays" : undefined} />
        <Stat label="Retail L/S" value={fmtNum(latest.retail_long_short)} sub={retailDelta != null ? `${retailDelta >= 0 ? "+" : ""}${retailDelta.toFixed(2)} vs parity` : undefined} />
        <Stat label="Top-trader L/S" value={fmtNum(latest.top_position_ls)} sub="position-weighted" />
        <Stat label="Open interest" value={fmtNum(latest.open_interest, 0)} sub={latest.oi_value_usd ? `$${fmtNum(latest.oi_value_usd / 1e6, 1)}M notional` : undefined} />
      </div>

      <Panel title={`${symbol.replace("USDT", "")} perpetual — candles + volume (adjustable)`}
        right={<span className="caption">Orange/blue dots: liquidity pools (last touch)</span>}>
        <CandleChart klines={data.klines} height={440} markers={poolMarkers} liveSymbol={symbol} />
      </Panel>

      <Panel title="Live signals now"
        right={data.signals.length > 0 ? <span className="caption">Plan manually confirms entry/stop/targets before any trade</span> : undefined}>
        {data.signals.length ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            {data.signals.map((s, i) => (
              <div key={i} style={{ display: "flex", justifyContent: "space-between", gap: 16, alignItems: "flex-start", flexWrap: "wrap" }}>
                <div style={{ minWidth: 260, flex: 1 }}>
                  <DirChip kind={s.kind} direction={s.direction} score={s.score} />
                  <ul className="reason-list" style={{ marginTop: 8 }}>
                    {s.reasons.map((r, j) => <li key={j}>{r}</li>)}
                  </ul>
                </div>
                {s.direction !== "neutral" && (
                  <button className="btn btn-primary" onClick={() => planSignal(s)}>Plan this trade</button>
                )}
              </div>
            ))}
          </div>
        ) : (
          <EmptyState title="No live signal on the latest snapshot">
            Fade signals need retail crowding extremes plus taker exhaustion; sweeps need a 15m rejection wick.
            The collector re-evaluates every cycle.
          </EmptyState>
        )}
      </Panel>

      <div className="grid-2">
        <Panel title="Open interest">
          <LineChart times={times} height={150} valueFormat={(v) => fmtNum(v, 0)}
            series={[{ name: "OI", color: "#6ea8fe", values: snaps.map((s) => s.open_interest ?? null) }]} />
        </Panel>
        <Panel title="Funding %/8h">
          <LineChart times={times} height={150} baseline={0} valueFormat={(v) => `${v.toFixed(3)}%`}
            series={[{ name: "Funding", color: "#d29922", values: snaps.map((s) => (s.funding_rate ?? null) != null ? (s.funding_rate as number) * 100 : null) }]} />
        </Panel>
        <Panel title="Retail vs top-trader positioning">
          <LineChart times={times} height={150} baseline={1}
            series={[
              { name: "Retail", color: "#6ea8fe", values: snaps.map((s) => s.retail_long_short ?? null) },
              { name: "Top traders", color: "#d29922", values: snaps.map((s) => s.top_position_ls ?? null) },
            ]} />
        </Panel>
        <Panel title="Taker buy/sell ratio">
          <LineChart times={times} height={150} baseline={1}
            series={[{ name: "Taker B/S", color: "#3fb68b", values: snaps.map((s) => s.taker_ratio ?? null) }]} />
        </Panel>
      </div>

      {data.venues.length > 0 && (
        <Panel title="Cross-venue check (latest collector snapshot)" flush>
          <div className="tbl-wrap">
            <table className="tbl">
              <thead><tr><th>Venue</th><th className="r">Mark</th><th className="r">Funding %/8h*</th><th className="r">Open interest</th><th className="r">OI value</th><th className="r">Seen (UTC)</th></tr></thead>
              <tbody>
                {data.venues.map((v) => (
                  <tr key={v.venue}>
                    <td>{v.venue}</td>
                    <td className="r mono">{fmtPrice(v.mark_price)}</td>
                    <td className="r mono">{v.funding_rate != null ? (v.funding_rate * 100).toFixed(3) : "—"}</td>
                    <td className="r mono">{fmtNum(v.open_interest, 0)}</td>
                    <td className="r mono">{v.oi_value_usd ? `$${fmtNum(v.oi_value_usd / 1e6, 1)}M` : "—"}</td>
                    <td className="r mono">{fmtTime(v.ts_ms)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="panel-body" style={{ paddingTop: 0 }}><span className="caption">*Hyperliquid funding shown as 8h-equivalent.</span></div>
        </Panel>
      )}
    </>
  );
}
