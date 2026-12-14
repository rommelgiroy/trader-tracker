import type { Kline } from "./api";

/**
 * Pure manual-replay trading engine (no React, no I/O) — the functional core
 * of the FX Replay-style workspace. The caller owns the candle series and the
 * replay clock; this module owns order/position state transitions.
 *
 * Intrabar assumptions (conservative, documented):
 * - a bar is processed only when it closes (`barEnd <= cursorTs`);
 * - gap fills execute at the bar open;
 * - if a bar touches both SL and TP, the SL fills first (same tie-break as
 *   tracker/backtest.py);
 * - a limit filled inside a bar can still be stopped out by the same bar;
 * - market/stop fills take the configured slippage adversely.
 */

export type ReplaySide = "long" | "short";

export const REPLAY_TF_MS: Record<string, number> = {
  "1m": 60_000, "3m": 180_000, "5m": 300_000, "15m": 900_000, "30m": 1_800_000,
  "1h": 3_600_000, "2h": 7_200_000, "4h": 14_400_000, "1d": 86_400_000, "1w": 604_800_000,
};
export const REPLAY_TIMEFRAMES = Object.keys(REPLAY_TF_MS);

export interface ReplayFees { feeBpsPerSide: number; slippageBps: number }

export interface ReplayTp { price: number; pct: number; hit: boolean }

export interface ReplayOrder {
  id: string;
  symbol: string;
  side: ReplaySide;
  kind: "limit" | "stop";
  triggerPrice: number;
  qty: number;
  slPrice: number | null;
  tps: ReplayTp[];
  tag: string;
  placedTs: number;
  status: "pending" | "filled" | "cancelled";
  entryFeeBpsPerSide: number;
  riskAmountUsd: number | null;
}

export interface ReplayPosition {
  id: string;
  symbol: string;
  side: ReplaySide;
  entryPrice: number;
  entryTs: number;
  qtyOriginal: number;
  qtyRemaining: number;
  slPrice: number | null;
  tps: ReplayTp[];
  tag: string;
  riskAmountUsd: number | null;
  riskDistancePrice: number | null;
  plannedRR: number | null;
  entryFeeUsd: number;
  maeUsd: number;
  mfeUsd: number;
  slWidenCount: number;
}

export type ClosedReason = "SL" | "TP" | "manual" | "reverse";

export interface ClosedTrade {
  id: string;
  sessionId: string;
  positionId: string;
  symbol: string;
  side: ReplaySide;
  entryPrice: number;
  exitPrice: number;
  qty: number;
  entryTs: number;
  exitTs: number;
  reason: ClosedReason;
  pnlGrossUsd: number;
  feeUsd: number;
  pnlNetUsd: number;
  riskAmountUsd: number | null;
  rNet: number;
  initialRR: number | null;
  maeR: number | null;
  mfeR: number | null;
  slWidenedCount: number;
  tag: string;
}

export interface ReplayEngineState {
  sessionId: string;
  cursorTs: number;
  nextId: number;
  orders: ReplayOrder[];
  positions: ReplayPosition[];
  closed: ClosedTrade[];
}

export function createEngineState(sessionId: string, cursorTs: number): ReplayEngineState {
  return { sessionId, cursorTs, nextId: 1, orders: [], positions: [], closed: [] };
}

const dirOf = (side: ReplaySide) => (side === "long" ? 1 : -1);
/** Adverse slippage for a fill executed on side `action` ("buy"/"sell"). */
function slipped(price: number, action: "buy" | "sell", bps: number): number {
  if (!(bps > 0) || !(price > 0)) return price;
  const f = bps / 10_000;
  return action === "buy" ? price * (1 + f) : price * (1 - f);
}

interface OpenSpec {
  symbol: string; side: ReplaySide; qty: number; rawFillPrice: number;
  slPrice: number | null; tps: ReplayTp[]; tag: string; nowTs: number;
  entryFeeBpsPerSide: number; riskAmountUsd: number | null;
}

