import { useEffect, useRef } from "react";
import {
  ColorType, LineStyle, createChart,
  type IChartApi, type IPriceLine, type ISeriesApi, type SeriesMarker, type UTCTimestamp,
} from "lightweight-charts";
import type { Kline } from "../api";

export interface PriceLineSpec { price: number; title: string; color: string; width?: 1 | 2; dashed?: boolean; }
export interface MarkerSpec { timeSec: number; position: "aboveBar" | "belowBar"; color: string; text: string; }

interface Props {
  klines: Kline[];
  height?: number;
  priceLines?: PriceLineSpec[];
  markers?: MarkerSpec[];
  showVolume?: boolean;
}

const UP = "#3fb68b", DOWN = "#e5534b";

/** Candlestick chart (lightweight-charts) with optional volume, price lines, markers. */
export default function CandleChart({ klines, height = 420, priceLines = [], markers = [], showVolume = true }: Props) {
  const elRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const volRef = useRef<ISeriesApi<"Histogram"> | null>(null);
  const linesRef = useRef<IPriceLine[]>([]);
  // stable refs for latest specs
  const linesSpecRef = useRef(priceLines);
  linesSpecRef.current = priceLines;
  const markersRef = useRef(markers);
  markersRef.current = markers;

  useEffect(() => {
    if (!elRef.current) return;
    const chart = createChart(elRef.current, {
      width: elRef.current.clientWidth,
      height,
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
      timeScale: { borderColor: "#2e3947", timeVisible: true, secondsVisible: false },
    });
    chartRef.current = chart;
    const candle = chart.addCandlestickSeries({
      upColor: UP, downColor: DOWN,
      borderVisible: false,
      wickUpColor: UP, wickDownColor: DOWN,
    });
    candleRef.current = candle;
    if (showVolume) {
      const vol = chart.addHistogramSeries({ priceScaleId: "", priceFormat: { type: "volume" } });
      volRef.current = vol;
      chart.priceScale("").applyOptions({ scaleMargins: { top: 0.84, bottom: 0 } });
    }
    chart.priceScale("right").applyOptions({ scaleMargins: { top: 0.06, bottom: showVolume ? 0.22 : 0.04 } });

    const ro = new ResizeObserver(() => {
      if (elRef.current) chart.resize(elRef.current.clientWidth, height);
    });
    if (elRef.current) ro.observe(elRef.current);
    return () => { ro.disconnect(); chart.remove(); chartRef.current = null; candleRef.current = null; volRef.current = null; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [height, showVolume]);

  // data + markers + lines whenever inputs change
  useEffect(() => {
    const candle = candleRef.current;
    if (!candle) return;
    const seen = new Set<number>();
    const rows = klines
      .filter((k) => { const t = Math.floor(k.ts_ms / 1000); if (seen.has(t)) return false; seen.add(t); return true; })
      .sort((a, b) => a.ts_ms - b.ts_ms);
    candle.setData(rows.map((k) => ({
      time: Math.floor(k.ts_ms / 1000) as UTCTimestamp,
      open: k.open, high: k.high, low: k.low, close: k.close,
    })));
    if (volRef.current) {
      volRef.current.setData(rows.map((k) => ({
        time: Math.floor(k.ts_ms / 1000) as UTCTimestamp,
        value: k.volume,
        color: k.close >= k.open ? "rgba(63,182,139,0.55)" : "rgba(229,83,75,0.55)",
      })));
    }
    const valid: SeriesMarker<UTCTimestamp>[] = markersRef.current
      .filter((m) => rows.some((r) => Math.floor(r.ts_ms / 1000) === m.timeSec))
      .map((m) => ({ time: m.timeSec as UTCTimestamp, position: m.position, color: m.color, shape: "circle", text: m.text }));
    candle.setMarkers(valid.sort((a, b) => a.time - b.time));

    linesRef.current.forEach((l) => { try { candle.removePriceLine(l); } catch { /* stale */ } });
    linesRef.current = linesSpecRef.current.map((l) =>
      candle.createPriceLine({
        price: l.price, title: l.title, color: l.color,
        lineWidth: l.width ?? 1,
        lineStyle: l.dashed ? LineStyle.Dashed : LineStyle.Solid,
        axisLabelVisible: true,
      }));
    chartRef.current?.timeScale().fitContent();
  }, [klines, priceLines, markers]);

  return <div ref={elRef} style={{ width: "100%", height }} aria-label="Candlestick chart" />;
}
