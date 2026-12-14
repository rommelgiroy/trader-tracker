import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CandlestickSeries, ColorType, CrosshairMode, HistogramSeries, LineSeries, LineStyle, PriceScaleMode, createChart, createSeriesMarkers,
  type IChartApi, type IPriceLine, type ISeriesApi, type SeriesMarker, type Time, type UTCTimestamp,
} from "lightweight-charts";
import type { Kline } from "../api";
import { fmtCompact, fmtPrice } from "../format";
import { atrSeries, bollingerSeries, emaSeries, macdSeries, rsiSeries, smaSeries, supertrendSeries, vwapSeries } from "./indicators";

/**
 * FX Replay-style chart: renders only the candles the replay has revealed
 * (the parent slices the series by the shared replay clock), with bracket
 * price lines that can be dragged, entry/exit markers, indicators computed
 * causally on the visible series, and a drawing-tool set (horizontal, trend,
 * fib, rectangle, long/short position box, measure, delete). Drawings are
 * lifted to the parent so they persist per symbol+timeframe.
 */

export interface ReplayPriceLine {
  id: string;
  price: number;
  title: string;
  color: string;
  dashed?: boolean;
  draggable?: boolean;
}

export interface ReplayMarker { timeSec: number; position: "aboveBar" | "belowBar"; color: string; text: string }

export interface DrawPoint { time: number; price: number }
export type ReplayDrawing =
  | { id: string; kind: "horizontal"; price: number }
  | { id: string; kind: "vertical"; a: DrawPoint }
  | { id: string; kind: "text"; a: DrawPoint; text?: string }
  | { id: string; kind: "path"; points: DrawPoint[] }
  | { id: string; kind: "trend" | "ray" | "fib" | "fibext" | "rect" | "pricerange" | "daterange" | "ellipse" | "arrow" | "position" | "measure"; a: DrawPoint; b: DrawPoint }
  | { id: string; kind: "channel" | "triangle"; a: DrawPoint; b: DrawPoint; c: DrawPoint };

type Tool = "none" | "horizontal" | "vertical" | "trend" | "ray" | "channel" | "fib" | "fibext" | "rect"
  | "pricerange" | "daterange" | "ellipse" | "triangle" | "arrow" | "position" | "measure" | "text" | "brush" | "delete";
const TOOLS: Array<{ id: Tool; label: string; title: string; icon: string }> = [
  { id: "none", label: "Cursor", title: "Cursor", icon: "✛" },
  { id: "trend", label: "Trend", title: "Trend line (2 clicks)", icon: "╱" },
  { id: "ray", label: "Ray", title: "Trend ray — extended beyond second point (2 clicks)", icon: "↗" },
  { id: "horizontal", label: "H-Line", title: "Horizontal line (1 click)", icon: "≡" },
  { id: "vertical", label: "V-Line", title: "Vertical line (1 click)", icon: "│" },
  { id: "channel", label: "Channel", title: "Parallel channel (3 clicks)", icon: "⧉" },
  { id: "fib", label: "Fib", title: "Fibonacci retracement (2 clicks)", icon: "⌒" },
  { id: "fibext", label: "FibExt", title: "Fibonacci extension (2 clicks)", icon: "⌒↗" },
  { id: "rect", label: "Rect", title: "Rectangle (2 clicks)", icon: "▭" },
  { id: "pricerange", label: "PriceRg", title: "Price range (2 clicks)", icon: "▤" },
  { id: "daterange", label: "DateRg", title: "Date range (2 clicks)", icon: "▥" },
  { id: "ellipse", label: "Ellipse", title: "Ellipse (2 clicks, bounding box)", icon: "○" },
  { id: "triangle", label: "Tri", title: "Triangle (3 clicks)", icon: "△" },
  { id: "arrow", label: "Arrow", title: "Arrow (2 clicks)", icon: "➔" },
  { id: "position", label: "Pos", title: "Long/short position box (2 clicks: entry → stop)", icon: "▣" },
  { id: "measure", label: "Measure", title: "Measure Δprice/Δtime (2 clicks)", icon: "↔" },
  { id: "text", label: "Text", title: "Text label (1 click)", icon: "T" },
  { id: "brush", label: "Brush", title: "Brush — click-drag to draw a path", icon: "✎" },
  { id: "delete", label: "Delete", title: "Delete drawing (click near it)", icon: "⌫" },
];
const FIB_RATIOS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];
const FIBEXT_RATIOS = [0, 0.618, 1, 1.272, 1.618, 2.618];
const TF_BUTTONS: Array<{ id: string; label: string }> = [
  { id: "1m", label: "1m" }, { id: "5m", label: "5m" }, { id: "15m", label: "15m" },
  { id: "1h", label: "1H" }, { id: "4h", label: "4H" }, { id: "1d", label: "1D" },
];
const secOf = (tsMs: number) => Math.floor(tsMs / 1000);

interface Props {
  title: string;
  subtitle?: string;
  candles: Kline[];
  height?: number;
  priceLines?: ReplayPriceLine[];
  markers?: ReplayMarker[];
  drawings?: ReplayDrawing[];
  onDrawingsChange?: (d: ReplayDrawing[]) => void;
  onLineDrag?: (lineId: string, price: number) => void;
  onFocus?: () => void;
  isPrimary?: boolean;
  /** Current chart timeframe (TradingView-style TF buttons in the header). */
  timeframe?: string;
  onTimeframeChange?: (timeframe: string) => void;
  /** Show the indicator toggle row (top app bar Indicators button). */
  showIndBar?: boolean;
}

const UP = "#089981", DOWN = "#f23645";
const EMPTY_LINES: ReplayPriceLine[] = [];
const EMPTY_MARKERS: ReplayMarker[] = [];
const EMPTY_DRAWINGS: ReplayDrawing[] = [];

