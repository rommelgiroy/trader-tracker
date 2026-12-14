import { useEffect, useMemo, useRef, useState } from "react";
import {
  CandlestickSeries, ColorType, HistogramSeries, LineSeries, LineStyle, createChart, createSeriesMarkers,
  type IChartApi, type IPriceLine, type ISeriesApi, type ISeriesMarkersPluginApi, type SeriesMarker, type Time, type UTCTimestamp,
} from "lightweight-charts";
import { api, type Kline } from "../api";
import { fmtPrice } from "../format";
import { atrSeries, emaSeries, rsiSeries } from "./indicators";

export interface PriceLineSpec { price: number; title: string; color: string; width?: 1 | 2; dashed?: boolean; }
export interface MarkerSpec { timeSec: number; position: "aboveBar" | "belowBar"; color: string; text: string; }

interface Props {
  klines: Kline[];
  height?: number;
  priceLines?: PriceLineSpec[];
  markers?: MarkerSpec[];
  showVolume?: boolean;
  /** Show the adjustment toolbar (timeframe/range/volume/indicators/height) + drag-resize handle. */
  adjustable?: boolean;
  /** When set, poll the live ticker (4s) so the forming candle ticks and a close countdown shows. */
  liveSymbol?: string;
  /** API interval for the live ticker candle (e.g. "1m", "4h"). Defaults to
   *  the backend's 15m candle + this chart's own timeframe bucket for the
   *  countdown. Terminal charts pass their selected timeframe so every
   *  timeframe ticks at its own spacing. */
  liveApiInterval?: string;
  /** Show the trendline drawing tools (click two chart points per line). */
  drawTools?: boolean;
}

type DrawPoint = { time: number; price: number };

const UP = "#3fb68b", DOWN = "#e5534b";
const PREFS_KEY = "tt-candlechart";

type Tf = "15m" | "1H" | "4H";
type Range = "1D" | "3D" | "7D" | "ALL";
const TF_MS: Record<Tf, number> = { "15m": 0, "1H": 3_600_000, "4H": 4 * 3_600_000 };
/** Bucket spacing per API interval, for live-candle countdowns. */
const LIVE_INTERVAL_MS: Record<string, number> = {
  "1m": 60_000, "3m": 180_000, "5m": 300_000, "15m": 900_000, "30m": 1_800_000,
  "1h": 3_600_000, "2h": 7_200_000, "4h": 14_400_000, "1d": 86_400_000,
};
const RANGE_MS: Record<Range, number> = { "1D": 86_400_000, "3D": 3 * 86_400_000, "7D": 7 * 86_400_000, "ALL": Infinity };
const HEIGHT_PRESETS: Array<{ label: string; h: number }> = [
  { label: "S", h: 280 }, { label: "M", h: 440 }, { label: "L", h: 620 }, { label: "XL", h: 850 },
];

interface Prefs {
  h?: number; tf?: Tf; range?: Range; vol?: boolean;
  ema20?: boolean; ema50?: boolean; rsi?: boolean; atr?: boolean;
  e1p?: number; e2p?: number; rsiP?: number; rsiHi?: number; rsiLo?: number; atrP?: number;
}
function loadPrefs(): Prefs {
  try { return JSON.parse(localStorage.getItem(PREFS_KEY) ?? "null") ?? {}; } catch { return {}; }
}

/** Numeric input that tolerates clearing/retyping: keeps raw text while focused
 * (committing clamped values live), resyncs to the committed value on blur. */
function NumInput({ value, onCommit, min = 1, max = 500 }: { value: number; onCommit: (v: number) => void; min?: number; max?: number }) {
  const [text, setText] = useState(String(value));
  const [focused, setFocused] = useState(false);
  useEffect(() => { if (!focused) setText(String(value)); }, [value, focused]);
  const commit = (raw: string) => {
    const v = parseInt(raw, 10);
    const clamped = Number.isNaN(v) ? value : Math.min(max, Math.max(min, v));
    onCommit(clamped);
    setText(String(clamped));
  };
  return (
    <input
      type="number" className="input chart-num" value={text} min={min} max={max}
      onFocus={(e) => { setFocused(true); e.target.select(); }}
      onBlur={(e) => { setFocused(false); commit(e.target.value); }}
      onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
      onChange={(e) => {
        setText(e.target.value);
        const v = parseInt(e.target.value, 10);
        if (e.target.value.trim() !== "" && !Number.isNaN(v)) onCommit(Math.min(max, Math.max(min, v)));
      }}
    />
  );
}

