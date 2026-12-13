import { useState } from "react";
import { api, usePoll } from "../api";
import { fmtClock, fmtNum, fmtUsd } from "../format";
import { EmptyState, ErrorBanner, Panel, Skeleton, Stat } from "../components/bits";

export default function Whales({ symbol, symbols }: { symbol: string; symbols?: string[] }) {
  const [wsym, setWsym] = useState(symbol);
  const { data, error, loading, refetch } = usePoll(() => api.whales(wsym), 30_000, [wsym]);
  const universe = symbols && symbols.length ? symbols : ["BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT", "DOGEUSDT", "BNBUSDT", "ADAUSDT", "LINKUSDT", "AVAXUSDT", "NEARUSDT"];

  if (loading && !data) return <Skeleton rows={8} />;
  if (error && !data) return <ErrorBanner message={error} onRetry={refetch} />;
  if (!data) return <EmptyState title="No whale data yet">Start the collector, then refresh.</EmptyState>;

  const live = data.live_largest;
  const aggrBuy = live.filter((t) => !t.is_buyer_maker).reduce((a, t) => a + t.notional_usd, 0);
  const aggrSell = live.filter((t) => t.is_buyer_maker).reduce((a, t) => a + t.notional_usd, 0);
  const liqs = data.liquidations;
  const wsAlive = data.ws_health.filter((h) => h.ok);

  return (
    <>
      <div className="stat-grid">
        <Stat label="Largest live print" value={live.length ? fmtUsd(live[0].notional_usd) : "—"} sub={`${wsym} · last 500 aggTrades`} />
        <Stat label="Top-25 aggressive buy" value={fmtUsd(aggrBuy)} tone="up" />
        <Stat label="Top-25 aggressive sell" value={fmtUsd(aggrSell)} tone="down" />
        <Stat label="Liquidations in DB" value={data.liquidation_totals.count.toLocaleString()} sub="WS stream" />
      </div>

      <Panel title={`Largest live trades — ${wsym.replace("USDT", "")}`}
        right={
          <select className="input" value={wsym} onChange={(e) => setWsym(e.target.value)} aria-label="Whale symbol">
            {universe.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        } flush>
        {live.length ? (
          <div className="tbl-wrap">
            <table className="tbl">
              <thead><tr><th>Time (UTC)</th><th className="r">Price</th><th className="r">Qty</th><th className="r">Notional</th><th>Aggressor</th></tr></thead>
              <tbody>
                {live.map((t, i) => (
                  <tr key={i}>
                    <td className="mono muted">{fmtClock(t.ts_ms)}</td>
                    <td className="r mono">{fmtNum(t.price)}</td>
                    <td className="r mono">{fmtNum(t.qty, 4)}</td>
                    <td className="r mono">{fmtUsd(t.notional_usd)}</td>
                    <td><span className={`chip ${t.is_buyer_maker ? "chip-short" : "chip-long"}`}>{t.is_buyer_maker ? "aggressive sell" : "aggressive buy"}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <EmptyState title="No live prints returned">Binance returned no aggTrades for this symbol right now — try Refresh.</EmptyState>
        )}
        <div className="panel-body" style={{ paddingTop: 0 }}>
          <span className="caption">Live from Binance REST (cached 30s). Buyer-maker = taker sold into the bids.</span>
        </div>
      </Panel>

      <Panel title="Stored whale-sized trades (collector tape)" flush
        right={<span className="caption">≥ ${fmtNum(data.threshold_usd, 0)} or ≥10× median</span>}>
        {data.stored_large_trades.length ? (
          <div className="tbl-wrap">
            <table className="tbl">
              <thead><tr><th>Time (UTC)</th><th>Symbol</th><th className="r">Price</th><th className="r">Qty</th><th className="r">Notional</th><th>Aggressor</th></tr></thead>
              <tbody>
                {data.stored_large_trades.slice(0, 100).map((t, i) => (
                  <tr key={i}>
                    <td className="mono muted">{fmtClock(Number(t.ts_ms))}</td>
                    <td>{String(t.symbol)}</td>
                    <td className="r mono">{fmtNum(Number(t.price))}</td>
                    <td className="r mono">{fmtNum(Number(t.qty), 4)}</td>
                    <td className="r mono">{fmtUsd(Number(t.notional_usd))}</td>
                    <td><span className={`chip ${Number(t.is_buyer_maker) ? "chip-short" : "chip-long"}`}>{Number(t.is_buyer_maker) ? "aggressive sell" : "aggressive buy"}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <EmptyState title="No stored whale prints yet">The collector flags them each cycle with the adaptive rule above. The live panel never depends on storage.</EmptyState>
        )}
      </Panel>

      <Panel title="Liquidations — live WS stream" flush>
        {liqs.length ? (
          <>
            <div className="panel-body" style={{ paddingBottom: 0 }}>
              <div className="stat-grid" style={{ marginBottom: 0 }}>
                <Stat label="Longs liquidated (last 200)" value={fmtUsd(data.liquidation_totals.long_liquidated_usd)} tone="down" />
                <Stat label="Shorts liquidated (last 200)" value={fmtUsd(data.liquidation_totals.short_liquidated_usd)} tone="up" />
              </div>
            </div>
            <div className="tbl-wrap">
              <table className="tbl">
                <thead><tr><th>Time (UTC)</th><th>Symbol</th><th>Side</th><th className="r">Price</th><th className="r">Qty</th><th className="r">Notional</th></tr></thead>
                <tbody>
                  {liqs.slice(0, 100).map((t, i) => (
                    <tr key={i}>
                      <td className="mono muted">{fmtClock(Number(t.ts_ms))}</td>
                      <td>{String(t.symbol)}</td>
                      <td><span className={`chip ${String(t.side) === "SELL" ? "chip-short" : "chip-long"}`}>{String(t.side)}</span></td>
                      <td className="r mono">{fmtNum(Number(t.price))}</td>
                      <td className="r mono">{fmtNum(Number(t.qty), 4)}</td>
                      <td className="r mono">{fmtUsd(Number(t.notional_usd))}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="panel-body" style={{ paddingTop: 0 }}>
              <span className="caption">SELL = long liquidated (forced sell); BUY = short liquidated (forced buy). Spikes = cascade in progress.</span>
            </div>
          </>
        ) : (
          <div className="panel-body">
            {wsAlive.length > 0 ? (
              <p style={{ margin: 0, color: "var(--text-2)" }}>
                Streams are connected and subscribed but no liquidation events have arrived yet (
                {wsAlive.map((h) => `${h.source}: ${h.detail ?? "ok"}`).join("; ")}). Liquidations are event-driven
                and sparse in quiet markets; some environments filter WebSocket pushes while REST works — the
                live whale tape above is REST-based either way.
              </p>
            ) : (
              <p style={{ margin: 0, color: "var(--text-2)" }}>
                No liquidations recorded and no healthy WS stream (`binance_ws_liquidations` / `bybit_ws_liquidations`
                in Collector Health). Start it with <span className="mono">python -m tracker.ws_liquidations</span>.
              </p>
            )}
          </div>
        )}
      </Panel>

      <Panel title="Hyperliquid — whale wallets & market-wide OI" flush>
        {data.hl_positions.length ? (
          <div className="tbl-wrap">
            <table className="tbl">
              <thead><tr><th>Address</th><th>Coin</th><th className="r">Size</th><th className="r">Lev</th><th className="r">Entry</th><th className="r">Liq px</th><th className="r">uPnL</th></tr></thead>
              <tbody>
                {data.hl_positions.map((p, i) => (
                  <tr key={i}>
                    <td className="mono muted">{String(p.address).slice(0, 10)}…</td>
                    <td>{String(p.coin)}</td>
                    <td className="r mono">{fmtNum(Number(p.szi), 4)}</td>
                    <td className="r mono">{fmtNum(Number(p.leverage), 0)}x</td>
                    <td className="r mono">{fmtNum(Number(p.entry_px))}</td>
                    <td className="r mono">{fmtNum(Number(p.liquidation_px))}</td>
                    <td className="r mono" style={{ color: Number(p.unrealized_pnl) >= 0 ? "var(--up)" : "var(--down)" }}>{fmtUsd(Number(p.unrealized_pnl))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <>
            {data.hl_latest.length > 0 && (
              <div className="tbl-wrap">
                <table className="tbl">
                  <thead><tr><th>Coin</th><th className="r">Mark</th><th className="r">Funding %/8h*</th><th className="r">Open interest</th><th className="r">OI value</th></tr></thead>
                  <tbody>
                    {data.hl_latest.map((v, i) => (
                      <tr key={i}>
                        <td>{String(v.symbol).replace("USDT", "")}</td>
                        <td className="r mono">{fmtNum(Number(v.mark_price))}</td>
                        <td className="r mono">{v.funding_rate != null ? (Number(v.funding_rate) * 100).toFixed(3) : "—"}</td>
                        <td className="r mono">{fmtNum(Number(v.open_interest), 0)}</td>
                        <td className="r mono">{fmtUsd(Number(v.oi_value_usd))}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <div className="panel-body" style={{ paddingTop: data.hl_latest.length ? 0 : undefined }}>
              <span className="caption">Market-wide Hyperliquid OI (*8h-equivalent). To track specific whale wallets, add public addresses under [hyperliquid] watch_addresses in config.toml and restart the collector.</span>
            </div>
          </>
        )}
      </Panel>
    </>
  );
}
