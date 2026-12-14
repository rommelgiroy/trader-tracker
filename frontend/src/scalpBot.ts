import type { OrderBookData, TapeTrade } from "./api";

/**
 * Pure order-book scalp-bot logic for the Terminal (no React, no I/O).
 *
 * Inputs are the normalized shapes the backend already produces
 * (`tracker/ccxt_client._norm_order_book` / `tracker/book_stream.norm_agg_trade`):
 * a full-depth OrderBookData plus the aggTrade tape.
 *
 * Three strategy modes, all driven through the same evaluation shape:
 * - `imbalance_tape` (legacy): trade with top-of-book imbalance + tape delta.
 * - `level_bounce` (Setup A): a large resting wall holds while aggressive
 *   tape gets absorbed against it → resting *limit* entry one tick in front
 *   of the wall, stop just beyond the wall. A vanishing wall = spoof → cancel.
 * - `breakout` (Setup B): a repeatedly-tested level clears (wall eaten, thin
 *   beyond) on a burst of aggressive tape → *market* entry after the break
 *   holds, stop back inside the level.
 * - `levels_both` runs A and B together (a resting bounce limit blocks a
 *   breakout entry while it works, via the one-pending-per-symbol rule).
 *
 * Level setups are stateful: `BotTrackerState` remembers wall age/persistence/
 * refills, absorption at a price, and level touch counts across ticks. The
 * caller keeps the returned tracker in a ref and feeds it back each tick.
 *
 * Execution is not in here. `evaluateBot` returns an intent (market or limit,
 * with explicit stop/target prices); `sizeBotPosition` turns account+risk
 * settings into a quantity. The Terminal paper engine consumes both today; a
 * future live executor can consume the same shapes unchanged.
 */

export type BotSide = "long" | "short";
export type BotStrategyMode = "levels_both" | "level_bounce" | "breakout" | "imbalance_tape";
/**
 * Bot timeframe: a time-scale profile, not a candle source. "tick" is the
 * stream-native behaviour (×1); candle TFs scale every strategy time window
 * (absorption, burst, level lookback, wall age, confirm/hold, velocity and
 * momentum windows) by tfSeconds/60. Explicit lifetimes (max hold, cooldown,
 * limit TTL) are never scaled — they stay exactly what the user set.
 */
export type BotTimeframe = "tick" | "1m" | "5m" | "15m" | "1h" | "4h";
export const BOT_TIMEFRAMES: Array<{ id: BotTimeframe; label: string }> = [
  { id: "tick", label: "Tick (stream)" },
  { id: "1m", label: "1m" },
  { id: "5m", label: "5m" },
  { id: "15m", label: "15m" },
  { id: "1h", label: "1h" },
  { id: "4h", label: "4h" },
];
export function timeframeScale(tf: BotTimeframe | undefined): number {
  switch (tf) {
    case "5m": return 5;
    case "15m": return 15;
    case "1h": return 60;
    case "4h": return 240;
    default: return 1; // tick and 1m
  }
}
export interface BotTimeframeProfile {
  scale: number;
  absorbWindowSec: number;
  burstWindowSec: number;
  levelLookbackSec: number;
  wallMinAgeMs: number;
  confirmMs: number;
  breakHoldMs: number;
  velocityWindowSec: number;
  momentumWindowSec: number;
  /** Mid-history retention the caller should keep (ms). */
  historyHorizonMs: number;
}
/** Effective (scaled) strategy windows for a config at its timeframe. */
export function botTimeframeProfile(config: BotSymbolConfig): BotTimeframeProfile {
  const scale = timeframeScale(config.timeframe);
  const velocityWindowSec = 3 * scale;
  const burstWindowSec = config.burstWindowSec * scale;
  const momentumWindowSec = 10 * scale;
  return {
    scale,
    absorbWindowSec: config.absorbWindowSec * scale,
    burstWindowSec,
    levelLookbackSec: config.levelLookbackSec * scale,
    wallMinAgeMs: config.wallMinAgeMs * scale,
    confirmMs: config.confirmMs * scale,
    breakHoldMs: config.breakHoldMs * scale,
    velocityWindowSec,
    momentumWindowSec,
    historyHorizonMs: Math.max(30, momentumWindowSec, velocityWindowSec, burstWindowSec) * 1000,
  };
}

/** Global paper-account settings (shared by every Terminal window). */
export interface BotAccountSettings {
  /** Paper account balance the bot sizes from (live trading would use real equity). */
  accountBalanceUsd: number;
  /** Risk budget per trade, % of the effective balance. */
  riskPct: number;
  /** "risk" = size from riskPct + SL distance; "fixed" = fixed notional. */
  sizingMode: "risk" | "fixed";
  fixedNotionalUsd: number;
  /** Notional cap as a multiple of the effective balance; 0 = uncapped. */
  maxLeverage: number;
  /** Size from balance + realised bot PnL (compounding) instead of the static balance. */
  useLiveEquity: boolean;
  /** Stop new entries for the UTC day after this % loss (of starting balance); 0 = off. */
  dailyLossLimitPct: number;
  /** Refuse entries that would push total open bot risk above this % of balance; 0 = off. */
  maxOpenRiskPct: number;
}

export const DEFAULT_BOT_ACCOUNT: BotAccountSettings = {
  accountBalanceUsd: 10_000,
  riskPct: 0.5,
  sizingMode: "risk",
  fixedNotionalUsd: 1_000,
  maxLeverage: 5,
  useLiveEquity: false,
  dailyLossLimitPct: 3,
  maxOpenRiskPct: 2,
};

/** Per-symbol strategy settings (each Terminal window keeps its own). */
export interface BotSymbolConfig {
  enabled: boolean;
  strategyMode: BotStrategyMode;
  /** Time-scale profile for strategy windows (see BotTimeframe). */
  timeframe: BotTimeframe;
  /* --- legacy imbalance_tape mode --- */
  /** Bid share of top-N depth that counts as pressure (e.g. 65 = 65% bid-heavy). */
  imbalancePct: number;
  topLevels: number;
  /** Aggressive tape delta required, % (e.g. 30 = buy notional exceeds sell by 30% of tape). */
  tapeDeltaPct: number;
  /** Minimum total tape notional in the 10s window before trading ($). */
  minTapeUsd: number;
  /** Widest spread allowed, % of mid (0.04% = 4 bps). Also gates the level modes. */
  maxSpreadPct: number;
  /** Setup must persist this long before entry (ms) — flicker/spoof filter (legacy mode). */
  confirmMs: number;
  /** Veto entries after mid already moved this far in 10s (bps) — anti-chase (legacy mode). */
  antiChaseBps: number;
  /** Exit distances (% of entry) for the legacy mode. SL distance also drives risk sizing. */
  slPct: number;
  tpPct: number;
  /* --- level modes (bounce + breakout) --- */
  /** A wall qualifies when its notional is this multiple of the median neighbour level. */
  wallMultiple: number;
  /** Absolute notional floor for a qualifying wall ($). */
  minWallUsd: number;
  /** Wall must have been present at least this long before it is trusted (ms). */
  wallMinAgeMs: number;
  /** Price must be within this distance of the wall/level to arm a setup (bps). */
  levelProximityBps: number;
  /** Aggressive notional that must trade *at* the wall price (absorption, $). */
  minAbsorbUsd: number;
  absorbWindowSec: number;
  /** Veto a bounce when price approaches the wall faster than this (bps/sec); 0 = off. */
  maxApproachBpsPerSec: number;
  /** Stop buffer beyond the wall / back inside the level (ticks). */
  stopBufferTicks: number;
  /** Limit entry distance in front of the wall (ticks; bounce mode). */
  limitFrontTicks: number;
  /** Resting bounce limit lifetime (sec); cancelled on expiry or wall pull. */
  limitTtlSec: number;
  /** Minimum net reward/risk after fees required to trade (0 = off). */
  minRewardRisk: number;
  /** Target distance as a multiple of the stop distance (R). */
  tpR: number;
  /** Breakout: times the level must have been tested before it can break. */
  minLevelTouches: number;
  /** Breakout: touch memory lifetime (sec). */
  levelLookbackSec: number;
  /** Breakout: burst window (sec) for the tape-speed test. */
  burstWindowSec: number;
  /** Breakout: directional tape delta required inside the burst window (%). */
  burstDeltaPct: number;
  /** Breakout: minimum directional burst notional ($). */
  minBurstUsd: number;
  /** Tape acceleration (recent rate ÷ prior rate) required for a burst / fast-approach veto; 0 = off. */
  burstAccelRatio: number;
  /** Breakout: % of the level's peak qty that must have cleared. */
  wallClearPct: number;
  /** Breakout: max cumulative notional within `beyondBps` past the level ($); 0 = off. */
  maxBeyondUsd: number;
  beyondBps: number;
  /** Breakout: price must hold beyond the level this long before entry (ms). */
  breakHoldMs: number;
  /** Breakout: minimum directional mid velocity through the level (bps/sec); 0 = off. */
  minBreakVelocityBpsPerSec: number;
  /** Assumed maker fee for limit entries (bps/side); market entries/exits use feeBpsPerSide. */
  entryMakerFeeBps: number;
  /* --- common --- */
  /** Auto-close bot positions after this many seconds. */
  maxHoldSec: number;
  /** No re-entry for this long after a bot position closes. */
  cooldownSec: number;
  /** Assumed taker (exit / market-entry) fee per side (bps); netted from bot PnL and included in sizing. */
  feeBpsPerSide: number;
}