function openPosition(state: ReplayEngineState, spec: OpenSpec, fees: ReplayFees): { state: ReplayEngineState; position: ReplayPosition } {
  const entryPrice = slipped(spec.rawFillPrice, spec.side === "long" ? "buy" : "sell", fees.slippageBps);
  const riskDistancePrice = spec.slPrice != null ? Math.abs(entryPrice - spec.slPrice) : null;
  const plannedRR = riskDistancePrice && spec.tps[0]
    ? Math.abs(spec.tps[0].price - entryPrice) / riskDistancePrice
    : null;
  const position: ReplayPosition = {
    id: `pos-${state.nextId++}`, symbol: spec.symbol, side: spec.side,
    entryPrice, entryTs: spec.nowTs, qtyOriginal: spec.qty, qtyRemaining: spec.qty,
    slPrice: spec.slPrice, tps: spec.tps.map((t) => ({ ...t })),
    tag: spec.tag, riskAmountUsd: spec.riskAmountUsd, riskDistancePrice, plannedRR,
    entryFeeUsd: (entryPrice * spec.qty * spec.entryFeeBpsPerSide) / 10_000,
    maeUsd: 0, mfeUsd: 0, slWidenCount: 0,
  };
  return { state: { ...state, positions: [...state.positions, position] }, position };
}

function closePortion(
  state: ReplayEngineState, pos: ReplayPosition, closeQtyRaw: number,
  rawExitPrice: number, reason: ClosedReason, fees: ReplayFees, nowTs: number,
): { closed: ClosedTrade; remaining: number } {
  const dir = dirOf(pos.side);
  const closeQty = Math.min(Math.max(closeQtyRaw, 0), pos.qtyRemaining);
  const exitPrice = slipped(rawExitPrice, dir === 1 ? "sell" : "buy", fees.slippageBps);
  const pnlGrossUsd = dir * (exitPrice - pos.entryPrice) * closeQty;
  const entryFeeAlloc = pos.qtyOriginal > 0 ? pos.entryFeeUsd * (closeQty / pos.qtyOriginal) : 0;
  const exitFeeUsd = (exitPrice * closeQty * fees.feeBpsPerSide) / 10_000;
  const feeUsd = entryFeeAlloc + exitFeeUsd;
  const risk = pos.riskAmountUsd;
  return {
    remaining: pos.qtyRemaining - closeQty,
    closed: {
      id: `closed-${state.nextId++}`, sessionId: state.sessionId, positionId: pos.id,
      symbol: pos.symbol, side: pos.side, entryPrice: pos.entryPrice, exitPrice,
      qty: closeQty, entryTs: pos.entryTs, exitTs: nowTs, reason,
      pnlGrossUsd, feeUsd, pnlNetUsd: pnlGrossUsd - feeUsd,
      riskAmountUsd: risk, rNet: risk && risk > 0 ? (pnlGrossUsd - feeUsd) / risk : 0,
      initialRR: pos.plannedRR,
      maeR: risk && risk > 0 ? pos.maeUsd / risk : null,
      mfeR: risk && risk > 0 ? pos.mfeUsd / risk : null,
      slWidenedCount: pos.slWidenCount, tag: pos.tag,
    },
  };
}

/** Fill a market order at the given (current) price right now. */
export function placeMarket(
  state: ReplayEngineState, spec: OpenSpec, fees: ReplayFees,
): ReplayEngineState {
  return openPosition(state, spec, fees).state;
}

export function placePending(state: ReplayEngineState, spec: OpenSpec & { kind: "limit" | "stop"; triggerPrice: number }): ReplayEngineState {
  const order: ReplayOrder = {
    id: `ord-${state.nextId++}`, symbol: spec.symbol, side: spec.side, kind: spec.kind,
    triggerPrice: spec.triggerPrice, qty: spec.qty, slPrice: spec.slPrice,
    tps: spec.tps.map((t) => ({ ...t })), tag: spec.tag, placedTs: spec.nowTs,
    status: "pending", entryFeeBpsPerSide: spec.entryFeeBpsPerSide,
    riskAmountUsd: spec.riskAmountUsd,
  };
  return { ...state, orders: [...state.orders, order] };
}

