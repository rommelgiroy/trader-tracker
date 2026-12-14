import { useEffect, useRef, useState } from "react";
import { api, usePoll, type HeatmapData } from "../api";
import { fmtCompact, fmtPrice, fmtTime } from "../format";
import { EmptyState, ErrorBanner, Panel, Skeleton, Stat } from "../components/bits";

type Side = "all" | "long" | "short";

// CoinGlass-style sequential scale: navy → purple → magenta → red → orange → pale yellow.
const STOPS: Array<[number, [number, number, number]]> = [
  [0, [24, 32, 84]],
  [0.35, [88, 28, 135]],
  [0.55, [168, 44, 120]],
  [0.72, [220, 70, 60]],
  [0.86, [247, 140, 44]],
  [1, [255, 240, 170]],
];
function heatColor(t: number): string {
  const x = Math.max(0, Math.min(1, t));
  for (let s = 1; s < STOPS.length; s++) {
    if (x <= STOPS[s][0]) {
      const [t0, c0] = STOPS[s - 1];
      const [t1, c1] = STOPS[s];
      const f = t1 === t0 ? 0 : (x - t0) / (t1 - t0);
      const r = Math.round(c0[0] + (c1[0] - c0[0]) * f);
      const g = Math.round(c0[1] + (c1[1] - c0[1]) * f);
      const b = Math.round(c0[2] + (c1[2] - c0[2]) * f);
      return `rgb(${r},${g},${b})`;
    }
  }
  return "rgb(255,240,170)";
}

const WINDOWS = [
  { h: 24, label: "24h" },
  { h: 72, label: "3d" },
  { h: 168, label: "7d" },
  { h: 720, label: "30d · max" },
];