export const defaultBotConfig = (): BotSymbolConfig => ({
  enabled: false,
  strategyMode: "levels_both",
  timeframe: "tick",
  imbalancePct: 65,
  topLevels: 10,
  tapeDeltaPct: 30,
  minTapeUsd: 25_000,
  maxSpreadPct: 0.04,
  confirmMs: 400,
  antiChaseBps: 12,
  slPct: 0.12,
  tpPct: 0.2,
  wallMultiple: 3,
  minWallUsd: 100_000,
  wallMinAgeMs: 3_000,
  levelProximityBps: 20,
  minAbsorbUsd: 50_000,
  absorbWindowSec: 10,
  maxApproachBpsPerSec: 8,
  stopBufferTicks: 3,
  limitFrontTicks: 1,
  limitTtlSec: 60,
  minRewardRisk: 1.5,
  tpR: 2.0,
  minLevelTouches: 3,
  levelLookbackSec: 180,
  burstWindowSec: 3,
  burstDeltaPct: 60,
  minBurstUsd: 25_000,
  burstAccelRatio: 2,
  wallClearPct: 70,
  maxBeyondUsd: 500_000,
  beyondBps: 15,
  breakHoldMs: 400,
  minBreakVelocityBpsPerSec: 2,
  entryMakerFeeBps: 2,
  maxHoldSec: 45,
  cooldownSec: 15,
  feeBpsPerSide: 5,
});

const num = (v: unknown, fallback: number): number => {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
};
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

/** Coerce untrusted persisted JSON into a valid account setting object. */
export function sanitizeBotAccount(v: unknown): BotAccountSettings {
  const o = (v && typeof v === "object" ? v : {}) as Partial<BotAccountSettings>;
  return {
    accountBalanceUsd: clamp(num(o.accountBalanceUsd, DEFAULT_BOT_ACCOUNT.accountBalanceUsd), 0, 1e9),
    riskPct: clamp(num(o.riskPct, DEFAULT_BOT_ACCOUNT.riskPct), 0, 10),
    sizingMode: o.sizingMode === "fixed" ? "fixed" : "risk",
    fixedNotionalUsd: clamp(num(o.fixedNotionalUsd, DEFAULT_BOT_ACCOUNT.fixedNotionalUsd), 0, 1e8),
    maxLeverage: clamp(num(o.maxLeverage, DEFAULT_BOT_ACCOUNT.maxLeverage), 0, 125),
    useLiveEquity: o.useLiveEquity === true,
    dailyLossLimitPct: clamp(num(o.dailyLossLimitPct, DEFAULT_BOT_ACCOUNT.dailyLossLimitPct), 0, 20),
    maxOpenRiskPct: clamp(num(o.maxOpenRiskPct, DEFAULT_BOT_ACCOUNT.maxOpenRiskPct), 0, 20),
  };
}

/** Coerce untrusted persisted JSON into a valid per-symbol bot config. */
export function sanitizeBotConfig(v: unknown): BotSymbolConfig {
  const d = defaultBotConfig();
  const o = (v && typeof v === "object" ? v : {}) as Partial<BotSymbolConfig>;
  const top = num(o.topLevels, d.topLevels);
  const mode = o.strategyMode;
  return {
    enabled: o.enabled === true,
    strategyMode: mode === "level_bounce" || mode === "breakout" || mode === "imbalance_tape" ? mode : "levels_both",
    timeframe: (["tick", "1m", "5m", "15m", "1h", "4h"] as BotTimeframe[]).includes(o.timeframe as BotTimeframe) ? (o.timeframe as BotTimeframe) : "tick",
    imbalancePct: clamp(num(o.imbalancePct, d.imbalancePct), 50, 95),
    topLevels: top <= 5 ? 5 : top <= 10 ? 10 : 20,
    tapeDeltaPct: clamp(num(o.tapeDeltaPct, d.tapeDeltaPct), 0, 100),
    minTapeUsd: clamp(num(o.minTapeUsd, d.minTapeUsd), 0, 1e9),
    maxSpreadPct: clamp(num(o.maxSpreadPct, d.maxSpreadPct), 0.001, 1),
    confirmMs: clamp(num(o.confirmMs, d.confirmMs), 0, 5_000),
    antiChaseBps: clamp(num(o.antiChaseBps, d.antiChaseBps), 0, 500),
    slPct: clamp(num(o.slPct, d.slPct), 0.01, 5),
    tpPct: clamp(num(o.tpPct, d.tpPct), 0.01, 10),
    wallMultiple: clamp(num(o.wallMultiple, d.wallMultiple), 1, 20),
    minWallUsd: clamp(num(o.minWallUsd, d.minWallUsd), 0, 1e9),
    wallMinAgeMs: clamp(num(o.wallMinAgeMs, d.wallMinAgeMs), 0, 60_000),
    levelProximityBps: clamp(num(o.levelProximityBps, d.levelProximityBps), 0.5, 500),
    minAbsorbUsd: clamp(num(o.minAbsorbUsd, d.minAbsorbUsd), 0, 1e9),
    absorbWindowSec: clamp(num(o.absorbWindowSec, d.absorbWindowSec), 2, 60),
    maxApproachBpsPerSec: clamp(num(o.maxApproachBpsPerSec, d.maxApproachBpsPerSec), 0, 500),
    stopBufferTicks: clamp(num(o.stopBufferTicks, d.stopBufferTicks), 0, 1_000),
    limitFrontTicks: clamp(num(o.limitFrontTicks, d.limitFrontTicks), 0, 100),
    limitTtlSec: clamp(num(o.limitTtlSec, d.limitTtlSec), 5, 3_600),
    minRewardRisk: clamp(num(o.minRewardRisk, d.minRewardRisk), 0, 10),
    tpR: clamp(num(o.tpR, d.tpR), 0.1, 20),
    minLevelTouches: Math.round(clamp(num(o.minLevelTouches, d.minLevelTouches), 1, 20)),
    levelLookbackSec: clamp(num(o.levelLookbackSec, d.levelLookbackSec), 30, 1_800),
    burstWindowSec: clamp(num(o.burstWindowSec, d.burstWindowSec), 1, 15),
    burstDeltaPct: clamp(num(o.burstDeltaPct, d.burstDeltaPct), 0, 100),
    minBurstUsd: clamp(num(o.minBurstUsd, d.minBurstUsd), 0, 1e9),
    burstAccelRatio: clamp(num(o.burstAccelRatio, d.burstAccelRatio), 0, 20),
    wallClearPct: clamp(num(o.wallClearPct, d.wallClearPct), 0, 100),
    maxBeyondUsd: clamp(num(o.maxBeyondUsd, d.maxBeyondUsd), 0, 1e9),
    beyondBps: clamp(num(o.beyondBps, d.beyondBps), 1, 200),
    breakHoldMs: clamp(num(o.breakHoldMs, d.breakHoldMs), 0, 5_000),
    minBreakVelocityBpsPerSec: clamp(num(o.minBreakVelocityBpsPerSec, d.minBreakVelocityBpsPerSec), 0, 500),
    entryMakerFeeBps: clamp(num(o.entryMakerFeeBps, d.entryMakerFeeBps), 0, 50),
    maxHoldSec: clamp(num(o.maxHoldSec, d.maxHoldSec), 5, 3_600),
    cooldownSec: clamp(num(o.cooldownSec, d.cooldownSec), 0, 600),
    feeBpsPerSide: clamp(num(o.feeBpsPerSide, d.feeBpsPerSide), 0, 50),
  };
}

/** Balance the bot may size from right now. */
export function effectiveBalanceUsd(account: BotAccountSettings, botRealisedNetUsd: number): number {
  const base = account.useLiveEquity ? account.accountBalanceUsd + botRealisedNetUsd : account.accountBalanceUsd;
  return Math.max(0, base);
}

