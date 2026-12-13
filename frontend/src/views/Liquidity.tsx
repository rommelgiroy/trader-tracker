import { api, usePoll } from "../api";
import { fmtNum, fmtPrice, fmtTime } from "../format";
import { EmptyState, ErrorBanner, Panel, Skeleton, Stat } from "../components/bits";

export default function Liquidity({ symbol }: { symbol: string }) {
  const { data, error, loading, refetch } = usePoll(() => api.liquidity(symbol), 60_000, [symbol]);

  if (loading && !data) return <Skeleton rows={7} />;
  if (error && !data) return <ErrorBanner message={error} onRetry={refetch} />;
  if (!data) return <EmptyState title="No liquidity data yet">Start the collector; pools need candle history to form.</EmptyState>;

  const topClusters = [...data.clusters].sort((a, b) => b.est_open_interest - a.est_open_interest).slice(0, 15);
  const maxOi = topClusters.length ? Math.max(...topClusters.map((c) => c.est_open_interest)) : 1;
  const shown = [...topClusters].sort((a, b) => a.price - b.price);
  const buyPools = data.pools.filter((p) => p.kind === "high").length;

  return (
    <>
      <div className="stat-grid">
        <Stat label="Last price" value={fmtPrice(data.last_price)} />
        <Stat label="Liquidity pools" value={data.pools.length} sub={`${buyPools} buy-side · ${data.pools.length - buyPools} sell-side`} />
        <Stat label="Cluster model" value="Estimate" sub="OI × volume-weighted range" />
      </div>

      <div className="banner banner-info" style={{ alignItems: "flex-start" }}>
        <span>
          Pools are swing highs/lows tested repeatedly — resting stops and liquidations cluster there.
          Sweeping a pool and rejecting is the hunt signal. The cluster map below is a <strong>model, not ground truth</strong>:
          true liquidation levels aren’t published by any free API.
        </span>
      </div>

      <Panel title={`Pools — ${symbol.replace("USDT", "")}`} flush>
        {data.pools.length ? (
          <div className="tbl-wrap">
            <table className="tbl">
              <thead><tr><th>Side</th><th className="r">Price</th><th className="r">Dist %</th><th className="r">Touches</th><th className="r">Strength</th><th className="r">Last touch (UTC)</th></tr></thead>
              <tbody>
                {data.pools.map((p, i) => (
                  <tr key={i}>
                    <td>
                      <span className={`chip ${p.kind === "high" ? "" : ""}`}
                        style={p.kind === "high"
                          ? { color: "var(--pool-buy)", borderColor: "rgba(232,148,74,0.45)", background: "rgba(232,148,74,0.10)" }
                          : { color: "var(--pool-sell)", borderColor: "rgba(94,168,255,0.45)", background: "rgba(94,168,255,0.10)" }}>
                        {p.side_label}
                      </span>
                    </td>
                    <td className="r mono">{fmtPrice(p.price)}</td>
                    <td className="r mono">{p.dist_pct != null ? `${p.dist_pct > 0 ? "+" : ""}${p.dist_pct.toFixed(2)}` : "—"}</td>
                    <td className="r mono">{p.touches}</td>
                    <td className="r mono">{fmtNum(p.strength, 0)}</td>
                    <td className="r mono muted">{fmtTime(p.last_ts_ms)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <EmptyState title="No pools formed yet">Pools need swing structure in the 15m history — check back after more candles accumulate.</EmptyState>
        )}
      </Panel>

      <Panel title="Estimated liquidation clusters (model)" flush>
        {shown.length ? (
          <>
            {shown.map((c, i) => (
              <div className="cluster-row" key={i}>
                <span className="mono">{fmtPrice(c.price)}</span>
                <span className="cluster-track">
                  <span className="cluster-fill" style={{
                    display: "block",
                    width: `${Math.max(2, (c.est_open_interest / maxOi) * 100)}%`,
                    background: c.side.startsWith("short") ? "var(--pool-buy)" : "var(--pool-sell)",
                  }} />
                </span>
                <span className="mono" style={{ textAlign: "right" }}>
                  {fmtNum(c.est_open_interest, 0)} <span style={{ color: "var(--text-3)" }}>({c.pct_from_last > 0 ? "+" : ""}{c.pct_from_last.toFixed(1)}%)</span>
                </span>
              </div>
            ))}
            <div className="panel-body" style={{ borderTop: "1px solid var(--line)" }}>
              <span className="caption">
                Orange = estimated short-liquidation zone (above price) · Blue = long-liquidation zone (below).
                Current OI distributed across the recent range weighted by traded volume.
              </span>
            </div>
          </>
        ) : (
          <EmptyState title="No cluster estimate available">Needs candle history and a current OI snapshot.</EmptyState>
        )}
      </Panel>
    </>
  );
}