export function cancelOrder(state: ReplayEngineState, orderId: string): ReplayEngineState {
  return {
    ...state,
    orders: state.orders.map((o) => (o.id === orderId && o.status === "pending" ? { ...o, status: "cancelled" as const } : o)),
  };
}

export function modifyOrderTrigger(state: ReplayEngineState, orderId: string, triggerPrice: number): ReplayEngineState {
  return {
    ...state,
    orders: state.orders.map((o) => (o.id === orderId && o.status === "pending" ? { ...o, triggerPrice } : o)),
  };
}

export function modifyPositionBracket(
  state: ReplayEngineState, positionId: string, patch: { slPrice?: number | null; tps?: ReplayTp[] },
): ReplayEngineState {
  return {
    ...state,
    positions: state.positions.map((p) => {
      if (p.id !== positionId) return p;
      const widened = patch.slPrice != null && p.slPrice != null &&
        Math.abs(patch.slPrice - p.entryPrice) > Math.abs(p.slPrice - p.entryPrice) + 1e-12;
      return {
        ...p,
        slPrice: patch.slPrice !== undefined ? patch.slPrice : p.slPrice,
        tps: patch.tps ? patch.tps.map((t) => ({ ...t })) : p.tps,
        slWidenCount: p.slWidenCount + (widened ? 1 : 0),
      };
    }),
  };
}

/** Manual/partial close at a raw price (current replay close or drag price). */
export function closePositionFraction(
  state: ReplayEngineState, positionId: string, fraction: number,
  rawExitPrice: number, reason: ClosedReason, fees: ReplayFees,
): ReplayEngineState {
  const pos = state.positions.find((p) => p.id === positionId);
  if (!pos) return state;
  const qty = pos.qtyRemaining * Math.min(1, Math.max(0, fraction));
  if (!(qty > 0)) return state;
  const { closed, remaining } = closePortion(state, pos, qty, rawExitPrice, reason, fees, state.cursorTs);
  return {
    ...state, nextId: state.nextId + 1,
    closed: [...state.closed, closed],
    positions: remaining > 1e-12
      ? state.positions.map((p) => (p.id === positionId ? { ...p, qtyRemaining: remaining } : p))
      : state.positions.filter((p) => p.id !== positionId),
  };
}

