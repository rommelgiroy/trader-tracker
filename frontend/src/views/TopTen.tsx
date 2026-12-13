import { useMemo, useState } from "react";
import { api, triggerRefresh, usePoll, type MarketMover, type OverviewRow } from "../api";
import { fmtCompact, fmtNum, fmtPct, fmtPrice, fmtUsd } from "../format";
import { DirChip, EmptyState, ErrorBanner, Panel, ScoreBar, Skeleton } from "../components/bits";

type SortKey = "oi" | "volume" | "fade";

const oiValue = (r: OverviewRow): number =>
  r.oi_value_usd ?? ((r.open_interest ?? 0) * (r.mark_price ?? 0));

export default function TopTen({ goDeepDive }: { goDeepDive: (s: string) => void }) {
  const { data, error, loading, refetch } = usePoll(() => api.overview(), 20_000);
  const movers = usePoll(() => api.marketMovers(), 60_000);
  const [sortKey, setSortKey] = useState<SortKey>("oi");

  const rows = useMemo(() => {
    const all = [...(data?.symbols ?? [])];
    const by: Record<SortKey, (a: OverviewRow, b: OverviewRow) => number> = {
      oi: (a, b) => oiValue(b) - oiValue(a),
      volume: (a, b) => (b.quote_volume_24h_usd ?? 0) - (a.quote_volume_24h_usd ?? 0),
      fade: (a, b) => b.fade_score - a.fade_score,
    };
    return all.sort(by[sortKey]).slice(0, 10);
  }, [data, sortKey]);

  if (loading && !data) return <Skeleton rows={8} />;
  if (error && !data) return <ErrorBanner message={error} onRetry={refetch} />;

  const maxOi = rows.length ? Math.max(...rows.map(oiValue)) : 1;
  const coreSet = new Set(movers.data?.core_symbols ?? []);
  const untrackMover = async (sym: string) => {
    // optimistic: flip the row to untracked instantly, reconcile on refetch
    movers.setData((prev) => prev ? {
      ...prev,
      gainers: prev.gainers.map((m) => m.symbol === sym ? { ...m, tracked: false } : m),
      losers: prev.losers.map((m) => m.symbol === sym ? { ...m, tracked: false } : m),
    } : prev);
    try { await api.untrackSymbol(sym); movers.refetch(); refetch(); triggerRefresh(); }
    catch { movers.refetch(); }
  };

  return (
    <>
      <Panel title="Top 10 symbols" flush
        right={
          <span className="seg" role="group" aria-label="Ranking">
            <button className={sortKey === "oi" ? "active" : ""} onClick={() => setSortKey("oi")}>By open interest</button>
            <button className={sortKey === "volume" ? "active" : ""} onClick={() => setSortKey("volume")}>By 24h volume</button>
            <button className={sortKey === "fade" ? "active" : ""} onClick={() => setSortKey("fade")}>By fade score</button>
          </span>
        }>
        {rows.length ? (
          <div className="tbl-wrap">
            <table className="tbl">
              <thead>
                <tr>
                  <th className="r">#</th><th>Symbol</th><th className="r">Price</th><th className="r">24h %</th>
                  <th className="r">24h quote vol</th><th>Open interest value</th><th className="r">Funding %/8h</th>
                  <th className="r">Retail L/S</th><th>Fade score</th><th>Live signals</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => {
                  const oi = oiValue(r);
                  const chg = r.price_change_24h_pct;
                  return (
                    <tr key={r.symbol} className="clickable" onClick={() => goDeepDive(r.symbol)}>
                      <td className="r mono muted">{i + 1}</td>
                      <td style={{ fontWeight: 600 }}>{r.symbol.replace("USDT", "")}<span className="muted"> /USDT</span></td>
                      <td className="r mono">{fmtPrice(r.mark_price)}</td>
                      <td className="r mono" style={{ color: chg != null ? (chg >= 0 ? "var(--up)" : "var(--down)") : undefined }}>{fmtPct(chg)}</td>
                      <td className="r mono">{r.quote_volume_24h_usd ? fmtUsd(r.quote_volume_24h_usd) : "—"}</td>
                      <td style={{ minWidth: 190 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                          <span className="cluster-track" style={{ flex: 1, minWidth: 60 }}>
                            <span className="cluster-fill" style={{ display: "block", width: `${Math.max(2, (oi / maxOi) * 100)}%`, background: "var(--accent)" }} />
                          </span>
                          <span className="mono">{fmtUsd(oi)}</span>
                        </div>
                      </td>
                      <td className="r mono">{r.funding_rate != null ? (r.funding_rate * 100).toFixed(3) : "—"}</td>
                      <td className="r mono">{fmtNum(r.retail_long_short)}</td>
                      <td><ScoreBar score={r.fade_score} /></td>
                      <td>
                        {r.signals.length ? (
                          <span style={{ display: "inline-flex", gap: 6, flexWrap: "wrap" }}>
                            {r.signals.map((s, j) => <DirChip key={j} kind={s.kind} direction={s.direction} score={s.score} />)}
                          </span>
                        ) : <span className="muted">—</span>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <EmptyState title="No symbols ranked yet">The collector needs at least one cycle per symbol. Check Overview → Collector status if this stays empty.</EmptyState>
        )}
        <div className="panel-body" style={{ paddingTop: 0 }}>
          <span className="caption">
            Universe is the configured majors list in config.toml. 24h volume is approximated from stored 15m candles.
            Click a row to open the symbol view.
          </span>
        </div>
      </Panel>

      <div className="grid-2">
        {([
          { title: "Top 10 gainers — all Binance USDT perps (24h)", list: movers.data?.gainers, tone: "var(--up)" },
          { title: "Top 10 losers — all Binance USDT perps (24h)", list: movers.data?.losers, tone: "var(--down)" },
        ] as const).map((sec) => (
          <Panel key={sec.title} title={sec.title} flush>
            {sec.list ? (
              <div className="tbl-wrap">
                <table className="tbl">
                  <thead><tr><th className="r">#</th><th>Symbol</th><th className="r">Price</th><th className="r">24h %</th><th className="r">24h vol</th></tr></thead>
                  <tbody>
                    {sec.list.map((m: MarketMover, i: number) => (
                      <tr key={m.symbol} className="clickable" onClick={() => goDeepDive(m.symbol)}>
                        <td className="r mono muted">{i + 1}</td>
                        <td>
                          <span style={{ fontWeight: 600, color: m.tracked ? undefined : "var(--text-2)" }}>
                            {m.symbol.replace("USDT", "")}
                          </span>
                          {!m.tracked && <span className="chip" style={{ marginLeft: 8 }}>live only</span>}
                          {m.tracked && !coreSet.has(m.symbol) && (
                            <button className="chip" style={{ marginLeft: 8, cursor: "pointer", color: "var(--down)" }}
                              onClick={(e) => { e.stopPropagation(); void untrackMover(m.symbol); }}
                              title={`Stop tracking ${m.symbol}`}>
                              Untrack
                            </button>
                          )}
                        </td>
                        <td className="r mono">{fmtPrice(m.last_price)}</td>
                        <td className="r mono" style={{ color: sec.tone }}>{fmtPct(m.price_change_pct)}</td>
                        <td className="r mono">${fmtCompact(m.quote_volume_usd)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : movers.error ? (
              <div className="panel-body"><ErrorBanner message={movers.error} onRetry={movers.refetch} /></div>
            ) : (
              <div className="panel-body"><Skeleton rows={5} /></div>
            )}
          </Panel>
        ))}
      </div>
      <p className="caption" style={{ marginTop: -4 }}>
        Movers are market-wide from Binance’s 24h ticker (30s cache). Click any coin to open it in the
        Symbol view — tracked majors use stored history, others (marked “live only”) are fetched live on
        demand and can be added to the tracked list from the Symbol view.
      </p>
    </>
  );
}