function HeatCanvas({ data, side }: { data: HeatmapData; side: Side }) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [width, setWidth] = useState(720);
  const [hover, setHover] = useState<{ b: number; i: number; x: number; y: number } | null>(null);
  const hm = data.heatmap;
  const H = 420, M = { l: 10, r: 68, t: 12, b: 28 };

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth || 720));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const cells = (b: number, i: number) =>
    side === "long" ? hm.grid_long[b]?.[i] ?? 0
    : side === "short" ? hm.grid_short[b]?.[i] ?? 0
    : (hm.grid_long[b]?.[i] ?? 0) + (hm.grid_short[b]?.[i] ?? 0);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !hm.times.length || !hm.prices.length) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(H * dpr);
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const cs = getComputedStyle(document.documentElement);
    const text3 = cs.getPropertyValue("--text-3").trim() || "#8b93a7";
    const line = cs.getPropertyValue("--line").trim() || "#2a2f3a";

    const buckets = hm.times.length, bins = hm.prices.length;
    const plotW = width - M.l - M.r, plotH = H - M.t - M.b;
    const cw = plotW / buckets, ch = plotH / bins;
    const lo = hm.prices[0], hi = hm.prices[bins - 1];
    const yOf = (p: number) => M.t + (1 - (p - lo) / (hi - lo || 1)) * plotH;
    const xOf = (b: number) => M.l + (b + 0.5) * cw;

    ctx.clearRect(0, 0, width, H);
    ctx.fillStyle = "#070a14";
    ctx.fillRect(M.l, M.t, plotW, plotH);

    // intensity scale: 99th percentile so one spike doesn't wash out the map
    const all: number[] = [];
    for (let b = 0; b < buckets; b++) for (let i = 0; i < bins; i++) all.push(cells(b, i));
    all.sort((a, b2) => a - b2);
    const p99 = all[Math.floor(0.99 * (all.length - 1))] || all[all.length - 1] || 1;

    for (let b = 0; b < buckets; b++) {
      for (let i = 0; i < bins; i++) {
        const v = cells(b, i);
        if (v <= 0) continue;
        ctx.fillStyle = heatColor(v / p99);
        ctx.fillRect(M.l + b * cw, M.t + (bins - 1 - i) * ch, cw + 0.5, ch + 0.5);
      }
    }

    // close-price path
    ctx.beginPath();
    hm.closes.forEach((c, b) => {
      const x = xOf(b), y = yOf(c);
      if (b === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = "rgba(255,255,255,0.9)";
    ctx.lineWidth = 1.4;
    ctx.stroke();

    // current price dashed line + label
    if (hm.last_price) {
      const y = yOf(hm.last_price);
      ctx.strokeStyle = "#d29922";
      ctx.setLineDash([5, 4]);
      ctx.beginPath(); ctx.moveTo(M.l, y); ctx.lineTo(M.l + plotW, y); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = "#d29922";
      ctx.font = "10px IBM Plex Mono, monospace";
      ctx.fillText(fmtPrice(hm.last_price), M.l + plotW + 6, y + 3);
    }

    // hover crosshair
    if (hover && hover.b < buckets && hover.i < bins) {
      ctx.strokeStyle = "rgba(255,255,255,0.35)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(xOf(hover.b), M.t); ctx.lineTo(xOf(hover.b), M.t + plotH);
      ctx.moveTo(M.l, M.t + (bins - 1 - hover.i) * ch + ch / 2);
      ctx.lineTo(M.l + plotW, M.t + (bins - 1 - hover.i) * ch + ch / 2);
      ctx.stroke();
      ctx.strokeStyle = "rgba(255,255,255,0.9)";
      ctx.strokeRect(M.l + hover.b * cw, M.t + (bins - 1 - hover.i) * ch, cw, ch);
    }

    // axes
    ctx.fillStyle = text3;
    ctx.font = "10px IBM Plex Mono, monospace";
    ctx.strokeStyle = line;
    ctx.beginPath(); ctx.moveTo(M.l, M.t + plotH); ctx.lineTo(M.l + plotW, M.t + plotH); ctx.stroke();
    for (let k = 0; k <= 5; k++) {
      const p = lo + ((hi - lo) * k) / 5;
      ctx.fillText(fmtPrice(p), M.l + plotW + 6, yOf(p) + 3);
    }
    for (let k = 0; k <= 4; k++) {
      const b = Math.min(buckets - 1, Math.round((k * (buckets - 1)) / 4));
      ctx.textAlign = k === 4 ? "right" : "center";
      ctx.fillText(fmtTime(hm.times[b]), xOf(b), H - 8);
    }
    ctx.textAlign = "left";
  }, [data, side, width, hover, hm]);

  const onMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    const buckets = hm.times.length, bins = hm.prices.length;
    if (!canvas || !buckets || !bins) return;
    const rect = canvas.getBoundingClientRect();
    const px = e.clientX - rect.left, py = e.clientY - rect.top;
    const plotW = width - M.l - M.r, plotH = H - M.t - M.b;
    const cw = plotW / buckets, ch = plotH / bins;
    const b = Math.floor((px - M.l) / cw);
    const i = bins - 1 - Math.floor((py - M.t) / ch);
    if (b < 0 || b >= buckets || i < 0 || i >= bins || px < M.l || px > M.l + plotW || py < M.t || py > M.t + plotH) {
      setHover(null);
      return;
    }
    setHover({ b, i, x: px, y: py });
  };

  const hv = hover ? { b: hover.b, i: hover.i } : null;
  return (
    <div ref={wrapRef} style={{ position: "relative" }}>
      <canvas ref={canvasRef} style={{ width: "100%", height: H, display: "block", borderRadius: 6 }}
        onMouseMove={onMove} onMouseLeave={() => setHover(null)} />
      {hv && (
        <div style={{
          position: "absolute", pointerEvents: "none", zIndex: 2,
          left: Math.min(Math.max(hover!.x + 14, 8), Math.max(8, width - 190)),
          top: Math.max(8, hover!.y - 64),
          background: "var(--bg-1)", border: "1px solid var(--line)", borderRadius: 6,
          padding: "6px 10px", fontSize: 11, lineHeight: 1.5,
        }}>
          <div className="mono">{fmtTime(hm.times[hv.b])} · {fmtPrice(hm.prices[hv.i])}</div>
          <div className="mono muted">
            long liq ${fmtCompact(hm.grid_long[hv.b]?.[hv.i] ?? 0)} · short liq ${fmtCompact(hm.grid_short[hv.b]?.[hv.i] ?? 0)}
          </div>
          <div className="mono" style={{ color: "var(--warn)" }}>
            total ${fmtCompact((hm.grid_long[hv.b]?.[hv.i] ?? 0) + (hm.grid_short[hv.b]?.[hv.i] ?? 0))}
          </div>
        </div>
      )}
    </div>
  );
}

