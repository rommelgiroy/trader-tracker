import { useEffect, useState } from "react";
import { api, usePoll, type BookLevel, type OrderBookData } from "../api";
import { fmtClock, fmtCompact, fmtNum, fmtPrice } from "../format";
import { EmptyState, ErrorBanner, Panel, Skeleton, Stat } from "../components/bits";

const VENUES = [
  { id: "binanceusdm", label: "Binance USDM" },
  { id: "bybit", label: "Bybit" },
  { id: "hyperliquid", label: "Hyperliquid" },
];
const LEVEL_OPTIONS = [20, 50, 100, 500];

function DepthChart({ bids, asks, mid }: { bids: BookLevel[]; asks: BookLevel[]; mid: number | null }) {
  if (!bids.length || !asks.length) return null;
  const W = 720, H = 240, padL = 10, padR = 10, padT = 16, padB = 24;
  const minP = bids[bids.length - 1].price;
  const maxP = asks[asks.length - 1].price;
  const cumMax = Math.max(bids[bids.length - 1].cumulative, asks[asks.length - 1].cumulative) || 1;
  const span = maxP - minP || 1;
  const x = (p: number) => padL + ((p - minP) / span) * (W - padL - padR);
  const y = (c: number) => padT + (1 - c / cumMax) * (H - padT - padB);
  const bottom = H - padB;

  const poly = (levels: BookLevel[], ascending: boolean) => {
    const pts = (ascending ? levels : [...levels].reverse())
      .map((l) => `${x(l.price).toFixed(1)},${y(l.cumulative).toFixed(1)}`).join(" ");
    return pts;
  };
  const bidPts = poly(bids, true);
  const askPts = poly(asks, false);
  const bidFill = `${x(minP).toFixed(1)},${bottom} ${bidPts} ${x(bids[0].price).toFixed(1)},${bottom}`;
  const askFill = `${x(asks[0].price).toFixed(1)},${bottom} ${askPts} ${x(maxP).toFixed(1)},${bottom}`;

  return (
    <svg viewBox={`0 0 ${W} ${H}`} width="100%" role="img" aria-label="Cumulative depth chart" style={{ display: "block" }}>
      <polygon points={bidFill} fill="rgba(63,182,139,0.12)" stroke="none" />
      <polygon points={askFill} fill="rgba(229,83,75,0.12)" stroke="none" />
      <polyline points={bidPts} fill="none" stroke="var(--up)" strokeWidth="1.5" />
      <polyline points={askPts} fill="none" stroke="var(--down)" strokeWidth="1.5" />
      {mid != null && (
        <line x1={x(mid)} x2={x(mid)} y1={padT} y2={bottom} stroke="var(--text-3)" strokeDasharray="3 3" strokeWidth="1" />
      )}
      <line x1={padL} x2={W - padR} y1={bottom} y2={bottom} stroke="var(--line)" strokeWidth="1" />
      <text x={padL} y={H - 6} fill="var(--text-3)" fontSize="10">{fmtPrice(minP)}</text>
      <text x={W - padR} y={H - 6} fill="var(--text-3)" fontSize="10" textAnchor="end">{fmtPrice(maxP)}</text>
      <text x={padL + 4} y={padT - 4} fill="var(--up)" fontSize="10">bids (cumulative $)</text>
      <text x={W - padR - 4} y={padT - 4} fill="var(--down)" fontSize="10" textAnchor="end">asks (cumulative $)</text>
    </svg>
  );
}