/** Aggregate 15m source candles into 1H/4H buckets (UTC-aligned). 15m passes through. */
function aggregate(rows: Kline[], tf: Tf): Kline[] {
  const bucketMs = TF_MS[tf];
  if (!bucketMs) return rows;
  const map = new Map<number, Kline>();
  for (const k of rows) {
    const b = Math.floor(k.ts_ms / bucketMs) * bucketMs;
    const cur = map.get(b);
    if (!cur) map.set(b, { ts_ms: b, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume });
    else {
      cur.high = Math.max(cur.high, k.high);
      cur.low = Math.min(cur.low, k.low);
      cur.close = k.close;
      cur.volume += k.volume;
    }
  }
  return [...map.values()];
}

/** Candlestick chart (lightweight-charts v5 panes) with optional volume,
 * price lines, markers, and indicators: EMA20/EMA50 overlay on the price
 * pane, RSI14 (0-100, 30/70 guides) and ATR14 in their own panes below.
 * Adjustable: timeframe, visible range, volume/indicator toggles, height
 * presets + drag handle; prefs persist in localStorage. Zoom/pan survive
 * poll refreshes — the view only re-fits when timeframe/range/symbol changes. */
const EMPTY_LINES: PriceLineSpec[] = [];
const EMPTY_MARKERS: MarkerSpec[] = [];