function processBar(state: ReplayEngineState, symbol: string, bar: Kline, fees: ReplayFees): ReplayEngineState {
  let orders = state.orders;
  let positions = state.positions;
  let closed = state.closed;
  let nextId = state.nextId;
  const barEndTs = bar.ts_ms; // journal timestamps use bar start; ordering is by processing sequence

  // 1) Pending fills, nearest trigger to the open first.
  const pending = orders
    .filter((o) => o.status === "pending" && o.symbol === symbol)
    .sort((a, b) => Math.abs(a.triggerPrice - bar.open) - Math.abs(b.triggerPrice - bar.open));
  for (const order of pending) {
    let fillRaw: number | null = null;
    if (order.kind === "limit") {
      if (order.side === "long" && bar.low <= order.triggerPrice) fillRaw = Math.min(order.triggerPrice, bar.open);
      if (order.side === "short" && bar.high >= order.triggerPrice) fillRaw = Math.max(order.triggerPrice, bar.open);
    } else {
      if (order.side === "long" && bar.high >= order.triggerPrice) fillRaw = Math.max(order.triggerPrice, bar.open);
      if (order.side === "short" && bar.low <= order.triggerPrice) fillRaw = Math.min(order.triggerPrice, bar.open);
    }
    if (fillRaw == null) continue;
    const draft: ReplayEngineState = { ...state, nextId, orders, positions, closed };
    const opened = openPosition(draft, {
      symbol, side: order.side, qty: order.qty, rawFillPrice: fillRaw,
      slPrice: order.slPrice, tps: order.tps, tag: order.tag, nowTs: bar.ts_ms,
      entryFeeBpsPerSide: order.entryFeeBpsPerSide, riskAmountUsd: order.riskAmountUsd,
    }, fees);
    nextId = opened.state.nextId;
    positions = opened.state.positions;
    orders = orders.map((o) => (o.id === order.id ? { ...o, status: "filled" as const } : o));
  }

  // 2) Position exits + MAE/MFE.
  const kept: ReplayPosition[] = [];
  for (const pos0 of positions) {
    if (pos0.symbol !== symbol) { kept.push(pos0); continue; }
    let pos: ReplayPosition = { ...pos0, tps: pos0.tps.map((t) => ({ ...t })) };
    const dir = dirOf(pos.side);
    // MAE/MFE from this bar's range (per original qty, gross).
    const adversePx = Math.max(0, dir === 1 ? pos.entryPrice - bar.low : bar.high - pos.entryPrice);
    const favorablePx = Math.max(0, dir === 1 ? bar.high - pos.entryPrice : pos.entryPrice - bar.low);
    pos = {
      ...pos,
      maeUsd: Math.min(pos.maeUsd, -adversePx * pos.qtyOriginal),
      mfeUsd: Math.max(pos.mfeUsd, favorablePx * pos.qtyOriginal),
    };
    const draft: ReplayEngineState = { ...state, nextId, orders, positions, closed };
    const recordClose = (rawExit: number, reason: ClosedReason, qty: number) => {
      const r = closePortion(draft, pos, qty, rawExit, reason, fees, barEndTs);
      nextId = draft.nextId + 1;
      draft.nextId = nextId;
      closed = [...closed, r.closed];
      pos = { ...pos, qtyRemaining: r.remaining };
    };
    const sl = pos.slPrice;
    const slGapped = sl != null && ((dir === 1 && bar.open <= sl) || (dir === -1 && bar.open >= sl));
    if (slGapped && sl != null) {
      recordClose(bar.open, "SL", pos.qtyRemaining);
    } else {
      // Gap-through TPs at the open first, in bracket order.
      for (const tp of pos.tps) {
        if (pos.qtyRemaining <= 1e-12) break;
        if (tp.hit) continue;
        const reachedAtOpen = dir === 1 ? bar.open >= tp.price : bar.open <= tp.price;
        if (reachedAtOpen) {
          recordClose(bar.open, "TP", Math.min(pos.qtyRemaining, (pos.qtyOriginal * tp.pct) / 100));
          tp.hit = true;
        }
      }
      const slTouched = sl != null && (dir === 1 ? bar.low <= sl : bar.high >= sl);
      if (pos.qtyRemaining > 1e-12 && slTouched && sl != null) {
        recordClose(sl, "SL", pos.qtyRemaining); // SL wins the same-bar tie
      } else {
        for (const tp of pos.tps) {
          if (pos.qtyRemaining <= 1e-12) break;
          if (tp.hit) continue;
          const touched = dir === 1 ? bar.high >= tp.price : bar.low <= tp.price;
          if (touched) {
            recordClose(tp.price, "TP", Math.min(pos.qtyRemaining, (pos.qtyOriginal * tp.pct) / 100));
            tp.hit = true;
          }
        }
      }
    }
    if (pos.qtyRemaining > 1e-12) kept.push(pos);
  }
  void barEndTs;
  return { ...state, nextId, orders, positions: kept, closed };
}

export interface ChartSeriesInput { symbol: string; timeframeMs: number; bars: Kline[] }

/**
 * Advance the shared replay clock, processing every bar (across all chart
 * symbols) that closes in (cursorTs, toCursorTs], in close-time order.
 */