export default function Heatmap({ symbol }: { symbol: string }) {
  const [windowH, setWindowH] = useState(168);
  const [leverage, setLeverage] = useState("blended");
  const [side, setSide] = useState<Side>("all");
  const { data, error, loading, refetch } = usePoll(() => api.liquidityHeatmap(symbol, windowH, leverage), 60_000, [symbol, windowH, leverage]);

  if (loading && !data) return <Skeleton rows={7} />;
  if (error && !data) return <ErrorBanner message={error} onRetry={refetch} />;
  if (!data) return <EmptyState title="No liquidity data yet">Start the collector; the heatmap needs candle + OI history to form.</EmptyState>;

  const hm = data.heatmap;
  const lastB = hm.grid_long.length - 1;
  const hottest = (grid: number[][]) => {
    if (!grid.length) return null;
    const row = grid[grid.length - 1];
    const i = row.indexOf(Math.max(...row));
    return { price: hm.prices[i], value: row[i] };
  };
  const hotLong = hottest(hm.grid_long);
  const hotShort = hottest(hm.grid_short);

  return (
    <>
      <div className="stat-grid">
        <Stat label="Last price" value={fmtPrice(data.last_price)} />
        <Stat label="Heatmap buckets" value={hm.times.length || "—"} sub={`${hm.prices.length} price bins · ${windowH}h window`} />
        <Stat label="Hottest long-liq zone" value={hotLong ? fmtPrice(hotLong.price) : "—"}
          sub={hotLong ? `$${fmtCompact(hotLong.value)} est. below price` : undefined} />
        <Stat label="Hottest short-liq zone" value={hotShort ? fmtPrice(hotShort.price) : "—"}
          sub={hotShort ? `$${fmtCompact(hotShort.value)} est. above price` : undefined} />
      </div>

      <div className="banner banner-info" style={{ alignItems: "flex-start" }}>
        <span>
          CoinGlass-style <strong>estimated</strong> liquidation heatmap: bands show where leveraged
          liquidations are modeled to cluster (trades assumed to liquidate at entry × (1−1/L) longs /
          × (1+1/L) shorts, blended leverage). Price tends to hunt these bright zones, then the zone
          burns off. True liquidation levels aren’t published by any free API — model, not ground truth.
        </span>
      </div>

      <Panel title={`Liquidation heatmap — ${symbol.replace("USDT", "")} (estimate)`}
        right={
          <span style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <select className="input" value={side} onChange={(e) => setSide(e.target.value as Side)} aria-label="Heatmap side">
              <option value="all">All liquidations</option>
              <option value="long">Long liqs (below)</option>
              <option value="short">Short liqs (above)</option>
            </select>
            <select className="input" value={leverage} onChange={(e) => setLeverage(e.target.value)} aria-label="Assumed leverage">
              <option value="blended">Leverage: blended</option>
              <option value="10">10×</option>
              <option value="20">20×</option>
              <option value="50">50×</option>
            </select>
            <select className="input" value={windowH} onChange={(e) => setWindowH(Number(e.target.value))} aria-label="Window">
              {WINDOWS.map((w) => <option key={w.h} value={w.h}>{w.label}</option>)}
            </select>
          </span>
        }>
        {hm.times.length ? (
          <>
            <HeatCanvas data={data} side={side} />
            <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 8 }}>
              <span className="caption">Low</span>
              <div style={{
                flex: 1, height: 10, borderRadius: 5,
                background: "linear-gradient(90deg, rgb(24,32,84), rgb(88,28,135), rgb(168,44,120), rgb(220,70,60), rgb(247,140,44), rgb(255,240,170))",
              }} />
              <span className="caption">High est. liquidation $</span>
            </div>
            <div className="caption" style={{ marginTop: 6 }}>
              White line = close price · dashed gold = last price.
              Hover a cell for estimated long/short liquidation $.
              {lastB >= 0 ? ` Window: ${fmtTime(hm.times[0])} → ${fmtTime(hm.times[lastB])} · ${hm.times.length} buckets.` : ""}
            </div>
          </>
        ) : (
          <EmptyState title="No heatmap history yet">Needs stored candle + OI snapshots — tracked symbols accumulate them every collector cycle.</EmptyState>
        )}
      </Panel>
    </>
  );
}
