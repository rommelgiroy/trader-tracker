import { memo, useCallback, useEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent } from "react";
import { api, usePoll, type BookLevel, type OrderBookData, type TapeTrade } from "../api";
import { useOrderBookStream } from "../useOrderBookStream";
import { fmtClock, fmtCompact, fmtNum, fmtPrice } from "../format";
import {
  BOT_TIMEFRAMES, DEFAULT_BOT_ACCOUNT, botTimeframeProfile, effectiveBalanceUsd, emptyBotTracker, evaluateBot, qtyAtPrice, sanitizeBotAccount, sanitizeBotConfig, sizeBotPosition, tickSize,
  type BotAccountSettings, type BotEvaluation, type BotSymbolConfig, type BotTimeframe, type BotTrackerState, type ConfirmState, type MidPoint, RESET_CONFIRM,
} from "../scalpBot";
import CandleChart from "../components/CandleChart";

/**
 * cScalp-style workspace (faithful to the desktop terminal layout):
 * a full-bleed navy workspace of tall, square-cornered instrument
 * windows. Each window: tab strip with colour chip, cyan symbol strip
 * over the ladder column, tape-cluster bubbles on the left, a dense
 * size-tinted DOM (qty | price) on the right whose rows are click-to-
 * place paper limits, cScalp-style lot preset list, position cells,
 * and BUY/SELL paper controls. Each window also carries an optional
 * paper scalp bot (level-bounce limits / breakout market entries /
 * legacy imbalance+tape, risk-sized from a global account setting —
 * see scalpBot.ts). A candle-chart row sits below.
 * Paper only — fills at top-of-book / touched limit prices, logged in
 * localStorage. No exchange orders, no API keys.
 */

type PaperSide = "long" | "short";
type PaperSource = "manual" | "bot";

interface PaperPosition {
  symbol: string; side: PaperSide; entry: number; qty: number;
  notionalUsd: number; slPct: number; tpPct: number; openedAt: number;
  /** Origin of the trade; absent on positions saved before bot support. */
  source?: PaperSource;
  /** Bot strategy id when source === "bot" (e.g. "imbalance_tape"). */
  strategy?: string;
  /** Bot max-hold deadline (epoch ms); timeout exit when passed. */
  expiresAt?: number;
  /** Risk snapshot at entry (bot positions): what an SL hit loses, fees included. */
  riskAmountUsd?: number;
  accountBalanceAtEntry?: number;
  riskPctAtEntry?: number;
  /** Exit (taker) fee assumption; entryFeeBpsPerSide is the entry side (maker for bounce limits). */
  feeBpsPerSide?: number;
  entryFeeBpsPerSide?: number;
  /** Explicit bracket/level snapshot for level-mode bot trades. */
  stopPrice?: number;
  targetPrice?: number;
  wallPrice?: number;
  levelPrice?: number;
}
interface PendingOrder {
  symbol: string; side: PaperSide; price: number;
  notionalUsd: number; slPct: number; tpPct: number; placedAt: number;
  /** Bot resting limit (level bounce): carried into the position on fill. */
  source?: PaperSource;
  strategy?: string;
  wallPrice?: number;
  wallSide?: "bid" | "ask";
  wallQtyPeak?: number;
  stopPrice?: number;
  targetPrice?: number;
  levelPrice?: number;
  validUntilMs?: number;
  maxHoldMs?: number;
  riskAmountUsd?: number;
  accountBalanceAtEntry?: number;
  riskPctAtEntry?: number;
  feeBpsPerSide?: number;
  entryFeeBpsPerSide?: number;
}
interface PaperTrade {
  id: string; symbol: string; side: PaperSide; entry: number; exit: number;
  qty: number; notionalUsd: number; pnlUsd: number; pnlPct: number;
  reason: "manual" | "SL" | "TP" | "timeout" | "reverse"; closedAt: number;
  /** Bot trades carry their origin + fee netting; absent on pre-bot log rows. */
  source?: PaperSource;
  strategy?: string;
  feeUsd?: number;
  /** pnlUsd − feeUsd for bot trades; equals pnlUsd for manual trades. */
  pnlNetUsd?: number;
  riskAmountUsd?: number;
}
const tradeNetUsd = (t: PaperTrade): number => t.pnlNetUsd ?? t.pnlUsd;
interface PaperState {
  positions: Record<string, PaperPosition>;
  pending: Record<string, PendingOrder>;
  log: PaperTrade[];
}

const PAPER_KEY = "tt-paper-terminal-v2";
const ORDER_KEY = "tt-term-order-v1";
const SIZES_KEY = "tt-term-sizes-v1";
const PANELS_KEY = "tt-term-panels-v1";
const BOT_ACCOUNT_KEY = "tt-scalp-bot-account-v1";
const BOT_CONFIG_KEY = "tt-scalp-bot-v1";

interface WinSize { w?: number; h?: number; }

/* Unified panel model: every DOM window and candle chart is a panel that
   lives either docked in the panel grid (drag ⠿ to reorder) or floating on
   the float layer (pop-out button; drag the header anywhere, corner to
   resize, dock button to return). Order/floating/sizes persist locally. */
type PanelKind = "dom" | "chart";
const panelId = (kind: PanelKind, symbol: string) => `${kind}:${symbol}`;
interface FloatPos { x: number; y: number; w: number; h: number; z: number; }
interface PanelsState { order: string[]; floating: Record<string, FloatPos>; }
const DEFAULT_ORDER = ["BTCUSDT", "ETHUSDT", "SOLUSDT"];
const MAX_AUTO_CHARTS = 4;