export function advanceClock(
  state: ReplayEngineState, series: ChartSeriesInput[], toCursorTs: number, fees: ReplayFees,
): ReplayEngineState {
  if (toCursorTs <= state.cursorTs) return state;
  const events: Array<{ closeTs: number; symbol: string; bar: Kline }> = [];
  for (const s of series) {
    for (const bar of s.bars) {
      const closeTs = bar.ts_ms + s.timeframeMs;
      if (closeTs > state.cursorTs && closeTs <= toCursorTs) events.push({ closeTs, symbol: s.symbol, bar });
    }
  }
  events.sort((a, b) => a.closeTs - b.closeTs || a.symbol.localeCompare(b.symbol));
  let cur = state;
  for (const e of events) cur = processBar(cur, e.symbol, e.bar, fees);
  return { ...cur, cursorTs: toCursorTs };
}

/* ---------------- stats / prop rules / Monte Carlo / insights ---------------- */

export interface ReplayStats {
  trades: number; netUsd: number; winRatePct: number; profitFactor: number | null;
  avgR: number; totalR: number; expectancyUsd: number; maxDrawdownUsd: number;
  avgHoldMs: number; grossWinUsd: number; grossLossUsd: number;
}

export function summarizeTrades(closed: ClosedTrade[], startingBalanceUsd: number): ReplayStats {
  const netUsd = closed.reduce((a, t) => a + t.pnlNetUsd, 0);
  const wins = closed.filter((t) => t.pnlNetUsd > 0);
  const grossWinUsd = wins.reduce((a, t) => a + t.pnlNetUsd, 0);
  const grossLossUsd = closed.filter((t) => t.pnlNetUsd < 0).reduce((a, t) => a + t.pnlNetUsd, 0);
  let equity = startingBalanceUsd, peak = startingBalanceUsd, maxDrawdownUsd = 0;
  for (const t of closed) {
    equity += t.pnlNetUsd;
    peak = Math.max(peak, equity);
    maxDrawdownUsd = Math.max(maxDrawdownUsd, peak - equity);
  }
  const riskTrades = closed.filter((t) => t.riskAmountUsd && t.riskAmountUsd > 0);
  return {
    trades: closed.length, netUsd,
    winRatePct: closed.length ? (wins.length / closed.length) * 100 : 0,
    profitFactor: grossLossUsd < 0 ? grossWinUsd / Math.abs(grossLossUsd) : null,
    avgR: riskTrades.length ? riskTrades.reduce((a, t) => a + t.rNet, 0) / riskTrades.length : 0,
    totalR: closed.reduce((a, t) => a + t.rNet, 0),
    expectancyUsd: closed.length ? netUsd / closed.length : 0,
    maxDrawdownUsd, grossWinUsd, grossLossUsd: Math.abs(grossLossUsd),
    avgHoldMs: closed.length ? closed.reduce((a, t) => a + Math.max(0, t.exitTs - t.entryTs), 0) / closed.length : 0,
  };
}

export interface PropAccountRules {
  startingBalanceUsd: number;
  profitTargetPct: number;
  maxDailyLossPct: number;
  maxDrawdownPct: number;
}

export interface PropStatus {
  status: "active" | "passed" | "failed";
  failedReasons: string[];
  balanceUsd: number;
  totalNetUsd: number;
  todayNetUsd: number;
  peakBalanceUsd: number;
  drawdownNowUsd: number;
  targetUsd: number;
  dailyLimitUsd: number;
  drawdownLimitUsd: number;
  targetProgressPct: number;
}