export default function CandleChart({ klines, height = 420, priceLines = EMPTY_LINES, markers = EMPTY_MARKERS, showVolume = true, adjustable = true, liveSymbol, liveApiInterval, drawTools = false }: Props) {
  const elRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const volRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  const ema20Ref = useRef<ISeriesApi<"Line"> | null>(null);
  const ema50Ref = useRef<ISeriesApi<"Line"> | null>(null);
  const rsiRef = useRef<ISeriesApi<"Line"> | null>(null);
  const atrRef = useRef<ISeriesApi<"Line"> | null>(null);
  const markersApiRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const linesRef = useRef<IPriceLine[]>([]);
  const linesSpecRef = useRef(priceLines);
  linesSpecRef.current = priceLines;
  // Trendline drawing (click two points per segment; preview follows mouse)
  const [drawMode, setDrawMode] = useState(false);
  const drawModeRef = useRef(false);
  drawModeRef.current = drawMode;
  const [segments, setSegments] = useState<Array<[DrawPoint, DrawPoint]>>([]);
  const pendingRef = useRef<DrawPoint | null>(null);
  const previewRef = useRef<ISeriesApi<"Line"> | null>(null);
  const segmentSeriesRef = useRef<Array<ISeriesApi<"Line">>>([]);
  const markersRef = useRef(markers);
  markersRef.current = markers;

  const [prefs] = useState<Prefs>(() => (adjustable ? loadPrefs() : {}));
  const [chartHeight, setChartHeight] = useState<number>(prefs.h ?? height);
  // Non-adjustable charts take their height from the parent panel (terminal
  // chart panels resize/float from outside); sync when the prop changes.
  useEffect(() => { if (!adjustable) setChartHeight(height); }, [height, adjustable]);
  const [tf, setTf] = useState<Tf>(prefs.tf ?? "15m");
  const [range, setRange] = useState<Range>(prefs.range ?? "ALL");
  const [volumeOn, setVolumeOn] = useState<boolean>(prefs.vol ?? showVolume);
  const [ema20On, setEma20On] = useState<boolean>(prefs.ema20 ?? adjustable);
  const [ema50On, setEma50On] = useState<boolean>(prefs.ema50 ?? adjustable);
  const [rsiOn, setRsiOn] = useState<boolean>(prefs.rsi ?? adjustable);
  const [atrOn, setAtrOn] = useState<boolean>(prefs.atr ?? adjustable);
  const [ema1Period, setEma1Period] = useState<number>(prefs.e1p ?? 20);
  const [ema2Period, setEma2Period] = useState<number>(prefs.e2p ?? 50);
  const [rsiPeriod, setRsiPeriod] = useState<number>(prefs.rsiP ?? 14);
  const [rsiUpper, setRsiUpper] = useState<number>(prefs.rsiHi ?? 70);
  const [rsiLower, setRsiLower] = useState<number>(prefs.rsiLo ?? 30);
  const [atrPeriod, setAtrPeriod] = useState<number>(prefs.atrP ?? 14);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [live, setLive] = useState<{ price: number; prevClose: number; candle: Kline } | null>(null);
  const [nowMs, setNowMs] = useState(Date.now());
  const heightRef = useRef(chartHeight);
  heightRef.current = chartHeight;
  const livePriceRef = useRef<number | null>(null);
  const lastBucketSecRef = useRef<number | null>(null);
  const [overlay, setOverlay] = useState<{ x: number; y: number } | null>(null);

  // Position the on-candle countdown badge at the forming candle's current price.
  function updateOverlay() {
    const chart = chartRef.current, candle = candleRef.current, el = elRef.current;
    const sec = lastBucketSecRef.current;
    if (!chart || !candle || !el || sec == null) { setOverlay(null); return; }
    const x = chart.timeScale().timeToCoordinate(sec as UTCTimestamp);
    const price = livePriceRef.current;
    const y = price != null ? candle.priceToCoordinate(price) : null;
    if (x == null || y == null || x < 0 || x > el.clientWidth || y < 0 || y > el.clientHeight) { setOverlay(null); return; }
    setOverlay({ x: Math.min(x, el.clientWidth - 66), y });
  }
  const updateOverlayRef = useRef(updateOverlay);
  updateOverlayRef.current = updateOverlay;
  const indRef = useRef({ ema20On, ema50On, rsiOn, atrOn });
  indRef.current = { ema20On, ema50On, rsiOn, atrOn };
  const fitKeyRef = useRef<string>("");

  useEffect(() => {
    if (!adjustable) return;
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify({
        h: chartHeight, tf, range, vol: volumeOn, ema20: ema20On, ema50: ema50On, rsi: rsiOn, atr: atrOn,
        e1p: ema1Period, e2p: ema2Period, rsiP: rsiPeriod, rsiHi: rsiUpper, rsiLo: rsiLower, atrP: atrPeriod,
      }));
    } catch { /* private mode */ }
  }, [adjustable, chartHeight, tf, range, volumeOn, ema20On, ema50On, rsiOn, atrOn, ema1Period, ema2Period, rsiPeriod, rsiUpper, rsiLower, atrPeriod]);

  // 1s clock for the candle-close countdown (+ keep the on-candle badge positioned)
  useEffect(() => {
    if (!liveSymbol) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [liveSymbol]);
  useEffect(() => { updateOverlayRef.current(); }, [nowMs]);

  // 2s live ticker poll: keeps the forming candle ticking between collector cycles
  useEffect(() => {
    if (!liveSymbol) return;
    let cancelled = false;
    const fetchTick = async () => {
      if (document.hidden) return;
      try {
        const d = await api.ticker(liveSymbol, liveApiInterval);
        if (!cancelled) { livePriceRef.current = d.price; setLive({ price: d.price, prevClose: d.prev_close, candle: d.candle }); }
      } catch { /* next tick retries */ }
    };
    void fetchTick();
    const id = window.setInterval(() => { void fetchTick(); }, 4000);
    return () => { cancelled = true; window.clearInterval(id); };
  }, [liveSymbol, liveApiInterval]);

  const mergedKlines = useMemo<Kline[]>(() => {
    const c = live?.candle;
    if (!c) return klines;
    const idx = klines.findIndex((k) => k.ts_ms === c.ts_ms);
    if (idx >= 0) {
      const cur = klines[idx];
      if (cur.open === c.open && cur.high === c.high && cur.low === c.low && cur.close === c.close && cur.volume === c.volume) return klines;
      const copy = klines.slice();
      copy[idx] = c;
      return copy;
    }
    if (klines.length && c.ts_ms > klines[klines.length - 1].ts_ms) return [...klines, c];
    return klines;
  }, [klines, live]);

  // create chart with 3 panes (price / RSI / ATR); recreated only when volume toggles
  useEffect(() => {
    if (!elRef.current) return;
    const chart = createChart(elRef.current, {
      width: elRef.current.clientWidth,
      height: heightRef.current,
      layout: {
        background: { type: ColorType.Solid, color: "transparent" },
        textColor: "#9aa7b4",
        fontFamily: "'IBM Plex Mono', monospace",
        fontSize: 11,
      },
      grid: {
        vertLines: { color: "rgba(46,57,71,0.35)" },
        horzLines: { color: "rgba(46,57,71,0.35)" },
      },
      rightPriceScale: { borderColor: "#2e3947" },
      timeScale: { borderColor: "#2e3947", timeVisible: true, secondsVisible: false, visible: false },
    });
    chartRef.current = chart;
    const ind = indRef.current;
    const candle = chart.addSeries(CandlestickSeries, {
      upColor: UP, downColor: DOWN,
      borderVisible: false,
      wickUpColor: UP, wickDownColor: DOWN,
    }, 0);
    candleRef.current = candle;
    markersApiRef.current = createSeriesMarkers(candle, []);
    previewRef.current = chart.addSeries(LineSeries, { color: "#f2f5ff", lineWidth: 1 }, 0);
    const pointFromParam = (param: { time?: Time; point?: { x: number; y: number } }): DrawPoint | null => {
      if (param.time == null || !param.point) return null;
      const price = candle.coordinateToPrice(param.point.y);
      return price == null ? null : { time: Math.floor(param.time as number), price };
    };
    const onDrawClick = (param: { time?: Time; point?: { x: number; y: number } }) => {
      if (!drawModeRef.current) return;
      const pt = pointFromParam(param);
      if (!pt) return;
      if (!pendingRef.current) { pendingRef.current = pt; return; }
      const a = pendingRef.current;
      pendingRef.current = null;
      previewRef.current?.setData([]);
      const seg: [DrawPoint, DrawPoint] = a.time <= pt.time ? [a, pt] : [pt, a];
      setSegments((prev) => [...prev.slice(-7), seg]);
    };
    const onDrawMove = (ev: MouseEvent) => {
      const p = pendingRef.current;
      if (!p || !drawModeRef.current || !elRef.current) return;
      const rect = elRef.current.getBoundingClientRect();
      const t = chart.timeScale().coordinateToTime(ev.clientX - rect.left);
      const price = candle.coordinateToPrice(ev.clientY - rect.top);
      if (t == null || price == null) return;
      const cur = { time: Math.floor(t as number), price };
      const pair = p.time <= cur.time ? [p, cur] : [cur, p];
      previewRef.current?.setData(pair.map((x) => ({ time: x.time as UTCTimestamp, value: x.price })));
    };
    chart.subscribeClick(onDrawClick);
    elRef.current.addEventListener("mousemove", onDrawMove);
    ema20Ref.current = chart.addSeries(LineSeries, { color: "#e8944a", lineWidth: 1, visible: ind.ema20On }, 0);
    ema50Ref.current = chart.addSeries(LineSeries, { color: "#5ea8ff", lineWidth: 1, visible: ind.ema50On }, 0);
    // RSI/ATR panes exist only on adjustable charts. Terminal charts
    // (adjustable=false) run with every indicator off, and even stretch-0
    // panes still render as empty canvas strips stealing height from the
    // candles — skip creating them so no stray canvases remain.
    if (adjustable) {
      chart.addPane(true); // pane 1: RSI
      const rsi = chart.addSeries(LineSeries, {
        color: "#b388ff", lineWidth: 1, visible: ind.rsiOn,
        priceFormat: { type: "price", precision: 0, minMove: 1 },
        autoscaleInfoProvider: () => ({ priceRange: { minValue: 0, maxValue: 100 } }),
      }, 1);
      rsiRef.current = rsi; // 30/70 guide lines are (re)created by the guides effect below
      chart.addPane(true); // pane 2: ATR
      atrRef.current = chart.addSeries(LineSeries, { color: "#e86aa8", lineWidth: 1, visible: ind.atrOn }, 2);
    }
    if (volumeOn) {
      const vol = chart.addSeries(HistogramSeries, { priceScaleId: "", priceFormat: { type: "volume" } }, 0);
      volRef.current = vol;
      chart.priceScale("").applyOptions({ scaleMargins: { top: 0.84, bottom: 0 } });
    }
    chart.priceScale("right").applyOptions({ scaleMargins: { top: 0.06, bottom: volumeOn ? 0.22 : 0.04 } });

    const onRangeChange = () => updateOverlayRef.current();
    chart.timeScale().subscribeVisibleLogicalRangeChange(onRangeChange);
    const unsubscribeDraw = () => {
      try { chart.unsubscribeClick(onDrawClick); } catch { /* already gone */ }
      elRef.current?.removeEventListener("mousemove", onDrawMove);
    };
    const ro = new ResizeObserver(() => {
      if (elRef.current) chart.resize(elRef.current.clientWidth, heightRef.current);
      updateOverlayRef.current();
    });
    if (elRef.current) ro.observe(elRef.current);
    return () => {
      ro.disconnect();
      unsubscribeDraw();
      try { chart.timeScale().unsubscribeVisibleLogicalRangeChange(onRangeChange); } catch { /* already gone */ }
      try { markersApiRef.current?.detach(); } catch { /* already gone */ }
      chart.remove();
      chartRef.current = null; candleRef.current = null; volRef.current = null;
      previewRef.current = null; segmentSeriesRef.current = [];
      ema20Ref.current = null; ema50Ref.current = null; rsiRef.current = null; atrRef.current = null;
      markersApiRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [volumeOn]);

  // indicator visibility + pane layout (stretch 0 hides a pane)
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    ema20Ref.current?.applyOptions({ visible: ema20On });
    ema50Ref.current?.applyOptions({ visible: ema50On });
    rsiRef.current?.applyOptions({ visible: rsiOn });
    atrRef.current?.applyOptions({ visible: atrOn });
    const panes = chart.panes();
    panes[0]?.setStretchFactor(3);
    panes[1]?.setStretchFactor(rsiOn ? 1 : 0);
    panes[2]?.setStretchFactor(atrOn ? 1 : 0);
  }, [ema20On, ema50On, rsiOn, atrOn, volumeOn]);

  // RSI overbought/oversold guide lines (recreated when levels change or chart recreates)
  const rsiGuidesRef = useRef<IPriceLine[]>([]);
  useEffect(() => {
    const rsi = rsiRef.current;
    if (!rsi) return;
    rsiGuidesRef.current.forEach((l) => { try { rsi.removePriceLine(l); } catch { /* stale */ } });
    rsiGuidesRef.current = [rsiUpper, rsiLower].map((v) => rsi.createPriceLine({
      price: v, title: String(v), color: "rgba(154,167,180,0.55)",
      lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true,
    }));
  }, [rsiUpper, rsiLower, volumeOn]);

  // height changes resize in place (no recreation -> zoom/pan preserved)
  useEffect(() => {
    if (elRef.current && chartRef.current) chartRef.current.resize(elRef.current.clientWidth, chartHeight);
  }, [chartHeight]);

  // data + markers + lines + indicators whenever inputs or view prefs change
  useEffect(() => {
    const candle = candleRef.current;
    if (!candle) return;
    const seen = new Set<number>();
    const sorted = mergedKlines
      .filter((k) => { const t = Math.floor(k.ts_ms / 1000); if (seen.has(t)) return false; seen.add(t); return true; })
      .sort((a, b) => a.ts_ms - b.ts_ms);
    const aggRows = aggregate(sorted, tf);
    // indicators computed on the full aggregated series (warmup preserved), then range-sliced with the candles
    const closes = aggRows.map((r) => r.close);
    const ema20 = emaSeries(closes, ema1Period);
    const ema50 = emaSeries(closes, ema2Period);
    const rsi = rsiSeries(closes, rsiPeriod);
    const atr = atrSeries(aggRows, atrPeriod);
    let startIdx = 0;
    const rangeMs = RANGE_MS[range];
    if (Number.isFinite(rangeMs) && aggRows.length) {
      const cutoff = aggRows[aggRows.length - 1].ts_ms - rangeMs;
      startIdx = Math.max(0, aggRows.findIndex((r) => r.ts_ms > cutoff));
    }
    const rows = aggRows.slice(startIdx);
    const line = (arr: (number | null)[]) =>
      rows.flatMap((r, i) => {
        const v = arr[startIdx + i];
        return v == null ? [] : [{ time: Math.floor(r.ts_ms / 1000) as UTCTimestamp, value: v }];
      });
    candle.setData(rows.map((k) => ({
      time: Math.floor(k.ts_ms / 1000) as UTCTimestamp,
      open: k.open, high: k.high, low: k.low, close: k.close,
    })));
    ema20Ref.current?.setData(line(ema20));
    ema50Ref.current?.setData(line(ema50));
    rsiRef.current?.setData(line(rsi));
    atrRef.current?.setData(line(atr));
    if (volRef.current) {
      volRef.current.setData(rows.map((k) => ({
        time: Math.floor(k.ts_ms / 1000) as UTCTimestamp,
        value: k.volume,
        color: k.close >= k.open ? "rgba(63,182,139,0.55)" : "rgba(229,83,75,0.55)",
      })));
    }
    const bucketMs = TF_MS[tf];
    const rowTimes = new Set(rows.map((r) => Math.floor(r.ts_ms / 1000)));
    const valid: SeriesMarker<UTCTimestamp>[] = markersRef.current
      .map((m) => ({ ...m, timeSec: bucketMs ? Math.floor((m.timeSec * 1000) / bucketMs) * (bucketMs / 1000) : m.timeSec }))
      .filter((m) => rowTimes.has(m.timeSec))
      .map((m) => ({ time: m.timeSec as UTCTimestamp, position: m.position, color: m.color, shape: "circle", text: m.text }));
    markersApiRef.current?.setMarkers(valid.sort((a, b) => a.time - b.time));

    linesRef.current.forEach((l) => { try { candle.removePriceLine(l); } catch { /* stale */ } });
    linesRef.current = linesSpecRef.current.map((l) =>
      candle.createPriceLine({
        price: l.price, title: l.title, color: l.color,
        lineWidth: l.width ?? 1,
        lineStyle: l.dashed ? LineStyle.Dashed : LineStyle.Solid,
        axisLabelVisible: true,
      }));
    // fit only when the view identity changes (symbol/tf/range/volume) — not on poll appends
    const fitKey = `${tf}|${range}|${volumeOn}|${rows[0] ? Math.floor(rows[0].ts_ms / 1000) : 0}`;
    if (fitKeyRef.current !== fitKey) {
      fitKeyRef.current = fitKey;
      chartRef.current?.timeScale().fitContent();
    }
    lastBucketSecRef.current = rows.length ? Math.floor(rows[rows.length - 1].ts_ms / 1000) : null;
    updateOverlayRef.current();
  }, [mergedKlines, priceLines, markers, tf, range, volumeOn, ema1Period, ema2Period, rsiPeriod, atrPeriod]);

  // Trendline segments: one LineSeries per segment (rebuilt on change).
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    segmentSeriesRef.current.forEach((s) => { try { chart.removeSeries(s); } catch { /* stale */ } });
    segmentSeriesRef.current = segments.map((seg) => {
      const s = chart.addSeries(LineSeries, { color: "#f2f5ff", lineWidth: 1 }, 0);
      s.setData(seg.map((p) => ({ time: p.time as UTCTimestamp, value: p.price })));
      return s;
    });
  }, [segments, volumeOn]);

  const toggleDraw = () => {
    setDrawMode((v) => !v);
    pendingRef.current = null;
    previewRef.current?.setData([]);
  };
  const clearDrawings = () => {
    setSegments([]);
    pendingRef.current = null;
    previewRef.current?.setData([]);
  };

  const resetView = () => chartRef.current?.timeScale().fitContent();

  const onDragStart = (e: React.PointerEvent) => {
    const startY = e.clientY;
    const startH = heightRef.current;
    const move = (ev: PointerEvent) => setChartHeight(Math.min(1000, Math.max(180, startH + ev.clientY - startY)));
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    e.preventDefault();
  };

  const seg = (label: string, options: Array<{ id: string; label: string }>, value: string, onPick: (id: string) => void) => (
    <span className="chart-seg" role="group" aria-label={label}>
      {options.map((o) => (
        <button key={o.id} type="button" className={value === o.id ? "active" : ""} onClick={() => onPick(o.id)}>{o.label}</button>
      ))}
    </span>
  );

  const check = (label: string, on: boolean, set: (v: boolean) => void) => (
    <label className="chart-check">
      <input type="checkbox" checked={on} onChange={(e) => set(e.target.checked)} /> {label}
    </label>
  );

  const switchToggle = (label: string, on: boolean, set: (v: boolean) => void) => (
    <label className="chart-switch">
      <input type="checkbox" checked={on} onChange={(e) => set(e.target.checked)} />
      <span className="chart-switch-track" />
      <span>{label}</span>
    </label>
  );

  useEffect(() => {
    if (!settingsOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setSettingsOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [settingsOpen]);

  const numInput = (value: number, set: (v: number) => void, min = 1, max = 500) => (
    <NumInput value={value} onCommit={set} min={min} max={max} />
  );
  const setRsiUpperSafe = (v: number) => setRsiUpper(Math.min(99, Math.max(rsiLower + 1, v)));
  const setRsiLowerSafe = (v: number) => setRsiLower(Math.max(1, Math.min(rsiUpper - 1, v)));

  const bucketMsEff = (liveApiInterval ? LIVE_INTERVAL_MS[liveApiInterval] : undefined) || TF_MS[tf] || 900_000;
  const availCandles = Math.floor(mergedKlines.length / Math.max(1, Math.round(bucketMsEff / 900_000)));
  const warmupHint = (period: number) =>
    period > availCandles ? `needs ≥${period} candles — only ~${availCandles} at ${tf}` : null;
  const remainSec = Math.max(0, Math.ceil(((Math.floor(nowMs / bucketMsEff) + 1) * bucketMsEff - nowMs) / 1000));
  const countdown = remainSec >= 3600
    ? `${Math.floor(remainSec / 3600)}:${String(Math.floor(remainSec / 60) % 60).padStart(2, "0")}:${String(remainSec % 60).padStart(2, "0")}`
    : `${String(Math.floor(remainSec / 60)).padStart(2, "0")}:${String(remainSec % 60).padStart(2, "0")}`;

  return (
    <div>
      {adjustable && (
        <div className="chart-toolbar">
          {seg("Timeframe", [{ id: "15m", label: "15m" }, { id: "1H", label: "1H" }, { id: "4H", label: "4H" }], tf, (id) => setTf(id as Tf))}
          {seg("Range", [{ id: "1D", label: "1D" }, { id: "3D", label: "3D" }, { id: "7D", label: "7D" }, { id: "ALL", label: "All" }], range, (id) => setRange(id as Range))}
          {check("Volume", volumeOn, setVolumeOn)}
          {check(`EMA${ema1Period}`, ema20On, setEma20On)}
          {check(`EMA${ema2Period}`, ema50On, setEma50On)}
          {check(`RSI${rsiPeriod}`, rsiOn, setRsiOn)}
          {check(`ATR${atrPeriod}`, atrOn, setAtrOn)}
          <span className="chart-settings-wrap">
            <button type="button" className="btn" onClick={() => setSettingsOpen((o) => !o)}>Indicator settings</button>
            {settingsOpen && (
              <>
                <div className="chart-settings-backdrop" onClick={() => setSettingsOpen(false)} />
                <div className="chart-settings-pop" role="dialog" aria-label="Indicator settings">
                  <div className="chart-settings-head">
                    <strong>Indicator settings</strong>
                    <span className="caption">applies instantly · saved automatically</span>
                  </div>
                  <div className="chart-settings-group">
                    <div className="chart-settings-row">
                      {switchToggle("EMA 1", ema20On, setEma20On)}
                      <span className="chart-field">Period {numInput(ema1Period, setEma1Period)}</span>
                    </div>
                    {warmupHint(ema1Period) && <div className="chart-settings-hint">{warmupHint(ema1Period)}</div>}
                  </div>
                  <div className="chart-settings-group">
                    <div className="chart-settings-row">
                      {switchToggle("EMA 2", ema50On, setEma50On)}
                      <span className="chart-field">Period {numInput(ema2Period, setEma2Period)}</span>
                    </div>
                    {warmupHint(ema2Period) && <div className="chart-settings-hint">{warmupHint(ema2Period)}</div>}
                  </div>
                  <div className="chart-settings-group">
                    <div className="chart-settings-row">
                      {switchToggle("RSI", rsiOn, setRsiOn)}
                      <span className="chart-field">Period {numInput(rsiPeriod, setRsiPeriod)}</span>
                      <span className="chart-field">OB {numInput(rsiUpper, setRsiUpperSafe, 2, 99)}</span>
                      <span className="chart-field">OS {numInput(rsiLower, setRsiLowerSafe, 1, 98)}</span>
                    </div>
                    {warmupHint(rsiPeriod) && <div className="chart-settings-hint">{warmupHint(rsiPeriod)}</div>}
                  </div>
                  <div className="chart-settings-group">
                    <div className="chart-settings-row">
                      {switchToggle("ATR", atrOn, setAtrOn)}
                      <span className="chart-field">Period {numInput(atrPeriod, setAtrPeriod)}</span>
                    </div>
                    {warmupHint(atrPeriod) && <div className="chart-settings-hint">{warmupHint(atrPeriod)}</div>}
                  </div>
                </div>
              </>
            )}
          </span>
          {seg("Height", HEIGHT_PRESETS.map((p) => ({ id: String(p.h), label: p.label })), String(chartHeight), (id) => setChartHeight(Number(id)))}
          <button type="button" className="btn" onClick={resetView}>Reset view</button>
          {liveSymbol && live && (
            <span className={`chart-live mono ${live.price >= live.prevClose ? "up" : "down"}`}>
              {fmtPrice(live.price)} · {countdown} to {tf} close
            </span>
          )}
          <span className="caption">{chartHeight}px · drag the handle below the chart to resize</span>
        </div>
      )}

      <div style={{ position: "relative" }}>
        <div ref={elRef} style={{ width: "100%", height: chartHeight }} aria-label="Candlestick chart" />
        {liveSymbol && overlay && (
          <div className="chart-countdown" style={{ left: overlay.x + 10, top: overlay.y }} title="Time until this candle closes">
            {countdown}
          </div>
        )}
        {drawTools && (
          <div className="chart-drawtools">
            <button type="button" className={`btn${drawMode ? " btn-primary" : ""}`} onClick={toggleDraw}>Trend line</button>
            <button type="button" className="btn" onClick={clearDrawings}>Clear lines</button>
            {drawMode && <span className="caption">click two points on the chart</span>}
          </div>
        )}
      </div>
      {adjustable && (
        <div className="chart-resize-handle" onPointerDown={onDragStart} onDoubleClick={() => setChartHeight(height)} title="Drag to resize · double-click resets">
          ⠿
        </div>
      )}
    </div>
  );
}