const isPanelId = (v: unknown): v is string =>
  typeof v === "string" && /^(dom|chart):[^\s/?&=#%]+USDT$/.test(v);

function loadOrder(): string[] | null {
  try {
    const p = JSON.parse(localStorage.getItem(ORDER_KEY) ?? "null") as unknown;
    if (Array.isArray(p)) {
      const out = [...new Set(p.filter((s): s is string => typeof s === "string" && /^[^\s/?&=#%]+USDT$/.test(s)))].slice(0, 12);
      if (out.length) return out;
    }
  } catch { /* fresh start */ }
  return null;
}
function loadSizes(): Record<string, WinSize> {
  try {
    const p = JSON.parse(localStorage.getItem(SIZES_KEY) ?? "null") as Record<string, WinSize> | null;
    if (!p || typeof p !== "object") return {};
    // Sizes are keyed by panel id; migrate legacy per-symbol DOM keys.
    const out: Record<string, WinSize> = {};
    for (const [k, v] of Object.entries(p)) {
      if (!v || typeof v !== "object") continue;
      const id = k.includes(":") ? k : `dom:${k}`;
      out[id] = { w: typeof v.w === "number" ? v.w : undefined, h: typeof v.h === "number" ? v.h : undefined };
    }
    return out;
  } catch { /* fresh start */ }
  return {};
}
/** Stored panels reconciled against the current window list. With no stored
 *  layout, migrate the old two-section page: DOM windows first (in window
 *  order), then charts for the first MAX_AUTO_CHARTS windows. */
function loadPanels(windows: string[]): PanelsState {
  const domOf = (s: string) => panelId("dom", s);
  const chartOf = (s: string) => panelId("chart", s);
  let stored: PanelsState | null = null;
  try {
    const p = JSON.parse(localStorage.getItem(PANELS_KEY) ?? "null") as Partial<PanelsState> | null;
    if (p && Array.isArray(p.order)) stored = p as PanelsState;
  } catch { /* fresh start */ }
  if (!stored) {
    return { order: [...windows.map(domOf), ...windows.slice(0, MAX_AUTO_CHARTS).map(chartOf)], floating: {} };
  }
  const valid = new Set(windows.flatMap((s) => [domOf(s), chartOf(s)]));
  const floating: Record<string, FloatPos> = {};
  if (stored.floating && typeof stored.floating === "object") {
    for (const [id, f] of Object.entries(stored.floating)) {
      if (!valid.has(id) || !f || typeof f !== "object") continue;
      const num = (v: unknown, fb: number) => (typeof v === "number" && Number.isFinite(v) ? v : fb);
      floating[id] = {
        x: Math.max(0, Math.min(10000, num(f.x, 16))),
        y: Math.max(28, Math.min(10000, num(f.y, 32))),
        w: Math.max(280, Math.min(1400, num(f.w, 380))),
        h: Math.max(180, Math.min(1600, num(f.h, 320))),
        z: Math.max(1, Math.floor(num(f.z, 1))),
      };
    }
  }
  const order = [...new Set((stored.order ?? []).filter((id): id is string => isPanelId(id) && valid.has(id)))];
  for (const id of Object.keys(floating)) if (!order.includes(id)) order.push(id);
  for (const s of windows) if (!order.includes(domOf(s))) order.push(domOf(s));
  let chartCount = order.filter((id) => id.startsWith("chart:")).length;
  for (const s of windows) {
    if (chartCount >= MAX_AUTO_CHARTS) break;
    if (!order.includes(chartOf(s))) { order.push(chartOf(s)); chartCount++; }
  }
  return { order, floating };
}
const defaultPanels = (windows: string[]): PanelsState => ({
  order: [...windows.map((s) => panelId("dom", s)), ...windows.slice(0, MAX_AUTO_CHARTS).map((s) => panelId("chart", s))],
  floating: {},
});
const CHIP_COLORS = ["#e0526e", "#2f6fed", "#2fbf71", "#f08a1d", "#a45ee8", "#14b8a6", "#e5c51d", "#64748b"];
const LOT_PRESETS = [10, 100, 250, 1000, 5000];

function loadPaper(): PaperState {
  try {
    for (const key of [PAPER_KEY, "tt-paper-terminal-v1"]) {
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      const p = JSON.parse(raw) as Partial<PaperState>;
      if (p && p.positions && Array.isArray(p.log)) {
        return { positions: p.positions, pending: p.pending ?? {}, log: p.log };
      }
    }
  } catch { /* corrupt/unavailable storage -> start fresh */ }
  return { positions: {}, pending: {}, log: [] };
}

const parsePos = (v: string, fallback: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

/** Parse a settings input; empty/invalid falls back, 0 is allowed where meaningful. */
const parseSetting = (v: string, fallback: number) => {
  const n = Number(v);
  return v.trim() !== "" && Number.isFinite(n) && n >= 0 ? n : fallback;
};

const BOT_STRATEGY = "imbalance_tape";
/** Stable fallback config for symbols the user hasn't configured yet. */
const FALLBACK_BOT_CONFIG: BotSymbolConfig = sanitizeBotConfig({});

function loadBotAccount(): BotAccountSettings {
  try {
    const raw = localStorage.getItem(BOT_ACCOUNT_KEY);
    if (raw) return sanitizeBotAccount(JSON.parse(raw));
  } catch { /* fresh start */ }
  return { ...DEFAULT_BOT_ACCOUNT };
}

function loadBotConfigs(): Record<string, BotSymbolConfig> {
  try {
    const raw = localStorage.getItem(BOT_CONFIG_KEY);
    if (raw) {
      const p = JSON.parse(raw) as Record<string, unknown>;
      if (p && typeof p === "object") {
        const out: Record<string, BotSymbolConfig> = {};
        for (const [sym, cfg] of Object.entries(p)) out[sym] = sanitizeBotConfig(cfg);
        return out;
      }
    }
  } catch { /* fresh start */ }
  return {};
}

/* ---------------- tiny inline icons (12px, square buttons) ---------------- */
const IconBtn = ({ title, onClick, active, children }: {
  title: string; onClick: () => void; active?: boolean; children: React.ReactNode;
}) => (
  <button type="button" className={`term-iconbtn${active ? " active" : ""}`} title={title} aria-label={title} onClick={onClick}>
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">{children}</svg>
  </button>
);
const ExpandIcon = <><path d="M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M16 21h3a2 2 0 0 0 2-2v-3M8 21H5a2 2 0 0 1-2-2v-3" /></>;
const GridIcon = <><rect x="3" y="3" width="7" height="7" /><rect x="14" y="3" width="7" height="7" /><rect x="3" y="14" width="7" height="7" /><rect x="14" y="14" width="7" height="7" /></>;
const SlidersIcon = <><path d="M4 6h9M19 6h1M4 12h3M13 12h7M4 18h11M21 18h-1" /><circle cx="16" cy="6" r="2" /><circle cx="10" cy="12" r="2" /><circle cx="18" cy="18" r="2" /></>;

/* ---------------- tape clusters (cScalp bubble column) ---------------- */
const EMPTY_TRADES: TapeTrade[] = [];

// cScalp-style clusters: bubbles are anchored to (time bucket, price) and
// the whole field scrolls left continuously — like the real terminal, where
// clusters are fixed in time/price and the axis moves. A local 100ms clock
// drives the scroll between tape batches; new bubbles grow in at the right
// edge (CSS animation on mount) and slide out on the left. Memoized against
// parent (book-tick) re-renders like before.
const CLUSTER_WINDOW_MS = 25_000;
const CLUSTER_BUCKET_MS = 2_000;
interface ClusterBubble { bucketTs: number; price: number; notional: number; side: "buy" | "sell"; }

const ClusterBubbles = memo(function ClusterBubbles({ trades, priceTop, priceBottom }: {
  trades: TapeTrade[]; priceTop?: number; priceBottom?: number;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 100);
    return () => window.clearInterval(id);
  }, []);
  // Measure the container so bubbles are true circles aligned to ladder rows
  // (full-height field beside the ladder, as in the cScalp glass).
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ w: 248, h: 176 });
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) setSize({ w: Math.round(r.width), h: Math.round(r.height) });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // Virtual clock anchored to trade time (see anchor effect below pts).
  const anchorRef = useRef<{ v: number; w: number } | null>(null);

  const pts = useMemo(() => {
    const raw = trades.slice(-600);
    if (raw.length < 2) return [] as ClusterBubble[];
    // Group by (2s time bucket, price level); keep top-3 levels per bucket.
    const byKey = new Map<string, ClusterBubble & { buy: number; sell: number }>();
    for (const t of raw) {
      const bucketTs = Math.floor(t.ts_ms / CLUSTER_BUCKET_MS) * CLUSTER_BUCKET_MS;
      const key = `${bucketTs}|${t.price}`;
      let b = byKey.get(key);
      if (!b) { b = { bucketTs, price: t.price, notional: 0, side: "buy", buy: 0, sell: 0 }; byKey.set(key, b); }
      b.notional += t.notional;
      if (t.side === "buy") b.buy += t.notional; else b.sell += t.notional;
    }
    const byBucket = new Map<number, Array<ClusterBubble & { buy: number; sell: number }>>();
    for (const b of byKey.values()) {
      const arr = byBucket.get(b.bucketTs) ?? [];
      arr.push(b);
      byBucket.set(b.bucketTs, arr);
    }
    const out: ClusterBubble[] = [];
    for (const arr of byBucket.values()) {
      arr.sort((a, b2) => b2.notional - a.notional);
      for (const b of arr.slice(0, 3)) {
        out.push({ bucketTs: b.bucketTs, price: b.price, notional: b.notional, side: b.buy >= b.sell ? "buy" : "sell" });
      }
    }
    return out.sort((a, b) => a.bucketTs - b.bucketTs);
  }, [trades]);

  // Trade timestamps can run ahead of the browser wall clock, so anchoring
  // the window to Date.now() froze the field between tape batches. The
  // virtual clock starts at the latest bucket and advances in real time;
  // it only re-anchors when newer prints arrive (near-zero adjustment when
  // both clocks run at the same rate).
  const lastBucketEnd = pts.length ? pts[pts.length - 1].bucketTs + CLUSTER_BUCKET_MS : 0;
  useEffect(() => {
    if (!lastBucketEnd) return;
    const a = anchorRef.current;
    const virtualNow = a ? a.v + (Date.now() - a.w) : 0;
    if (!a || lastBucketEnd + 1500 > virtualNow) {
      anchorRef.current = { v: lastBucketEnd + 1500, w: Date.now() };
      setNow(Date.now());
    }
  }, [lastBucketEnd]);

  if (pts.length < 2) {
    return (
      <div ref={wrapRef} className="term-clusters">
        <span className="caption">clusters…</span>
      </div>
    );
  }
  const W = size.w, H = size.h, padX = 12;
  // Sliding time window on the virtual clock (falls back to wall clock
  // until the anchor effect has run once).
  const anchor = anchorRef.current;
  const end = anchor ? anchor.v + (now - anchor.w) : Math.max(now, lastBucketEnd + 1500);
  const start = end - CLUSTER_WINDOW_MS;
  const visible = pts.filter((b) => b.bucketTs + CLUSTER_BUCKET_MS > start - CLUSTER_BUCKET_MS * 3);
  const maxNotional = Math.max(1, ...visible.map((t) => t.notional));
  const xFor = (bucketTs: number) =>
    padX + ((bucketTs + CLUSTER_BUCKET_MS / 2 - start) / CLUSTER_WINDOW_MS) * (W - 2 * padX);
  // Y scale centred on the current price (mid of the displayed ladder, or
  // the latest bubble): newest bubbles always meet the ladder at mid-height
  // like the video, and the traded path trails up/down from the centre
  // instead of sinking to the bottom after a directional move.
  const center = (priceTop != null && priceBottom != null)
    ? (priceTop + priceBottom) / 2
    : (visible.length ? visible[visible.length - 1].price : 0);
  const ladderHalf = (priceTop != null && priceBottom != null) ? Math.abs(priceTop - priceBottom) / 2 : 0;
  const dev = Math.max(ladderHalf, ...visible.map((b) => Math.abs(b.price - center)));
  const half = dev || 1;
  // Keep the path in a middle band (16%–60% of the cluster height, above the
  // minute strip + lots overlay at the bottom): tanh-compress deviations
  // from the centre price so trending paths stay centred, never sunk at the
  // bottom like a linear scale would.
  const bandTop = H * 0.16, bandBot = H * 0.60;
  const bandC = (bandTop + bandBot) / 2, bandHalf = (bandBot - bandTop) / 2;
  const yFor = (price: number) => bandC + Math.tanh((center - price) / half) * bandHalf;
  return (
    <div ref={wrapRef} className="term-clusters">
      <svg className="term-clusters-svg" viewBox={`0 0 ${W} ${H}`} width={W} height={H} preserveAspectRatio="none" role="img" aria-label="Tape cluster bubbles">
        {[0.25, 0.5, 0.75].map((f) => (
          <line key={f} x1={0} x2={W} y1={H * f} y2={H * f} stroke="#1e2238" strokeWidth="1" />
        ))}
        {visible.map((t) => {
          const x = xFor(t.bucketTs);
          const y = yFor(t.price);
          const r = Math.min(21, Math.max(4, 4 + Math.sqrt(t.notional / maxNotional) * 17));
          const buy = t.side === "buy";
          return (
            <g key={`${t.bucketTs}-${t.price}`}>
              <circle cx={x} cy={y} r={r} fill={buy ? "rgba(13,118,110,0.85)" : "rgba(159,18,57,0.85)"}
                stroke={buy ? "#2dd4bf" : "#fb7185"} strokeWidth="1" />
              {r >= 11 && (
                <text x={x} y={y + 3} textAnchor="middle" fontSize="8.5" fill="#f4f6ff" fontFamily="var(--font-mono)">
                  {t.notional < 10000 ? Math.round(t.notional).toLocaleString("en-US") : fmtCompact(t.notional)}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
});

/* ---------------- per-minute buy/sell strip (bottom of the video's glass) ---------------- */
const MinuteStrip = memo(function MinuteStrip({ trades }: { trades: TapeTrade[] }) {
  const buckets = useMemo(() => {
    const m = new Map<number, { buy: number; sell: number }>();
    for (const t of trades) {
      const min = Math.floor(t.ts_ms / 60_000) * 60_000;
      const b = m.get(min) ?? { buy: 0, sell: 0 };
      if (t.side === "buy") b.buy += t.notional; else b.sell += t.notional;
      m.set(min, b);
    }
    return [...m.entries()].sort((a, b) => a[0] - b[0]).slice(-16).map(([ts, v]) => ({ ts, ...v }));
  }, [trades]);
  if (!buckets.length) return null;
  const maxV = Math.max(1, ...buckets.flatMap((b) => [b.buy, b.sell]));
  const inten = (v: number) => 0.12 + 0.68 * Math.sqrt(v / maxV);
  return (
    <div className="term-minstrip" aria-label="Per-minute buy and sell volume">
      {buckets.map((b) => (
        <div key={b.ts} className="term-mincell">
          <span className="term-mintime mono">{fmtClock(b.ts).slice(0, 5)}</span>
          <span className="term-minvol mono" style={{ background: `rgba(22,163,74,${inten(b.buy)})` }}>{fmtCompact(b.buy)}</span>
          <span className="term-minvol mono" style={{ background: `rgba(225,29,72,${inten(b.sell)})` }}>{fmtCompact(b.sell)}</span>
        </div>
      ))}
    </div>
  );
});

/* ---------------- memoized ladder row (10fps DOM, most rows unchanged per tick) ---------------- */
const LadderRow = memo(function LadderRow({ qtyText, priceText, pctText, bg, tierBg, isBest, isWall, isPending, disabled, title, sideName, price, onClick }: {
  qtyText: string; priceText: string; pctText: string; bg: string; tierBg: string | null;
  isBest: boolean; isWall: boolean; isPending: boolean;
  disabled: boolean; title: string; sideName: PaperSide; price: number;
  onClick: (side: PaperSide, price: number) => void;
}) {
  return (
    <button
      type="button"
      className={`term-lrow${isPending ? " pending" : ""}`}
      style={{ background: bg }}
      title={title}
      disabled={disabled}
      onClick={() => onClick(sideName, price)}
    >
      <span className="term-rowpct mono">{pctText}</span>
      <span className="mono term-lqty" style={tierBg
        ? { background: tierBg, color: "#131313", fontWeight: 700, padding: "0 3px", boxShadow: isWall ? "inset 0 0 0 1px rgba(255,255,255,0.85)" : undefined }
        : isWall ? { color: "#ffffff", fontWeight: 700, boxShadow: "inset 0 0 0 1px rgba(255,255,255,0.8)" } : undefined}>{qtyText}</span>
      <span className="mono term-lprice" style={{ color: isBest ? "#ffffff" : "#e4e7f5", fontWeight: isBest ? 700 : 400 }}>
        {priceText}
      </span>
    </button>
  );
});

/* ---------------- panel frame: docked grid slot / floating window ----------------
   Owns float move+resize drags with local live state (only this panel
   re-renders per move) and commits the final position on pointer-up.
   Docked panels get HTML5 drag-over/drop highlighting for reorder. */
function PanelFrame({ panelId: id, floating, pos, basis, grow = true, dropPos, dragging,
  onRaise, onFloatCommit, onDropDock, onDragOverWin, onDropWin, children }: {
  panelId: string;
  floating: boolean;
  pos?: FloatPos;
  /** Docked flex-basis width (px); the wrapper grows from it to fill the row. */
  basis?: number;
  /** Fill leftover row width (default panels). A panel with a user-set width
   *  leaves the grow pool so width drags render at their exact basis —
   *  otherwise grow absorbs every drag and resizing looks dead. */
  grow?: boolean;
  dropPos?: "before" | "after" | null;
  dragging?: boolean;
  onRaise: (id: string) => void;
  onFloatCommit: (id: string, pos: FloatPos) => void;
  /** Drag-to-dock release over the grid: dock at target panel edge (or end). */
  onDropDock?: (id: string, size: { w: number; h: number }, targetId: string | null, pos: "before" | "after") => void;
  onDragOverWin?: (e: ReactDragEvent, id: string) => void;
  onDropWin?: (e: ReactDragEvent, id: string) => void;
  children: (api: {
    onHeaderPointerDown: (e: React.PointerEvent) => void;
    onLiveBasis: (w: number | null) => void;
  }) => React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [live, setLive] = useState<FloatPos | null>(null);
  // Transient flex-basis while a docked corner/edge resize drags (child-local
  // width can't drive the wrapper), cleared when the size commits.
  const [liveBasis, setLiveBasis] = useState<number | null>(null);
  const eff = live ?? pos;

  const startMove = (e: React.PointerEvent) => {
    const el = ref.current;
    if (!floating || !pos || !el) return;
    if ((e.target as HTMLElement).closest("button, input, select, textarea, a")) return;
    e.preventDefault();
    const layerEl = el.offsetParent as HTMLElement | null;
    if (!layerEl) return;
    // Docked grid (drag-to-dock target), cached for the drag's lifetime.
    const gridEl = el.closest(".term-ws")?.querySelector<HTMLElement>(".term-grid2") ?? null;
    const wr = el.getBoundingClientRect();
    const grabDX = e.clientX - wr.left, grabDY = e.clientY - wr.top;
    let cur: FloatPos = { ...pos };
    let overGrid = false;
    let dockTarget: { id: string; pos: "before" | "after" } | null = null;
    let dockPrevEl: HTMLElement | null = null;
    let snapKind: "left" | "right" | "full" | null = null;
    let previewEl: HTMLDivElement | null = null;
    const EDGE = 28;
    const clearDockMarks = () => {
      gridEl?.classList.remove("dropzone-active");
      dockPrevEl?.classList.remove("drop-before", "drop-after");
      dockPrevEl = null;
      dockTarget = null;
      overGrid = false;
    };
    const snapRect = (kind: "left" | "right" | "full") => {
      const W = layerEl.clientWidth, H = layerEl.clientHeight;
      const top = 28, h = Math.max(180, H - top - 12);
      if (kind === "left") return { x: 0, y: top, w: Math.floor(W / 2), h };
      if (kind === "right") return { x: W - Math.floor(W / 2), y: top, w: Math.floor(W / 2), h };
      return { x: 0, y: top, w: W, h };
    };
    const move = (ev: PointerEvent) => {
      const layer = layerEl.getBoundingClientRect();
      // Flush-inside clamp on the right: the panel stops at the layer's right
      // edge instead of sliding mostly offscreen.
      const xMax = Math.max(0, layer.width - cur.w);
      const x = Math.min(Math.max(ev.clientX - layer.left - grabDX, -cur.w + 120), xMax);
      const y = Math.min(Math.max(ev.clientY - layer.top - grabDY, 28), 100000);
      cur = { ...cur, x: Math.round(x), y: Math.round(y) };
      setLive({ ...cur });

      // Drag-to-dock: over the docked grid → highlight the drop panel/edge.
      const gr = gridEl?.getBoundingClientRect();
      if (gr && ev.clientX >= gr.left && ev.clientX <= gr.right && ev.clientY >= gr.top && ev.clientY <= gr.bottom) {
        overGrid = true;
        snapKind = null;
        previewEl?.remove(); previewEl = null;
        gridEl?.classList.add("dropzone-active");
        let hit: HTMLElement | null = null;
        if (gridEl) {
          for (const p of gridEl.querySelectorAll<HTMLElement>(".term-panel")) {
            const r = p.getBoundingClientRect();
            if (ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom) { hit = p; break; }
          }
        }
        if (hit !== dockPrevEl) {
          dockPrevEl?.classList.remove("drop-before", "drop-after");
          dockPrevEl = hit;
        }
        if (hit) {
          const r = hit.getBoundingClientRect();
          const at: "before" | "after" = ev.clientX - r.left < r.width / 2 ? "before" : "after";
          hit.classList.toggle("drop-before", at === "before");
          hit.classList.toggle("drop-after", at === "after");
          dockTarget = { id: hit.dataset.panelId ?? "", pos: at };
        } else {
          dockTarget = null;
        }
        return;
      }
      clearDockMarks();

      // Snap zones at the float-layer edges, with a live preview outline.
      const kind: "left" | "right" | "full" | null =
        ev.clientX <= layer.left + EDGE ? "left"
        : ev.clientX >= layer.right - EDGE ? "right"
        : ev.clientY <= layer.top + 56 ? "full"
        : null;
      snapKind = kind;
      if (kind) {
        if (!previewEl) {
          previewEl = document.createElement("div");
          previewEl.className = "term-snap-preview";
          layerEl.appendChild(previewEl);
        }
        const r = snapRect(kind);
        previewEl.style.left = `${r.x}px`;
        previewEl.style.top = `${r.y}px`;
        previewEl.style.width = `${r.w}px`;
        previewEl.style.height = `${r.h}px`;
      } else {
        previewEl?.remove();
        previewEl = null;
      }
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      const dt = dockTarget, og = overGrid, sk = snapKind;
      clearDockMarks();
      previewEl?.remove();
      previewEl = null;
      if (og && onDropDock) {
        onDropDock(id, { w: cur.w, h: cur.h }, dt?.id || null, dt?.pos ?? "after");
        setLive(null);
        return;
      }
      if (sk) {
        const r = snapRect(sk);
        onFloatCommit(id, { ...r, z: pos.z });
      } else {
        onFloatCommit(id, cur);
      }
      setLive(null);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const startResize = (kind: "w" | "h" | "tl" | "tr" | "bl" | "br") => (e: React.PointerEvent) => {
    const startX = e.clientX, startY = e.clientY;
    const base = eff ?? pos;
    if (!base) return;
    e.preventDefault();
    e.stopPropagation();
    const layerW = ref.current?.offsetParent?.clientWidth ?? 0;
    const maxW = Math.max(280, layerW || 1400);
    let cur: FloatPos = { ...base };
    const move = (ev: PointerEvent) => {
      // Corner/edge semantics: left-side handles anchor the right edge,
      // top-side handles anchor the bottom edge, others grow right/down.
      const dx = ev.clientX - startX, dy = ev.clientY - startY;
      const right = base.x + base.w, bottom = base.y + base.h;
      let newW = base.w, newH = base.h;
      if (kind === "tr" || kind === "br") newW = base.w + dx;
      else if (kind !== "h") newW = base.w - dx;
      if (kind === "bl" || kind === "br" || kind === "h") newH = base.h + dy;
      else if (kind === "tl" || kind === "tr") newH = base.h - dy;
      newW = Math.min(maxW, Math.max(280, Math.round(newW)));
      newH = Math.min(1600, Math.max(180, Math.round(newH)));
      let newX = base.x, newY = base.y;
      if (kind === "w" || kind === "bl" || kind === "tl") newX = right - newW;
      if (kind === "tl" || kind === "tr") newY = bottom - newH;
      if (layerW > 0) newX = Math.min(Math.max(newX, 0), Math.max(0, layerW - newW));
      newY = Math.max(28, newY);
      cur = { ...cur, x: Math.round(newX), y: Math.round(newY), w: newW, h: newH };
      setLive({ ...cur });
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      onFloatCommit(id, cur);
      setLive(null);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const style: React.CSSProperties | undefined = floating && eff
    ? { left: eff.x, top: eff.y, width: eff.w, height: eff.h, zIndex: eff.z }
    // While a width drag is live the panel renders at exactly liveBasis
    // (grow off), seeded from its rendered width — pointer-tracked 1:1.
    : { flexBasis: liveBasis ?? basis, flexGrow: liveBasis != null ? 0 : grow ? 1 : 0 };

  return (
    <div
      ref={ref}
      data-panel-id={id}
      className={`term-panel${floating ? " float" : ""}${dropPos === "before" ? " drop-before" : dropPos === "after" ? " drop-after" : ""}${dragging ? " dragging" : ""}`}
      style={style}
      onPointerDownCapture={() => { if (floating) onRaise(id); }}
      onDragOver={!floating && onDragOverWin ? (e) => onDragOverWin(e, id) : undefined}
      onDrop={!floating && onDropWin ? (e) => onDropWin(e, id) : undefined}
    >
      {children({ onHeaderPointerDown: startMove, onLiveBasis: setLiveBasis })}
      {floating && (
        <>
          <div className="term-fedge-l" title="Drag to resize panel width" aria-label="Resize panel width"
            onPointerDown={startResize("w")} />
          <div className="term-fedge-b" title="Drag to resize panel height" aria-label="Resize panel height"
            onPointerDown={startResize("h")} />
          <div className="term-resize term-corner-tl" title="Drag to resize panel" aria-label="Resize panel (top-left corner)"
            onPointerDown={startResize("tl")} />
          <div className="term-resize term-corner-tr" title="Drag to resize panel" aria-label="Resize panel (top-right corner)"
            onPointerDown={startResize("tr")} />
          <div className="term-resize term-corner-bl" title="Drag to resize panel" aria-label="Resize panel (bottom-left corner)"
            onPointerDown={startResize("bl")} />
          <div className="term-resize term-corner-br" title="Drag to resize panel" aria-label="Resize panel (bottom-right corner)"
            onPointerDown={startResize("br")} />
        </>
      )}
    </div>
  );
}

/* Numeric settings field with local text state, so clearing the input to
   retype a value doesn't snap back to the prop mid-edit. Commits on change
   when parseable; syncs when the value changes from elsewhere (e.g. the
   same global account setting edited in another window). */
function BotNumField({ label, value, onChange, step, title }: {
  label: string; value: number; onChange: (n: number) => void; step?: number; title?: string;
}) {
  const [text, setText] = useState(String(value));
  useEffect(() => { setText(String(value)); }, [value]);
  const commit = () => {
    const n = Number(text);
    if (text.trim() !== "" && Number.isFinite(n)) onChange(n);
    else setText(String(value));
  };
  return (
    <label title={title}>
      <span>{label}</span>
      <input className="input mono term-botinput" inputMode="decimal" value={text}
        step={step}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
        onBlur={commit} />
    </label>
  );
}

/* ---------------- one cScalp instrument window ---------------- */
function InstrumentWindow({ panelId: pid, symbol, color, position, pending, initialSize, floating, expanded,
  botConfig, botAccount, botEffectiveBalanceUsd, botRealisedTodayUsd, botOpenRiskUsd,
  onBotConfigChange, onBotAccountChange,
  onRemove, onOpen, onClose, onPlacePending, onCancelPending, onFillPending, onResize,
  onDragStart, onDragEnd, onToggleFloat, onHeaderPointerDown, onLiveBasis, onExpandedChange }: {
  panelId: string;
  symbol: string;
  color: string;
  position?: PaperPosition;
  pending?: PendingOrder;
  initialSize?: WinSize;
  floating?: boolean;
  expanded?: boolean;
  /** Per-symbol scalp-bot strategy settings. */
  botConfig: BotSymbolConfig;
  /** Global bot account/risk settings (shared across windows). */
  botAccount: BotAccountSettings;
  botEffectiveBalanceUsd: number;
  botRealisedTodayUsd: number;
  botOpenRiskUsd: number;
  onBotConfigChange: (patch: Partial<BotSymbolConfig>) => void;
  onBotAccountChange: (patch: Partial<BotAccountSettings>) => void;
  onRemove: (symbol: string) => void;
  onOpen: (p: PaperPosition) => void;
  onClose: (symbol: string, exit: number, reason: PaperTrade["reason"]) => void;
  onPlacePending: (p: PendingOrder) => void;
  onCancelPending: (symbol: string) => void;
  onFillPending: (symbol: string) => void;
  onResize: (panelId: string, size: WinSize) => void;
  onDragStart: (e: ReactDragEvent, panelId: string) => void;
  onDragEnd: () => void;
  onToggleFloat: (panelId: string, rect: { w: number; h: number }, layerW?: number) => void;
  onHeaderPointerDown?: (e: React.PointerEvent) => void;
  onLiveBasis?: (w: number | null) => void;
  onExpandedChange?: (panelId: string, expanded: boolean) => void;
}) {
  const rest = usePoll(() => api.orderBook(symbol, "binanceusdm", 100), 5_000, [symbol]);
  const stream = useOrderBookStream(symbol, "binanceusdm", true);
  const streamFresh = stream.book != null && stream.lastMsgAt != null && stream.now - stream.lastMsgAt < 3_000;
  const book: OrderBookData | null = streamFresh ? stream.book : rest.data;

  const [sizeUsd, setSizeUsd] = useState("1000");
  const [slPct, setSlPct] = useState("0.5");
  const [tpPct, setTpPct] = useState("1");
  const [showClusters, setShowClusters] = useState(true);
  const [levelsShown, setLevelsShown] = useState(18);
  const [winSize, setWinSize] = useState<WinSize | undefined>(initialSize);
  const winRef = useRef<HTMLElement | null>(null);

  /* Scalp bot runtime (per window): confirmation progress, cooldown after a
     bot exit, and a short mid-price history for the anti-chase momentum.
     Settings themselves live in the parent (account global, config here via
     props) so they persist across window remounts. */
  const [showBotSettings, setShowBotSettings] = useState(false);
  const [botEval, setBotEval] = useState<BotEvaluation | null>(null);
  const botConfirmRef = useRef<ConfirmState>({ ...RESET_CONFIRM });
  const botTrackerRef = useRef<BotTrackerState>(emptyBotTracker());
  const botCooldownUntilRef = useRef(0);
  const botMidHistoryRef = useRef<MidPoint[]>([]);
  const prevPositionRef = useRef<PaperPosition | undefined>(undefined);

  // Follow externally-set sizes (dock/float transfers, layout reset); the
  // local drag mirror commits through onResize and lands back here unchanged.
  const initW = initialSize?.w, initH = initialSize?.h;
  useEffect(() => { setWinSize(initW == null && initH == null ? undefined : { w: initW, h: initH }); }, [initW, initH]);

  // Edge/corner-drag resize (all four corners + left/bottom edges);
  // double-click resets to auto size. Width drives the wrapper flex-basis
  // live (the section itself is width:100% of it). Left-side handles widen
  // when dragged left, right-side when dragged right; top corners grow
  // height upward, bottom corners downward.
  const makeResizeHandler = (kind: "w" | "h" | "tl" | "tr" | "bl" | "br") => (e: React.PointerEvent) => {
    const el = winRef.current;
    if (!el) return;
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX, startY = e.clientY;
    const startW = el.clientWidth, startH = el.clientHeight;
    const maxW = Math.max(280, el.closest(".term-grid2")?.clientWidth || window.innerWidth || 980);
    let final: WinSize = { w: winSize?.w, h: winSize?.h };
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - startX, dy = ev.clientY - startY;
      const dw = kind === "tr" || kind === "br" ? dx : kind === "h" ? 0 : -dx;
      const dh = kind === "tl" || kind === "tr" ? -dy : kind === "w" ? 0 : dy;
      final = {
        w: kind === "h" ? final.w : Math.min(maxW, Math.max(280, Math.round(startW + dw))),
        h: kind === "w" ? final.h : Math.min(1400, Math.max(340, Math.round(startH + dh))),
      };
      setWinSize(final);
      if (kind !== "h") onLiveBasis?.(final.w ?? null);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      onResize(pid, final);
      onLiveBasis?.(null);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  const onResizeDoubleClick = () => {
    setWinSize(undefined);
    onResize(pid, {});
  };
  const toggleFloat = () => {
    const el = winRef.current;
    const r = el?.getBoundingClientRect();
    onToggleFloat(pid, { w: r?.width ?? 380, h: r?.height ?? 600 }, el?.closest(".term-ws")?.clientWidth);
  };

  const base = symbol.replace("USDT", "");
  const lastTrade: TapeTrade | undefined = streamFresh ? stream.trades[0] : undefined;
  const mid = book?.mid_price ?? lastTrade?.price ?? null;

  const openPaper = (side: PaperSide) => {
    if (!book || position || pending) return;
    const entry = side === "long" ? book.best_ask : book.best_bid;
    if (!entry || entry <= 0) return;
    const notional = parsePos(sizeUsd, 1000);
    onOpen({
      symbol, side, entry, qty: notional / entry, notionalUsd: notional,
      slPct: parsePos(slPct, 0.5), tpPct: parsePos(tpPct, 1), openedAt: Date.now(),
      source: "manual", feeBpsPerSide: 0, entryFeeBpsPerSide: 0,
    });
  };

  // Clicking the glass places/replaces a paper limit (cScalp-style).
  const clickRow = useCallback((side: PaperSide, price: number) => {
    if (position) return;
    onPlacePending({
      symbol, side, price, notionalUsd: parsePos(sizeUsd, 1000),
      slPct: parsePos(slPct, 0.5), tpPct: parsePos(tpPct, 1), placedAt: Date.now(),
    });
  }, [position, onPlacePending, symbol, sizeUsd, slPct, tpPct]);

  const closeFill = (side: PaperSide): number | null => {
    if (!book) return null;
    return (side === "long" ? book.best_bid : book.best_ask) ?? book.mid_price;
  };
  const closePaper = (reason: PaperTrade["reason"]) => {
    if (!position) return;
    const exit = closeFill(position.side);
    if (exit) onClose(symbol, exit, reason);
  };

  // Paper limit fill: touched by the latest print (or top of book).
  // Bot bounce limits are spoof-guarded first: an expired limit or a
  // pulled/eaten wall cancels instead of filling on the touch tick.
  useEffect(() => {
    if (!pending || position || !book) return;
    if (pending.source === "bot") {
      if (pending.validUntilMs != null && Date.now() > pending.validUntilMs) {
        onCancelPending(symbol);
        return;
      }
      if (pending.wallPrice != null) {
        const wallSide = pending.wallSide ?? (pending.side === "long" ? "bid" : "ask");
        const tick = tickSize(book);
        const wallQty = qtyAtPrice(book, wallSide, pending.wallPrice, tick);
        const eaten = wallQty == null || (pending.wallQtyPeak != null && wallQty < 0.35 * pending.wallQtyPeak);
        if (eaten) {
          onCancelPending(symbol);
          return;
        }
      }
    }
    const ref = lastTrade?.price ?? (pending.side === "long" ? book.best_bid : book.best_ask);
    if (ref == null) return;
    if ((pending.side === "long" && ref <= pending.price) || (pending.side === "short" && ref >= pending.price)) {
      onFillPending(symbol);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [book?.timestamp, lastTrade?.id, pending, position]);

  // SL/TP auto-close on live mid crossing; bot positions also time out.
  useEffect(() => {
    if (!position || !mid || mid <= 0) return;
    const { side, entry, slPct: sl, tpPct: tp } = position;
    const movePct = (side === "long" ? 1 : -1) * ((mid / entry - 1) * 100);
    const timedOut = position.source === "bot" && position.expiresAt != null && Date.now() >= position.expiresAt;
    const reason: PaperTrade["reason"] | null =
      sl > 0 && movePct <= -sl ? "SL" : tp > 0 && movePct >= tp ? "TP" : timedOut ? "timeout" : null;
    if (reason) {
      const exit = closeFill(side);
      if (exit) onClose(symbol, exit, reason);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [book?.timestamp, position]);

  // Bot cooldown starts when a bot position closes (any reason).
  useEffect(() => {
    const prev = prevPositionRef.current;
    if (prev && prev.source === "bot" && !position) {
      botCooldownUntilRef.current = Date.now() + botConfig.cooldownSec * 1000;
      botConfirmRef.current = { ...RESET_CONFIRM };
    }
    prevPositionRef.current = position;
  }, [position, botConfig.cooldownSec]);

  // Scalp bot: evaluate on every book/tape tick. Market intents enter at the
  // touch; level-bounce intents rest a paper limit in front of the wall
  // (spoof-guarded in the fill effect above and by evaluateBot's pending
  // guard). Paper only (onOpen/onPlacePending = paper engine).
  useEffect(() => {
    const now = Date.now();
    if (book && mid && mid > 0) {
      const hist = botMidHistoryRef.current;
      if (!hist.length || hist[hist.length - 1].ts_ms !== book.timestamp) {
        hist.push({ ts_ms: now, mid });
        const horizonMs = botTimeframeProfile(botConfig).historyHorizonMs;
        while (hist.length && hist[0].ts_ms < now - horizonMs) hist.shift();
      }
    }
    const ev = evaluateBot({
      book, trades: streamFresh ? stream.trades : [], config: botConfig, account: botAccount,
      effectiveBalanceUsd: botEffectiveBalanceUsd, botRealisedTodayUsd, openBotRiskUsd: botOpenRiskUsd,
      hasPosition: !!position, hasPending: !!pending,
      pendingIsBot: pending?.source === "bot",
      pendingSide: pending?.side ?? null,
      pendingWallSide: pending?.wallSide ?? null,
      pendingWallPrice: pending?.wallPrice ?? null,
      pendingWallQtyPeak: pending?.wallQtyPeak ?? null,
      pendingValidUntilMs: pending?.validUntilMs ?? null,
      streamFresh, nowMs: now,
      midHistory: botMidHistoryRef.current, confirm: botConfirmRef.current,
      cooldownUntilMs: botCooldownUntilRef.current, tracker: botTrackerRef.current,
    });
    botTrackerRef.current = ev.tracker;
    botConfirmRef.current = ev.confirm;
    setBotEval((prev) => (prev && prev.state === ev.state && prev.action === ev.action &&
      prev.reasons[0] === ev.reasons[0] && prev.features?.mid === ev.features?.mid &&
      prev.candidate?.levelPrice === ev.candidate?.levelPrice ? prev : ev));

    if (ev.action === "cancel_pending") {
      if (pending?.source === "bot") onCancelPending(symbol);
      return;
    }
    const intent = ev.intent;
    if (!intent || !book || position) return;
    const isLimit = intent.kind === "limit";
    if (isLimit && pending) return;
    if (!isLimit && pending) return;
    const entry = isLimit ? intent.limitPrice : (intent.side === "long" ? book.best_ask : book.best_bid);
    if (entry == null || entry <= 0) return;
    const slPctDerived = (Math.abs(entry - intent.stopPrice) / entry) * 100;
    const tpPctDerived = (Math.abs(intent.targetPrice - entry) / entry) * 100;
    if (!(slPctDerived > 0) || !(tpPctDerived > 0)) return;
    const entryFee = isLimit ? botConfig.entryMakerFeeBps : botConfig.feeBpsPerSide;
    const sizing = sizeBotPosition({
      entry, account: botAccount, effectiveBalanceUsd: botEffectiveBalanceUsd,
      slPct: slPctDerived, tpPct: tpPctDerived, feeBpsPerSide: botConfig.feeBpsPerSide,
      entryFeeBpsPerSide: entryFee,
    });
    if (!sizing || sizing.qty <= 0) return;
    const riskSnap = {
      riskAmountUsd: sizing.slLossUsd, accountBalanceAtEntry: botEffectiveBalanceUsd,
      riskPctAtEntry: botAccount.sizingMode === "risk" ? botAccount.riskPct : sizing.effectiveRiskPct,
      feeBpsPerSide: botConfig.feeBpsPerSide, entryFeeBpsPerSide: entryFee,
      stopPrice: intent.stopPrice, targetPrice: intent.targetPrice,
      wallPrice: intent.wallPrice ?? undefined, levelPrice: intent.levelPrice,
    };
    if (isLimit) {
      onPlacePending({
        symbol, side: intent.side, price: entry, notionalUsd: sizing.notionalUsd,
        slPct: slPctDerived, tpPct: tpPctDerived, placedAt: now,
        source: "bot", strategy: intent.strategyId,
        wallSide: intent.side === "long" ? "bid" : "ask",
        wallQtyPeak: intent.wallQtyPeak ?? undefined,
        validUntilMs: now + botConfig.limitTtlSec * 1000,
        maxHoldMs: botConfig.maxHoldSec * 1000,
        ...riskSnap,
      });
    } else {
      onOpen({
        symbol, side: intent.side, entry, qty: sizing.qty, notionalUsd: sizing.notionalUsd,
        slPct: slPctDerived, tpPct: tpPctDerived, openedAt: now,
        source: "bot", strategy: intent.strategyId,
        expiresAt: now + botConfig.maxHoldSec * 1000,
        ...riskSnap,
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [book?.timestamp, lastTrade?.id, botConfig, botAccount, botEffectiveBalanceUsd, botRealisedTodayUsd, botOpenRiskUsd, position, pending, streamFresh]);

  // Live sizing preview: the tracked candidate's bracket when there is one,
  // otherwise the configured SL/TP at mid (indicative).
  const botProfile = botTimeframeProfile(botConfig);
  const botCandidate = botEval?.candidate ?? null;
  const botPreview = (() => {
    if (!mid) return null;
    if (botCandidate) {
      const entry = botCandidate.entryPrice;
      const entryFee = botCandidate.kind === "limit" ? botConfig.entryMakerFeeBps : botConfig.feeBpsPerSide;
      return sizeBotPosition({
        entry, account: botAccount, effectiveBalanceUsd: botEffectiveBalanceUsd,
        slPct: (Math.abs(entry - botCandidate.stopPrice) / entry) * 100,
        tpPct: (Math.abs(botCandidate.targetPrice - entry) / entry) * 100,
        feeBpsPerSide: botConfig.feeBpsPerSide, entryFeeBpsPerSide: entryFee,
      });
    }
    return sizeBotPosition({
      entry: mid, account: botAccount, effectiveBalanceUsd: botEffectiveBalanceUsd,
      slPct: botConfig.slPct, tpPct: botConfig.tpPct, feeBpsPerSide: botConfig.feeBpsPerSide,
    });
  })();

  const pnlUsd = position && mid ? (position.side === "long" ? mid - position.entry : position.entry - mid) * position.qty : null;

  // Tick-accurate price formatting (BTC legs differ by 0.1, not 1).
  const fmtPx = (() => {
    let tick = Infinity;
    for (const side of [book?.asks ?? [], book?.bids ?? []]) {
      for (let i = 1; i < side.length; i++) {
        const d = Math.abs(side[i].price - side[i - 1].price);
        if (d > 0 && d < tick) tick = d;
      }
    }
    let dec = 2;
    if (Number.isFinite(tick)) {
      dec = 0;
      while (dec < 8 && Math.abs(tick * 10 ** dec - Math.round(tick * 10 ** dec)) > 1e-9) dec++;
    }
    return (v?: number | null): string =>
      v == null ? "—" : v.toLocaleString("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec });
  })();

  const askRows = (book?.asks ?? []).slice(0, levelsShown);
  const bidRows = (book?.bids ?? []).slice(0, levelsShown);
  const wallAsks = new Set((book?.walls_asks ?? []).map((w) => w.price));
  const wallBids = new Set((book?.walls_bids ?? []).map((w) => w.price));
  const maxNotional = Math.max(1, ...[...askRows, ...bidRows].map((l) => l.notional));

  // Large-order tiers (video: yellow/orange/magenta qty cells), relative to
  // the 90th-percentile level notional currently displayed.
  const p90Notional = (() => {
    const ns = [...askRows, ...bidRows].map((l) => l.notional).sort((a, b) => a - b);
    return ns.length ? ns[Math.floor(0.9 * (ns.length - 1))] || 0 : 0;
  })();
  const tierFor = (notional: number): string | null => {
    if (!p90Notional) return null;
    const r = notional / p90Notional;
    return r >= 3 ? "#e879f9" : r >= 1.8 ? "#fb923c" : r >= 1 ? "#facc15" : null;
  };

  const renderRow = (l: BookLevel, side: "bid" | "ask") => {
    const isBid = side === "bid";
    const isBest = isBid ? l.price === book?.best_bid : l.price === book?.best_ask;
    const t = Math.sqrt(l.notional / maxNotional);
    // Quantized alpha: unchanged levels keep an identical bg string so the
    // memoized row skips re-rendering on most book ticks. Vivid cScalp-style
    // saturation: bids are strong greens, asks deep-to-bright reds.
    const alpha = (v: number) => Math.round(v / 0.06) * 0.06;
    // Blue row = last traded price (video highlights it across the ladder).
    const isLast = !!lastTrade && fmtPx(l.price) === fmtPx(lastTrade.price);
    const bg = isLast
      ? "#2563eb"
      : isBest
        ? (isBid ? "#16a34a" : "#e11d48")
        : (isBid ? `rgba(22,163,74,${alpha(0.28 + 0.62 * t)})` : `rgba(225,29,72,${alpha(0.22 + 0.58 * t)})`);
    const pct = mid ? ((l.price / mid - 1) * 100) : null;
    return (
      <LadderRow
        key={`${side}@${l.price}`}
        qtyText={fmtNum(l.qty, 3)}
        priceText={fmtPx(l.price)}
        pctText={pct != null ? `${pct >= 0 ? "+" : ""}${pct.toFixed(3)}%` : ""}
        bg={bg}
        tierBg={tierFor(l.notional)}
        isBest={!!isBest || isLast}
        isWall={isBid ? wallBids.has(l.price) : wallAsks.has(l.price)}
        isPending={!!(pending && Math.abs(pending.price - l.price) < 1e-9)}
        disabled={!!position}
        title={position ? "Position open" : `Paper limit ${isBid ? "long" : "short"} @ ${fmtPx(l.price)} — click to ${pending ? "move" : "place"}`}
        sideName={isBid ? "long" : "short"}
        price={l.price}
        onClick={clickRow}
      />
    );
  };

  const sizeSel = parsePos(sizeUsd, -1);

  // Tape buy/sell volumes for the flat-state cells (cScalp bottom stats strip).
  const tapeStats = useMemo(() => {
    let b = 0, s = 0;
    for (const t of stream.trades) { if (t.side === "buy") b += t.notional; else s += t.notional; }
    return { buyVol: b, sellVol: s };
  }, [stream.trades]);

  // SL/TP tags on the ladder's right edge, positioned by interpolating the
  // displayed price rows (like cScalp's position lines).
  const ladderTags = (() => {
    if (!position || !mid) return [] as Array<{ label: string; y: number; color: string }>;
    const slP = position.side === "long" ? position.entry * (1 - position.slPct / 100) : position.entry * (1 + position.slPct / 100);
    const tpP = position.side === "long" ? position.entry * (1 + position.tpPct / 100) : position.entry * (1 - position.tpPct / 100);
    const pts: Array<[number, number]> = [];
    [...askRows].reverse().forEach((l, i) => pts.push([l.price, i * 16 + 8]));
    pts.push([mid, askRows.length * 16 + 8]);
    bidRows.forEach((l, i) => pts.push([l.price, askRows.length * 16 + 17 + i * 16 + 8]));
    const yFor = (p: number): { y: number; out: "" | "▲" | "▼" } | null => {
      if (!pts.length) return null;
      const maxP = pts[0][0], minP = pts[pts.length - 1][0];
      const ladderH = askRows.length * 16 + 17 + bidRows.length * 16;
      if (p > maxP) return { y: 5, out: "▲" };   // beyond top of the visible ladder
      if (p < minP) return { y: ladderH - 12, out: "▼" };
      for (let i = 1; i < pts.length; i++) {
        const [p1, y1] = pts[i - 1], [p2, y2] = pts[i];
        if (p <= p1 && p >= p2) return { y: p1 === p2 ? y1 : y1 + (y2 - y1) * ((p1 - p) / (p1 - p2)), out: "" };
      }
      return null;
    };
    return [{ label: "SL", price: slP, color: "#e11d48" }, { label: "TP", price: tpP, color: "#16a34a" }]
      .flatMap((t) => { const r = yFor(t.price); return r == null ? [] : [{ label: t.label + r.out, y: r.y, color: t.color }]; });
  })();

  return (
    <section
      ref={winRef}
      className={`term-win${expanded ? " expanded" : ""}${winSize?.h ? " sized" : ""}`}
      style={{ width: winSize?.w, height: winSize?.h }}
      aria-label={`${symbol} terminal window`}
    >
      {/* tab strip: grip reorders when docked; whole strip drags when floating */}
      <div className="term-tab" onPointerDown={floating ? onHeaderPointerDown : undefined}
        title={floating ? "Drag to move panel" : undefined}>
        <span
          className="term-grip"
          draggable={!floating}
          title={floating ? "Drag header to move panel" : "Drag to reorder panel"}
          aria-label={`Drag to reorder ${symbol} panel`}
          onDragStart={(e) => onDragStart(e, pid)}
          onDragEnd={onDragEnd}
        >⠿</span>
        <span className="term-chip" style={{ background: color }} />
        <span className="term-tabsym">{symbol}</span>
        <span className={`term-livedot${streamFresh ? "" : " off"}`} title={streamFresh ? "WS live" : "REST fallback"} />
        <span style={{ flex: 1 }} />
        <button type="button" className="term-dockbtn" onClick={toggleFloat}
          aria-label={`${floating ? "Dock" : "Float"} ${symbol} panel`}
          title={floating ? "Dock panel back into the grid (or drag it onto the grid)" : "Float panel — drag header to move; drag to an edge to snap"}>
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            {floating
              ? <><path d="M12 4v11M7 11l5 5 5-5" /><path d="M4 20h16" /></>
              : <><path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5" /></>}
          </svg>
          {floating ? "Dock" : "Float"}
        </button>
        <button type="button" className="term-x" onClick={() => onRemove(symbol)} aria-label={`Remove ${symbol} window`} title="Remove window (and its chart)">✕</button>
      </div>

      {/* sub-header: icon buttons left, cyan strip over the ladder */}
      <div className={`term-sub${showClusters ? "" : " noclusters"}`}>
        <div className="term-subtools">
          <IconBtn title={expanded ? "Shrink window" : "Expand window"} active={expanded} onClick={() => onExpandedChange?.(pid, !expanded)}>{ExpandIcon}</IconBtn>
          <IconBtn title="Toggle tape clusters" active={showClusters} onClick={() => setShowClusters((v) => !v)}>{GridIcon}</IconBtn>
        </div>
        <div className="term-cyanbar" style={position ? { background: position.side === "long" ? "#2e9e62" : "#d63a52" } : undefined}>
          <span>{symbol}</span>
          <span className="term-cyan-tools">
            <IconBtn title={`Toggle depth (${levelsShown} levels)`} active={levelsShown > 18}
              onClick={() => setLevelsShown((n) => (n > 18 ? 18 : 30))}>{SlidersIcon}</IconBtn>
          </span>
        </div>
      </div>

      {/* body: clusters | ladder */}
      <div className={`term-cols${showClusters ? "" : " noclusters"}`}>
        {showClusters && (
          <div className="term-left">
            <ClusterBubbles trades={streamFresh ? stream.trades : EMPTY_TRADES}
              priceTop={askRows.length ? askRows[askRows.length - 1].price : undefined}
              priceBottom={bidRows.length ? bidRows[bidRows.length - 1].price : undefined} />
            <div className="term-leftmain">
            <MinuteStrip trades={streamFresh ? stream.trades : EMPTY_TRADES} />
            <div className="term-leftbottom">
              <div className="term-lots">
                <div className="term-lots-head">$</div>
                {LOT_PRESETS.map((v) => (
                  <button key={v} type="button"
                    className={`term-lot${sizeSel === v ? " sel" : ""}`}
                    onClick={() => setSizeUsd(String(v))} disabled={!!position || !!pending}>
                    {v >= 1000 ? `${v / 1000}k` : v}
                  </button>
                ))}
              </div>
              <div className="term-paperfields">
                <label>
                  <span>Size $</span>
                  <input className="input mono" inputMode="decimal" value={sizeUsd}
                    onChange={(e) => setSizeUsd(e.target.value)} disabled={!!position || !!pending} />
                </label>
                <label>
                  <span>SL %</span>
                  <input className="input mono" inputMode="decimal" value={slPct}
                    onChange={(e) => setSlPct(e.target.value)} disabled={!!position || !!pending} />
                </label>
                <label>
                  <span>TP %</span>
                  <input className="input mono" inputMode="decimal" value={tpPct}
                    onChange={(e) => setTpPct(e.target.value)} disabled={!!position || !!pending} />
                </label>
                <div className="caption" style={{ marginTop: 2 }}>
                  Click a bid/ask row to place a paper limit; fills when touched.
                </div>
              </div>
            </div>
            </div>
          </div>
        )}

        <div className="term-ladder">
          {[...askRows].reverse().map((l) => renderRow(l, "ask"))}
          <div className="term-sprrow">
            <span className="mono">spr {fmtPx(book?.spread)}</span>
            <span className="mono" style={{ color: lastTrade ? (lastTrade.side === "buy" ? "var(--up)" : "var(--down)") : undefined }}>
              {fmtPx(mid)}
            </span>
            <span className="mono">{book?.spread_pct != null ? `${book.spread_pct.toFixed(3)}%` : ""}</span>
          </div>
          {bidRows.map((l) => renderRow(l, "bid"))}
          {ladderTags.map((t) => (
            <span key={t.label} className="term-ltag mono" style={{ top: t.y - 7, background: t.color }}>{t.label}</span>
          ))}
          {!book && (
            <div className="caption" style={{ padding: 8 }}>{rest.error ? `feed error: ${rest.error}` : "connecting…"}</div>
          )}
        </div>
      </div>

      {/* scalp bot panel: per-window level-bounce/breakout bot, paper only. The
          account/risk settings are global (one paper account); strategy
          params are per symbol. Changes apply to the next entry — open
          positions keep the sizing snapshot taken at entry. */}
      <div className={`term-botpanel${botConfig.enabled ? " on" : ""}`}>
        <div className="term-bothead">
          <button type="button" className={`term-bottoggle${botConfig.enabled ? " on" : ""}`}
            onClick={() => onBotConfigChange({ enabled: !botConfig.enabled })}
            title={botConfig.enabled ? "Disable bot (open position still exits via SL/TP/timeout)" : `Enable scalp bot for ${symbol}`}>
            {botConfig.enabled ? "BOT ON" : "BOT OFF"}
          </button>
          <span className={`term-botstate mono st-${botEval?.state ?? "disabled"}`}>
            {!botConfig.enabled ? "OFF"
              : botEval?.state === "setup" ? `SETUP ${botEval.side?.toUpperCase()} ${botEval.confirmElapsedMs}/${botConfig.confirmMs}ms`
              : botEval?.state === "cooldown" ? `COOLDOWN ${botEval.cooldownRemainingSec.toFixed(0)}s`
              : (botEval?.state ?? "waiting").replace(/_/g, " ").toUpperCase()}
          </span>
          <span className="term-botreason mono">{botEval?.reasons[0] ?? (botConfig.enabled ? "waiting for book…" : "bot off")}</span>
          <button type="button" className="term-botbtn" onClick={() => setShowBotSettings((v) => !v)}
            title="Bot account, risk and strategy settings">
            {showBotSettings ? "Hide settings" : "Settings"}
          </button>
        </div>
        {botConfig.strategyMode === "imbalance_tape" ? (
          <div className="term-botgauges mono">
            <span title="Bid share of top-N depth">imb{botConfig.topLevels} {botEval?.features?.imbalancePct != null ? `${botEval.features.imbalancePct.toFixed(0)}%` : "—"}</span>
            <span title="Aggressive tape delta, last 10s">Δ10s {botEval?.features ? `${botEval.features.tapeDeltaPct10s >= 0 ? "+" : ""}${botEval.features.tapeDeltaPct10s.toFixed(0)}%` : "—"}</span>
            <span title="Tape notional, last 10s">tape ${botEval?.features ? fmtCompact(botEval.features.tapeTotalUsd10s) : "—"}</span>
            <span title="Spread (bps)">spr {botEval?.features ? `${botEval.features.spreadBps.toFixed(1)}bp` : "—"}</span>
            <span title="Microprice bias vs mid (bps)">µ {botEval?.features?.micropriceBiasBps != null ? `${botEval.features.micropriceBiasBps >= 0 ? "+" : ""}${botEval.features.micropriceBiasBps.toFixed(1)}` : "—"}</span>
            <span title={`Mid momentum, last ${botProfile.momentumWindowSec}s (bps, timeframe-scaled)`}>mom {botEval?.features ? `${botEval.features.momentumBps10s >= 0 ? "+" : ""}${botEval.features.momentumBps10s.toFixed(1)}bp` : "—"}</span>
          </div>
        ) : (
          <div className="term-botgauges mono">
            <span title="Tracked level / wall price">lvl {botCandidate ? fmtPx(botCandidate.levelPrice) : "—"}</span>
            <span title="Wall notional vs median neighbour (×)">wall {botCandidate?.wallRatio != null ? `${botCandidate.wallRatio.toFixed(1)}×` : "—"}</span>
            <span title="Wall age (s)">age {botCandidate?.wallAgeMs != null ? `${(botCandidate.wallAgeMs / 1000).toFixed(0)}s` : "—"}</span>
            <span title="Aggressive notional absorbed at the wall">abs ${botCandidate?.absorbUsd != null ? fmtCompact(botCandidate.absorbUsd) : "—"}</span>
            <span title="Level touches">tch {botCandidate?.touches ?? "—"}</span>
            <span title="Level qty cleared (%) / depth beyond level">clr {botCandidate?.clearPct != null ? `${botCandidate.clearPct.toFixed(0)}%` : "—"}{botCandidate?.beyondUsd != null ? ` · $${fmtCompact(botCandidate.beyondUsd)}` : ""}</span>
            <span title="Net reward/risk after fees">RR {botCandidate ? botCandidate.netRR.toFixed(2) : "—"}</span>
            <span title="Spread (bps)">spr {botEval?.features ? `${botEval.features.spreadBps.toFixed(1)}bp` : "—"}</span>
          </div>
        )}
        {botConfig.strategyMode !== "imbalance_tape" && botCandidate && (
          <div className="term-botchecklist mono">
            <span className={botCandidate.levelOk ? "ok" : "bad"}>level {botCandidate.levelOk ? "✓" : "✗"}</span>
            <span className={botCandidate.tapeOk ? "ok" : "bad"}>tape {botCandidate.tapeOk ? "✓" : "✗"}</span>
            <span>stop {fmtPx(botCandidate.stopPrice)}</span>
            <span className={botCandidate.rrOk ? "ok" : "bad"}>RR {botCandidate.netRR.toFixed(2)} {botCandidate.rrOk ? "✓" : "✗"}</span>
            <span>{botCandidate.kind === "limit" ? `limit ${fmtPx(botCandidate.entryPrice)}` : "market"}</span>
          </div>
        )}
        {showBotSettings && (
          <div className="term-botsettings">
            <div className="term-botgroup">
              <div className="term-botgroup-title">Account · global (all windows)</div>
              <BotNumField label="Balance $" value={botAccount.accountBalanceUsd}
                onChange={(n) => onBotAccountChange({ accountBalanceUsd: n })} step={500}
                title="Paper account balance the bot sizes from" />
              <label title="Risk budget per trade, % of effective balance">
                <span>Risk / trade %</span>
                <input type="range" className="term-botriskrange" min={0.1} max={3} step={0.1} value={botAccount.riskPct}
                  onChange={(e) => onBotAccountChange({ riskPct: Number(e.target.value) })} />
              </label>
              <BotNumField label="Risk %" value={botAccount.riskPct}
                onChange={(n) => onBotAccountChange({ riskPct: n })} step={0.1} />
              <label title="risk = size from Risk % and SL distance · fixed = fixed notional below">
                <span>Sizing</span>
                <select className="input mono term-botselect" value={botAccount.sizingMode}
                  onChange={(e) => onBotAccountChange({ sizingMode: e.target.value === "fixed" ? "fixed" : "risk" })}>
                  <option value="risk">Risk %</option>
                  <option value="fixed">Fixed $</option>
                </select>
              </label>
              {botAccount.sizingMode === "fixed" && (
                <BotNumField label="Fixed notional $" value={botAccount.fixedNotionalUsd}
                  onChange={(n) => onBotAccountChange({ fixedNotionalUsd: n })} step={100} />
              )}
              <BotNumField label="Max leverage × (0=off)" value={botAccount.maxLeverage}
                onChange={(n) => onBotAccountChange({ maxLeverage: n })} step={1}
                title="Caps notional at balance × leverage; a tiny SL% would otherwise imply huge size" />
              <BotNumField label="Daily loss % (0=off)" value={botAccount.dailyLossLimitPct}
                onChange={(n) => onBotAccountChange({ dailyLossLimitPct: n })} step={0.5} />
              <BotNumField label="Max open risk % (0=off)" value={botAccount.maxOpenRiskPct}
                onChange={(n) => onBotAccountChange({ maxOpenRiskPct: n })} step={0.5}
                title="Refuses new entries while total open bot risk (all windows) is at/above this % of effective balance" />
              <label className="term-botcheck" title="Size from balance + realised bot PnL instead of the static balance">
                <input type="checkbox" checked={botAccount.useLiveEquity}
                  onChange={(e) => onBotAccountChange({ useLiveEquity: e.target.checked })} />
                <span>Use live equity (balance + bot PnL)</span>
              </label>
            </div>
            <div className="term-botgroup">
              <div className="term-botgroup-title">Strategy · {symbol}</div>
              <label title="Bot timeframe scales strategy time windows (absorption, burst, lookback, wall age, confirm/hold, velocity). Tick = ×1. Max hold / cooldown / limit TTL are not scaled.">
                <span>Timeframe</span>
                <select className="input mono term-botselect" value={botConfig.timeframe}
                  onChange={(e) => onBotConfigChange({ timeframe: e.target.value as BotTimeframe })}>
                  {BOT_TIMEFRAMES.map((tf) => <option key={tf.id} value={tf.id}>{tf.label}</option>)}
                </select>
              </label>
              <label title="Level bounce = limit at a big wall with absorption · Breakout = market through a tested level · Both = A+B">
                <span>Mode</span>
                <select className="input mono term-botselect" value={botConfig.strategyMode}
                  onChange={(e) => onBotConfigChange({ strategyMode: e.target.value as BotSymbolConfig["strategyMode"] })}>
                  <option value="levels_both">Bounce + Breakout</option>
                  <option value="level_bounce">Level bounce (limit)</option>
                  <option value="breakout">Breakout (market)</option>
                  <option value="imbalance_tape">Imbalance + tape (legacy)</option>
                </select>
              </label>
              {botConfig.strategyMode === "imbalance_tape" && (
                <>
                  <BotNumField label="Imbalance ≥ %" value={botConfig.imbalancePct}
                    onChange={(n) => onBotConfigChange({ imbalancePct: n })} step={1} />
                  <label title="Depth levels used for the imbalance calculation">
                    <span>Top levels</span>
                    <select className="input mono term-botselect" value={botConfig.topLevels}
                      onChange={(e) => onBotConfigChange({ topLevels: Number(e.target.value) })}>
                      <option value={5}>5</option><option value={10}>10</option><option value={20}>20</option>
                    </select>
                  </label>
                  <BotNumField label="Tape Δ ≥ %" value={botConfig.tapeDeltaPct}
                    onChange={(n) => onBotConfigChange({ tapeDeltaPct: n })} step={5} />
                  <BotNumField label="Min tape 10s $" value={botConfig.minTapeUsd}
                    onChange={(n) => onBotConfigChange({ minTapeUsd: n })} step={5000} />
                  <BotNumField label="Confirm ms" value={botConfig.confirmMs}
                    onChange={(n) => onBotConfigChange({ confirmMs: n })} step={100} />
                  <BotNumField label="Anti-chase bps/10s" value={botConfig.antiChaseBps}
                    onChange={(n) => onBotConfigChange({ antiChaseBps: n })} step={1} />
                  <BotNumField label="SL %" value={botConfig.slPct}
                    onChange={(n) => onBotConfigChange({ slPct: n })} step={0.02} />
                  <BotNumField label="TP %" value={botConfig.tpPct}
                    onChange={(n) => onBotConfigChange({ tpPct: n })} step={0.02} />
                </>
              )}
              {botConfig.strategyMode !== "imbalance_tape" && (
                <>
                  <BotNumField label="Wall ≥ × median" value={botConfig.wallMultiple}
                    onChange={(n) => onBotConfigChange({ wallMultiple: n })} step={0.5}
                    title="Resting order must be this many times the median neighbouring level" />
                  <BotNumField label="Min wall $" value={botConfig.minWallUsd}
                    onChange={(n) => onBotConfigChange({ minWallUsd: n })} step={50000} />
                  {(botConfig.strategyMode === "level_bounce" || botConfig.strategyMode === "levels_both") && (
                    <>
                      <BotNumField label="Wall age ≥ ms" value={botConfig.wallMinAgeMs}
                        onChange={(n) => onBotConfigChange({ wallMinAgeMs: n })} step={500} />
                      <BotNumField label="Min absorption $" value={botConfig.minAbsorbUsd}
                        onChange={(n) => onBotConfigChange({ minAbsorbUsd: n })} step={5000}
                        title="Aggressive tape that must print at the wall price (absorption window below)" />
                      <BotNumField label="Absorption window s" value={botConfig.absorbWindowSec}
                        onChange={(n) => onBotConfigChange({ absorbWindowSec: n })} step={1} />
                      <BotNumField label="Max approach bps/s (0=off)" value={botConfig.maxApproachBpsPerSec}
                        onChange={(n) => onBotConfigChange({ maxApproachBpsPerSec: n })} step={1}
                        title="Vetoes a bounce when price races into the wall with the tape accelerating" />
                      <BotNumField label="Limit front ticks" value={botConfig.limitFrontTicks}
                        onChange={(n) => onBotConfigChange({ limitFrontTicks: n })} step={1} />
                      <BotNumField label="Limit TTL s" value={botConfig.limitTtlSec}
                        onChange={(n) => onBotConfigChange({ limitTtlSec: n })} step={5} />
                      <BotNumField label="Entry maker fee bps" value={botConfig.entryMakerFeeBps}
                        onChange={(n) => onBotConfigChange({ entryMakerFeeBps: n })} step={1} />
                    </>
                  )}
                  {(botConfig.strategyMode === "breakout" || botConfig.strategyMode === "levels_both") && (
                    <>
                      <BotNumField label="Min touches" value={botConfig.minLevelTouches}
                        onChange={(n) => onBotConfigChange({ minLevelTouches: n })} step={1} />
                      <BotNumField label="Level lookback s" value={botConfig.levelLookbackSec}
                        onChange={(n) => onBotConfigChange({ levelLookbackSec: n })} step={30} />
                      <BotNumField label="Burst window s" value={botConfig.burstWindowSec}
                        onChange={(n) => onBotConfigChange({ burstWindowSec: n })} step={1} />
                      <BotNumField label="Burst Δ ≥ %" value={botConfig.burstDeltaPct}
                        onChange={(n) => onBotConfigChange({ burstDeltaPct: n })} step={5} />
                      <BotNumField label="Min burst $" value={botConfig.minBurstUsd}
                        onChange={(n) => onBotConfigChange({ minBurstUsd: n })} step={5000} />
                      <BotNumField label="Burst accel × (0=off)" value={botConfig.burstAccelRatio}
                        onChange={(n) => onBotConfigChange({ burstAccelRatio: n })} step={0.5} />
                      <BotNumField label="Wall clear ≥ %" value={botConfig.wallClearPct}
                        onChange={(n) => onBotConfigChange({ wallClearPct: n })} step={5} />
                      <BotNumField label="Max beyond $" value={botConfig.maxBeyondUsd}
                        onChange={(n) => onBotConfigChange({ maxBeyondUsd: n })} step={50000} />
                      <BotNumField label="Beyond depth bps" value={botConfig.beyondBps}
                        onChange={(n) => onBotConfigChange({ beyondBps: n })} step={5} />
                      <BotNumField label="Break hold ms" value={botConfig.breakHoldMs}
                        onChange={(n) => onBotConfigChange({ breakHoldMs: n })} step={100} />
                      <BotNumField label="Min break vel bps/s" value={botConfig.minBreakVelocityBpsPerSec}
                        onChange={(n) => onBotConfigChange({ minBreakVelocityBpsPerSec: n })} step={0.5} />
                    </>
                  )}
                  <BotNumField label="Level proximity bps" value={botConfig.levelProximityBps}
                    onChange={(n) => onBotConfigChange({ levelProximityBps: n })} step={5} />
                  <BotNumField label="Stop buffer ticks" value={botConfig.stopBufferTicks}
                    onChange={(n) => onBotConfigChange({ stopBufferTicks: n })} step={1}
                    title="Beyond the wall (bounce) / back inside the level (breakout); floored by spread + fees" />
                  <BotNumField label="Min net RR" value={botConfig.minRewardRisk}
                    onChange={(n) => onBotConfigChange({ minRewardRisk: n })} step={0.25} />
                  <BotNumField label="TP R multiple" value={botConfig.tpR}
                    onChange={(n) => onBotConfigChange({ tpR: n })} step={0.25} />
                </>
              )}
              <BotNumField label="Max spread %" value={botConfig.maxSpreadPct}
                onChange={(n) => onBotConfigChange({ maxSpreadPct: n })} step={0.01} />
              <BotNumField label="Max hold s" value={botConfig.maxHoldSec}
                onChange={(n) => onBotConfigChange({ maxHoldSec: n })} step={5} />
              <BotNumField label="Cooldown s" value={botConfig.cooldownSec}
                onChange={(n) => onBotConfigChange({ cooldownSec: n })} step={5} />
              <BotNumField label="Exit fee bps/side" value={botConfig.feeBpsPerSide}
                onChange={(n) => onBotConfigChange({ feeBpsPerSide: n })} step={1} />
            </div>
            <div className="term-botgroup term-botpreview">
              <div className="term-botgroup-title">{botCandidate ? `Sizing preview · ${botCandidate.strategyId}` : "Sizing preview @ mid"}</div>
              {botProfile.scale !== 1 && (
                <div className="mono muted">TF {botConfig.timeframe} ×{botProfile.scale}: absorb {botProfile.absorbWindowSec}s · burst {botProfile.burstWindowSec}s · lookback {botProfile.levelLookbackSec}s · wall age {botProfile.wallMinAgeMs}ms · hold {botProfile.breakHoldMs}ms</div>
              )}
              {botPreview ? (
                <>
                  {botCandidate && (
                    <>
                      <div className="mono">level {fmtPx(botCandidate.levelPrice)} · entry {fmtPx(botCandidate.entryPrice)} ({botCandidate.kind})</div>
                      <div className="mono">stop {fmtPx(botCandidate.stopPrice)} · target {fmtPx(botCandidate.targetPrice)} · RR {botCandidate.netRR.toFixed(2)}</div>
                    </>
                  )}
                  <div className="mono">eff. balance ${fmtCompact(botEffectiveBalanceUsd)}{botAccount.useLiveEquity ? " (live equity)" : ""}</div>
                  <div className="mono">risk ${botPreview.slLossUsd.toFixed(2)} ({botPreview.effectiveRiskPct.toFixed(2)}%) · qty {fmtNum(botPreview.qty, 4)}</div>
                  <div className="mono">notional ${fmtCompact(botPreview.notionalUsd)} · fees ~${botPreview.estFeeRoundTripUsd.toFixed(2)}</div>
                  <div className="mono">TP net +${botPreview.tpNetUsd.toFixed(2)} · SL net −${botPreview.slLossUsd.toFixed(2)}</div>
                  {botPreview.capped && <div className="term-botwarn">⚠ {botPreview.cappedReason} — effective risk is lower than Risk %</div>}
                </>
              ) : (
                <div className="mono">set a balance &gt; 0 and a stop distance &gt; 0 to size trades</div>
              )}
              <div className="mono muted">bot today ${botRealisedTodayUsd.toFixed(2)} · open bot risk ${botOpenRiskUsd.toFixed(2)}</div>
              <div className="caption">Settings apply to the next entry; open positions keep their entry snapshot. Paper only — no exchange orders.</div>
            </div>
          </div>
        )}
      </div>

      {/* position cells (cScalp bottom strip) */}
      <div className="term-cells">
        <span className={`term-cell${position ? (position.side === "long" ? " teal" : " rose") : pending ? " amber" : ""}`}>
          {position ? `${position.source === "bot" ? `BOT·${position.strategy === "level_bounce" ? "BNC " : position.strategy === "breakout" ? "BRK " : ""}` : ""}${position.side === "long" ? "LONG" : "SHORT"} @ ${fmtPx(position.entry)}`
            : pending ? `${pending.source === "bot" ? "BOT " : ""}${pending.side === "long" ? "LMT LONG" : "LMT SHORT"} @ ${fmtPx(pending.price)}`
            : "FLAT"}
        </span>
        <span className={`term-cell${!position && !pending && tapeStats.buyVol > 0 ? " teal" : ""}`}>
          {position ? `${fmtNum(position.qty, 4)} · $${fmtCompact(position.notionalUsd)}`
            : pending ? `$${fmtCompact(pending.notionalUsd)}`
            : tapeStats.buyVol > 0 ? `B $${fmtCompact(tapeStats.buyVol)}`
            : "PAPER"}
        </span>
        <span className={`term-cell${pnlUsd != null ? (pnlUsd >= 0 ? " teal" : " rose") : !position && !pending && tapeStats.sellVol > 0 ? " rose" : ""}`}>
          {pnlUsd != null
            ? `${pnlUsd >= 0 ? "+" : ""}$${pnlUsd.toFixed(2)} (${((pnlUsd / position!.notionalUsd) * 100).toFixed(2)}%)`
            : !position && !pending && tapeStats.sellVol > 0 ? `S $${fmtCompact(tapeStats.sellVol)}`
            : "0.00"}
        </span>
        <span className="term-cell">
          {position
            ? `SL ${fmtPx(position.side === "long" ? position.entry * (1 - position.slPct / 100) : position.entry * (1 + position.slPct / 100))} · TP ${fmtPx(position.side === "long" ? position.entry * (1 + position.tpPct / 100) : position.entry * (1 - position.tpPct / 100))}`
            : pending ? "limit working…"
            : book?.imbalance_pct != null ? `bid ${book.imbalance_pct.toFixed(1)}%` : "—"}
        </span>
        {pending && !position && (
          <button type="button" className="term-cellbtn" onClick={() => onCancelPending(symbol)} title="Cancel paper limit">✕ cancel</button>
        )}
      </div>

      {/* trade bar */}
      {position ? (
        <div className="term-tradebar">
          <button type="button" className="term-closebtn" onClick={() => closePaper("manual")}>CLOSE PAPER</button>
          <button type="button" className="term-revbtn" onClick={() => {
            const exit = closeFill(position.side);
            if (!exit) return;
            const opp: PaperSide = position.side === "long" ? "short" : "long";
            const notional = position.notionalUsd, sl = position.slPct, tp = position.tpPct;
            onClose(symbol, exit, "reverse");
            const entry = opp === "long" ? book?.best_ask : book?.best_bid;
            if (entry && entry > 0) {
              onOpen({ symbol, side: opp, entry, qty: notional / entry, notionalUsd: notional, slPct: sl, tpPct: tp, openedAt: Date.now(), source: "manual", feeBpsPerSide: 0 });
            }
          }}>REVERSE</button>
        </div>
      ) : (
        <div className="term-tradebar">
          <button type="button" className="term-buy" disabled={!book || !!pending} onClick={() => openPaper("long")}>BUY / LONG</button>
          <button type="button" className="term-sell" disabled={!book || !!pending} onClick={() => openPaper("short")}>SELL / SHORT</button>
        </div>
      )}
      <div className="term-edge-l" title="Drag to resize width · double-click to reset"
        aria-label={`Resize ${symbol} window width`}
        onPointerDown={makeResizeHandler("w")} onDoubleClick={onResizeDoubleClick} />
      <div className="term-edge-b" title="Drag to resize height · double-click to reset"
        aria-label={`Resize ${symbol} window height`}
        onPointerDown={makeResizeHandler("h")} onDoubleClick={onResizeDoubleClick} />
      <div className="term-resize term-corner-tl" title="Drag to resize · double-click to reset"
        aria-label={`Resize ${symbol} window (top-left corner)`}
        onPointerDown={makeResizeHandler("tl")} onDoubleClick={onResizeDoubleClick} />
      <div className="term-resize term-corner-tr" title="Drag to resize · double-click to reset"
        aria-label={`Resize ${symbol} window (top-right corner)`}
        onPointerDown={makeResizeHandler("tr")} onDoubleClick={onResizeDoubleClick} />
      <div className="term-resize term-corner-bl" title="Drag to resize · double-click to reset"
        aria-label={`Resize ${symbol} window (bottom-left corner)`}
        onPointerDown={makeResizeHandler("bl")} onDoubleClick={onResizeDoubleClick} />
      <div className="term-resize term-corner-br" title="Drag to resize · double-click to reset"
        aria-label={`Resize ${symbol} window (bottom-right corner)`}
        onPointerDown={makeResizeHandler("br")} onDoubleClick={onResizeDoubleClick} />
    </section>
  );
}

/* ---------------- bottom candle-chart window ---------------- */
const CHART_TFS = [
  { id: "1m", api: "1m" }, { id: "5m", api: "5m" }, { id: "15m", api: "15m" },
  { id: "1H", api: "1h" }, { id: "4H", api: "4h" },
] as const;
type ChartTf = (typeof CHART_TFS)[number]["id"];

function ChartWindow({ panelId: pid, symbol, color, position, initialSize, floating, chartH,
  onResize, onRemovePanel, onDragStart, onDragEnd, onToggleFloat, onHeaderPointerDown, onLiveBasis }: {
  panelId: string;
  symbol: string;
  color: string;
  position?: PaperPosition;
  initialSize?: WinSize;
  floating?: boolean;
  chartH: number;
  onResize: (panelId: string, size: WinSize) => void;
  onRemovePanel: (panelId: string) => void;
  onDragStart: (e: ReactDragEvent, panelId: string) => void;
  onDragEnd: () => void;
  onToggleFloat: (panelId: string, rect: { w: number; h: number }, layerW?: number) => void;
  onHeaderPointerDown?: (e: React.PointerEvent) => void;
  onLiveBasis?: (w: number | null) => void;
}) {
  const [tf, setTf] = useState<ChartTf>("15m");
  const [size, setSize] = useState<WinSize | undefined>(initialSize);
  const winRef = useRef<HTMLElement | null>(null);

  // Follow externally-set sizes (dock/float transfers, layout reset).
  const initW = initialSize?.w, initH = initialSize?.h;
  useEffect(() => { setSize(initW == null && initH == null ? undefined : { w: initW, h: initH }); }, [initW, initH]);

  // Edge/corner-drag resize (mirrors the DOM windows; all four corners);
  // double-click resets. Width may reach the full grid width and drives
  // the wrapper basis live.
  const makeResizeHandler = (kind: "w" | "h" | "tl" | "tr" | "bl" | "br") => (e: React.PointerEvent) => {
    const el = winRef.current;
    if (!el) return;
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX, startY = e.clientY;
    const startW = el.clientWidth, startH = el.clientHeight;
    const maxW = Math.max(300, el.closest(".term-grid2")?.clientWidth || window.innerWidth || 1200);
    let final: WinSize = { w: size?.w, h: size?.h };
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - startX, dy = ev.clientY - startY;
      const dw = kind === "tr" || kind === "br" ? dx : kind === "h" ? 0 : -dx;
      const dh = kind === "tl" || kind === "tr" ? -dy : kind === "w" ? 0 : dy;
      final = {
        w: kind === "h" ? final.w : Math.min(maxW, Math.max(300, Math.round(startW + dw))),
        h: kind === "w" ? final.h : Math.min(1000, Math.max(180, Math.round(startH + dh))),
      };
      setSize(final);
      if (kind !== "h") onLiveBasis?.(final.w ?? null);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      onResize(pid, final);
      onLiveBasis?.(null);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  const onResizeDoubleClick = () => {
    setSize(undefined);
    onResize(pid, {});
  };
  const toggleFloat = () => {
    const el = winRef.current;
    const r = el?.getBoundingClientRect();
    onToggleFloat(pid, { w: r?.width ?? 560, h: r?.height ?? 232 }, el?.closest(".term-ws")?.clientWidth);
  };
  const apiTf = CHART_TFS.find((t) => t.id === tf)?.api ?? "15m";
  // Live klines endpoint (any interval); poll fast enough that candles tick.
  const { data, error } = usePoll(() => api.klines(symbol, apiTf, 400), tf === "1m" ? 10_000 : 15_000, [symbol, tf]);
  const klines = data?.klines ?? [];
  // Horizontal position lines like the video (entry level + SL/TP).
  const priceLines = useMemo(() => {
    if (!position) return [];
    const slP = position.side === "long" ? position.entry * (1 - position.slPct / 100) : position.entry * (1 + position.slPct / 100);
    const tpP = position.side === "long" ? position.entry * (1 + position.tpPct / 100) : position.entry * (1 - position.tpPct / 100);
    return [
      { price: position.entry, title: `${position.side.toUpperCase()} ${fmtPrice(position.entry)}`, color: "#d7daf0", width: 1 as const },
      { price: slP, title: "SL", color: "#e5534b", width: 1 as const, dashed: true },
      { price: tpP, title: "TP", color: "#3fb68b", width: 1 as const, dashed: true },
    ];
  }, [position]);
  // Docked: local size drives both dims live. Floating: the frame owns the
  // box (CSS width/height 100% !important) and chartH comes from the float pos.
  const effChartH = floating ? chartH : size?.h ? Math.max(120, size.h - 27) : 205;
  return (
    <section ref={winRef} className="term-chartwin" style={{ width: size?.w, height: size?.h }}
      aria-label={`${symbol} ${tf} chart`}>
      <div className="term-tab" onPointerDown={floating ? onHeaderPointerDown : undefined}
        title={floating ? "Drag to move panel" : undefined}>
        <span
          className="term-grip"
          draggable={!floating}
          title={floating ? "Drag header to move panel" : "Drag to reorder panel"}
          aria-label={`Drag to reorder ${symbol} chart panel`}
          onDragStart={(e) => onDragStart(e, pid)}
          onDragEnd={onDragEnd}
        >⠿</span>
        <span className="term-chip" style={{ background: color }} />
        <span className="term-tabsym">{symbol}, {tf}</span>
        <span style={{ flex: 1 }} />
        <span className="term-tfs" role="group" aria-label="Chart timeframe">
          {CHART_TFS.map((t) => (
            <button key={t.id} type="button"
              className={`term-tfbtn${tf === t.id ? " active" : ""}`}
              onClick={() => setTf(t.id)} aria-pressed={tf === t.id}>
              {t.id}
            </button>
          ))}
        </span>
        <button type="button" className="term-dockbtn" onClick={toggleFloat}
          aria-label={`${floating ? "Dock" : "Float"} ${symbol} chart panel`}
          title={floating ? "Dock panel back into the grid (or drag it onto the grid)" : "Float panel — drag header to move; drag to an edge to snap"}>
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            {floating
              ? <><path d="M12 4v11M7 11l5 5 5-5" /><path d="M4 20h16" /></>
              : <><path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5" /></>}
          </svg>
          {floating ? "Dock" : "Float"}
        </button>
        <button type="button" className="term-x" onClick={() => onRemovePanel(pid)}
          aria-label={`Remove ${symbol} chart panel`} title="Remove chart panel">✕</button>
      </div>
      {klines.length >= 2
        ? <CandleChart key={tf} klines={klines} height={effChartH} adjustable={false} showVolume drawTools
            priceLines={priceLines}
            liveSymbol={symbol} liveApiInterval={apiTf} />
        : <div className="caption" style={{ padding: 12 }}>{error ? `chart error: ${error}` : "loading candles…"}</div>}
      <div className="term-edge-l" title="Drag to resize width · double-click to reset"
        aria-label={`Resize ${symbol} chart width`}
        onPointerDown={makeResizeHandler("w")} onDoubleClick={onResizeDoubleClick} />
      <div className="term-edge-b" title="Drag to resize height · double-click to reset"
        aria-label={`Resize ${symbol} chart height`}
        onPointerDown={makeResizeHandler("h")} onDoubleClick={onResizeDoubleClick} />
      <div className="term-resize term-corner-tl" title="Drag to resize · double-click to reset"
        aria-label={`Resize ${symbol} chart panel (top-left corner)`}
        onPointerDown={makeResizeHandler("tl")} onDoubleClick={onResizeDoubleClick} />
      <div className="term-resize term-corner-tr" title="Drag to resize · double-click to reset"
        aria-label={`Resize ${symbol} chart panel (top-right corner)`}
        onPointerDown={makeResizeHandler("tr")} onDoubleClick={onResizeDoubleClick} />
      <div className="term-resize term-corner-bl" title="Drag to resize · double-click to reset"
        aria-label={`Resize ${symbol} chart panel (bottom-left corner)`}
        onPointerDown={makeResizeHandler("bl")} onDoubleClick={onResizeDoubleClick} />
      <div className="term-resize term-corner-br" title="Drag to resize · double-click to reset"
        aria-label={`Resize ${symbol} chart panel (bottom-right corner)`}
        onPointerDown={makeResizeHandler("br")} onDoubleClick={onResizeDoubleClick} />
    </section>
  );
}

export default function Terminal({ symbols }: { symbols?: string[] }) {
  const universe = symbols && symbols.length ? symbols : ["BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT", "DOGEUSDT", "BNBUSDT", "ADAUSDT", "LINKUSDT", "AVAXUSDT", "NEARUSDT"];
  // Boot once: window list + reconciled panel layout + migrated sizes.
  const [boot] = useState(() => {
    const windows = loadOrder() ?? [...DEFAULT_ORDER];
    return { windows, panels: loadPanels(windows), sizes: loadSizes() };
  });
  const [windows, setWindows] = useState<string[]>(boot.windows);
  const [panels, setPanels] = useState<PanelsState>(boot.panels);
  const [sizes, setSizes] = useState<Record<string, WinSize>>(boot.sizes);
  const [paper, setPaper] = useState<PaperState>(loadPaper);
  // Scalp-bot settings: account/risk global, strategy params per symbol.
  const [botAccount, setBotAccount] = useState<BotAccountSettings>(loadBotAccount);
  const [botConfigs, setBotConfigs] = useState<Record<string, BotSymbolConfig>>(loadBotConfigs);
  const [addSymbol, setAddSymbol] = useState("");
  const [chartSymbol, setChartSymbol] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ id: string; pos: "before" | "after" } | null>(null);
  // Lifted from the DOM windows so "expand" can widen the panel's flex basis.
  const [expandedPanels, setExpandedPanels] = useState<Record<string, boolean>>({});
  const zTopRef = useRef(Math.max(0, ...Object.values(boot.panels.floating).map((f) => f.z)));

  useEffect(() => {
    try { localStorage.setItem(PAPER_KEY, JSON.stringify(paper)); } catch { /* storage full/blocked */ }
  }, [paper]);
  useEffect(() => {
    try { localStorage.setItem(ORDER_KEY, JSON.stringify(windows)); } catch { /* storage full/blocked */ }
  }, [windows]);
  useEffect(() => {
    try { localStorage.setItem(SIZES_KEY, JSON.stringify(sizes)); } catch { /* storage full/blocked */ }
  }, [sizes]);
  useEffect(() => {
    try { localStorage.setItem(PANELS_KEY, JSON.stringify(panels)); } catch { /* storage full/blocked */ }
  }, [panels]);
  useEffect(() => {
    try { localStorage.setItem(BOT_ACCOUNT_KEY, JSON.stringify(botAccount)); } catch { /* storage full/blocked */ }
  }, [botAccount]);
  useEffect(() => {
    try { localStorage.setItem(BOT_CONFIG_KEY, JSON.stringify(botConfigs)); } catch { /* storage full/blocked */ }
  }, [botConfigs]);

  const onBotAccountChange = useCallback((patch: Partial<BotAccountSettings>) => {
    setBotAccount((prev) => sanitizeBotAccount({ ...prev, ...patch }));
  }, []);
  const onBotConfigChangeFor = useCallback((sym: string) => (patch: Partial<BotSymbolConfig>) => {
    setBotConfigs((prev) => ({
      ...prev,
      [sym]: sanitizeBotConfig({ ...(prev[sym] ?? FALLBACK_BOT_CONFIG), ...patch }),
    }));
  }, []);

  // Corner resize commits here; floating panels resize their float box instead.
  const onResize = (id: string, size: WinSize) => {
    if (panels.floating[id]) {
      setPanels((prev) => prev.floating[id]
        ? { ...prev, floating: { ...prev.floating, [id]: { ...prev.floating[id], w: size.w ?? prev.floating[id].w, h: size.h ?? prev.floating[id].h } } }
        : prev);
      return;
    }
    setSizes((prev) => {
      const next = { ...prev };
      if (size.w == null && size.h == null) delete next[id];
      else next[id] = size;
      return next;
    });
  };

  // Drag-to-reorder (grip in the tab strip): drop target = nearest edge of the hovered panel.
  const onDragStart = (e: ReactDragEvent, id: string) => {
    setDragId(id);
    e.dataTransfer.effectAllowed = "move";
    try { e.dataTransfer.setData("text/plain", id); } catch { /* synthetic events */ }
  };
  const onDragOverWin = (e: ReactDragEvent, id: string) => {
    if (!dragId || dragId === id) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const pos = e.clientX - rect.left < rect.width / 2 ? "before" : "after";
    setDropTarget((t) => (t?.id === id && t.pos === pos ? t : { id, pos }));
  };
  const onDropWin = (e: ReactDragEvent, id: string) => {
    e.preventDefault();
    const dragged = dragId;
    const target = dropTarget?.id === id ? dropTarget : null;
    setDragId(null);
    setDropTarget(null);
    if (!dragged || dragged === id || !target) return;
    setPanels((prev) => {
      const without = prev.order.filter((p) => p !== dragged);
      let idx = without.indexOf(id);
      if (idx < 0) return prev;
      if (target.pos === "after") idx += 1;
      without.splice(idx, 0, dragged);
      return { ...prev, order: without };
    });
  };
  const onDragEnd = () => { setDragId(null); setDropTarget(null); };

  /* ---- float / dock ---- */
  const onToggleFloat = (id: string, rect: { w: number; h: number }, layerW?: number) => {
    const cur = panels.floating[id];
    if (cur) {
      // Dock back into its original order slot, keeping the floated size.
      setSizes((prev) => ({ ...prev, [id]: { w: cur.w, h: cur.h } }));
      setPanels((prev) => {
        const floating = { ...prev.floating };
        delete floating[id];
        return { ...prev, floating };
      });
      return;
    }
    const n = Object.keys(panels.floating).length;
    const w = Math.round(Math.min(Math.max(rect.w, 300), 1400));
    const h = Math.round(Math.min(Math.max(rect.h, 200), 1600));
    // Flush inside the workspace width on the right (layer may not exist yet).
    const right = layerW && layerW > 0 ? layerW : window.innerWidth || w + 32;
    const x = Math.max(0, Math.min(16 + (n % 6) * 36, right - w));
    const y = 32 + (n % 6) * 36;
    zTopRef.current += 1;
    setPanels((prev) => ({ ...prev, floating: { ...prev.floating, [id]: { x, y, w, h, z: zTopRef.current } } }));
  };
  const onFloatCommit = (id: string, pos: FloatPos) =>
    setPanels((prev) => prev.floating[id] ? { ...prev, floating: { ...prev.floating, [id]: pos } } : prev);
  // Drag-to-dock: release over the grid docks at the target panel's edge
  // (or the end of the order), keeping the floated size as its grid size.
  const onDropDock = (id: string, size: { w: number; h: number }, targetId: string | null, pos: "before" | "after") => {
    setSizes((prev) => ({ ...prev, [id]: { w: size.w, h: size.h } }));
    setExpandedPanels((prev) => {
      if (!prev[id]) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setPanels((prev) => {
      const floating = { ...prev.floating };
      delete floating[id];
      const order = prev.order.filter((p) => p !== id);
      const idx = targetId ? order.indexOf(targetId) : -1;
      if (idx >= 0) order.splice(pos === "after" ? idx + 1 : idx, 0, id);
      else order.push(id);
      return { ...prev, order, floating };
    });
  };
  const onRaise = (id: string) => {
    const cur = panels.floating[id];
    if (!cur || cur.z >= zTopRef.current) return;
    zTopRef.current += 1;
    const z = zTopRef.current;
    setPanels((prev) => prev.floating[id] ? { ...prev, floating: { ...prev.floating, [id]: { ...prev.floating[id], z } } } : prev);
  };

  /* ---- add / remove panels & windows (kept in sync) ---- */
  const insertAfter = (order: string[], newId: string, afterId: string | null) => {
    if (order.includes(newId)) return order;
    const next = [...order];
    const idx = afterId ? next.indexOf(afterId) : -1;
    if (idx >= 0) next.splice(idx + 1, 0, newId);
    else next.push(newId);
    return next;
  };
  const addWindow = (sym: string) => {
    if (!sym || windows.includes(sym)) return;
    setWindows((w) => [...w, sym]);
    setPanels((prev) => {
      const lastDom = [...prev.order].reverse().find((p) => p.startsWith("dom:"));
      let order = insertAfter(prev.order, panelId("dom", sym), lastDom ?? null);
      const chartCount = order.filter((p) => p.startsWith("chart:")).length;
      if (chartCount < MAX_AUTO_CHARTS) order = insertAfter(order, panelId("chart", sym), panelId("dom", sym));
      return { ...prev, order };
    });
  };
  const removeWindow = (sym: string) => {
    setWindows((w) => (w.length > 1 ? w.filter((x) => x !== sym) : w));
    const ids = [panelId("dom", sym), panelId("chart", sym)];
    setPanels((prev) => {
      const floating = { ...prev.floating };
      ids.forEach((i) => delete floating[i]);
      return { order: prev.order.filter((p) => !ids.includes(p)), floating };
    });
    setSizes((prev) => {
      const next = { ...prev };
      ids.forEach((i) => delete next[i]);
      return next;
    });
  };
  const addChartPanel = (sym: string) => {
    if (!sym || !windows.includes(sym)) return;
    setPanels((prev) => ({ ...prev, order: insertAfter(prev.order, panelId("chart", sym), panelId("dom", sym)) }));
  };
  const removePanel = (id: string) => {
    setPanels((prev) => {
      const floating = { ...prev.floating };
      delete floating[id];
      return { order: prev.order.filter((p) => p !== id), floating };
    });
    setSizes((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
  };
  const resetLayout = () => {
    setPanels(defaultPanels(windows));
    setSizes({});
    setExpandedPanels({});
  };
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const onOpen = (p: PaperPosition) => setPaper((prev) => ({
    ...prev, positions: { ...prev.positions, [p.symbol]: p },
    pending: Object.fromEntries(Object.entries(prev.pending).filter(([k]) => k !== p.symbol)),
  }));
  const onClose = (symbol: string, exit: number, reason: PaperTrade["reason"]) => setPaper((prev) => {
    const pos = prev.positions[symbol];
    if (!pos) return prev;
    const dir = pos.side === "long" ? 1 : -1;
    const pnlUsd = dir * (exit - pos.entry) * pos.qty;
    // Bot trades are fee-netted (entry fee may be maker for bounce limits,
    // exit is taker in this paper engine); manual trades stay gross.
    const exitFeeBps = pos.source === "bot" ? (pos.feeBpsPerSide ?? 5) : 0;
    const entryFeeBps = pos.source === "bot" ? (pos.entryFeeBpsPerSide ?? exitFeeBps) : 0;
    const feeUsd = ((pos.entry * pos.qty * entryFeeBps) + (exit * pos.qty * exitFeeBps)) / 10_000;
    const trade: PaperTrade = {
      id: `${pos.openedAt}-${symbol}`, symbol, side: pos.side, entry: pos.entry, exit,
      qty: pos.qty, notionalUsd: pos.notionalUsd, pnlUsd,
      pnlPct: pos.notionalUsd > 0 ? (pnlUsd / pos.notionalUsd) * 100 : 0,
      reason, closedAt: Date.now(),
      source: pos.source === "bot" ? "bot" : "manual",
      strategy: pos.strategy, feeUsd, pnlNetUsd: pnlUsd - feeUsd,
      riskAmountUsd: pos.riskAmountUsd,
    };
    const positions = { ...prev.positions };
    delete positions[symbol];
    return { ...prev, positions, log: [trade, ...prev.log].slice(0, 200) };
  });
  const onPlacePending = useCallback((p: PendingOrder) => setPaper((prev) => (
    prev.positions[p.symbol] ? prev : { ...prev, pending: { ...prev.pending, [p.symbol]: p } }
  )), []);
  const onCancelPending = (symbol: string) => setPaper((prev) => {
    if (!prev.pending[symbol]) return prev;
    const pending = { ...prev.pending };
    delete pending[symbol];
    return { ...prev, pending };
  });
  const onFillPending = (symbol: string) => setPaper((prev) => {
    const pend = prev.pending[symbol];
    if (!pend || prev.positions[symbol]) return prev;
    const pending = { ...prev.pending };
    delete pending[symbol];
    return {
      ...prev, pending,
      positions: {
        ...prev.positions,
        [symbol]: pend.source === "bot" ? {
          symbol, side: pend.side, entry: pend.price, qty: pend.notionalUsd / pend.price,
          notionalUsd: pend.notionalUsd, slPct: pend.slPct, tpPct: pend.tpPct, openedAt: Date.now(),
          source: "bot", strategy: pend.strategy,
          expiresAt: Date.now() + (pend.maxHoldMs ?? 45_000),
          riskAmountUsd: pend.riskAmountUsd, accountBalanceAtEntry: pend.accountBalanceAtEntry,
          riskPctAtEntry: pend.riskPctAtEntry, feeBpsPerSide: pend.feeBpsPerSide,
          entryFeeBpsPerSide: pend.entryFeeBpsPerSide,
          stopPrice: pend.stopPrice, targetPrice: pend.targetPrice,
          wallPrice: pend.wallPrice, levelPrice: pend.levelPrice,
        } : {
          symbol, side: pend.side, entry: pend.price, qty: pend.notionalUsd / pend.price,
          notionalUsd: pend.notionalUsd, slPct: pend.slPct, tpPct: pend.tpPct, openedAt: Date.now(),
          source: "manual", feeBpsPerSide: 0, entryFeeBpsPerSide: 0,
        },
      },
    };
  });

  const addable = universe.filter((s) => !windows.includes(s));
  const realised = paper.log.reduce((a, t) => a + tradeNetUsd(t), 0);
  // Bot aggregates: net of fees, bot-tagged trades only.
  const botLog = paper.log.filter((t) => t.source === "bot");
  const botRealisedUsd = botLog.reduce((a, t) => a + tradeNetUsd(t), 0);
  const utcDayStart = new Date().setUTCHours(0, 0, 0, 0);
  const botRealisedTodayUsd = botLog
    .filter((t) => t.closedAt >= utcDayStart)
    .reduce((a, t) => a + tradeNetUsd(t), 0);
  const botEffectiveBalanceUsd = effectiveBalanceUsd(botAccount, botRealisedUsd);
  const botOpenRiskUsd = Object.values(paper.positions)
    .filter((p) => p.source === "bot")
    .reduce((a, p) => a + (p.riskAmountUsd ?? 0), 0);
  const botWinRatePct = botLog.length
    ? (botLog.filter((t) => tradeNetUsd(t) > 0).length / botLog.length) * 100
    : null;
  const openCount = Object.keys(paper.positions).length;
  const floatIds = Object.keys(panels.floating);
  const dockedIds = panels.order.filter((id) => !panels.floating[id]);
  const chartTarget = chartSymbol && windows.includes(chartSymbol) ? chartSymbol : windows[0] || "";
  const hasChartPanel = (sym: string) => panels.order.includes(panelId("chart", sym));
  const floatLayerH = Math.max(500, ...floatIds.map((id) => panels.floating[id].y + panels.floating[id].h + 16));

  const renderPanel = (id: string, api: {
    onHeaderPointerDown: (e: React.PointerEvent) => void;
    onLiveBasis: (w: number | null) => void;
  }) => {
    const [kind, sym] = [id.slice(0, id.indexOf(":")), id.slice(id.indexOf(":") + 1)] as [PanelKind, string];
    const floating = !!panels.floating[id];
    const color = CHIP_COLORS[Math.max(0, windows.indexOf(sym)) % CHIP_COLORS.length];
    if (kind === "chart") {
      const f = panels.floating[id];
      const sz = sizes[id];
      return (
        <ChartWindow
          panelId={id}
          symbol={sym}
          color={color}
          position={paper.positions[sym]}
          initialSize={sz}
          floating={floating}
          chartH={f ? Math.max(120, f.h - 27) : sz?.h ? Math.max(120, sz.h - 27) : 205}
          onResize={onResize}
          onRemovePanel={removePanel}
          onDragStart={onDragStart}
          onDragEnd={onDragEnd}
          onToggleFloat={onToggleFloat}
          onHeaderPointerDown={api.onHeaderPointerDown}
          onLiveBasis={api.onLiveBasis}
        />
      );
    }
    return (
      <InstrumentWindow
        panelId={id}
        symbol={sym}
        color={color}
        position={paper.positions[sym]}
        pending={paper.pending[sym]}
        initialSize={sizes[id]}
        floating={floating}
        expanded={!!expandedPanels[id]}
        botConfig={botConfigs[sym] ?? FALLBACK_BOT_CONFIG}
        botAccount={botAccount}
        botEffectiveBalanceUsd={botEffectiveBalanceUsd}
        botRealisedTodayUsd={botRealisedTodayUsd}
        botOpenRiskUsd={botOpenRiskUsd}
        onBotConfigChange={onBotConfigChangeFor(sym)}
        onBotAccountChange={onBotAccountChange}
        onRemove={removeWindow}
        onOpen={onOpen}
        onClose={onClose}
        onPlacePending={onPlacePending}
        onCancelPending={onCancelPending}
        onFillPending={onFillPending}
        onResize={onResize}
        onDragStart={onDragStart}
        onDragEnd={onDragEnd}
        onToggleFloat={onToggleFloat}
        onHeaderPointerDown={api.onHeaderPointerDown}
        onLiveBasis={api.onLiveBasis}
        onExpandedChange={(pid2, v) => setExpandedPanels((prev) => ({ ...prev, [pid2]: v }))}
      />
    );
  };

  const frame = (id: string) => {
    const isChart = id.startsWith("chart:");
    const basis = isChart
      ? sizes[id]?.w ?? 560
      : expandedPanels[id] ? Math.max(760, sizes[id]?.w ?? 380) : sizes[id]?.w ?? 380;
    return (
    <PanelFrame
      key={id}
      panelId={id}
      floating={!!panels.floating[id]}
      pos={panels.floating[id]}
      basis={basis}
      grow={sizes[id]?.w == null}
      dropPos={!panels.floating[id] && dropTarget?.id === id ? dropTarget.pos : null}
      dragging={dragId === id}
      onRaise={onRaise}
      onFloatCommit={onFloatCommit}
      onDropDock={onDropDock}
      onDragOverWin={onDragOverWin}
      onDropWin={onDropWin}
    >
      {(api) => renderPanel(id, api)}
    </PanelFrame>
    );
  };

  return (
    <div className="term-ws">
      {/* menu strip */}
      <div className="term-menu">
        <span className="term-menu-title">TERMINAL</span>
        <select className="input term-menu-select" value={addSymbol || addable[0] || ""}
          onChange={(e) => setAddSymbol(e.target.value)} aria-label="Instrument to add">
          {addable.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
        <button type="button" className="term-menubtn" disabled={addable.length === 0}
          onClick={() => addWindow(addSymbol || addable[0] || "")}>
          + window
        </button>
        <select className="input term-menu-select" value={chartTarget}
          onChange={(e) => setChartSymbol(e.target.value)} aria-label="Chart panel instrument"
          title="Instrument for + chart">
          {windows.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
        <button type="button" className="term-menubtn" disabled={!chartTarget || hasChartPanel(chartTarget)}
          onClick={() => addChartPanel(chartTarget)}
          title={chartTarget && hasChartPanel(chartTarget) ? `${chartTarget} chart already exists` : `Add a chart panel for ${chartTarget}`}>
          + chart
        </button>
        <button type="button" className="term-menubtn" onClick={resetLayout}
          title="Restore default layout: DOM windows, then charts; clears sizes and floating panels">
          Reset layout
        </button>
        <span className="caption">
          Binance USDM · paper {openCount} open · realised ${realised.toFixed(2)} · {dockedIds.length} docked · {floatIds.length} floating
          {botLog.length > 0 && ` · bot ${botLog.length} trades net $${botRealisedUsd.toFixed(2)}${botWinRatePct != null ? ` (${botWinRatePct.toFixed(0)}% win)` : ""}`}
        </span>
        <span className="caption" title="Drag the ⠿ grip to reorder docked panels; Float/Dock button toggles floating; drag a floating panel onto the grid to dock, or to a float-layer edge to snap">
          drag ⠿ to reorder · Float/Dock or drag to grid/edges
        </span>
        <span style={{ flex: 1 }} />
        <span className="term-clock mono">{fmtClock(now)}</span>
      </div>

      {/* unified panel grid: DOM windows + charts, drag ⠿ to reorder */}
      <div className="term-grid2">
        {dockedIds.map((id) => frame(id))}
      </div>

      {/* floating panels: drag headers to move, corner to resize, dock to return */}
      {floatIds.length > 0 && (
        <div className="term-floatlayer" style={{ height: floatLayerH }}>
          <div className="term-floathead">Floating panels · drag header to move · drag onto grid to dock · drag to edge to snap · edges/corner to resize · Dock button returns panel</div>
          {floatIds.map((id) => frame(id))}
        </div>
      )}

      {/* paper log */}
      <div className="term-log">
        <div className="term-log-head">
          <span className="term-menu-title">Paper trade log</span>
          <span className="caption">stored locally · no exchange orders{botLog.length > 0 ? ` · bot PnL is net of fees` : ""}</span>
          <span style={{ flex: 1 }} />
          {paper.log.length > 0 && (
            <button type="button" className="term-menubtn" onClick={() => setPaper((p) => ({ ...p, log: [] }))}>Clear log</button>
          )}
        </div>
        {paper.log.length ? (
          <div className="tbl-wrap">
            <table className="tbl">
              <thead><tr><th>Closed</th><th>Symbol</th><th>Side</th><th>Src</th><th className="r">Entry</th><th className="r">Exit</th><th className="r">Qty</th><th className="r">PnL (net)</th><th className="r">Reason</th></tr></thead>
              <tbody>
                {paper.log.map((t) => {
                  const net = tradeNetUsd(t);
                  const netPct = t.notionalUsd > 0 ? (net / t.notionalUsd) * 100 : 0;
                  return (
                  <tr key={t.id}>
                    <td className="mono muted">{fmtClock(t.closedAt)}</td>
                    <td className="mono">{t.symbol}</td>
                    <td><span className={`chip ${t.side === "long" ? "chip-long" : "chip-short"}`}>{t.side}</span></td>
                    <td><span className="chip" title={t.source === "bot" ? `bot · ${t.strategy ?? BOT_STRATEGY}${t.feeUsd ? ` · fees $${t.feeUsd.toFixed(2)}` : ""}` : "manual"}>{t.source === "bot" ? "bot" : "man"}</span></td>
                    <td className="r mono">{fmtPrice(t.entry)}</td>
                    <td className="r mono">{fmtPrice(t.exit)}</td>
                    <td className="r mono">{fmtNum(t.qty, 4)}</td>
                    <td className="r mono" style={{ color: net >= 0 ? "var(--up)" : "var(--down)" }}>
                      ${net.toFixed(2)} ({netPct.toFixed(2)}%)
                    </td>
                    <td className="r"><span className="chip">{t.reason}</span></td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="caption" style={{ padding: "10px var(--s3)" }}>
            No closed paper trades yet — click BUY/SELL for a market fill, or click a ladder row for a paper limit.
          </div>
        )}
      </div>
    </div>
  );
}