export function evaluatePropRules(rules: PropAccountRules, journal: ClosedTrade[], nowTs: number): PropStatus {
  const start = rules.startingBalanceUsd;
  const sorted = [...journal].sort((a, b) => a.exitTs - b.exitTs);
  const dayStart = new Date(nowTs).setUTCHours(0, 0, 0, 0);
  let equity = start, peak = start;
  for (const t of sorted) { equity += t.pnlNetUsd; peak = Math.max(peak, equity); }
  const totalNetUsd = equity - start;
  const todayNetUsd = sorted.filter((t) => t.exitTs >= dayStart).reduce((a, t) => a + t.pnlNetUsd, 0);
  const targetUsd = (start * rules.profitTargetPct) / 100;
  const dailyLimitUsd = (start * rules.maxDailyLossPct) / 100;
  const drawdownLimitUsd = (start * rules.maxDrawdownPct) / 100;
  const drawdownNowUsd = peak - equity;
  const failedReasons: string[] = [];
  if (dailyLimitUsd > 0 && todayNetUsd <= -dailyLimitUsd) failedReasons.push("daily loss limit breached");
  if (drawdownLimitUsd > 0 && drawdownNowUsd >= drawdownLimitUsd) failedReasons.push("max (trailing) drawdown breached");
  const status = failedReasons.length ? "failed" : (targetUsd > 0 && totalNetUsd >= targetUsd ? "passed" : "active");
  return {
    status: status as PropStatus["status"], failedReasons,
    balanceUsd: equity, totalNetUsd, todayNetUsd, peakBalanceUsd: peak,
    drawdownNowUsd, targetUsd, dailyLimitUsd, drawdownLimitUsd,
    targetProgressPct: targetUsd > 0 ? Math.min(100, Math.max(0, (totalNetUsd / targetUsd) * 100)) : 0,
  };
}

/** Deterministic RNG for reproducible Monte Carlo runs. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface MonteCarloResult {
  simulations: number;
  horizonTrades: number;
  bustProbPct: number;
  breachProbPct: number | null;
  final: { p5: number; p25: number; p50: number; p75: number; p95: number };
  percentilesByStep: { p5: number[]; p25: number[]; p50: number[]; p75: number[]; p95: number[] };
}

function percentileOf(sortedAsc: number[], q: number): number {
  if (!sortedAsc.length) return 0;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.floor(q * sortedAsc.length)));
  return sortedAsc[idx];
}

/**
 * Bootstrap Monte Carlo over the journal's net $ per trade (resampled with
 * replacement). `bust` = equity reaches $0; `breach` (optional) = drawdown
 * from the running peak reaches `breachDrawdownUsd` at any point.
 */
export function monteCarlo(
  trades: ClosedTrade[],
  opts: { startingBalanceUsd: number; simulations: number; horizonTrades: number; seed: number; breachDrawdownUsd?: number | null },
): MonteCarloResult | null {
  if (!trades.length || !(opts.startingBalanceUsd > 0)) return null;
  const nets = trades.map((t) => t.pnlNetUsd);
  const rng = mulberry32(opts.seed);
  const sims = Math.max(10, Math.round(opts.simulations));
  const horizon = Math.max(1, Math.round(opts.horizonTrades));
  const curves: number[][] = new Array(sims);
  let busts = 0, breaches = 0;
  for (let s = 0; s < sims; s++) {
    let bal = opts.startingBalanceUsd, peak = bal, bust = false, breach = false;
    const curve = new Array<number>(horizon + 1);
    curve[0] = bal;
    for (let i = 1; i <= horizon; i++) {
      bal += nets[Math.floor(rng() * nets.length)];
      curve[i] = bal;
      peak = Math.max(peak, bal);
      if (bal <= 0) bust = true;
      if (opts.breachDrawdownUsd != null && peak - bal >= opts.breachDrawdownUsd) breach = true;
    }
    curves[s] = curve;
    if (bust) busts++;
    if (breach) breaches++;
  }
  const atStep = (step: number) => curves.map((c) => c[step]).sort((a, b) => a - b);
  const finals = atStep(horizon);
  const steps: MonteCarloResult["percentilesByStep"] = { p5: [], p25: [], p50: [], p75: [], p95: [] };
  for (let i = 0; i <= horizon; i++) {
    const col = i === horizon ? finals : atStep(i);
    steps.p5.push(percentileOf(col, 0.05));
    steps.p25.push(percentileOf(col, 0.25));
    steps.p50.push(percentileOf(col, 0.5));
    steps.p75.push(percentileOf(col, 0.75));
    steps.p95.push(percentileOf(col, 0.95));
  }
  return {
    simulations: sims, horizonTrades: horizon,
    bustProbPct: (busts / sims) * 100,
    breachProbPct: opts.breachDrawdownUsd != null ? (breaches / sims) * 100 : null,
    final: {
      p5: percentileOf(finals, 0.05), p25: percentileOf(finals, 0.25),
      p50: percentileOf(finals, 0.5), p75: percentileOf(finals, 0.75), p95: percentileOf(finals, 0.95),
    },
    percentilesByStep: steps,
  };
}

