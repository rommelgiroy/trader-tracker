import { api, usePoll } from "../api";
import { fmtNum, fmtPrice, fmtTime, fmtUsd } from "../format";
import { DirChip, EmptyState, ErrorBanner, Panel, ScoreBar, Skeleton, Stat } from "../components/bits";
import LineChart from "../components/LineChart";

interface Props {
  symbol: string;
  setSymbol: (s: string) => void;
  goDeepDive: (s: string) => void;
}

export default function Overview({ symbol, setSymbol, goDeepDive }: Props) {
  const { data, error, loading, refetch } = usePoll(() => api.overview(), 20_000);
  const health = usePoll(() => api.health(), 60_000);
  const deep = usePoll(() => api.deepdive(symbol), 60_000, [symbol]);

  if (loading && !data) return <Skeleton rows={6} />;
  if (error && !data) return <ErrorBanner message={error} onRetry={refetch} />;

  const rows = data?.symbols ?? [];
  const counts = data?.counts ?? {};
  const activeFades = rows.filter((r) => r.fade_score >= 40).length;
  const snaps = deep.data?.snapshots ?? [];

  return (
    <>
      <div className="stat-grid">
        <Stat label="Symbols tracked" value={rows.length} sub="Binance USD-M perps" />
        <Stat label="Active fade signals" value={activeFades} tone={activeFades ? "down" : undefined}
          sub={activeFades ? "crowd extremes right now" : "none at threshold ≥40"} />
        <Stat label="Whale prints stored" value={(counts.large_trades ?? 0).toLocaleString()} sub="collector whale tape" />
        <Stat label="Liquidations recorded" value={(counts.liquidations ?? 0).toLocaleString()} sub="WS stream (Bybit + Binance)" />
      </div>

      <Panel title="Positioning by symbol" flush
        right={<span className="caption">Click a row for the symbol view</span>}>
        <div className="tbl-wrap">
          <table className="tbl">
            <thead>
              <tr>
                <th>Symbol</th><th className="r">Mark</th><th className="r">Funding %/8h</th>
                <th className="r">Retail L/S</th><th className="r">Top-trader L/S</th>
                <th className="r">Taker B/S</th><th className="r">Open interest</th>
                <th>Fade score</th><th>Live signals</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.symbol} className="clickable" onClick={() => { setSymbol(r.symbol); goDeepDive(r.symbol); }}>
                  <td style={{ fontWeight: 600 }}>{r.symbol.replace("USDT", "")}<span className="muted"> /USDT</span></td>
                  <td className="r mono">{fmtPrice(r.mark_price)}</td>
                  <td className="r mono">{r.funding_rate != null ? (r.funding_rate * 100).toFixed(3) : "—"}</td>
                  <td className="r mono">{fmtNum(r.retail_long_short)}</td>
                  <td className="r mono">{fmtNum(r.top_position_ls)}</td>
                  <td className="r mono">{fmtNum(r.taker_ratio)}</td>
                  <td className="r mono">{fmtNum(r.open_interest, 0)}</td>
                  <td><ScoreBar score={r.fade_score} /></td>
                  <td>
                    {r.signals.length ? (
                      <span style={{ display: "inline-flex", gap: 6, flexWrap: "wrap" }}>
                        {r.signals.map((s, i) => <DirChip key={i} kind={s.kind} direction={s.direction} score={s.score} />)}
                      </span>
                    ) : <span className="muted">—</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>

      <Panel title={`Retail vs top traders — ${symbol.replace("USDT", "")} (24h, 5m)`}
        right={
          <span className="seg" role="group" aria-label="Chart symbol">
            {rows.map((r) => (
              <button key={r.symbol} className={r.symbol === symbol ? "active" : ""} onClick={() => setSymbol(r.symbol)}>
                {r.symbol.replace("USDT", "")}
              </button>
            ))}
          </span>
        }>
        {snaps.length > 1 ? (
          <>
            <LineChart
              times={snaps.map((s) => s.ts_ms)}
              baseline={1}
              series={[
                { name: "Retail L/S", color: "#6ea8fe", values: snaps.map((s) => s.retail_long_short ?? null) },
                { name: "Top-trader position L/S", color: "#d29922", values: snaps.map((s) => s.top_position_ls ?? null) },
              ]}
            />
            <div className="chart-legend">
              <span className="legend-key"><span className="legend-swatch" style={{ background: "#6ea8fe" }} />Retail (fade target)</span>
              <span className="legend-key"><span className="legend-swatch" style={{ background: "#d29922" }} />Top traders (smart money proxy)</span>
              <span className="caption">Lines on opposite sides of 1.0 = smart money diverging from the crowd.</span>
            </div>
          </>
        ) : (
          <EmptyState title="No positioning history yet">Run the collector (`python -m tracker.collector --backfill` once, then the live loop) and this chart fills within a minute.</EmptyState>
        )}
      </Panel>

      <Panel title="Collector status" flush
        right={<span className="caption">Ingestion health — stale sources go red here first</span>}>
        {health.data ? (
          <div className="tbl-wrap">
            <table className="tbl">
              <thead><tr><th>Source</th><th>Status</th><th className="r">Samples</th><th className="r">Last seen (UTC)</th></tr></thead>
              <tbody>
                {health.data.sources.map((s) => {
                  const ok = (s.latest_ok ?? (s.ok_count === s.n ? 1 : 0)) === 1;
                  return (
                    <tr key={s.source}>
                      <td>{s.source}</td>
                      <td><span className={`chip ${ok ? "chip-long" : "chip-short"}`}>{ok ? "healthy" : "errors"}</span></td>
                      <td className="r mono">{s.n}</td>
                      <td className="r mono">{fmtTime(s.last_ts)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : health.error ? (
          <div className="panel-body"><ErrorBanner message={health.error} onRetry={health.refetch} /></div>
        ) : <div className="panel-body"><Skeleton rows={3} /></div>}
        <div className="panel-body" style={{ borderTop: "1px solid var(--line)", paddingTop: 12 }}>
          <span className="caption">
            Database rows: {Object.entries(counts).map(([k, v]) => `${k} ${fmtUsd(v).replace("$", "")}`).join(" · ")}
          </span>
        </div>
      </Panel>
    </>
  );
}
