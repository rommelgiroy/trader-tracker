import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, usePoll, type Kline } from "../api";
import { fmtClock, fmtCompact, fmtNum, fmtPrice } from "../format";
import { DirChip, EmptyState, ErrorBanner, Panel, Stat } from "../components/bits";
import LineChart from "../components/LineChart";
import ReplayChart, { type ReplayDrawing, type ReplayMarker, type ReplayPriceLine } from "../components/ReplayChart";
import {
  REPLAY_TIMEFRAMES, REPLAY_TF_MS, advanceClock, cancelOrder, closePositionFraction, createEngineState,
  evaluatePropRules, mentorInsights, modifyOrderTrigger, modifyPositionBracket, monteCarlo, placeMarket, placePending,
  summarizeTrades, type ClosedTrade, type ReplayEngineState, type ReplaySide,
} from "../replayEngine";

/**
 * FX Replay-style manual replay workspace (Backtest page → Replay tab).
 * One shared replay clock drives 1–4 synchronized charts; orders/positions
 * run through the pure replayEngine on bar closes. The journal is
 * account-wide (persisted), powering the prop-firm simulator, Monte Carlo
 * and mentor-insight panels. Paper only — historical Binance candles via
 * /api/replay/klines, no exchange orders.
 */

interface ChartCfg { id: string; symbol: string; timeframe: string }

interface ReplayAccount {
  startingBalanceUsd: number;
  sizingMode: "risk" | "fixed";
  riskPct: number;
  fixedQty: number;
  feeBpsPerSide: number;
  slippageBps: number;
  propEnabled: boolean;
  profitTargetPct: number;
  maxDailyLossPct: number;
  maxDrawdownPct: number;
}
const DEFAULT_ACCOUNT: ReplayAccount = {
  startingBalanceUsd: 10_000, sizingMode: "risk", riskPct: 1, fixedQty: 0.1,
  feeBpsPerSide: 5, slippageBps: 0, propEnabled: true,
  profitTargetPct: 10, maxDailyLossPct: 3, maxDrawdownPct: 6,
};

interface SavedSession {
  sessionId: string;
  charts: ChartCfg[];
  primaryId: string;
  startTs: number;
  loadBars: number;
  engine: ReplayEngineState;
  drawings: Record<string, ReplayDrawing[]>;
  journalledIds: string[];
}

const ACCOUNT_KEY = "tt-replay-account-v1";
const JOURNAL_KEY = "tt-replay-journal-v1";
const SESSION_KEY = "tt-replay-session-v1";
const WARMUP_BARS = 500;
const DEFAULT_SYMBOLS = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT", "XRPUSDT", "DOGEUSDT"];

function loadJson<T>(key: string): T | null {
  try { const raw = localStorage.getItem(key); return raw ? (JSON.parse(raw) as T) : null; } catch { return null; }
}
function saveJson(key: string, v: unknown) {
  try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* storage full/blocked */ }
}
const numOr = (v: string, fallback: number) => {
  const n = Number(v);
  return v.trim() !== "" && Number.isFinite(n) ? n : fallback;
};
const pad2 = (n: number) => String(n).padStart(2, "0");
function toLocalInput(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
const fmtAge = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s >= 3600 ? `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m` : s >= 60 ? `${Math.floor(s / 60)}m${s % 60}s` : `${s}s`;
};