export interface BotSizing {
  qty: number;
  notionalUsd: number;
  /** What an SL hit actually loses, fees included (positive $ amount). */
  slLossUsd: number;
  effectiveRiskPct: number;
  estFeeRoundTripUsd: number;
  /** Gross / net $ at the TP distance (net = gross − estimated round-trip fees). */
  tpGrossUsd: number;
  tpNetUsd: number;
  capped: boolean;
  cappedReason: string | null;
}

/**
 * Size a position from account + risk settings. The fee load is inside the
 * risk budget (denominator = SL distance + round-trip fee distance), so an
 * uncapped SL hit loses exactly `riskPct` of the effective balance. The
 * leverage cap can only shrink the trade below that budget.
 * `entryFeeBpsPerSide` defaults to the exit fee (`feeBpsPerSide`) when omitted.
 */
export function sizeBotPosition(input: {
  entry: number;
  account: BotAccountSettings;
  effectiveBalanceUsd: number;
  slPct: number;
  tpPct: number;
  feeBpsPerSide: number;
  entryFeeBpsPerSide?: number;
}): BotSizing | null {
  const { entry, account, effectiveBalanceUsd: balance, slPct, tpPct, feeBpsPerSide } = input;
  const entryFeeBps = input.entryFeeBpsPerSide ?? feeBpsPerSide;
  if (!(entry > 0) || !(slPct > 0) || !(balance > 0)) return null;
  const feeFracRoundTrip = (entryFeeBps + feeBpsPerSide) / 10_000;
  const riskDistPrice = entry * (slPct / 100);
  const feeDistPrice = entry * feeFracRoundTrip;

  let desiredNotional: number;
  if (account.sizingMode === "fixed") {
    desiredNotional = account.fixedNotionalUsd;
  } else {
    const riskBudget = (balance * account.riskPct) / 100;
    desiredNotional = (riskBudget / (riskDistPrice + feeDistPrice)) * entry;
  }
  if (!(desiredNotional > 0)) return null;

  const capNotional = account.maxLeverage > 0 ? balance * account.maxLeverage : Infinity;
  const capped = desiredNotional > capNotional;
  const notionalUsd = capped ? capNotional : desiredNotional;
  const qty = notionalUsd / entry;
  const estFeeRoundTripUsd = notionalUsd * feeFracRoundTrip;
  const slLossUsd = qty * (riskDistPrice + feeDistPrice);
  const tpGrossUsd = notionalUsd * (tpPct / 100);
  return {
    qty,
    notionalUsd,
    slLossUsd,
    effectiveRiskPct: balance > 0 ? (slLossUsd / balance) * 100 : 0,
    estFeeRoundTripUsd,
    tpGrossUsd,
    tpNetUsd: tpGrossUsd - estFeeRoundTripUsd,
    capped,
    cappedReason: capped
      ? `capped at ${account.maxLeverage}× leverage ($${Math.round(capNotional).toLocaleString("en-US")})`
      : null,
  };
}

export interface MidPoint { ts_ms: number; mid: number }

export interface BotFeatures {
  mid: number;
  spreadPct: number;
  spreadBps: number;
  /** Bid share of the top-N depth, % (50 = balanced). */
  imbalancePct: number | null;
  microprice: number | null;
  micropriceBiasBps: number | null;
  tapeBuyUsd10s: number;
  tapeSellUsd10s: number;
  tapeTotalUsd10s: number;
  /** (buy − sell) / total × 100 over 10s; +100 = all buys. */
  tapeDeltaPct10s: number;
  tapeDeltaPct30s: number;
  /** Mid move over the available history up to 10s (bps, signed). */
  momentumBps10s: number;
  tapeTrades10s: number;
}

export function computeBotFeatures(
  book: OrderBookData,
  trades: TapeTrade[],
  nowMs: number,
  midHistory: MidPoint[],
  topLevels: number,
  windowScale = 1,
): BotFeatures | null {
  const mid = book.mid_price;
  if (mid == null || !(mid > 0)) return null;

  const topNotional = (levels: { notional: number }[]) =>
    levels.slice(0, topLevels).reduce((a, l) => a + l.notional, 0);
  const bidTop = topNotional(book.bids);
  const askTop = topNotional(book.asks);
  const imbalancePct = bidTop + askTop > 0 ? (bidTop / (bidTop + askTop)) * 100 : null;

  let microprice: number | null = null;
  let micropriceBiasBps: number | null = null;
  if (book.best_bid != null && book.best_ask != null && book.bids[0] && book.asks[0]) {
    const bq = book.bids[0].qty;
    const aq = book.asks[0].qty;
    if (bq + aq > 0) {
      microprice = (book.best_ask * bq + book.best_bid * aq) / (bq + aq);
      micropriceBiasBps = ((microprice - mid) / mid) * 10_000;
    }
  }

  const windowStats = (windowMs: number) => {
    let buy = 0, sell = 0, n = 0;
    for (const t of trades) {
      if (t.ts_ms < nowMs - windowMs) continue;
      n++;
      if (t.side === "buy") buy += t.notional; else sell += t.notional;
    }
    const total = buy + sell;
    return { buy, sell, total, n, deltaPct: total > 0 ? ((buy - sell) / total) * 100 : 0 };
  };
  const w10 = windowStats(10_000 * windowScale);
  const w30 = windowStats(30_000 * windowScale);

  let momentumBps10s = 0;
  const pts = midHistory.filter((p) => p.ts_ms >= nowMs - 10_000 * windowScale && p.ts_ms <= nowMs + 1_000);
  if (pts.length >= 2) {
    const oldest = pts[0];
    if (oldest.mid > 0 && nowMs - oldest.ts_ms >= 1_000) {
      momentumBps10s = ((mid - oldest.mid) / oldest.mid) * 10_000;
    }
  }

  const spreadPct = book.spread_pct ?? (book.spread != null ? (book.spread / mid) * 100 : 0);
  return {
    mid,
    spreadPct,
    spreadBps: spreadPct * 100,
    imbalancePct,
    microprice,
    micropriceBiasBps,
    tapeBuyUsd10s: w10.buy,
    tapeSellUsd10s: w10.sell,
    tapeTotalUsd10s: w10.total,
    tapeDeltaPct10s: w10.deltaPct,
    tapeDeltaPct30s: w30.deltaPct,
    momentumBps10s,
    tapeTrades10s: w10.n,
  };
}

/* ---------------- book structure helpers (level modes) ---------------- */

/** Smallest positive gap between adjacent ladder prices; exchange tick when the book is dense. */
export function tickSize(book: OrderBookData): number {
  let tick = Infinity;
  for (const levels of [book.bids, book.asks]) {
    for (let i = 1; i < levels.length; i++) {
      const d = Math.abs(levels[i].price - levels[i - 1].price);
      if (d > 0 && d < tick) tick = d;
    }
  }
  if (!Number.isFinite(tick)) {
    const mid = book.mid_price ?? 0;
    tick = mid > 0 ? mid * 0.0001 : 0.01;
  }
  return Number(tick.toFixed(8));
}

/** Snap a price onto the tick grid (kills float dust like 99990.00000001). */
export function fixToTick(price: number, tick: number): number {
  if (!(tick > 0)) return price;
  let dec = 0;
  while (dec < 8 && Math.abs(tick * 10 ** dec - Math.round(tick * 10 ** dec)) > 1e-9) dec++;
  return Number((Math.round(price / tick) * tick).toFixed(dec));
}

export interface BigOrder {
  side: "bid" | "ask";
  price: number;
  qty: number;
  notional: number;
  /** Notional ÷ median notional of the surrounding levels. */
  ratio: number;
  distanceBps: number;
  ticksFromMid: number;
}