export interface MentorInsight { title: string; detail: string; count: number }

/** Rule-based journal patterns (deterministic Mentor-style checks, no LLM). */
export function mentorInsights(journal: ClosedTrade[]): MentorInsight[] {
  const out: MentorInsight[] = [];
  const sorted = [...journal].sort((a, b) => a.exitTs - b.exitTs);
  if (sorted.length < 5) return out;

  let revenge = 0;
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i - 1].pnlNetUsd < 0 && sorted[i].entryTs - sorted[i - 1].exitTs >= 0 && sorted[i].entryTs - sorted[i - 1].exitTs <= 2 * 3_600_000) revenge++;
  }
  if (revenge >= 3) out.push({ title: "Revenge re-entries", detail: `${revenge} trades opened within 2h of a loss — consider a cool-down after red trades.`, count: revenge });

  const lowRR = sorted.filter((t) => t.initialRR != null && t.initialRR < 1.5).length;
  if (lowRR >= 3) out.push({ title: "Sub-1.5R entries", detail: `${lowRR} trades risked more than 1/1.5 of their first target — check the target placement.`, count: lowRR });

  const slExits = sorted.filter((t) => t.reason === "SL").length;
  if (slExits >= 3) out.push({ title: "Stop-outs dominate", detail: `${slExits} of ${sorted.length} exits were SL — entries may be early or stops tight for the volatility.`, count: slExits });

  const widened = sorted.filter((t) => t.slWidenedCount > 0).length;
  if (widened >= 2) out.push({ title: "Stops widened after entry", detail: `${widened} trades had their stop moved away from entry — planned risk was exceeded.`, count: widened });

  const byKey = (keyOf: (t: ClosedTrade) => string, label: string) => {
    const groups = new Map<string, ClosedTrade[]>();
    for (const t of sorted) {
      const k = keyOf(t);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k)!.push(t);
    }
    let worst: { k: string; g: ClosedTrade[] } | null = null;
    for (const [k, g] of groups) {
      if (g.length < 5) continue;
      if (!worst || g.reduce((a, t) => a + t.pnlNetUsd, 0) / g.length < worst.g.reduce((a, t) => a + t.pnlNetUsd, 0) / worst.g.length) worst = { k, g };
    }
    if (worst) {
      const net = worst.g.reduce((a, t) => a + t.pnlNetUsd, 0);
      const win = (worst.g.filter((t) => t.pnlNetUsd > 0).length / worst.g.length) * 100;
      out.push({ title: label, detail: `Worst ${worst.k}: ${worst.g.length} trades, $${net.toFixed(2)} net, ${win.toFixed(0)}% win — review or drop this slice.`, count: worst.g.length });
    }
  };
  byKey((t) => t.symbol, "Weakest symbol");
  byKey((t) => `${String(new Date(t.entryTs).getUTCHours()).padStart(2, "0")}:00 UTC`, "Weakest hour");

  const byDay = new Map<string, number>();
  for (const t of sorted) {
    const d = new Date(t.entryTs).toISOString().slice(0, 10);
    byDay.set(d, (byDay.get(d) ?? 0) + 1);
  }
  const heavyDays = [...byDay.values()].filter((n) => n >= 10).length;
  if (heavyDays >= 2) out.push({ title: "Overtrading days", detail: `${heavyDays} days had ≥10 entries — frequency spikes usually precede drawdown days.`, count: heavyDays });

  return out;
}