function LadderTable({ levels, side, maxNotional, walls }: {
  levels: BookLevel[]; side: "bid" | "ask"; maxNotional: number; walls: Set<number>;
}) {
  const tint = side === "bid" ? "rgba(63,182,139,0.14)" : "rgba(229,83,75,0.14)";
  return (
    <div className="tbl-wrap">
      <table className="tbl">
        <thead><tr><th>Price</th><th className="r">Qty</th><th className="r">Notional</th><th className="r">Cum $</th></tr></thead>
        <tbody>
          {levels.map((l, i) => {
            const pct = maxNotional > 0 ? Math.max(2, (l.notional / maxNotional) * 100) : 0;
            return (
              <tr key={i} style={{ fontWeight: walls.has(l.price) ? 700 : 400 }}>
                <td className="mono" style={{ color: side === "bid" ? "var(--up)" : "var(--down)" }}>
                  {fmtPrice(l.price)}
                  {walls.has(l.price) && <span className="chip chip-warn" style={{ marginLeft: 6 }}>wall</span>}
                </td>
                <td className="r mono">{fmtNum(l.qty, 4)}</td>
                <td className="r mono" style={{ background: `linear-gradient(90deg, ${tint} ${pct}%, transparent ${pct}%)` }}>
                  ${fmtCompact(l.notional)}
                </td>
                <td className="r mono muted">${fmtCompact(l.cumulative)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export default function OrderBook({ symbol, symbols }: { symbol: string; symbols?: string[] }) {
  const [osym, setOsym] = useState(symbol);
  const [venue, setVenue] = useState("binanceusdm");
  const [limit, setLimit] = useState(100);
  useEffect(() => { setOsym(symbol); }, [symbol]);
  const { data, error, loading, refetch } = usePoll(() => api.orderBook(osym, venue, limit), 5_000, [osym, venue, limit]);
  const universe = symbols && symbols.length ? symbols : ["BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT", "DOGEUSDT", "BNBUSDT", "ADAUSDT", "LINKUSDT", "AVAXUSDT", "NEARUSDT"];

  if (loading && !data) return <Skeleton rows={8} />;
  if (error && !data) return <ErrorBanner message={error} onRetry={refetch} />;
  if (!data) return <EmptyState title="No order book data yet">The API fetches live depth via CCXT — try Refresh.</EmptyState>;

  const venueLabel = VENUES.find((v) => v.id === data.venue)?.label ?? data.venue;
  const book: OrderBookData = data;
  const totalDepth = book.bid_notional_usd + book.ask_notional_usd;
  const displayN = Math.min(limit, 25);
  const askRows = [...book.asks.slice(0, displayN)].reverse();
  const bidRows = book.bids.slice(0, displayN);
  const maxNotional = Math.max(1, ...[...askRows, ...bidRows].map((l) => l.notional));
  const bidWalls = new Set(book.walls_bids.map((w) => w.price));
  const askWalls = new Set(book.walls_asks.map((w) => w.price));
  const wallRows = [
    ...book.walls_bids.map((w) => ({ ...w, side: "bid" as const })),
    ...book.walls_asks.map((w) => ({ ...w, side: "ask" as const })),
  ].sort((a, b) => b.notional - a.notional);

  return (
    <>
      <div className="stat-grid">
        <Stat label="Best bid" value={fmtPrice(book.best_bid)} tone="up" sub={venueLabel} />
        <Stat label="Best ask" value={fmtPrice(book.best_ask)} tone="down" sub={venueLabel} />
        <Stat label="Spread" value={fmtPrice(book.spread)}
          sub={book.spread_pct != null ? `${book.spread_pct.toFixed(3)}% · mid ${fmtPrice(book.mid_price)}` : undefined} />
        <Stat label="Imbalance (bid share)" value={book.imbalance_pct != null ? `${book.imbalance_pct.toFixed(1)}%` : "—"}
          tone={book.imbalance_pct != null ? (book.imbalance_pct >= 50 ? "up" : "down") : undefined}
          sub={`bids $${fmtCompact(book.bid_notional_usd)} · asks $${fmtCompact(book.ask_notional_usd)}`} />
        <Stat label="Total depth" value={`$${fmtCompact(totalDepth)}`} sub={`${book.bids.length + book.asks.length} levels shown`} />
        <Stat label="Snapshot" value={fmtClock(book.timestamp)} sub="UTC · CCXT REST, 5s poll" />
      </div>

      <Panel title={`Depth — ${osym.replace("USDT", "")} · ${venueLabel}`}
        right={
          <span style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <select className="input" value={osym} onChange={(e) => setOsym(e.target.value)} aria-label="Order book symbol">
              {universe.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
            <select className="input" value={venue} onChange={(e) => setVenue(e.target.value)} aria-label="Venue">
              {VENUES.map((v) => <option key={v.id} value={v.id}>{v.label}</option>)}
            </select>
            <select className="input" value={limit} onChange={(e) => setLimit(Number(e.target.value))} aria-label="Depth levels">
              {LEVEL_OPTIONS.map((n) => <option key={n} value={n}>{n} levels</option>)}
            </select>
          </span>
        }>
        {book.bids.length && book.asks.length ? (
          <DepthChart bids={book.bids} asks={book.asks} mid={book.mid_price} />
        ) : (
          <EmptyState title="Empty book side">This venue returned no bids or asks for the symbol right now.</EmptyState>
        )}
      </Panel>

      <Panel title={`Ladder — top ${displayN} levels per side`} flush>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))" }}>
          <LadderTable levels={askRows} side="ask" maxNotional={maxNotional} walls={askWalls} />
          <LadderTable levels={bidRows} side="bid" maxNotional={maxNotional} walls={bidWalls} />
        </div>
        <div className="panel-body" style={{ borderTop: "1px solid var(--line)" }}>
          <span className="caption">
            Spread {fmtPrice(book.spread)} ({book.spread_pct != null ? `${book.spread_pct.toFixed(3)}%` : "—"}) · Mid {fmtPrice(book.mid_price)} ·
            Snapshot {fmtClock(book.timestamp)} UTC via CCXT <span className="mono">{venueLabel}</span>.
            Displayed liquidity can vanish instantly (cancels/spoofing) — book imbalance is a snapshot, not a direction guarantee.
          </span>
        </div>
      </Panel>

      <Panel title="Largest walls (top 3 per side by notional)" flush>
        {wallRows.length ? (
          <div className="tbl-wrap">
            <table className="tbl">
              <thead><tr><th>Side</th><th className="r">Price</th><th className="r">Dist % from mid</th><th className="r">Qty</th><th className="r">Notional</th></tr></thead>
              <tbody>
                {wallRows.map((w, i) => (
                  <tr key={i}>
                    <td><span className={`chip ${w.side === "bid" ? "chip-long" : "chip-short"}`}>{w.side}</span></td>
                    <td className="r mono">{fmtPrice(w.price)}</td>
                    <td className="r mono muted">
                      {book.mid_price ? `${((w.price / book.mid_price - 1) * 100).toFixed(2)}%` : "—"}
                    </td>
                    <td className="r mono">{fmtNum(w.qty, 4)}</td>
                    <td className="r mono">${fmtCompact(w.notional)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <EmptyState title="No walls detected">The book returned no levels for this symbol/venue.</EmptyState>
        )}
      </Panel>
    </>
  );
}