export default function Replay() {
  const health = usePoll(() => api.health(), 60_000);
  const universe = useMemo(() => {
    const fromHealth = health.data?.symbols ?? [];
    const merged = [...new Set([...(fromHealth.length ? fromHealth : DEFAULT_SYMBOLS), ...DEFAULT_SYMBOLS])];
    return merged;
  }, [health.data]);

  const [account, setAccount] = useState<ReplayAccount>(() => ({ ...DEFAULT_ACCOUNT, ...(loadJson<Partial<ReplayAccount>>(ACCOUNT_KEY) ?? {}) }));
  const [journal, setJournal] = useState<ClosedTrade[]>(() => loadJson<ClosedTrade[]>(JOURNAL_KEY) ?? []);
  const [savedSession] = useState<SavedSession | null>(() => loadJson<SavedSession>(SESSION_KEY));

  // Setup form
  const [layoutCount, setLayoutCount] = useState<1 | 2 | 4>(1);
  const [chartCfgs, setChartCfgs] = useState<ChartCfg[]>([{ id: "c1", symbol: "BTCUSDT", timeframe: "15m" }]);
  const [startLocal, setStartLocal] = useState(() => toLocalInput(Date.now() - 7 * 86_400_000));
  const [loadBars, setLoadBars] = useState("2000");
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Session state
  const [started, setStarted] = useState(false);
  const [dataByChart, setDataByChart] = useState<Record<string, Kline[]>>({});
  const [primaryId, setPrimaryId] = useState("c1");
  const [startCursorTs, setStartCursorTs] = useState(0);
  const [engine, setEngine] = useState<ReplayEngineState | null>(null);
  const [drawingsByChart, setDrawingsByChart] = useState<Record<string, ReplayDrawing[]>>({});
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(2); // bars per second
  const [jumpLocal, setJumpLocal] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const journalledRef = useRef<Set<string>>(new Set());
  const playAccRef = useRef(0);

  // Ticket state
  const [ticketSide, setTicketSide] = useState<ReplaySide>("long");
  const [orderKind, setOrderKind] = useState<"market" | "limit" | "stop">("market");
  const [entryStr, setEntryStr] = useState("");
  const [slStr, setSlStr] = useState("");
  const [tp1Str, setTp1Str] = useState("");
  const [tp2Str, setTp2Str] = useState("");
  const [tp3Str, setTp3Str] = useState("");
  const [tagStr, setTagStr] = useState("");
  const [journalScope, setJournalScope] = useState<"session" | "all">("session");
  const [bottomTab, setBottomTab] = useState<"positions" | "pending">("positions");
  const [showSidebar, setShowSidebar] = useState(false);
  const [bottomOpen, setBottomOpen] = useState(false);
  const [rootLight, setRootLight] = useState(false);
  const [viewportH, setViewportH] = useState(() => (typeof window !== "undefined" ? window.innerHeight : 800));
  useEffect(() => {
    const onResize = () => setViewportH(window.innerHeight);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const [showIndBar, setShowIndBar] = useState(true);
  const [showObjectTree, setShowObjectTree] = useState(false);
  const [showWatchlist, setShowWatchlist] = useState(false);
  const [loopOn, setLoopOn] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [mcHorizon, setMcHorizon] = useState<100 | 200 | 300>(100);

  const fees = useMemo(() => ({ feeBpsPerSide: account.feeBpsPerSide, slippageBps: account.slippageBps }), [account.feeBpsPerSide, account.slippageBps]);
  const journalTotalNet = useMemo(() => journal.reduce((a, t) => a + t.pnlNetUsd, 0), [journal]);
  const balanceNow = account.startingBalanceUsd + journalTotalNet;
  const prop = useMemo(() => evaluatePropRules(account, journal, Date.now()), [account, journal]);

  useEffect(() => { saveJson(ACCOUNT_KEY, account); }, [account]);
  useEffect(() => { saveJson(JOURNAL_KEY, journal); }, [journal]);

  // Persist the live session (candles are refetched on resume).
  useEffect(() => {
    if (!started || !engine) return;
    const saved: SavedSession = {
      sessionId: engine.sessionId, charts: chartCfgs, primaryId, startTs: startCursorTs,
      loadBars: numOr(loadBars, 2000), engine, drawings: drawingsByChart,
      journalledIds: [...journalledRef.current],
    };
    saveJson(SESSION_KEY, saved);
    // journal dep: the append effect below updates journalledRef after a
    // close; re-saving then keeps a resumed session from double-journalling.
  }, [started, engine, chartCfgs, primaryId, startCursorTs, loadBars, drawingsByChart, journal]);

  // Append newly closed portions to the account-wide journal exactly once.
  useEffect(() => {
    if (!engine) return;
    const fresh = engine.closed.filter((t) => !journalledRef.current.has(t.id));
    if (!fresh.length) return;
    for (const t of fresh) journalledRef.current.add(t.id);
    setJournal((prev) => [...prev, ...fresh]);
  }, [engine]);

  const primaryCfg = chartCfgs.find((c) => c.id === primaryId) ?? chartCfgs[0];
  const primaryTfMs = REPLAY_TF_MS[primaryCfg?.timeframe ?? "15m"] ?? 900_000;

  const seriesForAdvance = useCallback((): Array<{ symbol: string; timeframeMs: number; bars: Kline[] }> => {
    // One series per symbol: the smallest timeframe chart for that symbol.
    const bySymbol = new Map<string, { tfMs: number; bars: Kline[] }>();
    for (const cfg of chartCfgs) {
      const tfMs = REPLAY_TF_MS[cfg.timeframe] ?? 900_000;
      const cur = bySymbol.get(cfg.symbol);
      if (!cur || tfMs < cur.tfMs) bySymbol.set(cfg.symbol, { tfMs, bars: dataByChart[cfg.id] ?? [] });
    }
    return [...bySymbol.entries()].map(([symbol, v]) => ({ symbol, timeframeMs: v.tfMs, bars: v.bars }));
  }, [chartCfgs, dataByChart]);

  const advanceByBars = useCallback((n: number) => {
    if (!engine) return;
    const primaryBars = dataByChart[primaryId] ?? [];
    const maxEnd = primaryBars.length ? primaryBars[primaryBars.length - 1].ts_ms + primaryTfMs : engine.cursorTs;
    const target = Math.min(engine.cursorTs + n * primaryTfMs, maxEnd);
    if (target <= engine.cursorTs) {
      if (loopOn) { setEngine(createEngineState(engine.sessionId, startCursorTs)); return; }
      setPlaying(false);
      return;
    }
    setEngine(advanceClock(engine, seriesForAdvance(), target, fees));
  }, [engine, dataByChart, primaryId, primaryTfMs, seriesForAdvance, fees, loopOn, startCursorTs]);

  // Playback loop: 100ms ticks, fractional bar accumulator for slow speeds.
  useEffect(() => {
    if (!playing || !started) return;
    const id = window.setInterval(() => {
      playAccRef.current += speed / 10;
      const steps = Math.floor(playAccRef.current);
      if (steps > 0) { playAccRef.current -= steps; advanceByBars(steps); }
    }, 100);
    return () => window.clearInterval(id);
  }, [playing, started, speed, advanceByBars]);

  const visibleCandles = useCallback((cfg: ChartCfg): Kline[] => {
    if (!engine) return [];
    const bars = dataByChart[cfg.id] ?? [];
    const tfMs = REPLAY_TF_MS[cfg.timeframe] ?? 900_000;
    return cfg.id === primaryId
      ? bars.filter((b) => b.ts_ms < engine.cursorTs)
      : bars.filter((b) => b.ts_ms + tfMs <= engine.cursorTs);
  }, [dataByChart, engine, primaryId]);

  const lastClosedPrice = useCallback((symbol: string): number | null => {
    const series = seriesForAdvance().find((s) => s.symbol === symbol);
    if (!series || !engine) return null;
    let price: number | null = null;
    for (const b of series.bars) {
      if (b.ts_ms + series.timeframeMs <= engine.cursorTs) price = b.close;
      else break;
    }
    return price;
  }, [seriesForAdvance, engine]);

  const loadData = useCallback(async (cfgs: ChartCfg[], startTs: number, barsWanted: number, primary: ChartCfg) => {
    const pTf = REPLAY_TF_MS[primary.timeframe] ?? 900_000;
    const aligned = Math.floor(startTs / pTf) * pTf;
    const cursor = aligned + pTf;
    const endTs = aligned + barsWanted * pTf;
    const entries = await Promise.all(cfgs.map(async (cfg) => {
      const tfMs = REPLAY_TF_MS[cfg.timeframe] ?? 900_000;
      const from = aligned - WARMUP_BARS * tfMs;
      try {
        const d = await api.replayKlines(cfg.symbol, cfg.timeframe, from, endTs, 12000);
        return { id: cfg.id, bars: d.klines, error: null as string | null, truncated: d.truncated, source: d.source };
      } catch (e) {
        return { id: cfg.id, bars: [] as Kline[], error: e instanceof Error ? e.message : String(e), truncated: false, source: "" };
      }
    }));
    const data: Record<string, Kline[]> = {};
    const errors: string[] = [];
    for (const e of entries) {
      data[e.id] = e.bars;
      if (e.error) errors.push(`${e.id}: ${e.error}`);
      if (e.truncated) errors.push(`${e.id}: range truncated at max bars — later dates unavailable in this load`);
    }
    return { data, aligned, cursor, errors };
  }, []);

  const pickPrimary = (cfgs: ChartCfg[]): ChartCfg =>
    [...cfgs].sort((a, b) => (REPLAY_TF_MS[a.timeframe] ?? 9e15) - (REPLAY_TF_MS[b.timeframe] ?? 9e15))[0];

  const startSession = async (cfgs: ChartCfg[], startTs: number, barsWanted: number, resume?: SavedSession) => {
    setLoading(true);
    setLoadError(null);
    setNotice(null);
    const primary = resume ? (cfgs.find((c) => c.id === resume.primaryId) ?? pickPrimary(cfgs)) : pickPrimary(cfgs);
    const { data, aligned, cursor, errors } = await loadData(cfgs, startTs, barsWanted, primary);
    setLoading(false);
    if (!data[primary.id]?.length) {
      setLoadError(errors.join(" · ") || "No candle data returned for the primary chart in that window.");
      return;
    }
    if (errors.length) setLoadError(errors.join(" · "));
    setDataByChart(data);
    setChartCfgs(cfgs);
    setPrimaryId(primary.id);
    setStartCursorTs(cursor);
    journalledRef.current = new Set(resume?.journalledIds ?? []);
    setEngine(resume ? resume.engine : createEngineState(`s-${Date.now()}`, cursor));
    setDrawingsByChart(resume?.drawings ?? {});
    setStarted(true);
    setPlaying(false);
    playAccRef.current = 0;
    if (!resume) setJumpLocal(toLocalInput(cursor));
  };

  const beginSetup = () => {
    const startTs = new Date(startLocal).getTime();
    if (!Number.isFinite(startTs)) { setLoadError("Pick a valid start date/time."); return; }
    void startSession(chartCfgs, startTs, Math.min(12000, Math.max(50, numOr(loadBars, 2000))));
  };

  const resumeSaved = () => {
    if (!savedSession) return;
    const bars = savedSession.loadBars || 2000;
    setLoadBars(String(bars));
    void startSession(savedSession.charts, savedSession.startTs, bars, savedSession);
  };

  const restartSession = () => {
    if (!engine) return;
    if ((engine.closed.length || engine.positions.length) && !window.confirm("Restart this replay from the start? Closed trades already in your journal are kept; this session's open/pending state is discarded.")) return;
    journalledRef.current = new Set();
    setEngine(createEngineState(`s-${Date.now()}`, startCursorTs));
    setPlaying(false);
    playAccRef.current = 0;
    setNotice("Session restarted from the original start bar.");
  };

  const jumpForward = () => {
    if (!engine) return;
    const target = new Date(jumpLocal).getTime();
    if (!Number.isFinite(target)) return;
    const alignedTarget = Math.floor(target / primaryTfMs) * primaryTfMs + primaryTfMs;
    if (alignedTarget <= engine.cursorTs) {
      setNotice("Jump only moves forward — restart the session to review from an earlier point.");
      return;
    }
    const primaryBars = dataByChart[primaryId] ?? [];
    const maxEnd = primaryBars.length ? primaryBars[primaryBars.length - 1].ts_ms + primaryTfMs : engine.cursorTs;
    const capped = Math.min(alignedTarget, maxEnd);
    setEngine(advanceClock(engine, seriesForAdvance(), capped, fees));
    setNotice(capped < alignedTarget ? "Jump capped at the end of the loaded data." : null);
  };

  const setLayout = (n: 1 | 2 | 4) => {
    setLayoutCount(n);
    setChartCfgs((prev) => {
      const next = prev.slice(0, n);
      const defaults = ["ETHUSDT", "SOLUSDT", "BNBUSDT"];
      while (next.length < n) {
        const i = next.length;
        next.push({ id: `c${i + 1}`, symbol: defaults[i - 1] ?? "ETHUSDT", timeframe: prev[i]?.timeframe ?? "15m" });
      }
      return next;
    });
  };

  const setChartCfg = (id: string, patch: Partial<ChartCfg>) =>
    setChartCfgs((prev) => prev.map((c) => (c.id === id ? { ...c, ...patch } : c)));

  /* ---------------- ticket / trading actions ---------------- */

  const applyTicketDefaults = (side: ReplaySide) => {
    setTicketSide(side);
    const px = primaryCfg ? lastClosedPrice(primaryCfg.symbol) : null;
    if (px == null) return;
    const d = side === "long" ? 1 : -1;
    const fmt = (v: number) => String(Number(v.toFixed(8)));
    setEntryStr(fmt(px));
    setSlStr(fmt(px - d * px * 0.005));
    setTp1Str(fmt(px + d * px * 0.01));
    setTp2Str(fmt(px + d * px * 0.02));
    setTp3Str(fmt(px + d * px * 0.03));
  };

  const placeOrderInternal = (p: {
    side: ReplaySide; kind: "market" | "limit" | "stop"; trigger: number;
    sl: number | null; tps: Array<{ price: number; pct: number; hit: boolean }>;
  }) => {
    if (!engine || !primaryCfg) return;
    const { side, kind, trigger, sl, tps } = p;
    if (!Number.isFinite(trigger) || trigger <= 0) { setNotice("Enter a valid entry/trigger price."); return; }
    if (sl != null && (!Number.isFinite(sl) || sl <= 0)) { setNotice("Stop price must be > 0 (or empty for none)."); return; }
    if (tps.some((t) => !Number.isFinite(t.price) || t.price <= 0)) { setNotice("TP prices must be > 0 (or empty)."); return; }
    const feeDistPx = trigger * ((2 * account.feeBpsPerSide) / 10_000);
    let qty: number;
    let riskAmountUsd: number | null = null;
    if (account.sizingMode === "risk") {
      if (sl == null) { setNotice("Risk sizing needs a stop price."); return; }
      const riskDistPx = Math.abs(trigger - sl);
      if (!(riskDistPx > 0)) { setNotice("Stop must differ from entry for risk sizing."); return; }
      const riskUsd = (balanceNow * account.riskPct) / 100;
      qty = riskUsd / (riskDistPx + feeDistPx);
      riskAmountUsd = qty * (riskDistPx + feeDistPx);
    } else {
      qty = account.fixedQty;
      riskAmountUsd = sl != null ? qty * (Math.abs(trigger - sl) + feeDistPx) : null;
    }
    if (!(qty > 0) || !Number.isFinite(qty)) { setNotice("Quantity must be > 0 — check balance/risk settings."); return; }
    const entryFeeBps = kind === "limit" ? account.feeBpsPerSide * 0.4 : account.feeBpsPerSide;
    const spec = {
      symbol: primaryCfg.symbol, side, qty, rawFillPrice: trigger,
      slPrice: sl, tps, tag: tagStr.trim() || `${primaryCfg.timeframe} ${kind}`,
      nowTs: engine.cursorTs, entryFeeBpsPerSide: entryFeeBps, riskAmountUsd,
    };
    if (kind === "market") {
      setEngine(placeMarket(engine, spec, fees));
      setNotice(`Market ${side} filled @ ~${fmtPrice(trigger)} · qty ${fmtNum(qty, 4)}`);
    } else {
      setEngine(placePending(engine, { ...spec, kind, triggerPrice: trigger }));
      setNotice(`${kind.toUpperCase()} ${side} resting @ ${fmtPrice(trigger)} · qty ${fmtNum(qty, 4)}`);
    }
  };

  const placeOrder = () => {
    if (!engine || !primaryCfg) return;
    const current = lastClosedPrice(primaryCfg.symbol);
    if (current == null) { setNotice("No revealed bar to trade against yet — step forward first."); return; }
    const trigger = orderKind === "market" ? current : numOr(entryStr, NaN);
    const sl = slStr.trim() === "" ? null : numOr(slStr, NaN);
    const tps = [
      { v: tp1Str, pct: 50 }, { v: tp2Str, pct: 30 }, { v: tp3Str, pct: 20 },
    ]
      .filter((t) => t.v.trim() !== "")
      .map((t) => ({ price: numOr(t.v, NaN), pct: t.pct, hit: false }));
    placeOrderInternal({ side: ticketSide, kind: orderKind, trigger, sl, tps });
  };

  /** Bottom-bar Buy/Sell: immediate market order using the ticket bracket,
   *  falling back to −0.5%/+1%/+2%/+3% defaults when fields are blank. */
  const quickMarket = (side: ReplaySide) => {
    if (!engine || !primaryCfg) return;
    const px = lastClosedPrice(primaryCfg.symbol);
    if (px == null) { setNotice("No revealed bar to trade against yet — step forward first."); return; }
    const d = side === "long" ? 1 : -1;
    const slParsed = slStr.trim() === "" ? NaN : numOr(slStr, NaN);
    const sl = Number.isFinite(slParsed) && slParsed > 0 ? slParsed : px - d * px * 0.005;
    const ticketTps = [
      { v: tp1Str, pct: 50 }, { v: tp2Str, pct: 30 }, { v: tp3Str, pct: 20 },
    ].filter((t) => t.v.trim() !== "").map((t) => ({ price: numOr(t.v, NaN), pct: t.pct, hit: false }));
    const tps = ticketTps.length && ticketTps.every((t) => Number.isFinite(t.price) && t.price > 0)
      ? ticketTps
      : [
          { price: px + d * px * 0.01, pct: 50, hit: false },
          { price: px + d * px * 0.02, pct: 30, hit: false },
          { price: px + d * px * 0.03, pct: 20, hit: false },
        ];
    setTicketSide(side);
    placeOrderInternal({ side, kind: "market", trigger: px, sl, tps });
  };

  const closePos = (positionId: string, fraction: number, reason: "manual" | "reverse" = "manual") => {
    if (!engine) return;
    const pos = engine.positions.find((p) => p.id === positionId);
    if (!pos) return;
    const px = lastClosedPrice(pos.symbol);
    if (px == null) return;
    setEngine(closePositionFraction(engine, positionId, fraction, px, reason, fees));
  };

  const reversePos = (positionId: string) => {
    if (!engine) return;
    const pos = engine.positions.find((p) => p.id === positionId);
    if (!pos) return;
    const px = lastClosedPrice(pos.symbol);
    if (px == null) return;
    let next = closePositionFraction(engine, positionId, 1, px, "reverse", fees);
    next = placeMarket(next, {
      symbol: pos.symbol, side: pos.side === "long" ? "short" : "long", qty: pos.qtyOriginal,
      rawFillPrice: px, slPrice: pos.slPrice, tps: pos.tps.map((t) => ({ ...t, hit: false })),
      tag: pos.tag, nowTs: next.cursorTs, entryFeeBpsPerSide: account.feeBpsPerSide,
      riskAmountUsd: pos.riskAmountUsd,
    }, fees);
    setEngine(next);
  };

  const onLineDrag = useCallback((lineId: string, price: number) => {
    setEngine((prev) => {
      if (!prev) return prev;
      if (lineId.startsWith("ord:")) return modifyOrderTrigger(prev, lineId.slice(4), price);
      const [posId, kind] = [lineId.split(":")[0], lineId.split(":")[1]];
      const pos = prev.positions.find((p) => p.id === posId);
      if (!pos) return prev;
      if (kind === "sl") return modifyPositionBracket(prev, posId, { slPrice: price });
      if (kind?.startsWith("tp")) {
        const i = Number(kind.slice(2));
        const tps = pos.tps.map((t, j) => (j === i ? { ...t, price } : t));
        return modifyPositionBracket(prev, posId, { tps });
      }
      return prev;
    });
  }, []);

  /** TradingView-style TF switch on a chart: reloads that chart's candles at
   *  the new interval covering the same session window. The replay cursor,
   *  open positions and journal are untouched (fills use the smallest-TF
   *  series per symbol, which `seriesForAdvance` picks dynamically). */
  const onChartTimeframeChange = useCallback(async (chartId: string, tf: string) => {
    const cfg = chartCfgs.find((c) => c.id === chartId);
    if (!cfg || cfg.timeframe === tf) return;
    const newCfg: ChartCfg = { ...cfg, timeframe: tf };
    setNotice(`Loading ${cfg.symbol} ${tf}…`);
    const { data, aligned } = await loadData([newCfg], startCursorTs, numOr(loadBars, 2000), newCfg);
    if (!data[chartId]?.length) {
      setNotice(`No ${cfg.symbol} ${tf} candles returned for this window.`);
      return;
    }
    setDataByChart((prev) => ({ ...prev, [chartId]: data[chartId] }));
    setChartCfg(chartId, { timeframe: tf });
    setNotice(`${cfg.symbol} switched to ${tf} (session keeps its replay cursor).`);
    void aligned;
  }, [chartCfgs, loadData, startCursorTs, loadBars]);

  /* ---------------- derived series / lines / markers ---------------- */

  const linesForChart = useCallback((cfg: ChartCfg): ReplayPriceLine[] => {
    if (!engine) return [];
    const lines: ReplayPriceLine[] = [];
    for (const o of engine.orders) {
      if (o.status !== "pending" || o.symbol !== cfg.symbol) continue;
      lines.push({
        id: `ord:${o.id}`, price: o.triggerPrice,
        title: o.kind === "limit" ? "LIMIT" : "STOP",
        color: o.side === "long" ? "#089981" : "#f23645", dashed: true, draggable: true,
      });
    }
    for (const p of engine.positions) {
      if (p.symbol !== cfg.symbol) continue;
      lines.push({ id: `${p.id}:entry`, price: p.entryPrice, title: `${p.side.toUpperCase()} ENTRY`, color: "#e6edf3" });
      if (p.slPrice != null) lines.push({ id: `${p.id}:sl`, price: p.slPrice, title: "SL", color: "#f23645", draggable: true });
      p.tps.forEach((tp, i) => {
        if (!tp.hit) lines.push({ id: `${p.id}:tp${i}`, price: tp.price, title: `TP${i + 1}`, color: "#089981", dashed: true, draggable: true });
      });
    }
    return lines;
  }, [engine]);

  const markersForChart = useCallback((cfg: ChartCfg): ReplayMarker[] => {
    if (!engine) return [];
    const tfMs = REPLAY_TF_MS[cfg.timeframe] ?? 900_000;
    const bucket = (ts: number) => Math.floor(ts / tfMs) * tfMs / 1000;
    const out: ReplayMarker[] = [];
    for (const t of engine.closed) {
      if (t.symbol !== cfg.symbol) continue;
      out.push({ timeSec: bucket(t.entryTs), position: t.side === "long" ? "belowBar" : "aboveBar", color: t.side === "long" ? "#089981" : "#f23645", text: t.side === "long" ? "L" : "S" });
      out.push({ timeSec: bucket(t.exitTs), position: t.side === "long" ? "aboveBar" : "belowBar", color: t.pnlNetUsd >= 0 ? "#089981" : "#f23645", text: `${t.rNet >= 0 ? "+" : ""}${t.rNet.toFixed(1)}R` });
    }
    return out;
  }, [engine]);

  const sessionStats = useMemo(
    () => (engine ? summarizeTrades(engine.closed, account.startingBalanceUsd) : null),
    [engine, account.startingBalanceUsd],
  );
  const insights = useMemo(() => mentorInsights(journal), [journal]);
  const mc = useMemo(() => monteCarlo(journal, {
    startingBalanceUsd: account.startingBalanceUsd, simulations: 1000,
    horizonTrades: mcHorizon, seed: 42,
    breachDrawdownUsd: account.maxDrawdownPct > 0 ? (account.startingBalanceUsd * account.maxDrawdownPct) / 100 : null,
  }), [journal, mcHorizon, account.startingBalanceUsd, account.maxDrawdownPct]);

  const equitySeries = useMemo(() => {
    if (!engine?.closed.length) return null;
    let bal = account.startingBalanceUsd;
    const pts = [{ ts: engine.closed[0].exitTs, v: bal }];
    for (const t of engine.closed) { bal += t.pnlNetUsd; pts.push({ ts: t.exitTs, v: bal }); }
    return pts;
  }, [engine, account.startingBalanceUsd]);

  const primaryProgress = useMemo(() => {
    if (!engine) return null;
    const bars = dataByChart[primaryId] ?? [];
    const total = bars.filter((b) => b.ts_ms >= startCursorTs - primaryTfMs).length;
    const done = bars.filter((b) => b.ts_ms + primaryTfMs <= engine.cursorTs && b.ts_ms >= startCursorTs - primaryTfMs).length;
    return { done, total };
  }, [engine, dataByChart, primaryId, startCursorTs, primaryTfMs]);

  /* ---------------- panels ---------------- */

  const numField = (label: string, value: number, set: (n: number) => void, step = 1, title?: string) => (
    <label title={title}>
      <span>{label}</span>
      <input type="number" className="input mono replay-numinput" value={value} step={step} inputMode="decimal"
        onChange={(e) => { const n = Number(e.target.value); if (Number.isFinite(n)) set(n); }} />
    </label>
  );

  const accountPanel = (
    <Panel title="Account & prop simulator">
      <div className="replay-accountgrid">
        {numField("Start balance $", account.startingBalanceUsd, (n) => setAccount((a) => ({ ...a, startingBalanceUsd: Math.max(0, n) })), 500)}
        <label title="Risk % sizes qty from the entry→stop distance; Fixed uses the qty below">
          <span>Sizing</span>
          <select className="input mono term-botselect" value={account.sizingMode}
            onChange={(e) => setAccount((a) => ({ ...a, sizingMode: e.target.value === "fixed" ? "fixed" : "risk" }))}>
            <option value="risk">Risk %</option>
            <option value="fixed">Fixed qty</option>
          </select>
        </label>
        {account.sizingMode === "risk"
          ? numField("Risk % / trade", account.riskPct, (n) => setAccount((a) => ({ ...a, riskPct: Math.max(0, n) })), 0.25)
          : numField("Fixed qty (base units)", account.fixedQty, (n) => setAccount((a) => ({ ...a, fixedQty: Math.max(0, n) })), 0.01)}
        {numField("Fee bps / side", account.feeBpsPerSide, (n) => setAccount((a) => ({ ...a, feeBpsPerSide: Math.max(0, n) })), 1)}
        {numField("Slippage bps", account.slippageBps, (n) => setAccount((a) => ({ ...a, slippageBps: Math.max(0, n) })), 1)}
      </div>
      <label className="chart-check" style={{ marginTop: 8 }}>
        <input type="checkbox" checked={account.propEnabled} onChange={(e) => setAccount((a) => ({ ...a, propEnabled: e.target.checked }))} />
        Prop-firm simulator rules
      </label>
      {account.propEnabled && (
        <div className="replay-accountgrid" style={{ marginTop: 8 }}>
          {numField("Profit target %", account.profitTargetPct, (n) => setAccount((a) => ({ ...a, profitTargetPct: Math.max(0, n) })), 1)}
          {numField("Max daily loss %", account.maxDailyLossPct, (n) => setAccount((a) => ({ ...a, maxDailyLossPct: Math.max(0, n) })), 0.5)}
          {numField("Max drawdown % (trailing)", account.maxDrawdownPct, (n) => setAccount((a) => ({ ...a, maxDrawdownPct: Math.max(0, n) })), 0.5)}
        </div>
      )}
      <div className="replay-propstatus mono" style={{ marginTop: 10 }}>
        <div>Balance ${balanceNow.toFixed(2)} · today ${prop.todayNetUsd.toFixed(2)} · all-time ${journalTotalNet.toFixed(2)}</div>
        {account.propEnabled && (
          <>
            <div style={{ color: prop.status === "failed" ? "var(--down)" : prop.status === "passed" ? "var(--up)" : undefined, fontWeight: 700 }}>
              PROP {prop.status.toUpperCase()}{prop.failedReasons.length ? ` — ${prop.failedReasons.join("; ")}` : ""}
            </div>
            <div>Target {prop.targetProgressPct.toFixed(0)}% (${prop.targetUsd.toFixed(0)}) · drawdown now ${prop.drawdownNowUsd.toFixed(2)} / limit ${prop.drawdownLimitUsd.toFixed(2)}</div>
          </>
        )}
      </div>
    </Panel>
  );

  if (!started) {
    return (
      <div className="replay-setup replay-root">
        {loadError && <ErrorBanner message={loadError} onRetry={() => setLoadError(null)} />}
        {savedSession && (
          <Panel title="Saved session">
            <div className="replay-setuprow">
              <span className="caption">
                Previous session ({savedSession.charts.map((c) => `${c.symbol} ${c.timeframe}`).join(" · ")}) at bar {fmtClock(savedSession.engine.cursorTs)}
                {savedSession.engine.closed.length ? ` · ${savedSession.engine.closed.length} closed trades` : ""}
              </span>
              <button type="button" className="btn btn-primary" onClick={resumeSaved} disabled={loading}>Resume</button>
              <button type="button" className="btn" onClick={() => { saveJson(SESSION_KEY, null); window.location.reload(); }}>Discard</button>
            </div>
          </Panel>
        )}
        <div className="replay-layout">
          <Panel title="Replay setup">
            <div className="replay-setupgrid">
              <label>
                <span>Layout</span>
                <span className="seg" role="group" aria-label="Chart layout">
                  {([1, 2, 4] as const).map((n) => (
                    <button key={n} type="button" className={layoutCount === n ? "active" : ""} onClick={() => setLayout(n)}>{n} chart{n > 1 ? "s" : ""}</button>
                  ))}
                </span>
              </label>
              {chartCfgs.map((cfg) => (
                <div key={cfg.id} className="replay-setuprow">
                  <label>
                    <span>Symbol</span>
                    <select className="input mono term-botselect" value={cfg.symbol} onChange={(e) => setChartCfg(cfg.id, { symbol: e.target.value })}>
                      {universe.map((s) => <option key={s} value={s}>{s}</option>)}
                      {!universe.includes(cfg.symbol) && <option value={cfg.symbol}>{cfg.symbol}</option>}
                    </select>
                  </label>
                  <label>
                    <span>Timeframe</span>
                    <select className="input mono term-botselect" value={cfg.timeframe} onChange={(e) => setChartCfg(cfg.id, { timeframe: e.target.value })}>
                      {REPLAY_TIMEFRAMES.map((tf) => <option key={tf} value={tf}>{tf}</option>)}
                    </select>
                  </label>
                </div>
              ))}
              <label>
                <span>Start date / time</span>
                <input type="datetime-local" className="input mono" value={startLocal} onChange={(e) => setStartLocal(e.target.value)} />
              </label>
              <label title="Bars loaded after the start point on the primary (smallest) timeframe">
                <span>Bars after start</span>
                <input type="number" className="input mono replay-numinput" value={loadBars} min={50} max={12000}
                  onChange={(e) => setLoadBars(e.target.value)} />
              </label>
            </div>
            <div className="replay-setuprow" style={{ marginTop: 12 }}>
              <button type="button" className="btn btn-primary" onClick={beginSetup} disabled={loading}>
                {loading ? "Loading candles…" : "Start replay"}
              </button>
              <button type="button" className="btn" disabled={loading}
                onClick={() => {
                  const randStart = Date.now() - (3 + Math.random() * 60) * 86_400_000;
                  const s = toLocalInput(randStart);
                  setStartLocal(s);
                  void startSession(chartCfgs, randStart, Math.min(12000, Math.max(50, numOr(loadBars, 2000))));
                }}>
                Random session
              </button>
              <span className="caption">{WARMUP_BARS} warmup bars before start (indicators) · shared clock advances on the smallest timeframe</span>
            </div>
            <p className="caption" style={{ marginTop: 8 }}>
              Historical Binance USD⨀ candles for any date via /api/replay/klines. Bar-by-bar replay only (1m minimum timeframe);
              fills follow conservative intrabar rules documented in the engine.
            </p>
          </Panel>
          {accountPanel}
        </div>
      </div>
    );
  }

  const positionRows = engine?.positions ?? [];
  const pendingRows = (engine?.orders ?? []).filter((o) => o.status === "pending");
  const journalRows = journalScope === "session" && engine
    ? journal.filter((t) => t.sessionId === engine.sessionId)
    : journal;
  const currentPrimaryPx = primaryCfg ? lastClosedPrice(primaryCfg.symbol) : null;
  const chartHeight = chartCfgs.length <= 2
    ? Math.min(900, Math.max(320, viewportH - 330))
    : Math.min(520, Math.max(220, Math.floor((viewportH - 360) / 2)));
  const scrubMaxEnd = (() => {
    const bars = dataByChart[primaryId] ?? [];
    return bars.length ? bars[bars.length - 1].ts_ms + primaryTfMs : (engine?.cursorTs ?? 0);
  })();
  const scrubPct = primaryProgress && primaryProgress.total > 0 ? primaryProgress.done / primaryProgress.total : 0;

  return (
    <div className={`replay-root started${rootLight ? " light" : ""}`} ref={rootRef}>
      {loadError && <ErrorBanner message={loadError} onRetry={() => setLoadError(null)} />}
      {notice && (
        <div className="replay-notice mono" onClick={() => setNotice(null)} title="Click to dismiss">{notice}</div>
      )}

      <div className="replay-topbar">
        <button type="button" className="replay-topicon" title="Back to setup" onClick={() => { setPlaying(false); setStarted(false); }}>←</button>
        <button type="button" className="replay-topicon" title={playing ? "Pause replay" : "Play replay"} onClick={() => setPlaying((v) => !v)}>{playing ? "❚❚" : "▶"}</button>
        <span className="mono replay-topsymbol">{(primaryCfg?.symbol ?? "").replace(/USDT$/, "USD")}</span>
        <button type="button" className="replay-topicon" title="Charts are configured in setup" disabled>+</button>
        <button type="button" className="replay-tfpill mono"
          title="Cycle primary chart timeframe"
          onClick={() => {
            if (!primaryCfg) return;
            const idx = REPLAY_TIMEFRAMES.indexOf(primaryCfg.timeframe);
            const next = REPLAY_TIMEFRAMES[(idx + 1) % REPLAY_TIMEFRAMES.length];
            void onChartTimeframeChange(primaryCfg.id, next);
          }}>
          {primaryCfg?.timeframe ?? ""}
        </button>
        <span className="replay-topicon static" title="Candles">▮▮</span>
        <button type="button" className={`replay-topbtn${showIndBar ? " on" : ""}`} title="Toggle indicator bar on charts" onClick={() => setShowIndBar((v) => !v)}>Indicators</button>
        <button type="button" className="replay-topbtn"
          onClick={() => { setBottomTab("pending"); setBottomOpen(true); document.getElementById("replay-positions")?.scrollIntoView({ behavior: "smooth", block: "center" }); }}>
          Order flow <span className="replay-newbadge">NEW</span>
        </button>
        <button type="button" className="replay-topbtn"
          onClick={() => document.getElementById("replay-analytics")?.scrollIntoView({ behavior: "smooth", block: "start" })}>
          Analytics
        </button>
        <span style={{ flex: 1 }} />
        <label className="replay-jumplabel">
          <span>Jump to</span>
          <input type="datetime-local" className="input mono replay-jumpinput" value={jumpLocal} onChange={(e) => setJumpLocal(e.target.value)} />
        </label>
        <button type="button" className="btn btn-sm" onClick={jumpForward} disabled={playing}>Jump fwd</button>
        <button type="button" className="btn btn-sm" onClick={restartSession}>Restart</button>
        <button type="button" className="replay-topicon" title="Exit to setup" onClick={() => { setPlaying(false); setStarted(false); }}>×</button>
        <button type="button" className="replay-topicon" title="Undo drawing (use the chart rail buttons)" disabled>↩</button>
        <button type="button" className="replay-topicon" title="Redo drawing (use the chart rail buttons)" disabled>↪</button>
        <button type="button" className="replay-topicon replay-wavebtn" title={playing ? "Pause replay" : "Play replay"} onClick={() => setPlaying((v) => !v)}>≋</button>
        <button type="button" className="replay-topicon" title="Toggle trading panel" onClick={() => setShowSidebar((v) => !v)}>▢</button>
        <button type="button" className={`replay-topicon${rootLight ? " on" : ""}`} title={rootLight ? "Dark frame" : "Light frame"} onClick={() => setRootLight((v) => !v)}>☾</button>
        <button type="button" className="replay-topicon" title="Screenshot primary chart (PNG)" onClick={() => window.dispatchEvent(new Event("replay-screenshot"))}>◎</button>
        <button type="button" className="replay-topicon" title="Fullscreen workspace"
          onClick={() => { if (document.fullscreenElement) void document.exitFullscreen(); else void rootRef.current?.requestFullscreen?.(); }}>⛶</button>
      </div>
      {showObjectTree && (
        <div className="replay-popstrip">
          <span className="replay-popstrip-title mono">OBJECT TREE</span>
          {chartCfgs.flatMap((cfg) => (drawingsByChart[cfg.id] ?? []).map((d) => (
            <span key={d.id} className="replay-popitem mono">
              {cfg.symbol} · {d.kind}
              <button type="button" className="btn btn-sm" title="Delete drawing"
                onClick={() => setDrawingsByChart((prev) => ({ ...prev, [cfg.id]: (prev[cfg.id] ?? []).filter((x) => x.id !== d.id) }))}>✕</button>
            </span>
          )))}
          {chartCfgs.every((c) => !(drawingsByChart[c.id]?.length)) && <span className="caption">No drawings yet — use the chart rail tools.</span>}
        </div>
      )}
      {showWatchlist && (
        <div className="replay-popstrip">
          <span className="replay-popstrip-title mono">WATCHLIST · SESSION CHARTS</span>
          {chartCfgs.map((cfg) => (
            <button key={cfg.id} type="button" className="btn btn-sm" onClick={() => { setPrimaryId(cfg.id); setShowWatchlist(false); }}>
              {cfg.symbol} · {cfg.timeframe}{cfg.id === primaryId ? " · primary" : ""}
            </button>
          ))}
        </div>
      )}

      <div className={`replay-layout${showSidebar ? "" : " replay-noside"}`}>
        <div className="replay-maincol" id="replay-positions">
        <div className={`replay-charts layout-${chartCfgs.length}`}>
          {chartCfgs.map((cfg) => (
            <ReplayChart
              key={cfg.id}
              title={`BINANCE:${cfg.symbol.replace(/USDT$/, "USD")}`}
              subtitle={`${cfg.symbol.replace(/USDT$/, "USD")} · ${cfg.timeframe.replace("h", "H").replace("d", "D")} · Binance USDM on Trader Tracker`}
              candles={visibleCandles(cfg)}
              height={chartHeight}
              priceLines={linesForChart(cfg)}
              markers={markersForChart(cfg)}
              drawings={drawingsByChart[cfg.id] ?? []}
              onDrawingsChange={(d) => setDrawingsByChart((prev) => ({ ...prev, [cfg.id]: d }))}
              onLineDrag={onLineDrag}
              onFocus={() => setPrimaryId(cfg.id)}
              isPrimary={cfg.id === primaryId}
              timeframe={cfg.timeframe}
              onTimeframeChange={(tf) => { void onChartTimeframeChange(cfg.id, tf); }}
              showIndBar={showIndBar}
            />
          ))}
        </div>

        {bottomOpen && (
        <Panel
          title="Positions / orders"
          right={(
            <span className="seg" role="group" aria-label="Bottom panel">
              <button type="button" className={bottomTab === "positions" ? "active" : ""} onClick={() => setBottomTab("positions")}>Positions ({positionRows.length})</button>
              <button type="button" className={bottomTab === "pending" ? "active" : ""} onClick={() => setBottomTab("pending")}>Pending ({pendingRows.length})</button>
            </span>
          )}
        >
          {bottomTab === "positions" ? (
            positionRows.length ? positionRows.map((p) => {
              const px = lastClosedPrice(p.symbol);
              const pnl = px != null ? (p.side === "long" ? 1 : -1) * (px - p.entryPrice) * p.qtyRemaining : null;
              return (
                <div key={p.id} className="replay-poscard">
                  <div className="mono">
                    <span className={p.side === "long" ? "chip chip-long" : "chip chip-short"}>{p.side}</span>{" "}
                    {p.symbol} · {fmtNum(p.qtyRemaining, 4)}/{fmtNum(p.qtyOriginal, 4)} @ {fmtPrice(p.entryPrice)}
                    {pnl != null && <span style={{ color: pnl >= 0 ? "var(--rp-up)" : "var(--rp-down)" }}> · {pnl >= 0 ? "+" : ""}${pnl.toFixed(2)}{p.riskAmountUsd ? ` (${(pnl / p.riskAmountUsd).toFixed(2)}R)` : ""}</span>}
                  </div>
                  <div className="caption mono">
                    SL {p.slPrice != null ? fmtPrice(p.slPrice) : "—"} · TP {p.tps.filter((t) => !t.hit).map((t) => fmtPrice(t.price)).join(" / ") || "—"} · {p.tag}
                  </div>
                  <div className="replay-posbtns">
                    {[0.25, 0.5, 1].map((f) => (
                      <button key={f} type="button" className="btn btn-sm" onClick={() => closePos(p.id, f)}>{f === 1 ? "Close" : `Close ${f * 100}%`}</button>
                    ))}
                    <button type="button" className="btn btn-sm" onClick={() => reversePos(p.id)}>Reverse</button>
                  </div>
                </div>
              );
            }) : <div className="caption">No open positions — place an order in the ticket. Drag SL/TP lines on the chart to adjust.</div>
          ) : (
            pendingRows.length ? pendingRows.map((o) => (
              <div key={o.id} className="replay-poscard mono">
                <span className={o.side === "long" ? "chip chip-long" : "chip chip-short"}>{o.kind} {o.side}</span>{" "}
                {o.symbol} @ {fmtPrice(o.triggerPrice)} · qty {fmtNum(o.qty, 4)}
                <button type="button" className="btn btn-sm" style={{ float: "right" }}
                  onClick={() => engine && setEngine(cancelOrder(engine, o.id))}>Cancel</button>
              </div>
            )) : <div className="caption">No resting orders.</div>
          )}
        </Panel>
        )}
        </div>

        <div className="replay-rightrail">
          <button type="button" className={`replay-railbtn orderbtn${showSidebar ? " on" : ""}`} title="Toggle trading panel"
            onClick={() => setShowSidebar((v) => !v)}><span className="replay-railicon">⊕</span><span>Order</span></button>
          <button type="button" className={`replay-railbtn${showObjectTree ? " on" : ""}`} title="Object tree — all drawings"
            onClick={() => { setShowObjectTree((v) => !v); setShowWatchlist(false); }}><span className="replay-railicon">▤</span><span>Object tree</span></button>
          <button type="button" className={`replay-railbtn${showWatchlist ? " on" : ""}`} title="Watchlist — session charts"
            onClick={() => { setShowWatchlist((v) => !v); setShowObjectTree(false); }}><span className="replay-railicon">≡</span><span>Watchlist</span></button>
          <button type="button" className="replay-railbtn" title="Journal"
            onClick={() => document.getElementById("replay-journal")?.scrollIntoView({ behavior: "smooth" })}><span className="replay-railicon">✎</span><span>Journal</span></button>
          <button type="button" className="replay-railbtn" title="News"
            onClick={() => setNotice("No news feed in replay — prices are historical Binance candles.")}><span className="replay-railicon">▦</span><span>News</span></button>
          <button type="button" className="replay-railbtn" title="Review / analytics"
            onClick={() => document.getElementById("replay-analytics")?.scrollIntoView({ behavior: "smooth" })}><span className="replay-railicon">✦</span><span>Review</span></button>
        </div>

        {showSidebar && (
        <div className="replay-sidebar" id="replay-account">
          <Panel title={`Order ticket · ${primaryCfg?.symbol ?? ""}`}>
            <div className="replay-ticketside" role="group" aria-label="Order side">
              <button type="button" className={`btn replay-sidebtn${ticketSide === "long" ? " longon" : ""}`} onClick={() => applyTicketDefaults("long")}>Long</button>
              <button type="button" className={`btn replay-sidebtn${ticketSide === "short" ? " shorton" : ""}`} onClick={() => applyTicketDefaults("short")}>Short</button>
              <span className="seg" role="group" aria-label="Order kind">
                {(["market", "limit", "stop"] as const).map((k) => (
                  <button key={k} type="button" className={orderKind === k ? "active" : ""} onClick={() => setOrderKind(k)}>{k}</button>
                ))}
              </span>
            </div>
            <div className="replay-ticketgrid">
              {orderKind !== "market" && (
                <label><span>{orderKind === "limit" ? "Limit price" : "Stop trigger"}</span>
                  <input className="input mono replay-numinput" inputMode="decimal" value={entryStr} onChange={(e) => setEntryStr(e.target.value)} /></label>
              )}
              <label><span>Stop loss (blank = none)</span>
                <input className="input mono replay-numinput" inputMode="decimal" value={slStr} onChange={(e) => setSlStr(e.target.value)} /></label>
              <label><span>TP1 · 50%</span>
                <input className="input mono replay-numinput" inputMode="decimal" value={tp1Str} onChange={(e) => setTp1Str(e.target.value)} /></label>
              <label><span>TP2 · 30%</span>
                <input className="input mono replay-numinput" inputMode="decimal" value={tp2Str} onChange={(e) => setTp2Str(e.target.value)} /></label>
              <label><span>TP3 · 20%</span>
                <input className="input mono replay-numinput" inputMode="decimal" value={tp3Str} onChange={(e) => setTp3Str(e.target.value)} /></label>
              <label><span>Tag</span>
                <input className="input mono replay-numinput" value={tagStr} placeholder="setup name" onChange={(e) => setTagStr(e.target.value)} /></label>
            </div>
            <div className="mono muted" style={{ fontSize: 11, margin: "6px 0" }}>
              {currentPrimaryPx != null ? `last revealed ${fmtPrice(currentPrimaryPx)} · sizing: ${account.sizingMode === "risk" ? `${account.riskPct}% risk from stop distance` : `fixed qty ${account.fixedQty}`}` : "no revealed bar yet"}
            </div>
            <button type="button" className={`btn replay-placebtn ${ticketSide === "long" ? "replay-long" : "replay-short"}`} onClick={placeOrder}>
              {orderKind === "market" ? (ticketSide === "long" ? "Buy / Long market" : "Sell / Short market") : `${orderKind.toUpperCase()} ${ticketSide}`}
            </button>
          </Panel>

          {accountPanel}
        </div>
        )}
      </div>

      {sessionStats && (
        <div className="stat-grid" id="replay-analytics">
          <Stat label="Session net $" value={`$${sessionStats.netUsd.toFixed(2)}`} tone={sessionStats.netUsd >= 0 ? "up" : "down"} sub={`${sessionStats.trades} closed portions`} />
          <Stat label="Win rate" value={`${sessionStats.winRatePct.toFixed(0)}%`} tone={sessionStats.winRatePct >= 50 ? "up" : "down"} />
          <Stat label="Profit factor" value={sessionStats.profitFactor != null ? sessionStats.profitFactor.toFixed(2) : "—"} />
          <Stat label="Avg R" value={`${sessionStats.avgR >= 0 ? "+" : ""}${sessionStats.avgR.toFixed(2)}R`} sub={`${sessionStats.totalR >= 0 ? "+" : ""}${sessionStats.totalR.toFixed(1)}R total`} tone={sessionStats.avgR >= 0 ? "up" : "down"} />
          <Stat label="Expectancy" value={`$${sessionStats.expectancyUsd.toFixed(2)}`} sub={`avg hold ${fmtAge(sessionStats.avgHoldMs)}`} />
          <Stat label="Max drawdown" value={`$${sessionStats.maxDrawdownUsd.toFixed(2)}`} tone="down" />
        </div>
      )}

      <div className="grid-2">
        <Panel title="Session equity (closed trades)">
          {equitySeries && equitySeries.length > 1 ? (
            <LineChart
              times={equitySeries.map((p) => p.ts)} baseline={account.startingBalanceUsd} height={220}
              valueFormat={(v) => `$${fmtCompact(v)}`}
              series={[{ name: "Equity $", color: sessionStats && sessionStats.netUsd >= 0 ? "#089981" : "#f23645", values: equitySeries.map((p) => p.v) }]}
            />
          ) : <EmptyState title="No closed trades yet">Close a position (TP/SL/manual) to start the equity curve.</EmptyState>}
        </Panel>
        <Panel title="Monte Carlo (journal bootstrap)">
          <div className="replay-mcrow">
            <span className="caption">Resamples your {journal.length} journal trades (net $) with replacement:</span>
            <span className="seg" role="group" aria-label="Monte Carlo horizon">
              {([100, 200, 300] as const).map((h) => (
                <button key={h} type="button" className={mcHorizon === h ? "active" : ""} onClick={() => setMcHorizon(h)}>{h} trades</button>
              ))}
            </span>
          </div>
          {mc ? (
            <>
              <LineChart
                times={mc.percentilesByStep.p50.map((_, i) => engine!.cursorTs - (mc.horizonTrades - i) * 86_400_000)}
                baseline={account.startingBalanceUsd} height={200}
                valueFormat={(v) => `$${fmtCompact(v)}`}
                series={[
                  { name: "p95", color: "rgba(63,182,139,0.5)", values: mc.percentilesByStep.p95 },
                  { name: "p75", color: "rgba(63,182,139,0.8)", values: mc.percentilesByStep.p75 },
                  { name: "median", color: "#e6edf3", values: mc.percentilesByStep.p50 },
                  { name: "p25", color: "rgba(229,83,75,0.8)", values: mc.percentilesByStep.p25 },
                  { name: "p5", color: "rgba(229,83,75,0.5)", values: mc.percentilesByStep.p5 },
                ]}
              />
              <div className="mono replay-mcstats">
                <span>final p5 ${fmtCompact(mc.final.p5)} · p50 ${fmtCompact(mc.final.p50)} · p95 ${fmtCompact(mc.final.p95)}</span>
                <span>bust {mc.bustProbPct.toFixed(1)}%{mc.breachProbPct != null ? ` · drawdown-breach ${mc.breachProbPct.toFixed(1)}%` : ""}</span>
              </div>
            </>
          ) : <EmptyState title="No journal trades yet">Monte Carlo needs closed trades in the journal.</EmptyState>}
        </Panel>
      </div>

      {insights.length > 0 && (
        <Panel title="Mentor insights (journal patterns)">
          <ul className="reason-list">
            {insights.map((ins, i) => <li key={i}><strong>{ins.title}:</strong> {ins.detail}</li>)}
          </ul>
        </Panel>
      )}

      <div id="replay-journal">
      <Panel title={`Journal — ${journalScope === "session" ? "this session" : "all sessions"} (${journalRows.length})`} flush>
        <div style={{ padding: "8px 12px", display: "flex", gap: 8, alignItems: "center" }}>
          <span className="seg" role="group" aria-label="Journal scope">
            <button type="button" className={journalScope === "session" ? "active" : ""} onClick={() => setJournalScope("session")}>This session</button>
            <button type="button" className={journalScope === "all" ? "active" : ""} onClick={() => setJournalScope("all")}>All sessions</button>
          </span>
          {journal.length > 0 && (
            <button type="button" className="btn" onClick={() => {
              const header = "exit_ts,symbol,side,entry,exit,qty,reason,pnl_net_usd,r_net,tag\n";
              const body = journal.map((t) => [new Date(t.exitTs).toISOString(), t.symbol, t.side, t.entryPrice, t.exitPrice, t.qty, t.reason, t.pnlNetUsd.toFixed(2), t.rNet.toFixed(3), t.tag].join(",")).join("\n");
              const url = URL.createObjectURL(new Blob([header + body], { type: "text/csv" }));
              const a = document.createElement("a");
              a.href = url; a.download = "replay-journal.csv"; a.click();
              URL.revokeObjectURL(url);
            }}>Export CSV</button>
          )}
          <span className="caption">net of fees · R vs planned risk</span>
        </div>
        {journalRows.length ? (
          <div className="tbl-wrap">
            <table className="tbl">
              <thead><tr><th>Exit (UTC)</th><th>Symbol</th><th>Side</th><th className="r">Entry</th><th className="r">Exit</th><th className="r">Qty</th><th>Reason</th><th className="r">Net $</th><th className="r">R</th><th>Tag</th></tr></thead>
              <tbody>
                {[...journalRows].reverse().map((t) => (
                  <tr key={t.id} title={`hold ${fmtAge(t.exitTs - t.entryTs)} · MAE ${t.maeR != null ? `${t.maeR.toFixed(2)}R` : "—"} · MFE ${t.mfeR != null ? `${t.mfeR.toFixed(2)}R` : "—"}`}>
                    <td className="mono muted">{fmtClock(t.exitTs)}</td>
                    <td className="mono">{t.symbol}</td>
                    <td><DirChip kind={t.tag} direction={t.side} /></td>
                    <td className="r mono">{fmtPrice(t.entryPrice)}</td>
                    <td className="r mono">{fmtPrice(t.exitPrice)}</td>
                    <td className="r mono">{fmtNum(t.qty, 4)}</td>
                    <td><span className={`chip ${t.reason === "SL" ? "chip-short" : t.reason === "TP" ? "chip-long" : ""}`}>{t.reason}</span></td>
                    <td className="r mono" style={{ color: t.pnlNetUsd >= 0 ? "var(--up)" : "var(--down)" }}>${t.pnlNetUsd.toFixed(2)}</td>
                    <td className="r mono" style={{ color: t.rNet >= 0 ? "var(--up)" : "var(--down)" }}>{t.rNet >= 0 ? "+" : ""}{t.rNet.toFixed(2)}R</td>
                    <td className="muted">{t.tag}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <EmptyState title="No closed trades" />}
      </Panel>
      </div>

      <div className="replay-bottombar">
        <div className="replay-quicktrade">
          <button type="button" className="replay-buybtn" title="Market long at the last revealed close (ticket bracket defaults apply)" onClick={() => quickMarket("long")}>↗ Buy</button>
          <button type="button" className="replay-sellbtn" title="Market short at the last revealed close (ticket bracket defaults apply)" onClick={() => quickMarket("short")}>↘ Sell</button>
          <input type="number" className="input mono replay-qtyinput" value={account.fixedQty} step={0.01} min={0}
            title="Fixed qty for fixed sizing (account panel)"
            onChange={(e) => { const n = Number(e.target.value); if (Number.isFinite(n)) setAccount((a) => ({ ...a, fixedQty: Math.max(0, n) })); }} />
          <button type="button" className="replay-topicon" title="Sizing/account settings"
            onClick={() => { setShowSidebar(true); document.getElementById("replay-account")?.scrollIntoView({ behavior: "smooth", block: "center" }); }}>▦</button>
        </div>
        <span style={{ flex: 1 }} />
        <div className="replay-transportpill">
          <button type="button" className="replay-topicon" title="Restart playback from session start" onClick={restartSession}>|◀</button>
          <input type="range" className="replay-scrubber" min={0} max={1000} value={Math.round(scrubPct * 1000)}
            title="Scrub forward (simulates every bar in between)"
            onChange={(e) => {
              if (!engine) return;
              const pct = Number(e.target.value) / 1000;
              const target = Math.floor((startCursorTs + pct * (scrubMaxEnd - startCursorTs)) / primaryTfMs) * primaryTfMs;
              if (target > engine.cursorTs) setEngine(advanceClock(engine, seriesForAdvance(), Math.min(target, scrubMaxEnd), fees));
              else if (pct < scrubPct) setNotice("Scrubbing only moves forward — use Restart to review from the start.");
            }} />
          <button type="button" className="replay-topicon" title="Step back is not available (forward-only replay)" disabled>◀</button>
          <button type="button" className="btn btn-primary replay-playbtn" title={playing ? "Pause" : "Play"} onClick={() => setPlaying((v) => !v)}>{playing ? "❚❚" : "▶"}</button>
          <select className="input mono replay-speedsel" value={speed} title="Playback speed (bars/sec)"
            onChange={(e) => setSpeed(Number(e.target.value))}>
            {[1, 2, 5, 10, 30, 60].map((s) => <option key={s} value={s}>{s} bars/s</option>)}
          </select>
          <button type="button" className="replay-topicon" title="Step +1 bar" onClick={() => advanceByBars(1)}>▶|</button>
          <button type="button" className={`replay-topicon${loopOn ? " on" : ""}`} title="Loop playback at end of loaded data" onClick={() => setLoopOn((v) => !v)}>↺</button>
        </div>
        <span style={{ flex: 1 }} />
        <button type="button" className="btn btn-sm" onClick={() => setNotice("Feedback: use the chat — replay sessions and journals stay in this browser.")}>Feedback</button>
        <button type="button" className="replay-balancepill mono" title="Account balance (all journal sessions)"
          onClick={() => { setShowSidebar(true); document.getElementById("replay-account")?.scrollIntoView({ behavior: "smooth", block: "center" }); }}>
          ${balanceNow.toFixed(2)}
        </button>
        <button type="button" className={`replay-topicon${bottomOpen ? " on" : ""}`} title="Toggle positions / pending panel"
          onClick={() => setBottomOpen((v) => !v)}>≡</button>
        <button type="button" className="replay-topicon" title="Fullscreen workspace"
          onClick={() => { if (document.fullscreenElement) void document.exitFullscreen(); else void rootRef.current?.requestFullscreen?.(); }}>⛶</button>
      </div>
    </div>
  );
}