export default function ReplayChart({
  title, subtitle, candles, height = 460, priceLines = EMPTY_LINES, markers = EMPTY_MARKERS,
  drawings = EMPTY_DRAWINGS, onDrawingsChange, onLineDrag, onFocus, isPrimary = false,
  timeframe, onTimeframeChange, showIndBar = true,
}: Props) {
  const elRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const volRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  const ema20Ref = useRef<ISeriesApi<"Line"> | null>(null);
  const ema50Ref = useRef<ISeriesApi<"Line"> | null>(null);
  const vwapRef = useRef<ISeriesApi<"Line"> | null>(null);
  const stRef = useRef<ISeriesApi<"Line"> | null>(null);
  const smaRef = useRef<ISeriesApi<"Line"> | null>(null);
  const bbUpperRef = useRef<ISeriesApi<"Line"> | null>(null);
  const bbMidRef = useRef<ISeriesApi<"Line"> | null>(null);
  const bbLowerRef = useRef<ISeriesApi<"Line"> | null>(null);
  const macdRef = useRef<ISeriesApi<"Line"> | null>(null);
  const macdSignalRef = useRef<ISeriesApi<"Line"> | null>(null);
  const macdHistRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  const rsiRef = useRef<ISeriesApi<"Line"> | null>(null);
  const atrRef = useRef<ISeriesApi<"Line"> | null>(null);
  const markersApiRef = useRef<ReturnType<typeof createSeriesMarkers<Time>> | null>(null);
  const previewRef = useRef<ISeriesApi<"Line"> | null>(null);
  const drawingSeriesRef = useRef<Array<ISeriesApi<"Line">>>([]);
  const priceLineRefs = useRef<IPriceLine[]>([]);
  const linesSpecRef = useRef(priceLines);
  linesSpecRef.current = priceLines;
  const drawingsRef = useRef(drawings);
  drawingsRef.current = drawings;

  const [tool, setTool] = useState<Tool>("none");
  const toolRef = useRef(tool);
  toolRef.current = tool;
  const pendingRef = useRef<DrawPoint | null>(null);
  const pendingPointsRef = useRef<DrawPoint[]>([]);
  const brushPointsRef = useRef<DrawPoint[] | null>(null);
  const candlesRef = useRef(candles);
  candlesRef.current = candles;
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [logScale, setLogScale] = useState(false);
  const [percentMode, setPercentMode] = useState(false);
  const [gridOn, setGridOn] = useState(true);
  const [crosshairMode, setCrosshairMode] = useState<"normal" | "magnet" | "hidden">("normal");
  const [magnetSnap, setMagnetSnap] = useState(false);
  const magnetRef = useRef(false);
  magnetRef.current = magnetSnap;
  const [hoverBar, setHoverBar] = useState<Kline | null>(null);
  const [undoStack, setUndoStack] = useState<ReplayDrawing[][]>([]);
  const [redoStack, setRedoStack] = useState<ReplayDrawing[][]>([]);
  const [showEma, setShowEma] = useState(true);
  const [showRsi, setShowRsi] = useState(true);
  const [showAtr, setShowAtr] = useState(false);
  const [showVwap, setShowVwap] = useState(false);
  const [showSupertrend, setShowSupertrend] = useState(false);
  const [showSma, setShowSma] = useState(false);
  const [showBb, setShowBb] = useState(false);
  const [showMacd, setShowMacd] = useState(false);
  const [showVol, setShowVol] = useState(true);
  const [handles, setHandles] = useState<Array<{ id: string; price: number; y: number; title: string }>>([]);
  const [textLabels, setTextLabels] = useState<Array<{ id: string; text: string; x: number; y: number }>>([]);
  const dragLineIdRef = useRef<string | null>(null);
  const hasFittedRef = useRef(false);

  const refreshHandles = useCallback(() => {
    const chart = chartRef.current, candle = candleRef.current, el = elRef.current;
    if (!chart || !candle || !el) { setHandles([]); setTextLabels([]); return; }
    const out: Array<{ id: string; price: number; y: number; title: string }> = [];
    for (const l of linesSpecRef.current) {
      if (!l.draggable) continue;
      const y = candle.priceToCoordinate(l.price);
      if (y == null || y < 0 || y > el.clientHeight) continue;
      out.push({ id: l.id, price: l.price, y, title: l.title });
    }
    setHandles(out);
    const labels: Array<{ id: string; text: string; x: number; y: number }> = [];
    for (const d of drawingsRef.current) {
      if (d.kind !== "text") continue;
      const x = chart.timeScale().timeToCoordinate(d.a.time as UTCTimestamp);
      const y = candle.priceToCoordinate(d.a.price);
      if (x == null || y == null || x < 0 || x > el.clientWidth || y < 0 || y > el.clientHeight) continue;
      labels.push({ id: d.id, text: d.text || "Text", x, y });
    }
    setTextLabels(labels);
  }, []);
  const refreshHandlesRef = useRef(refreshHandles);
  refreshHandlesRef.current = refreshHandles;

  const pointFromParam = useCallback((param: { time?: Time; point?: { x: number; y: number } }): DrawPoint | null => {
    const candle = candleRef.current;
    if (!candle || param.time == null || !param.point) return null;
    const raw = candle.coordinateToPrice(param.point.y);
    if (raw == null) return null;
    let price: number = raw;
    if (magnetRef.current) {
      const t = Math.floor(param.time as number) * 1000;
      const bar = candlesRef.current.find((c) => c.ts_ms === t) ?? candlesRef.current.reduce<Kline | null>((best, c) => {
        if (!best) return c;
        return Math.abs(c.ts_ms - t) < Math.abs(best.ts_ms - t) ? c : best;
      }, null);
      if (bar) {
        const cands = [bar.open, bar.high, bar.low, bar.close];
        price = cands.reduce((b, v) => (Math.abs(v - raw) < Math.abs(b - raw) ? v : b), cands[0]);
      }
    }
    return { time: Math.floor(param.time as number), price };
  }, []);

  /** Route every drawing mutation through undo history. */
  const commitDrawings = useCallback((next: ReplayDrawing[]) => {
    setUndoStack((prev) => [...prev.slice(-49), drawingsRef.current]);
    setRedoStack([]);
    onDrawingsChange?.(next);
  }, [onDrawingsChange]);
  const commitDrawingsRef = useRef(commitDrawings);
  commitDrawingsRef.current = commitDrawings;

  const undoDrawings = () => {
    const prev = undoStack[undoStack.length - 1];
    if (!prev) return;
    setRedoStack((r) => [...r, drawingsRef.current]);
    setUndoStack((u) => u.slice(0, -1));
    onDrawingsChange?.(prev);
  };
  const redoDrawings = () => {
    const next = redoStack[redoStack.length - 1];
    if (!next) return;
    setUndoStack((u) => [...u, drawingsRef.current]);
    setRedoStack((r) => r.slice(0, -1));
    onDrawingsChange?.(next);
  };

  // Create chart + all series once.
  useEffect(() => {
    if (!elRef.current) return;
    const chart = createChart(elRef.current, {
      width: elRef.current.clientWidth, height,
      layout: { background: { type: ColorType.Solid, color: "transparent" }, textColor: "#d1d4dc", fontFamily: "'IBM Plex Mono', monospace", fontSize: 11 },
      grid: { vertLines: { color: "rgba(255,255,255,0.07)" }, horzLines: { color: "rgba(255,255,255,0.07)" } },
      rightPriceScale: { borderColor: "#363c4e" },
      crosshair: { mode: CrosshairMode.Normal },
      timeScale: { borderColor: "#363c4e", timeVisible: true, secondsVisible: false },
    });
    chartRef.current = chart;
    const candle = chart.addSeries(CandlestickSeries, {
      upColor: UP, downColor: DOWN, borderVisible: false, wickUpColor: UP, wickDownColor: DOWN,
    }, 0);
    candleRef.current = candle;
    markersApiRef.current = createSeriesMarkers(candle, []);
    previewRef.current = chart.addSeries(LineSeries, { color: "#f2f5ff", lineWidth: 1 }, 0);
    ema20Ref.current = chart.addSeries(LineSeries, { color: "#e8944a", lineWidth: 1 }, 0);
    ema50Ref.current = chart.addSeries(LineSeries, { color: "#5ea8ff", lineWidth: 1 }, 0);
    vwapRef.current = chart.addSeries(LineSeries, { color: "#f2c94c", lineWidth: 1, visible: false }, 0);
    stRef.current = chart.addSeries(LineSeries, { color: "#b388ff", lineWidth: 1, lineStyle: LineStyle.Dashed, visible: false }, 0);
    smaRef.current = chart.addSeries(LineSeries, { color: "#f2c94c", lineWidth: 1, lineStyle: LineStyle.Dashed, visible: false }, 0);
    bbUpperRef.current = chart.addSeries(LineSeries, { color: "#5ea8ff", lineWidth: 1, visible: false }, 0);
    bbMidRef.current = chart.addSeries(LineSeries, { color: "#5ea8ff", lineWidth: 1, lineStyle: LineStyle.Dashed, visible: false }, 0);
    bbLowerRef.current = chart.addSeries(LineSeries, { color: "#5ea8ff", lineWidth: 1, visible: false }, 0);
    volRef.current = chart.addSeries(HistogramSeries, { priceScaleId: "", priceFormat: { type: "volume" } }, 0);
    chart.priceScale("").applyOptions({ scaleMargins: { top: 0.86, bottom: 0 } });
    chart.addPane(true);
    rsiRef.current = chart.addSeries(LineSeries, {
      color: "#b388ff", lineWidth: 1, priceFormat: { type: "price", precision: 0, minMove: 1 },
      autoscaleInfoProvider: () => ({ priceRange: { minValue: 0, maxValue: 100 } }),
    }, 1);
    chart.addPane(true);
    atrRef.current = chart.addSeries(LineSeries, { color: "#e86aa8", lineWidth: 1, visible: false }, 2);
    chart.addPane(true); // pane 3: MACD
    macdHistRef.current = chart.addSeries(HistogramSeries, { priceFormat: { type: "volume" }, visible: false }, 3);
    macdRef.current = chart.addSeries(LineSeries, { color: "#2962ff", lineWidth: 1, visible: false }, 3);
    macdSignalRef.current = chart.addSeries(LineSeries, { color: "#f23645", lineWidth: 1, visible: false }, 3);
    chart.priceScale("right").applyOptions({ scaleMargins: { top: 0.06, bottom: 0.22 } });

    const mkId = () => `dr-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const commit = (next: ReplayDrawing[]) => commitDrawingsRef.current(next);
    const onClick = (param: { time?: Time; point?: { x: number; y: number } }) => {
      const mode = toolRef.current;
      if (mode === "none" || mode === "brush") return;
      const chart2 = chartRef.current, candle2 = candleRef.current;
      if (!chart2 || !candle2) return;
      const pt = pointFromParam(param);
      if (!pt) return;
      if (mode === "delete") {
        const px = param.point!;
        const distTo = (p: DrawPoint) => {
          const x = chart2.timeScale().timeToCoordinate(p.time as UTCTimestamp) ?? -9999;
          const y = candle2.priceToCoordinate(p.price) ?? -9999;
          return Math.hypot(x - px.x, y - px.y);
        };
        const dyPrice = (price: number) => Math.abs((candle2.priceToCoordinate(price) ?? -9999) - px.y);
        const dxTime = (time: number) => Math.abs((chart2.timeScale().timeToCoordinate(time as UTCTimestamp) ?? -9999) - px.x);
        const cur = drawingsRef.current;
        const hit = cur.find((d) => {
          if (d.kind === "horizontal") return dyPrice(d.price) < 8;
          if (d.kind === "vertical" || d.kind === "text") return distTo(d.a) < 16;
          if (d.kind === "path") return d.points.some((p) => distTo(p) < 14);
          if (d.kind === "channel" || d.kind === "triangle") return Math.min(distTo(d.a), distTo(d.b), distTo(d.c)) < 14 || dxTime(d.a.time) < 8;
          return Math.min(distTo(d.a), distTo(d.b)) < 14;
        });
        if (hit) commit(cur.filter((d) => d.id !== hit.id));
        return;
      }
      if (mode === "horizontal") {
        commit([...drawingsRef.current, { id: mkId(), kind: "horizontal", price: pt.price }]);
        setTool("none");
        return;
      }
      if (mode === "vertical") {
        commit([...drawingsRef.current, { id: mkId(), kind: "vertical", a: pt }]);
        setTool("none");
        return;
      }
      if (mode === "text") {
        const text = window.prompt("Label text", "");
        if (text) commit([...drawingsRef.current, { id: mkId(), kind: "text", a: pt, text }]);
        setTool("none");
        return;
      }
      pendingPointsRef.current.push(pt);
      pendingRef.current = pendingPointsRef.current[0];
      const needed = mode === "channel" || mode === "triangle" ? 3 : 2;
      if (pendingPointsRef.current.length < needed) return;
      const pts = pendingPointsRef.current;
      pendingPointsRef.current = [];
      pendingRef.current = null;
      previewRef.current?.setData([]);
      const cur = drawingsRef.current;
      if (mode === "channel" || mode === "triangle") {
        commit([...cur, { id: mkId(), kind: mode, a: pts[0], b: pts[1], c: pts[2] }]);
      } else {
        const seg: [DrawPoint, DrawPoint] = pts[0].time <= pts[1].time ? [pts[0], pts[1]] : [pts[1], pts[0]];
        commit([...cur, { id: mkId(), kind: mode, a: seg[0], b: seg[1] }]);
      }
      setTool("none");
    };
    const onMove = (ev: MouseEvent) => {
      if (!pendingPointsRef.current.length || toolRef.current === "none" || toolRef.current === "horizontal" || toolRef.current === "delete" || toolRef.current === "brush") return;
      if (!chartRef.current || !candleRef.current || !elRef.current) return;
      const rect = elRef.current.getBoundingClientRect();
      const t = chartRef.current.timeScale().coordinateToTime(ev.clientX - rect.left);
      const price = candleRef.current.coordinateToPrice(ev.clientY - rect.top);
      if (t == null || price == null) return;
      const cur = { time: Math.floor(t as number), price };
      const pts = [...pendingPointsRef.current, cur].sort((x, y) => x.time - y.time);
      const dedup = pts.filter((p, i) => i === 0 || p.time !== pts[i - 1].time);
      previewRef.current?.setData(dedup.map((x) => ({ time: x.time as UTCTimestamp, value: x.price })));
    };
    const pointFromMouse = (ev: MouseEvent): DrawPoint | null => {
      if (!chartRef.current || !candleRef.current || !elRef.current) return null;
      const rect = elRef.current.getBoundingClientRect();
      const t = chartRef.current.timeScale().coordinateToTime(ev.clientX - rect.left);
      const price = candleRef.current.coordinateToPrice(ev.clientY - rect.top);
      return t == null || price == null ? null : { time: Math.floor(t as number), price };
    };
    const onBrushDown = (ev: MouseEvent) => {
      if (toolRef.current !== "brush") return;
      const pt = pointFromMouse(ev);
      if (!pt) return;
      brushPointsRef.current = [pt];
      previewRef.current?.setData([{ time: pt.time as UTCTimestamp, value: pt.price }]);
    };
    const onBrushMove = (ev: MouseEvent) => {
      const pts = brushPointsRef.current;
      if (!pts) return;
      const pt = pointFromMouse(ev);
      if (!pt) return;
      const last = pts[pts.length - 1];
      if (pt.time < last.time) return;
      if (pt.time === last.time) pts[pts.length - 1] = pt;
      else pts.push(pt);
      previewRef.current?.setData(pts.map((x) => ({ time: x.time as UTCTimestamp, value: x.price })));
    };
    const onBrushUp = () => {
      const pts = brushPointsRef.current;
      brushPointsRef.current = null;
      previewRef.current?.setData([]);
      if (pts && pts.length >= 2) commitDrawingsRef.current([...drawingsRef.current, { id: mkId(), kind: "path", points: pts }]);
    };
    const onCrosshair = (param: { time?: Time }) => {
      if (!param.time) { setHoverBar(null); return; }
      const sec = Math.floor(param.time as number);
      setHoverBar(candlesRef.current.find((c) => Math.floor(c.ts_ms / 1000) === sec) ?? null);
    };
    chart.subscribeClick(onClick);
    chart.subscribeCrosshairMove(onCrosshair);
    elRef.current.addEventListener("mousemove", onMove);
    elRef.current.addEventListener("mousedown", onBrushDown);
    elRef.current.addEventListener("mousemove", onBrushMove);
    window.addEventListener("mouseup", onBrushUp);
    const onRange = () => refreshHandlesRef.current();
    chart.timeScale().subscribeVisibleLogicalRangeChange(onRange);
    const ro = new ResizeObserver(() => refreshHandlesRef.current());
    if (elRef.current) ro.observe(elRef.current);
    return () => {
      ro.disconnect();
      try { chart.timeScale().unsubscribeVisibleLogicalRangeChange(onRange); } catch { /* gone */ }
      try { chart.unsubscribeClick(onClick); } catch { /* gone */ }
      try { chart.unsubscribeCrosshairMove(onCrosshair); } catch { /* gone */ }
      elRef.current?.removeEventListener("mousemove", onMove);
      elRef.current?.removeEventListener("mousedown", onBrushDown);
      elRef.current?.removeEventListener("mousemove", onBrushMove);
      window.removeEventListener("mouseup", onBrushUp);
      try { markersApiRef.current?.detach(); } catch { /* gone */ }
      chart.remove();
      chartRef.current = null; candleRef.current = null; volRef.current = null;
      ema20Ref.current = null; ema50Ref.current = null; vwapRef.current = null; stRef.current = null;
      rsiRef.current = null; atrRef.current = null; markersApiRef.current = null; previewRef.current = null;
      drawingSeriesRef.current = []; priceLineRefs.current = [];
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Indicator pane visibility.
  useEffect(() => {
    ema20Ref.current?.applyOptions({ visible: showEma });
    ema50Ref.current?.applyOptions({ visible: showEma });
    vwapRef.current?.applyOptions({ visible: showVwap });
    stRef.current?.applyOptions({ visible: showSupertrend });
    rsiRef.current?.applyOptions({ visible: showRsi });
    atrRef.current?.applyOptions({ visible: showAtr });
    volRef.current?.applyOptions({ visible: showVol });
    smaRef.current?.applyOptions({ visible: showSma });
    bbUpperRef.current?.applyOptions({ visible: showBb });
    bbMidRef.current?.applyOptions({ visible: showBb });
    bbLowerRef.current?.applyOptions({ visible: showBb });
    macdRef.current?.applyOptions({ visible: showMacd });
    macdSignalRef.current?.applyOptions({ visible: showMacd });
    macdHistRef.current?.applyOptions({ visible: showMacd });
    const chart = chartRef.current;
    if (chart) {
      const panes = chart.panes();
      panes[0]?.setStretchFactor(3);
      panes[1]?.setStretchFactor(showRsi ? 1 : 0);
      panes[2]?.setStretchFactor(showAtr ? 1 : 0);
      panes[3]?.setStretchFactor(showMacd ? 1 : 0);
    }
  }, [showEma, showRsi, showAtr, showVwap, showSupertrend, showVol, showSma, showBb, showMacd]);

  // Chart settings: log scale / grid / crosshair mode.
  useEffect(() => {
    chartRef.current?.priceScale("right").applyOptions({
      mode: percentMode ? PriceScaleMode.Percentage : logScale ? PriceScaleMode.Logarithmic : PriceScaleMode.Normal,
    });
  }, [logScale, percentMode]);
  useEffect(() => {
    chartRef.current?.applyOptions({
      grid: {
        vertLines: { visible: gridOn, color: "rgba(255,255,255,0.07)" },
        horzLines: { visible: gridOn, color: "rgba(255,255,255,0.07)" },
      },
    });
  }, [gridOn]);
  useEffect(() => {
    chartRef.current?.applyOptions({
      crosshair: { mode: crosshairMode === "magnet" ? CrosshairMode.Magnet : crosshairMode === "hidden" ? CrosshairMode.Hidden : CrosshairMode.Normal },
    });
  }, [crosshairMode]);

  const ind = useMemo(() => {
    const closes = candles.map((c) => c.close);
    return {
      ema20: emaSeries(closes, 20), ema50: emaSeries(closes, 50),
      rsi: rsiSeries(closes, 14), atr: atrSeries(candles, 14),
      vwap: vwapSeries(candles), st: supertrendSeries(candles, 7, 3),
      sma: smaSeries(closes, 20), bb: bollingerSeries(closes, 20, 2), macd: macdSeries(closes, 12, 26, 9),
    };
  }, [candles]);

  // Visible-candle data + indicators + markers.
  useEffect(() => {
    const candle = candleRef.current;
    if (!candle) return;
    const seen = new Set<number>();
    const rows = candles
      .filter((k) => { const t = secOf(k.ts_ms); if (seen.has(t)) return false; seen.add(t); return true; })
      .sort((a, b) => a.ts_ms - b.ts_ms);
    candle.setData(rows.map((k) => ({ time: secOf(k.ts_ms) as UTCTimestamp, open: k.open, high: k.high, low: k.low, close: k.close })));
    const line = (arr: Array<number | null>) =>
      rows.flatMap((r, i) => { const v = arr[i]; return v == null ? [] : [{ time: secOf(r.ts_ms) as UTCTimestamp, value: v }]; });
    ema20Ref.current?.setData(line(ind.ema20));
    ema50Ref.current?.setData(line(ind.ema50));
    vwapRef.current?.setData(line(ind.vwap));
    stRef.current?.setData(rows.flatMap((r, i) => { const p = ind.st[i]; return p ? [{ time: secOf(r.ts_ms) as UTCTimestamp, value: p.line }] : []; }));
    smaRef.current?.setData(line(ind.sma));
    bbUpperRef.current?.setData(rows.flatMap((r, i) => { const p = ind.bb[i]; return p ? [{ time: secOf(r.ts_ms) as UTCTimestamp, value: p.upper }] : []; }));
    bbMidRef.current?.setData(rows.flatMap((r, i) => { const p = ind.bb[i]; return p ? [{ time: secOf(r.ts_ms) as UTCTimestamp, value: p.mid }] : []; }));
    bbLowerRef.current?.setData(rows.flatMap((r, i) => { const p = ind.bb[i]; return p ? [{ time: secOf(r.ts_ms) as UTCTimestamp, value: p.lower }] : []; }));
    macdRef.current?.setData(rows.flatMap((r, i) => { const p = ind.macd[i]; return p ? [{ time: secOf(r.ts_ms) as UTCTimestamp, value: p.macd }] : []; }));
    macdSignalRef.current?.setData(rows.flatMap((r, i) => { const p = ind.macd[i]; return p ? [{ time: secOf(r.ts_ms) as UTCTimestamp, value: p.signal }] : []; }));
    macdHistRef.current?.setData(rows.flatMap((r, i) => {
      const p = ind.macd[i];
      return p ? [{ time: secOf(r.ts_ms) as UTCTimestamp, value: p.hist, color: p.hist >= 0 ? "rgba(8,153,129,0.6)" : "rgba(242,54,69,0.6)" }] : [];
    }));
    rsiRef.current?.setData(line(ind.rsi));
    atrRef.current?.setData(line(ind.atr));
    volRef.current?.setData(rows.map((k) => ({
      time: secOf(k.ts_ms) as UTCTimestamp, value: k.volume,
      color: k.close >= k.open ? "rgba(8,153,129,0.55)" : "rgba(242,54,69,0.55)",
    })));
    const times = new Set(rows.map((k) => secOf(k.ts_ms)));
    const valid: SeriesMarker<Time>[] = markers
      .filter((m) => times.has(m.timeSec))
      .map((m) => ({ time: m.timeSec as UTCTimestamp, position: m.position, color: m.color, shape: "circle", text: m.text }));
    markersApiRef.current?.setMarkers(valid.sort((a, b) => (a.time as number) - (b.time as number)));
    if (!hasFittedRef.current && rows.length > 10) {
      hasFittedRef.current = true;
      chartRef.current?.timeScale().setVisibleLogicalRange({ from: Math.max(0, rows.length - 150), to: rows.length + 10 });
    }
    requestAnimationFrame(() => refreshHandlesRef.current());
  }, [candles, ind, markers]);

  // Bracket / order price lines.
  useEffect(() => {
    const candle = candleRef.current;
    if (!candle) return;
    priceLineRefs.current.forEach((l) => { try { candle.removePriceLine(l); } catch { /* stale */ } });
    priceLineRefs.current = priceLines.map((l) => candle.createPriceLine({
      price: l.price, title: l.title, color: l.color, lineWidth: 1,
      lineStyle: l.dashed ? LineStyle.Dashed : LineStyle.Solid, axisLabelVisible: true,
    }));
    requestAnimationFrame(() => refreshHandlesRef.current());
  }, [priceLines, candles]);

  // Drawings (clipped to the last revealed candle so they can't leak the future).
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || !candles.length) return;
    drawingSeriesRef.current.forEach((s) => { try { chart.removeSeries(s); } catch { /* stale */ } });
    drawingSeriesRef.current = [];
    const lastTime = secOf(candles[candles.length - 1].ts_ms);
    const firstTime = secOf(candles[0].ts_ms);
    const clip = (p: DrawPoint): DrawPoint => {
      if (p.time <= lastTime) return p;
      return p;
    };
    const segAt = (a: DrawPoint, b: DrawPoint): [DrawPoint, DrawPoint] => {
      const bb = clip(b);
      if (bb.time === b.time || b.time === a.time) return [a, bb];
      const f = (lastTime - a.time) / (b.time - a.time);
      return [a, { time: lastTime, price: a.price + (b.price - a.price) * f }];
    };
    const addSeg = (a: DrawPoint, b: DrawPoint, color: string, dashed = false) => {
      if (a.time > lastTime && b.time > lastTime) return;
      const s = chart.addSeries(LineSeries, { color, lineWidth: 1, lineStyle: dashed ? LineStyle.Dashed : LineStyle.Solid }, 0);
      let [x, y] = segAt(a, b);
      if (x.time > y.time) { const tmp = x; x = y; y = tmp; }
      s.setData([
        { time: Math.max(x.time, firstTime) as UTCTimestamp, value: x.price },
        { time: y.time as UTCTimestamp, value: y.price },
      ]);
      drawingSeriesRef.current.push(s);
    };
    const addPoly = (points: DrawPoint[], color: string, dashed = false) => {
      const pts = points
        .filter((p) => p.time <= lastTime)
        .sort((p, q) => p.time - q.time)
        .filter((p, i, arr) => i === 0 || p.time !== arr[i - 1].time);
      if (pts.length < 2) return;
      const s = chart.addSeries(LineSeries, { color, lineWidth: 1, lineStyle: dashed ? LineStyle.Dashed : LineStyle.Solid }, 0);
      s.setData(pts.map((p) => ({ time: Math.max(p.time, firstTime) as UTCTimestamp, value: p.price })));
      drawingSeriesRef.current.push(s);
    };
    let priceLo = Infinity, priceHi = -Infinity;
    for (const c of candles) { priceLo = Math.min(priceLo, c.low); priceHi = Math.max(priceHi, c.high); }
    for (const d of drawings) {
      if (d.kind === "horizontal") {
        addSeg({ time: firstTime, price: d.price }, { time: lastTime, price: d.price }, "#e8944a");
      } else if (d.kind === "vertical") {
        addSeg({ time: d.a.time, price: priceLo }, { time: d.a.time, price: priceHi }, "#e8944a");
      } else if (d.kind === "text") {
        // rendered as an HTML overlay label (refreshHandles)
      } else if (d.kind === "path") {
        addPoly(d.points, "#6ea8fe");
      } else if (d.kind === "trend") {
        addSeg(d.a, d.b, "#6ea8fe");
      } else if (d.kind === "ray") {
        if (d.b.time > d.a.time) {
          const f = (lastTime - d.a.time) / (d.b.time - d.a.time);
          addSeg(d.a, { time: lastTime, price: d.a.price + (d.b.price - d.a.price) * f }, "#6ea8fe");
        } else addSeg(d.a, d.b, "#6ea8fe");
      } else if (d.kind === "measure") {
        addSeg(d.a, d.b, "#14b8a6");
      } else if (d.kind === "arrow") {
        addSeg(d.a, d.b, "#14b8a6");
        const tSpan = Math.max(1, lastTime - firstTime), pSpan = Math.max(1e-9, priceHi - priceLo);
        const vx = (d.b.time - d.a.time) / tSpan, vy = (d.b.price - d.a.price) / pSpan;
        const len = Math.hypot(vx, vy);
        if (len > 0) {
          const ux = vx / len, uy = vy / len, headLen = 0.045;
          const head = (sign: number): DrawPoint => ({
            time: d.b.time - (ux - sign * uy * 0.4) * headLen * tSpan,
            price: d.b.price - (uy + sign * ux * 0.4) * headLen * pSpan,
          });
          addSeg(d.b, head(1), "#14b8a6");
          addSeg(d.b, head(-1), "#14b8a6");
        }
      } else if (d.kind === "fib" || d.kind === "fibext") {
        const ratios = d.kind === "fib" ? FIB_RATIOS : FIBEXT_RATIOS;
        for (const r of ratios) {
          const p = d.a.price + (d.b.price - d.a.price) * r;
          addSeg({ time: d.a.time, price: p }, { time: d.b.time, price: p }, "#b388ff", r !== 0 && r !== 1);
        }
      } else if (d.kind === "rect" || d.kind === "pricerange" || d.kind === "daterange") {
        const x1 = d.kind === "pricerange" ? firstTime : Math.min(d.a.time, d.b.time);
        const x2 = d.kind === "pricerange" ? lastTime : Math.max(d.a.time, d.b.time);
        const y1 = d.kind === "daterange" ? priceLo : d.a.price;
        const y2 = d.kind === "daterange" ? priceHi : d.b.price;
        addSeg({ time: x1, price: y1 }, { time: x2, price: y1 }, "#f2c94c");
        addSeg({ time: x1, price: y2 }, { time: x2, price: y2 }, "#f2c94c");
        addSeg({ time: x1, price: y1 }, { time: x1, price: y2 }, "#f2c94c");
        addSeg({ time: x2, price: y1 }, { time: x2, price: y2 }, "#f2c94c");
      } else if (d.kind === "ellipse") {
        const cx = (d.a.time + d.b.time) / 2, cy = (d.a.price + d.b.price) / 2;
        const rx = Math.abs(d.b.time - d.a.time) / 2, ry = Math.abs(d.b.price - d.a.price) / 2;
        const upper: DrawPoint[] = [], lower: DrawPoint[] = [];
        for (let i = 0; i <= 24; i++) {
          const th = (i / 24) * Math.PI;
          upper.push({ time: cx + rx * Math.cos(th), price: cy + ry * Math.sin(th) });
          lower.push({ time: cx + rx * Math.cos(th), price: cy - ry * Math.sin(th) });
        }
        addPoly(upper, "#f2c94c");
        addPoly(lower, "#f2c94c");
      } else if (d.kind === "channel") {
        const dx = d.c.time - d.a.time, dy = d.c.price - d.a.price;
        const p2 = { time: d.b.time + dx, price: d.b.price + dy };
        const p3 = { time: d.a.time + dx, price: d.a.price + dy };
        addSeg(d.a, d.b, "#6ea8fe"); addSeg(d.b, p2, "#6ea8fe");
        addSeg(p2, p3, "#6ea8fe"); addSeg(p3, d.a, "#6ea8fe");
      } else if (d.kind === "triangle") {
        addSeg(d.a, d.b, "#f2c94c"); addSeg(d.b, d.c, "#f2c94c"); addSeg(d.c, d.a, "#f2c94c");
      } else if (d.kind === "position") {
        const entry = d.a.price;
        const isLong = d.b.price < d.a.price;
        const dir = isLong ? 1 : -1;
        const riskDist = Math.abs(entry - d.b.price);
        const target = entry + dir * 2 * riskDist;
        addSeg({ time: d.a.time, price: entry }, { time: d.b.time, price: entry }, "#e6edf3");
        addSeg({ time: d.a.time, price: d.b.price }, { time: d.b.time, price: d.b.price }, "#f23645");
        addSeg({ time: d.a.time, price: target }, { time: d.b.time, price: target }, "#089981");
      }
    }
  }, [drawings, candles]);

  const pickTool = (t: Tool) => {
    setTool(t);
    pendingRef.current = null;
    pendingPointsRef.current = [];
    brushPointsRef.current = null;
    previewRef.current?.setData([]);
  };

  const commitClearDrawings = () => commitDrawings([]);
  const fitView = () => {
    const chart = chartRef.current;
    if (chart && candlesRef.current.length > 10) {
      chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, candlesRef.current.length - 150), to: candlesRef.current.length + 10 });
    }
  };
  const zoomBy = (factor: number) => {
    const ts = chartRef.current?.timeScale();
    const range = ts?.getVisibleLogicalRange();
    if (!ts || !range) return;
    const span = range.to - range.from;
    const mid = range.to;
    const nextSpan = Math.max(10, span * factor);
    ts.setVisibleLogicalRange({ from: mid - nextSpan, to: mid });
  };
  const takeScreenshot = () => {
    const canvas = chartRef.current?.takeScreenshot();
    if (!canvas) return;
    const a = document.createElement("a");
    a.href = canvas.toDataURL("image/png");
    a.download = `${title.replace(/[^A-Za-z0-9]+/g, "-")}-replay.png`;
    a.click();
  };
  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void wrapRef.current?.requestFullscreen?.();
  };

  // Top app-bar camera button (primary chart only) triggers this chart's shot.
  useEffect(() => {
    if (!isPrimary) return;
    const onShot = () => takeScreenshot();
    window.addEventListener("replay-screenshot", onShot);
    return () => window.removeEventListener("replay-screenshot", onShot);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPrimary]);

  const barMs = candles.length > 1 ? candles[candles.length - 1].ts_ms - candles[candles.length - 2].ts_ms : 900_000;
  const setRangeBars = (rangeMs: number | null) => {
    const ts = chartRef.current?.timeScale();
    const rows = candlesRef.current;
    if (!ts || !rows.length) return;
    if (rangeMs == null) { ts.setVisibleLogicalRange({ from: 0, to: rows.length }); return; }
    const lastTs = rows[rows.length - 1].ts_ms;
    const firstIdx = Math.max(0, rows.findIndex((r) => r.ts_ms >= lastTs - rangeMs));
    ts.setVisibleLogicalRange({ from: firstIdx, to: rows.length + 5 });
  };
  const RANGE_PILLS: Array<{ label: string; ms: number | null }> = [
    { label: "1D", ms: 86_400_000 }, { label: "5D", ms: 5 * 86_400_000 }, { label: "1M", ms: 30 * 86_400_000 },
    { label: "3M", ms: 91 * 86_400_000 }, { label: "6M", ms: 182 * 86_400_000 }, { label: "1Y", ms: 365 * 86_400_000 },
    { label: "All", ms: null },
  ];

  const onHandlePointerDown = (lineId: string) => (e: React.PointerEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragLineIdRef.current = lineId;
    (e.currentTarget as HTMLButtonElement).setPointerCapture(e.pointerId);
  };
  const onHandlePointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const id = dragLineIdRef.current;
    if (!id || !onLineDrag || !candleRef.current || !elRef.current) return;
    const rect = elRef.current.getBoundingClientRect();
    const price = candleRef.current.coordinateToPrice(e.clientY - rect.top);
    if (price != null && price > 0) onLineDrag(id, price);
  };
  const onHandlePointerUp = () => { dragLineIdRef.current = null; };

  const chk = (label: string, on: boolean, set: (v: boolean) => void) => (
    <label className="chart-check">
      <input type="checkbox" checked={on} onChange={(e) => set(e.target.checked)} /> {label}
    </label>
  );

  const last = candles.length ? candles[candles.length - 1] : null;
  const legendBar = hoverBar ?? last;
  const legendUp = legendBar ? legendBar.close >= legendBar.open : true;
  const legendChg = legendBar ? ((legendBar.close - legendBar.open) / legendBar.open) * 100 : 0;

  return (
    <div ref={wrapRef} className={`replay-chartwrap${isPrimary ? " primary" : ""}`} onPointerDownCapture={onFocus}>
      <div className="replay-charthead">
        <span className="mono replay-charttitle">{title}{subtitle && <span className="replay-chartsubtitle"> {subtitle}</span>}{isPrimary ? " · PRIMARY" : ""}</span>
        {onTimeframeChange && (
          <span className="seg replay-tfseg" role="group" aria-label="Chart timeframe">
            {TF_BUTTONS.map((tf) => (
              <button key={tf.id} type="button" className={timeframe === tf.id ? "active" : ""} onClick={() => onTimeframeChange(tf.id)}>{tf.label}</button>
            ))}
          </span>
        )}
        {legendBar && (
          <span className="mono replay-ohlc">
            O <span style={{ color: legendUp ? UP : DOWN }}>{fmtPrice(legendBar.open)}</span>{" "}
            H <span style={{ color: legendUp ? UP : DOWN }}>{fmtPrice(legendBar.high)}</span>{" "}
            L <span style={{ color: legendUp ? UP : DOWN }}>{fmtPrice(legendBar.low)}</span>{" "}
            C <span style={{ color: legendUp ? UP : DOWN }}>{fmtPrice(legendBar.close)}</span>{" "}
            <span style={{ color: legendChg >= 0 ? UP : DOWN }}>{legendChg >= 0 ? "+" : ""}{legendChg.toFixed(2)}%</span>{" "}
            Vol {fmtCompact(legendBar.volume)}
          </span>
        )}
        {showIndBar && (
          <span className="replay-indtoggles">
            {chk("EMA", showEma, setShowEma)}{chk("SMA", showSma, setShowSma)}{chk("BB", showBb, setShowBb)}
            {chk("RSI", showRsi, setShowRsi)}{chk("MACD", showMacd, setShowMacd)}{chk("ATR", showAtr, setShowAtr)}
            {chk("VWAP", showVwap, setShowVwap)}{chk("ST", showSupertrend, setShowSupertrend)}{chk("Vol", showVol, setShowVol)}
          </span>
        )}
        <span className="replay-headbtns">
          <button type="button" className="btn btn-sm" title="Zoom in" onClick={() => zoomBy(0.8)}>+</button>
          <button type="button" className="btn btn-sm" title="Zoom out" onClick={() => zoomBy(1.25)}>−</button>
          <button type="button" className="btn btn-sm" title="Reset view (fit last ~150 bars)" onClick={fitView}>Fit</button>
          <button type="button" className="btn btn-sm" title="Screenshot chart as PNG" onClick={takeScreenshot}>Shot</button>
          <button type="button" className="btn btn-sm" title="Fullscreen chart" onClick={toggleFullscreen}>Full</button>
          <button type="button" className={`btn btn-sm${showSettings ? " btn-primary" : ""}`} title="Chart settings" onClick={() => setShowSettings((v) => !v)}>⚙</button>
        </span>
      </div>
      {showSettings && (
        <div className="replay-settings-pop mono">
          <label className="chart-check"><input type="checkbox" checked={logScale} onChange={(e) => setLogScale(e.target.checked)} /> Log scale</label>
          <label className="chart-check"><input type="checkbox" checked={gridOn} onChange={(e) => setGridOn(e.target.checked)} /> Grid lines</label>
          <label className="chart-check"><input type="checkbox" checked={magnetSnap} onChange={(e) => setMagnetSnap(e.target.checked)} /> Magnet snap to OHLC when drawing</label>
          <label>
            <span>Crosshair&nbsp;</span>
            <select className="input mono replay-crosshairsel" value={crosshairMode} onChange={(e) => setCrosshairMode(e.target.value as typeof crosshairMode)}>
              <option value="normal">Normal</option>
              <option value="magnet">Magnet</option>
              <option value="hidden">Hidden</option>
            </select>
          </label>
        </div>
      )}
      <div className="replay-chartbody">
        <div className="replay-toolrail" role="toolbar" aria-label="Drawing tools">
          {TOOLS.map((t) => (
            <button key={t.id} type="button" title={t.title}
              className={`replay-toolbtn${tool === t.id ? " active" : ""}`}
              onClick={() => pickTool(t.id)}>{t.icon}</button>
          ))}
          <div className="replay-railsep" />
          <button type="button" title="Undo drawing change" className="replay-toolbtn" disabled={!undoStack.length} onClick={undoDrawings}>↩</button>
          <button type="button" title="Redo drawing change" className="replay-toolbtn" disabled={!redoStack.length} onClick={redoDrawings}>↪</button>
          <button type="button" title="Clear all drawings" className="replay-toolbtn"
            onClick={commitClearDrawings}>✕</button>
          <div className="replay-railsep" />
          <button type="button" title="Magnet snap to OHLC when drawing" className={`replay-toolbtn${magnetSnap ? " active" : ""}`}
            onClick={() => setMagnetSnap((v) => !v)}>∩</button>
          <button type="button" title="Zoom in" className="replay-toolbtn" onClick={() => zoomBy(0.8)}>＋</button>
          <button type="button" title="Zoom out" className="replay-toolbtn" onClick={() => zoomBy(1.25)}>－</button>
        </div>
        <div className="replay-chartarea" style={{ position: "relative" }}>
          <div ref={elRef} style={{ width: "100%", height }} aria-label={`${title} replay chart`} />
          {textLabels.map((l) => (
            <span key={l.id} className="replay-textlabel mono" style={{ left: l.x + 6, top: l.y - 8 }}>{l.text}</span>
          ))}
          {handles.map((h) => (
            <button
              key={h.id} type="button"
              className="replay-draghandle mono"
              style={{ top: Math.max(2, h.y - 11), left: `calc(100% - 62px)` }}
              title={`${h.title} — drag to move`}
              onPointerDown={onHandlePointerDown(h.id)}
              onPointerMove={onHandlePointerMove}
              onPointerUp={onHandlePointerUp}
            >
              {h.title}
            </button>
          ))}
        </div>
      </div>
      <div className="replay-chartfoot">
        <span className="replay-rangebar" role="group" aria-label="Visible range">
          {RANGE_PILLS.map((r) => (
            <button key={r.label} type="button" className="replay-rangebtn" title={`Show last ${r.label}`} onClick={() => setRangeBars(r.ms)}>{r.label}</button>
          ))}
        </span>
        <span style={{ flex: 1 }} />
        {last && <span className="mono replay-clock">{new Date(last.ts_ms + barMs).toISOString().slice(11, 19)} UTC</span>}
        <button type="button" className={`replay-rangebtn${percentMode ? " active" : ""}`} title="Percent price scale"
          onClick={() => { setPercentMode((v) => !v); if (!percentMode) setLogScale(false); }}>%</button>
        <button type="button" className={`replay-rangebtn${logScale ? " active" : ""}`} title="Log price scale"
          onClick={() => { setLogScale((v) => !v); setPercentMode(false); }}>log</button>
        <button type="button" className="replay-rangebtn" title="Auto scale (normal + fit)"
          onClick={() => { setLogScale(false); setPercentMode(false); fitView(); }}>auto</button>
        <button type="button" className={`replay-rangebtn${showSettings ? " active" : ""}`} title="Chart settings"
          onClick={() => setShowSettings((v) => !v)}>⚙</button>
      </div>
    </div>
  );
}