function median(xs: number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * Resting orders that dwarf their neighbours: notional ≥ `multiple` × the
 * median notional of the ±`neighborCount` levels around them, and ≥ `minNotionalUsd`.
 */
export function detectBigOrders(
  book: OrderBookData,
  opts: { multiple: number; minNotionalUsd: number; neighborCount?: number },
): BigOrder[] {
  const tick = tickSize(book);
  const mid = book.mid_price ?? 0;
  const n = opts.neighborCount ?? 10;
  const out: BigOrder[] = [];
  for (const side of ["bid", "ask"] as const) {
    const levels = side === "bid" ? book.bids : book.asks;
    for (let i = 0; i < levels.length; i++) {
      const l = levels[i];
      if (!(l.notional >= opts.minNotionalUsd) || !(l.notional > 0)) continue;
      const neighbours: number[] = [];
      for (let j = Math.max(0, i - n); j <= Math.min(levels.length - 1, i + n); j++) {
        if (j !== i) neighbours.push(levels[j].notional);
      }
      const med = median(neighbours);
      if (!(med > 0)) continue;
      const ratio = l.notional / med;
      if (ratio < opts.multiple) continue;
      out.push({
        side, price: l.price, qty: l.qty, notional: l.notional, ratio,
        distanceBps: mid > 0 ? (Math.abs(mid - l.price) / mid) * 10_000 : 0,
        ticksFromMid: tick > 0 ? Math.abs(mid - l.price) / tick : 0,
      });
    }
  }
  return out.sort((a, b) => b.notional - a.notional);
}

export interface TapeAtPrice {
  buyUsd: number; sellUsd: number; totalUsd: number; deltaPct: number; count: number;
  /** Adverse excursion beyond the price: for a bid wall, how far trades printed below it (bps). */
  penetrationBps: number;
}

/** Executed volume at (within a tick and a half of) one price over a window. */
export function tapeAtPrice(
  trades: TapeTrade[], price: number, tick: number, nowMs: number, windowMs: number, mid: number,
): TapeAtPrice {
  let buy = 0, sell = 0, count = 0;
  let minPx = Infinity, maxPx = -Infinity;
  const tol = Math.max(tick * 1.5, price * 1e-9);
  for (const t of trades) {
    if (t.ts_ms < nowMs - windowMs) continue;
    if (Math.abs(t.price - price) <= tol) {
      count++;
      if (t.side === "buy") buy += t.notional; else sell += t.notional;
      if (t.price < minPx) minPx = t.price;
      if (t.price > maxPx) maxPx = t.price;
    }
  }
  const total = buy + sell;
  return {
    buyUsd: buy, sellUsd: sell, totalUsd: total,
    deltaPct: total > 0 ? ((buy - sell) / total) * 100 : 0, count,
    penetrationBps: 0, // filled by caller with the directional excursion below
    ...(mid > 0 ? {} : {}),
  };
}

/** Cumulative notional resting within `beyondBps` past a level ("room to run" test). */
export function depthBeyond(
  book: OrderBookData, levelPrice: number, direction: "up" | "down", beyondBps: number,
): number {
  let sum = 0;
  if (direction === "up") {
    const cap = levelPrice * (1 + beyondBps / 10_000);
    for (const l of book.asks) if (l.price > levelPrice && l.price <= cap) sum += l.notional;
  } else {
    const cap = levelPrice * (1 - beyondBps / 10_000);
    for (const l of book.bids) if (l.price < levelPrice && l.price >= cap) sum += l.notional;
  }
  return sum;
}

/** Net reward/risk of a bracket after round-trip fees (per-unit distances). */
export function netRewardRisk(
  entry: number, stop: number, target: number, entryFeeBps: number, exitFeeBps: number,
): number {
  const riskDist = Math.abs(entry - stop);
  const rewardDist = Math.abs(target - entry);
  const feeDist = entry * ((entryFeeBps + exitFeeBps) / 10_000);
  const denom = riskDist + feeDist;
  return denom > 0 ? (rewardDist - feeDist) / denom : 0;
}

/** Signed mid velocity (bps/sec) over the trailing window; 0 without enough history. */
export function midVelocityBpsPerSec(midHistory: MidPoint[], nowMs: number, windowMs: number): number {
  const pts = midHistory.filter((p) => p.ts_ms >= nowMs - windowMs && p.ts_ms <= nowMs + 1_000);
  if (pts.length < 2) return 0;
  const first = pts[0];
  const last = pts[pts.length - 1];
  const spanSec = (last.ts_ms - first.ts_ms) / 1000;
  if (spanSec < 0.5 || !(first.mid > 0)) return 0;
  return ((last.mid - first.mid) / first.mid) * 10_000 / spanSec;
}

export interface TapeRates {
  recentUsd: number; recentDeltaPct: number; recentBuyUsd: number; recentSellUsd: number;
  recentRatePerSec: number; priorRatePerSec: number;
  /** recent rate ÷ prior rate (Infinity when prior is 0 and recent > 0). */
  ratio: number;
}

/** Recent-vs-prior tape speed for burst/acceleration tests. */
export function tapeRates(trades: TapeTrade[], nowMs: number, recentSec: number, priorSec: number): TapeRates {
  let buy = 0, sell = 0, prior = 0;
  const rStart = nowMs - recentSec * 1000;
  const pStart = nowMs - (recentSec + priorSec) * 1000;
  for (const t of trades) {
    if (t.ts_ms >= rStart) { if (t.side === "buy") buy += t.notional; else sell += t.notional; }
    else if (t.ts_ms >= pStart) prior += t.notional;
  }
  const recentUsd = buy + sell;
  const recentRate = recentUsd / Math.max(recentSec, 0.001);
  const priorRate = prior / Math.max(priorSec, 0.001);
  return {
    recentUsd, recentBuyUsd: buy, recentSellUsd: sell,
    recentDeltaPct: recentUsd > 0 ? ((buy - sell) / recentUsd) * 100 : 0,
    recentRatePerSec: recentRate, priorRatePerSec: priorRate,
    ratio: priorRate > 0 ? recentRate / priorRate : recentUsd > 0 ? Infinity : 0,
  };
}

/* ---------------- level tracker ---------------- */

export interface TrackedWall {
  key: string;
  side: "bid" | "ask";
  price: number;
  qtyPeak: number;
  qtyFirst: number;
  lastQty: number;
  notionalPeak: number;
  ratioPeak: number;
  firstSeenMs: number;
  lastSeenMs: number;
  minTicksFromMid: number;
  refillCount: number;
  wasHalved: boolean;
  touches: number;
  inTouch: boolean;
  lastTouchMs: number;
  penetrationBps: number;
  invalidated: boolean;
  invalidateReason: string | null;
}

export interface TrackedLevel {
  key: string;
  price: number;
  /** Break direction that matters: ask walls break up, bid walls break down. */
  direction: "up" | "down";
  wallSide: "bid" | "ask";
  touches: number;
  inTouch: boolean;
  firstTouchMs: number;
  lastTouchMs: number;
  qtyPeak: number;
  /** First ms mid traded beyond the level (0 = not currently broken). */
  breakSinceMs: number;
  failed: boolean;
}

export interface BotTrackerState {
  walls: Record<string, TrackedWall>;
  levels: Record<string, TrackedLevel>;
  /** Spoofed wall keys → blacklist-until ms. */
  blacklisted: Record<string, number>;
}

export const emptyBotTracker = (): BotTrackerState => ({ walls: {}, levels: {}, blacklisted: {} });

const wallKey = (side: "bid" | "ask", price: number) => `${side}@${price}`;
const levelKey = (direction: "up" | "down", price: number) => `${direction}@${price}`;

/** Current resting qty at a price (±1.5 ticks), or null when the level is absent. */
export function qtyAtPrice(book: OrderBookData, side: "bid" | "ask", price: number, tick: number): number | null {
  const levels = side === "bid" ? book.bids : book.asks;
  const tol = Math.max(tick * 1.5, price * 1e-9);
  for (const l of levels) if (Math.abs(l.price - price) <= tol) return l.qty;
  return null;
}

/**
 * Advance wall/level memory by one tick. Walls are created only when they
 * qualify as "big" right now; tracked walls keep updating from the raw book
 * even after they stop qualifying (qty shrinking is itself information).
 * A wall that vanishes after price got close is marked spoofed + blacklisted.
 * Touch episodes: entering the touch band counts once until price retreats
 * out of the band. Levels mirror their wall's touches and track break/fail.
 */
export function updateBotTracker(
  prev: BotTrackerState,
  book: OrderBookData,
  trades: TapeTrade[],
  nowMs: number,
  config: BotSymbolConfig,
): BotTrackerState {
  const mid = book.mid_price;
  if (mid == null || !(mid > 0)) return prev;
  const tick = tickSize(book);
  const walls: Record<string, TrackedWall> = { ...prev.walls };
  const levels: Record<string, TrackedLevel> = { ...prev.levels };
  const blacklisted: Record<string, number> = {};
  for (const [k, until] of Object.entries(prev.blacklisted)) if (until > nowMs) blacklisted[k] = until;

  const touchBand = Math.max(3 * tick, mid * 0.0003); // ~3 bps, at least 3 ticks
  const scale = timeframeScale(config.timeframe);
  const absorbWindowMs = config.absorbWindowSec * 1000 * scale;
  const big = detectBigOrders(book, { multiple: config.wallMultiple, minNotionalUsd: config.minWallUsd });
  const bigKeys = new Set(big.map((b) => wallKey(b.side, b.price)));

  const applySight = (side: "bid" | "ask", price: number, qty: number, ratio: number, notional: number) => {
    const key = wallKey(side, price);
    const distTicks = tick > 0 ? Math.abs(mid - price) / tick : Infinity;
    const at = tapeAtPrice(trades, price, tick, nowMs, absorbWindowMs, mid);
    // Adverse excursion: trades through the wall in the attack direction.
    let penBps = 0;
    for (const t of trades) {
      if (t.ts_ms < nowMs - absorbWindowMs) continue;
      if (side === "bid" && t.price < price) penBps = Math.max(penBps, ((price - t.price) / mid) * 10_000);
      if (side === "ask" && t.price > price) penBps = Math.max(penBps, ((t.price - price) / mid) * 10_000);
    }
    void at;
    let w = walls[key];
    if (!w) {
      w = {
        key, side, price, qtyPeak: qty, qtyFirst: qty, lastQty: qty, notionalPeak: notional, ratioPeak: ratio,
        firstSeenMs: nowMs, lastSeenMs: nowMs, minTicksFromMid: distTicks, refillCount: 0, wasHalved: false,
        touches: 0, inTouch: false, lastTouchMs: 0, penetrationBps: penBps,
        invalidated: false, invalidateReason: null,
      };
    } else {
      w = { ...w, lastQty: qty, lastSeenMs: nowMs, penetrationBps: penBps };
      w.qtyPeak = Math.max(w.qtyPeak, qty);
      w.notionalPeak = Math.max(w.notionalPeak, notional);
      w.ratioPeak = Math.max(w.ratioPeak, ratio);
      w.minTicksFromMid = Math.min(w.minTicksFromMid, distTicks);
      if (qty < 0.5 * w.qtyPeak) w.wasHalved = true;
      if (w.wasHalved && qty >= 0.8 * w.qtyPeak) { w.refillCount++; w.wasHalved = false; }
    }
    const inTouch = Math.abs(mid - price) <= touchBand;
    if (inTouch && !w.inTouch) { w.touches++; w.lastTouchMs = nowMs; }
    w.inTouch = inTouch;
    walls[key] = w;

    // Mirror into the breakout level for this wall.
    if (!w.invalidated) {
      const direction: "up" | "down" = side === "ask" ? "up" : "down";
      const lk = levelKey(direction, price);
      const prevLevel = levels[lk];
      const lvl: TrackedLevel = prevLevel ? { ...prevLevel } : {
        key: lk, price, direction, wallSide: side, touches: 0, inTouch: false,
        firstTouchMs: nowMs, lastTouchMs: 0, qtyPeak: qty, breakSinceMs: 0, failed: false,
      };
      lvl.qtyPeak = Math.max(lvl.qtyPeak, w.qtyPeak);
      if (w.touches > lvl.touches) {
        if (lvl.touches === 0) lvl.firstTouchMs = w.lastTouchMs || w.firstSeenMs;
        lvl.touches = w.touches;
        lvl.lastTouchMs = w.lastTouchMs;
      }
      lvl.inTouch = w.inTouch;
      const beyond = direction === "up" ? mid > price : mid < price;
      if (beyond && !lvl.breakSinceMs) lvl.breakSinceMs = nowMs;
      if (!beyond && lvl.breakSinceMs) { lvl.breakSinceMs = 0; lvl.failed = true; }
      levels[lk] = lvl;
    }
  };

  for (const b of big) {
    const key = wallKey(b.side, b.price);
    if (blacklisted[key]) continue;
    applySight(b.side, b.price, b.qty, b.ratio, b.notional);
  }
  // Tracked walls that no longer qualify as "big": follow the raw qty.
  for (const w of Object.values(prev.walls)) {
    if (bigKeys.has(w.key) || blacklisted[w.key]) continue;
    const qty = qtyAtPrice(book, w.side, w.price, tick);
    if (qty == null) {
      // Vanished. Close approach + vanished = treated as a spoof pull.
      const closeApproach = w.minTicksFromMid <= 10;
      if (!w.invalidated && closeApproach && nowMs - w.firstSeenMs >= 1_000) {
        walls[w.key] = { ...w, lastQty: 0, invalidated: true, invalidateReason: "spoof: wall pulled as price approached" };
        blacklisted[w.key] = nowMs + 60_000;
        const lk = levelKey(w.side === "ask" ? "up" : "down", w.price);
        if (levels[lk]) levels[lk] = { ...levels[lk], failed: true, breakSinceMs: 0 };
      } else if (!w.invalidated) {
        walls[w.key] = { ...w, lastQty: 0 };
      }
    } else {
      applySight(w.side, w.price, qty, w.ratioPeak, qty * w.price);
    }
  }
  // Levels update from mid every tick even when their wall is gone (a fully
  // cleared wall is exactly the breakout case): touch episodes, break, fail.
  for (const [lk, lvl0] of Object.entries(levels)) {
    const lvl = { ...lvl0 };
    const inTouch = Math.abs(mid - lvl.price) <= touchBand;
    if (inTouch && !lvl.inTouch) { lvl.touches++; lvl.lastTouchMs = nowMs; if (!lvl.firstTouchMs) lvl.firstTouchMs = nowMs; }
    lvl.inTouch = inTouch;
    const beyond = lvl.direction === "up" ? mid > lvl.price : mid < lvl.price;
    if (beyond && !lvl.breakSinceMs) lvl.breakSinceMs = nowMs;
    if (!beyond && lvl.breakSinceMs) { lvl.breakSinceMs = 0; lvl.failed = true; }
    levels[lk] = lvl;
  }

  // Prune stale memory.
  const horizon = nowMs - config.levelLookbackSec * 1000 * scale;
  for (const [k, w] of Object.entries(walls)) {
    if (w.lastSeenMs < horizon && !blacklisted[k]) delete walls[k];
  }
  for (const [k, l] of Object.entries(levels)) {
    if (l.lastTouchMs < horizon && l.touches > 0 && !l.breakSinceMs) delete levels[k];
  }
  return { walls, levels, blacklisted };
}

/* ---------------- evaluation ---------------- */

export type BotState =
  | "disabled" | "paused_stream" | "in_position" | "pending_order" | "limit_working"
  | "cooldown" | "daily_halt" | "portfolio_risk_cap"
  | "waiting" | "setup" | "armed"
  | "tracking_wall" | "approaching" | "absorbing"
  | "pressing_level" | "breakout_confirming" | "invalidated";

export interface ConfirmState { side: BotSide | null; sinceMs: number; ticks: number }
export const RESET_CONFIRM: ConfirmState = { side: null, sinceMs: 0, ticks: 0 };

export interface BotIntent {
  kind: "market" | "limit";
  side: BotSide;
  strategyId: string;
  /** Limit price for kind "limit"; null for market (fills at the touch). */
  limitPrice: number | null;
  stopPrice: number;
  targetPrice: number;
  levelPrice: number;
  wallPrice: number | null;
  wallQtyPeak: number | null;
  netRR: number;
}

export interface BotCandidate {
  strategyId: string;
  side: BotSide;
  kind: "limit" | "market";
  levelPrice: number;
  wallPrice: number | null;
  stopPrice: number;
  targetPrice: number;
  entryPrice: number;
  netRR: number;
  levelOk: boolean;
  tapeOk: boolean;
  rrOk: boolean;
  wallAgeMs?: number;
  wallRatio?: number;
  absorbUsd?: number;
  touches?: number;
  clearPct?: number;
  beyondUsd?: number;
}

export interface BotEvaluation {
  action: "hold" | "enter_long" | "enter_short" | "place_limit_long" | "place_limit_short" | "cancel_pending";
  state: BotState;
  side: BotSide | null;
  score: number;
  reasons: string[];
  features: BotFeatures | null;
  confirm: ConfirmState;
  confirmElapsedMs: number;
  cooldownRemainingSec: number;
  intent: BotIntent | null;
  candidate: BotCandidate | null;
  tracker: BotTrackerState;
}

export interface BotEvalInput {
  book: OrderBookData | null;
  trades: TapeTrade[];
  config: BotSymbolConfig;
  account: BotAccountSettings;
  effectiveBalanceUsd: number;
  botRealisedTodayUsd: number;
  openBotRiskUsd: number;
  hasPosition: boolean;
  hasPending: boolean;
  /** Pending-order details for the bot-pending guard (level modes). */
  pendingIsBot?: boolean;
  pendingSide?: BotSide | null;
  pendingWallSide?: "bid" | "ask" | null;
  pendingWallPrice?: number | null;
  pendingWallQtyPeak?: number | null;
  pendingValidUntilMs?: number | null;
  streamFresh: boolean;
  nowMs: number;
  midHistory: MidPoint[];
  confirm: ConfirmState;
  cooldownUntilMs: number;
  tracker?: BotTrackerState;
}

const fmtUsd = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;
const fmtSigned = (n: number, digits = 0) => `${n >= 0 ? "+" : ""}${n.toFixed(digits)}%`;

/** Stop-buffer distance beyond a wall / inside a level, floored by spread + fee distance. */
function stopBufferDist(book: OrderBookData, entryApprox: number, tick: number, bufferTicks: number, feeDist: number): number {
  const spread = book.spread ?? 0;
  return Math.max(bufferTicks * tick, spread, feeDist);
}

function bracket(
  side: BotSide, entry: number, stop: number, tpR: number,
  entryFeeBps: number, exitFeeBps: number,
): { target: number; netRR: number } {
  const riskDist = Math.abs(entry - stop);
  const dir = side === "long" ? 1 : -1;
  const target = entry + dir * tpR * riskDist;
  return { target, netRR: netRewardRisk(entry, stop, target, entryFeeBps, exitFeeBps) };
}

/** Legacy imbalance+tape evaluator (unchanged logic, now returning an intent). */
function evaluateMomentum(input: BotEvalInput, f: BotFeatures, tracker: BotTrackerState): BotEvaluation {
  const { config, nowMs } = input;
  const confirmMs = config.confirmMs * timeframeScale(config.timeframe);
  const base = (state: BotState, reasons: string[], extra?: Partial<BotEvaluation>): BotEvaluation => ({
    action: "hold", state, side: null, score: 0, reasons, features: f,
    confirm: RESET_CONFIRM, confirmElapsedMs: 0, cooldownRemainingSec: 0,
    intent: null, candidate: null, tracker, ...extra,
  });
  if (f.spreadPct > config.maxSpreadPct) {
    return base("waiting", [`spread ${f.spreadBps.toFixed(1)}bps > max ${config.maxSpreadPct * 100}bps`]);
  }
  if (f.tapeTotalUsd10s < config.minTapeUsd) {
    return base("waiting", [`tape thin: ${fmtUsd(f.tapeTotalUsd10s)} in 10s < min ${fmtUsd(config.minTapeUsd)}`]);
  }
  if (f.imbalancePct == null) return base("waiting", ["empty top of book"]);

  const imbLong = f.imbalancePct >= config.imbalancePct;
  const imbShort = f.imbalancePct <= 100 - config.imbalancePct;
  const tapeLong = f.tapeDeltaPct10s >= config.tapeDeltaPct;
  const tapeShort = f.tapeDeltaPct10s <= -config.tapeDeltaPct;
  const microOkLong = f.micropriceBiasBps == null || f.micropriceBiasBps >= 0;
  const microOkShort = f.micropriceBiasBps == null || f.micropriceBiasBps <= 0;
  const chaseLong = f.momentumBps10s > config.antiChaseBps;
  const chaseShort = f.momentumBps10s < -config.antiChaseBps;

  const scoreFor = (side: BotSide) => {
    const imbScore = Math.min(100, Math.abs(f.imbalancePct! - 50) * 2.5);
    const tapeScore = Math.min(100, Math.abs(f.tapeDeltaPct10s) * 1.4);
    const microScore = f.micropriceBiasBps == null ? 50 : Math.min(100, 50 + (side === "long" ? 1 : -1) * f.micropriceBiasBps * 20);
    return Math.round(0.45 * imbScore + 0.45 * tapeScore + 0.1 * microScore);
  };

  let side: BotSide | null = null;
  if (imbLong && tapeLong && microOkLong && !chaseLong) side = "long";
  else if (imbShort && tapeShort && microOkShort && !chaseShort) side = "short";

  if (!side) {
    const leanLong = f.imbalancePct >= 50 || f.tapeDeltaPct10s >= 0;
    const missing: string[] = [];
    if (leanLong) {
      if (!imbLong) missing.push(`imb ${f.imbalancePct.toFixed(0)}% < ${config.imbalancePct}%`);
      if (!tapeLong) missing.push(`Δ ${fmtSigned(f.tapeDeltaPct10s)} < +${config.tapeDeltaPct}%`);
      if (!microOkLong) missing.push("microprice below mid");
      if (chaseLong) missing.push(`already +${f.momentumBps10s.toFixed(1)}bps/10s (anti-chase)`);
    } else {
      if (!imbShort) missing.push(`imb ${f.imbalancePct.toFixed(0)}% > ${100 - config.imbalancePct}%`);
      if (!tapeShort) missing.push(`Δ ${fmtSigned(f.tapeDeltaPct10s)} > −${config.tapeDeltaPct}%`);
      if (!microOkShort) missing.push("microprice above mid");
      if (chaseShort) missing.push(`already ${f.momentumBps10s.toFixed(1)}bps/10s (anti-chase)`);
    }
    return base("waiting", missing.length ? missing : ["no setup"], { side: leanLong ? "long" : "short", score: scoreFor(leanLong ? "long" : "short") });
  }

  const confirm: ConfirmState = input.confirm.side === side && input.confirm.sinceMs > 0
    ? { side, sinceMs: input.confirm.sinceMs, ticks: input.confirm.ticks + 1 }
    : { side, sinceMs: nowMs, ticks: 1 };
  const elapsed = nowMs - confirm.sinceMs;
  if (elapsed < confirmMs) {
    return base("setup", [`${side.toUpperCase()} setup holding ${elapsed}/${confirmMs}ms — waiting for confirmation`], {
      side, score: scoreFor(side), confirm, confirmElapsedMs: elapsed,
    });
  }
  const dir = side === "long" ? 1 : -1;
  const stop = f.mid - dir * f.mid * (config.slPct / 100);
  const target = f.mid + dir * f.mid * (config.tpPct / 100);
  const netRR = netRewardRisk(f.mid, stop, target, config.feeBpsPerSide, config.feeBpsPerSide);
  return base("armed", [
    `${side.toUpperCase()}: imb ${f.imbalancePct.toFixed(0)}% · tape Δ ${fmtSigned(f.tapeDeltaPct10s)} (${fmtUsd(f.tapeTotalUsd10s)}/10s) · spread ${f.spreadBps.toFixed(1)}bps`,
  ], {
    action: side === "long" ? "enter_long" : "enter_short",
    state: "armed", side, score: scoreFor(side), confirm: RESET_CONFIRM, confirmElapsedMs: elapsed,
    intent: {
      kind: "market", side, strategyId: "imbalance_tape", limitPrice: null,
      stopPrice: stop, targetPrice: target, levelPrice: f.mid, wallPrice: null, wallQtyPeak: null, netRR,
    },
  });
}

/**
 * Setup A — level bounce. Picks the nearest age-qualified wall on each side,
 * checks absorption (aggressive tape printing at the wall while it stays
 * intact), vetoes fast approaches, and emits a resting-limit intent one tick
 * in front of the wall with the stop just beyond it.
 */
export function evaluateLevelBounce(input: BotEvalInput, f: BotFeatures, tracker: BotTrackerState): BotEvaluation {
  const { config, nowMs, book } = input;
  const prof = botTimeframeProfile(config);
  const tick = book ? tickSize(book) : 0;
  const base = (state: BotState, reasons: string[], extra?: Partial<BotEvaluation>): BotEvaluation => ({
    action: "hold", state, side: null, score: 0, reasons, features: f,
    confirm: RESET_CONFIRM, confirmElapsedMs: 0, cooldownRemainingSec: 0,
    intent: null, candidate: null, tracker, ...extra,
  });
  if (!book || !(tick > 0)) return base("waiting", ["no book yet"]);

  const vel = midVelocityBpsPerSec(input.midHistory, nowMs, prof.velocityWindowSec * 1000); // signed bps/sec
  const rates = tapeRates(input.trades, nowMs, prof.burstWindowSec, 7 * prof.scale);
  const fastTape = config.burstAccelRatio > 0 && rates.ratio > config.burstAccelRatio;

  interface Cand { side: BotSide; wall: TrackedWall; absorb: TapeAtPrice }
  const candidates: Cand[] = [];
  for (const wall of Object.values(tracker.walls)) {
    if (wall.invalidated || wall.lastSeenMs < nowMs - 1_500 || !(wall.lastQty > 0)) continue;
    if (wall.side === "bid" && !(wall.price < f.mid)) continue;
    if (wall.side === "ask" && !(wall.price > f.mid)) continue;
    const side: BotSide = wall.side === "bid" ? "long" : "short";
    const at = tapeAtPrice(input.trades, wall.price, tick, nowMs, prof.absorbWindowSec * 1000, f.mid);
    candidates.push({ side, wall, absorb: at });
  }
  if (!candidates.length) return base("tracking_wall", ["no tracked wall — watching for a big resting order"]);

  candidates.sort((a, b) => Math.abs(f.mid - a.wall.price) - Math.abs(f.mid - b.wall.price));
  const best = candidates[0];
  const { side, wall, absorb } = best;
  const dir = side === "long" ? 1 : -1;
  const absorbUsd = side === "long" ? absorb.sellUsd : absorb.buyUsd;
  const ageMs = nowMs - wall.firstSeenMs;
  const distBps = (Math.abs(f.mid - wall.price) / f.mid) * 10_000;

  // Provisional bracket (limit one tick in front of the wall, stop beyond it).
  const limitDist = config.limitFrontTicks * tick;
  const limitPrice = fixToTick(wall.price + dir * limitDist, tick);
  const feeDist = limitPrice * ((config.entryMakerFeeBps + config.feeBpsPerSide) / 10_000);
  const bufferDist = stopBufferDist(book, limitPrice, tick, config.stopBufferTicks, feeDist);
  const stopPrice = fixToTick(wall.price - dir * bufferDist, tick);
  const { target, netRR } = bracket(side, limitPrice, stopPrice, config.tpR, config.entryMakerFeeBps, config.feeBpsPerSide);
  const candidate: BotCandidate = {
    strategyId: "level_bounce", side, kind: "limit",
    levelPrice: wall.price, wallPrice: wall.price,
    stopPrice, targetPrice: target, entryPrice: limitPrice, netRR,
    levelOk: ageMs >= prof.wallMinAgeMs,
    tapeOk: absorbUsd >= config.minAbsorbUsd,
    rrOk: config.minRewardRisk <= 0 || netRR >= config.minRewardRisk,
    wallAgeMs: ageMs, wallRatio: wall.ratioPeak, absorbUsd, touches: wall.touches,
  };

  const intact = wall.lastQty >= 0.5 * wall.qtyPeak;
  const penLimitBps = (bufferDist / f.mid) * 10_000;
  const tradedThrough = wall.penetrationBps > penLimitBps;
  // Fast approach: mid racing toward the wall while tape accelerates.
  const approachBpsPerSec = side === "long" ? -vel : vel;
  const fastApproach = config.maxApproachBpsPerSec > 0 && approachBpsPerSec > config.maxApproachBpsPerSec;
  if (fastApproach && fastTape) {
    return base("waiting", [`fast approach into ${fmtUsd(wall.notionalPeak)} wall @ ${wall.price} (${approachBpsPerSec.toFixed(1)}bps/s + tape accelerating) — bounce skipped`], {
      side, candidate, score: 30,
    });
  }
  if (distBps > config.levelProximityBps) {
    return base("tracking_wall", [`wall ${side === "long" ? "bid" : "ask"} ${fmtUsd(wall.notionalPeak)} @ ${wall.price} (${wall.ratioPeak.toFixed(1)}×, age ${(ageMs / 1000).toFixed(0)}s) — ${distBps.toFixed(0)}bps away`], {
      side, candidate, score: 40,
    });
  }
  if (ageMs < prof.wallMinAgeMs) {
    return base("approaching", [`wall @ ${wall.price} only ${ageMs}/${prof.wallMinAgeMs}ms old — not trusted yet`], {
      side, candidate, score: 45,
    });
  }
  if (!intact) {
    return base("waiting", [`wall @ ${wall.price} being eaten (qty ${wall.lastQty} < 50% of peak ${wall.qtyPeak}) — no bounce entry`], {
      side, candidate, score: 35,
    });
  }
  if (tradedThrough) {
    return base("waiting", [`price traded through wall @ ${wall.price} (${wall.penetrationBps.toFixed(1)}bps) — bounce invalid`], {
      side, candidate, score: 25,
    });
  }
  if (absorbUsd < config.minAbsorbUsd) {
    return base("approaching", [`at wall @ ${wall.price} — absorption ${fmtUsd(absorbUsd)} < ${fmtUsd(config.minAbsorbUsd)} so far`], {
      side, candidate, score: 55,
    });
  }
  if (config.minRewardRisk > 0 && netRR < config.minRewardRisk) {
    return base("waiting", [`bounce @ ${wall.price}: net RR ${netRR.toFixed(2)} < ${config.minRewardRisk} after fees — skipped`], {
      side, candidate, score: 50,
    });
  }
  return base("absorbing", [
    `${side.toUpperCase()} bounce: ${fmtUsd(absorbUsd)} absorbed at ${wall.side} wall @ ${wall.price} (age ${(ageMs / 1000).toFixed(0)}s, refills ${wall.refillCount}) → limit @ ${limitPrice}, stop ${stopPrice}, net RR ${netRR.toFixed(2)}`,
  ], {
    action: side === "long" ? "place_limit_long" : "place_limit_short",
    state: "absorbing", side, candidate, score: 80,
    intent: {
      kind: "limit", side, strategyId: "level_bounce", limitPrice,
      stopPrice, targetPrice: target, levelPrice: wall.price,
      wallPrice: wall.price, wallQtyPeak: wall.qtyPeak, netRR,
    },
  });
}

/**
 * Setup B — breakout. A repeatedly tested level, offers/bids clearing with
 * thin depth beyond, a burst of aggressive same-direction tape, and price
 * holding beyond the level → market entry, stop back inside the level.
 */
export function evaluateBreakout(input: BotEvalInput, f: BotFeatures, tracker: BotTrackerState): BotEvaluation {
  const { config, nowMs, book } = input;
  const prof = botTimeframeProfile(config);
  const tick = book ? tickSize(book) : 0;
  const base = (state: BotState, reasons: string[], extra?: Partial<BotEvaluation>): BotEvaluation => ({
    action: "hold", state, side: null, score: 0, reasons, features: f,
    confirm: RESET_CONFIRM, confirmElapsedMs: 0, cooldownRemainingSec: 0,
    intent: null, candidate: null, tracker, ...extra,
  });
  if (!book || !(tick > 0)) return base("waiting", ["no book yet"]);

  const rates = tapeRates(input.trades, nowMs, prof.burstWindowSec, 7 * prof.scale);
  const vel = midVelocityBpsPerSec(input.midHistory, nowMs, prof.burstWindowSec * 1000);

  interface Cand { level: TrackedLevel; side: BotSide; clearPct: number; beyondUsd: number; burstUsd: number; burstDelta: number }
  const candidates: Cand[] = [];
  for (const level of Object.values(tracker.levels)) {
    if (level.failed || level.touches < config.minLevelTouches) continue;
    if (nowMs - level.lastTouchMs > prof.levelLookbackSec * 1000 && !level.breakSinceMs) continue;
    const side: BotSide = level.direction === "up" ? "long" : "short";
    const currentQty = qtyAtPrice(book, level.wallSide, level.price, tick) ?? 0;
    const clearPct = level.qtyPeak > 0 ? (1 - currentQty / level.qtyPeak) * 100 : 0;
    const beyondUsd = depthBeyond(book, level.price, level.direction, config.beyondBps);
    const burstUsd = side === "long" ? rates.recentBuyUsd : rates.recentSellUsd;
    const burstDelta = side === "long" ? rates.recentDeltaPct : -rates.recentDeltaPct;
    candidates.push({ level, side, clearPct, beyondUsd, burstUsd, burstDelta });
  }
  if (!candidates.length) return base("tracking_wall", ["no tested level tracked yet — watching walls get touched"]);

  const near = candidates.filter((c) => {
    const distBps = (Math.abs(f.mid - c.level.price) / f.mid) * 10_000;
    return distBps <= config.levelProximityBps || c.level.breakSinceMs > 0;
  });
  const pool = near.length ? near : candidates;
  pool.sort((a, b) => Math.abs(f.mid - a.level.price) - Math.abs(f.mid - b.level.price));
  const best = pool[0];
  const { level, side, clearPct, beyondUsd, burstUsd, burstDelta } = best;
  const dir = side === "long" ? 1 : -1;
  const distBps = (Math.abs(f.mid - level.price) / f.mid) * 10_000;
  const beyond = level.direction === "up" ? f.mid > level.price : f.mid < level.price;
  const holdMs = level.breakSinceMs ? nowMs - level.breakSinceMs : 0;
  const dirVel = dir * vel;

  // Provisional bracket at mid: stop back inside the level.
  const feeDist = f.mid * ((config.feeBpsPerSide * 2) / 10_000);
  const bufferDist = stopBufferDist(book, f.mid, tick, config.stopBufferTicks, feeDist);
  const stopPrice = fixToTick(level.price - dir * bufferDist, tick);
  const { target, netRR } = bracket(side, f.mid, stopPrice, config.tpR, config.feeBpsPerSide, config.feeBpsPerSide);
  const burstOk = burstUsd >= config.minBurstUsd && burstDelta >= config.burstDeltaPct &&
    (config.burstAccelRatio <= 0 || rates.ratio >= config.burstAccelRatio || beyond);
  const clearOk = clearPct >= config.wallClearPct;
  const beyondOk = config.maxBeyondUsd <= 0 || beyondUsd <= config.maxBeyondUsd;
  const candidate: BotCandidate = {
    strategyId: "breakout", side, kind: "market",
    levelPrice: level.price, wallPrice: level.price,
    stopPrice, targetPrice: target, entryPrice: f.mid, netRR,
    levelOk: level.touches >= config.minLevelTouches,
    tapeOk: burstOk,
    rrOk: config.minRewardRisk <= 0 || netRR >= config.minRewardRisk,
    touches: level.touches, clearPct, beyondUsd,
  };

  if (!beyond && distBps > config.levelProximityBps) {
    return base("tracking_wall", [`${level.direction} level @ ${level.price} tested ${level.touches}× — ${distBps.toFixed(0)}bps away`], {
      side, candidate, score: 40,
    });
  }
  if (!beyond) {
    const missing: string[] = [];
    if (!burstOk) missing.push(`burst ${fmtUsd(burstUsd)} Δ${fmtSigned(burstDelta)} (need ≥${config.burstDeltaPct}% / ${fmtUsd(config.minBurstUsd)})`);
    if (!clearOk) missing.push(`level cleared ${clearPct.toFixed(0)}% < ${config.wallClearPct}%`);
    if (!beyondOk) missing.push(`beyond-depth ${fmtUsd(beyondUsd)} > cap ${fmtUsd(config.maxBeyondUsd)}`);
    return base("pressing_level", [`pressing ${level.price} (${level.touches} touches) — ${missing.join(" · ") || "waiting for the break"}`], {
      side, candidate, score: 55,
    });
  }
  // Price is through the level: slow grinds and no-hold crosses are not entries.
  if (config.minBreakVelocityBpsPerSec > 0 && dirVel < config.minBreakVelocityBpsPerSec) {
    return base("breakout_confirming", [`through ${level.price} but grinding (${dirVel.toFixed(1)}bps/s < ${config.minBreakVelocityBpsPerSec}) — weak breakout, skipped`], {
      side, candidate, score: 45,
    });
  }
  if (holdMs < prof.breakHoldMs) {
    return base("breakout_confirming", [`broke ${level.price} — holding ${holdMs}/${prof.breakHoldMs}ms`], {
      side, candidate, score: 65,
    });
  }
  if (!burstOk) {
    return base("breakout_confirming", [`through ${level.price} without a tape burst — not chasing`], { side, candidate, score: 50 });
  }
  if (!clearOk || !beyondOk) {
    return base("breakout_confirming", [`through ${level.price} but DOM not clear (cleared ${clearPct.toFixed(0)}%, beyond ${fmtUsd(beyondUsd)})`], {
      side, candidate, score: 55,
    });
  }
  if (config.minRewardRisk > 0 && netRR < config.minRewardRisk) {
    return base("waiting", [`breakout ${level.price}: net RR ${netRR.toFixed(2)} < ${config.minRewardRisk} after fees — skipped`], {
      side, candidate, score: 55,
    });
  }
  return base("armed", [
    `${side.toUpperCase()} breakout: ${level.touches} tests @ ${level.price} cleared ${clearPct.toFixed(0)}% · burst ${fmtUsd(burstUsd)} Δ${fmtSigned(burstDelta)} · stop ${stopPrice} · net RR ${netRR.toFixed(2)}`,
  ], {
    action: side === "long" ? "enter_long" : "enter_short",
    state: "armed", side, candidate, score: 80,
    intent: {
      kind: "market", side, strategyId: "breakout", limitPrice: null,
      stopPrice, targetPrice: target, levelPrice: level.price,
      wallPrice: level.price, wallQtyPeak: level.qtyPeak, netRR,
    },
  });
}

const PROGRESS_RANK: Partial<Record<BotState, number>> = {
  absorbing: 6, armed: 6, breakout_confirming: 5, pressing_level: 4,
  approaching: 3, setup: 3, tracking_wall: 2, waiting: 1,
};

export function evaluateBot(input: BotEvalInput): BotEvaluation {
  const { config, account, nowMs } = input;
  const prevTracker = input.tracker ?? emptyBotTracker();
  const features = input.book
    ? computeBotFeatures(input.book, input.trades, nowMs, input.midHistory, config.topLevels, timeframeScale(config.timeframe))
    : null;
  // The tracker learns from every fresh tick (touches, walls, breaks) even
  // while disabled or in a position, so setups are warm when the bot arms.
  const tracker = input.book && features && input.streamFresh
    ? updateBotTracker(prevTracker, input.book, input.trades, nowMs, config)
    : prevTracker;

  const base = (state: BotState, reasons: string[], extra?: Partial<BotEvaluation>): BotEvaluation => ({
    action: "hold", state, side: null, score: 0, reasons, features,
    confirm: RESET_CONFIRM, confirmElapsedMs: 0, cooldownRemainingSec: 0,
    intent: null, candidate: null, tracker, ...extra,
  });

  if (!config.enabled) return base("disabled", ["bot off"]);
  if (!input.streamFresh || !input.book) return base("paused_stream", ["stream stale — bot paused (REST fallback too slow to scalp)"]);
  if (!features) return base("waiting", ["no mid price yet"]);

  // Bot resting-limit guard: expiry or a pulled/eaten wall cancels the limit
  // before any fill logic sees it (the Terminal also checks this pre-fill).
  if (input.hasPending && input.pendingIsBot) {
    const expired = input.pendingValidUntilMs != null && nowMs > input.pendingValidUntilMs;
    let wallGone = false;
    if (!expired && input.pendingWallPrice != null && input.pendingWallSide) {
      const tick = tickSize(input.book);
      const qty = qtyAtPrice(input.book, input.pendingWallSide, input.pendingWallPrice, tick);
      const wk = wallKey(input.pendingWallSide, input.pendingWallPrice);
      const tw = tracker.walls[wk];
      wallGone = qty == null || (tw?.invalidated ?? false) ||
        (input.pendingWallQtyPeak != null && tw != null && tw.lastQty < 0.35 * tw.qtyPeak);
    }
    if (expired) {
      return base("invalidated", ["bounce limit expired (TTL) — cancelled"], { action: "cancel_pending", state: "invalidated" });
    }
    if (wallGone) {
      return base("invalidated", [`wall @ ${input.pendingWallPrice} pulled/eaten — cancelling bounce limit (spoof guard)`], { action: "cancel_pending", state: "invalidated" });
    }
    return base("limit_working", [`bounce limit working @ wall ${input.pendingWallPrice}`], { state: "limit_working" });
  }

  if (input.hasPosition) return base("in_position", ["position open"]);
  if (input.hasPending) return base("pending_order", ["paper limit working"]);

  const cooldownRemainingSec = Math.max(0, (input.cooldownUntilMs - nowMs) / 1000);
  if (cooldownRemainingSec > 0) {
    return base("cooldown", [`cooldown ${cooldownRemainingSec.toFixed(0)}s after last bot exit`], { cooldownRemainingSec });
  }
  if (account.dailyLossLimitPct > 0) {
    const limitUsd = (account.accountBalanceUsd * account.dailyLossLimitPct) / 100;
    if (input.botRealisedTodayUsd <= -limitUsd) {
      return base("daily_halt", [`daily loss limit hit ($${input.botRealisedTodayUsd.toFixed(2)} ≤ −$${limitUsd.toFixed(2)}) — entries halted today`]);
    }
  }
  if (account.maxOpenRiskPct > 0 && input.effectiveBalanceUsd > 0 && input.openBotRiskUsd > 0) {
    const capUsd = (input.effectiveBalanceUsd * account.maxOpenRiskPct) / 100;
    if (input.openBotRiskUsd >= capUsd) {
      return base("portfolio_risk_cap", [`open bot risk $${input.openBotRiskUsd.toFixed(2)} ≥ cap $${capUsd.toFixed(2)}`]);
    }
  }

  if (config.strategyMode === "imbalance_tape") return evaluateMomentum(input, features, tracker);

  if (features.spreadPct > config.maxSpreadPct) {
    return base("waiting", [`spread ${features.spreadBps.toFixed(1)}bps > max ${config.maxSpreadPct * 100}bps`]);
  }

  const bounce = config.strategyMode === "level_bounce" || config.strategyMode === "levels_both"
    ? evaluateLevelBounce(input, features, tracker) : null;
  const breakout = config.strategyMode === "breakout" || config.strategyMode === "levels_both"
    ? evaluateBreakout(input, features, tracker) : null;

  if (bounce?.intent) return bounce;
  if (breakout?.intent) return breakout;
  const rank = (e: BotEvaluation | null) => (e ? (PROGRESS_RANK[e.state] ?? 0) : -1);
  if (rank(bounce) >= rank(breakout) && bounce) return bounce;
  if (breakout) return breakout;
  return base("waiting", ["no level setup"]);
}
