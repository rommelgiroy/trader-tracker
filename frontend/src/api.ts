import { useCallback, useEffect, useRef, useState } from "react";

export interface Signal {
  ts_ms: number; symbol: string; kind: string; direction: string;
  score: number; reasons: string[]; price_at_signal?: number | null;
}
export interface Snapshot {
  ts_ms: number; symbol?: string;
  mark_price?: number | null; funding_rate?: number | null;
  open_interest?: number | null; oi_value_usd?: number | null;
  retail_long_short?: number | null; retail_long_pct?: number | null;
  top_account_ls?: number | null; top_position_ls?: number | null;
  taker_buy_vol?: number | null; taker_sell_vol?: number | null; taker_ratio?: number | null;
  [k: string]: unknown;
}
export interface Kline { ts_ms: number; open: number; high: number; low: number; close: number; volume: number; }
export interface OverviewRow extends Snapshot {
  symbol: string; fade_score: number; signals: Signal[];
  venues?: VenueSnap[];
  price_change_24h_pct?: number | null; quote_volume_24h_usd?: number | null;
}
export interface VenueSnap { venue: string; mark_price?: number | null; funding_rate?: number | null; open_interest?: number | null; oi_value_usd?: number | null; ts_ms?: number | null; }
export interface TradePlan {
  symbol: string; direction: string; source: string; signal_kind?: string | null; score?: number | null;
  entry_price: number; entry_zone: [number, number]; stop_loss: number; risk_distance: number; atr: number;
  take_profits: { price: number; dist: number; label: string; r_multiple: number; pct_from_entry: number; exit_pct: number }[];
  account_size: number; risk_pct: number; risk_amount: number; qty: number; notional_usd: number;
  invalidation: string; reasons: string[]; klines?: Kline[];
}
export interface Pool { kind: string; price: number; touches: number; strength: number; last_ts_ms: number; first_ts_ms?: number; volume?: number; side_label?: string; dist_pct?: number | null; }
export interface HeatmapGrid {
  times: number[]; prices: number[];
  grid_long: number[][]; grid_short: number[][]; closes: number[];
  last_price: number | null; leverage: string | number;
  tiers: Array<[number, number]>; window_hours: number; source: string;
}
export interface HeatmapData {
  symbol: string; last_price: number | null; pools: Pool[]; heatmap: HeatmapGrid;
}

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(path, { headers: { Accept: "application/json" } });
  if (!res.ok) {
    let detail = res.statusText;
    try { detail = (await res.json())?.detail ?? detail; } catch { /* keep statusText */ }
    throw new Error(`${res.status} — ${detail}`);
  }
  return res.json() as Promise<T>;
}

async function postJson<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(path, {
    method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    let detail = res.statusText;
    try { detail = (await res.json())?.detail ?? detail; } catch { /* keep statusText */ }
    throw new Error(`${res.status} — ${detail}`);
  }
  return res.json() as Promise<T>;
}

async function delJson<T>(path: string): Promise<T> {
  const res = await fetch(path, { method: "DELETE", headers: { Accept: "application/json" } });
  if (!res.ok) {
    let detail = res.statusText;
    try { detail = (await res.json())?.detail ?? detail; } catch { /* keep statusText */ }
    throw new Error(`${res.status} — ${detail}`);
  }
  return res.json() as Promise<T>;
}

export const api = {
  overview: () => getJson<{ symbols: OverviewRow[]; counts: Record<string, number> }>("/api/overview"),
  deepdive: (symbol: string) =>
    getJson<{ symbol: string; tracked?: boolean; core?: boolean; latest: Snapshot; snapshots: Snapshot[]; klines: Kline[]; signals: Signal[]; venues: VenueSnap[] }>(
      `/api/symbols/${encodeURIComponent(symbol)}/deepdive`),
  liquidityHeatmap: (symbol: string, windowHours: number, leverage: string) =>
    getJson<HeatmapData>(`/api/liquidity/${encodeURIComponent(symbol)}?window_hours=${windowHours}&bins=56&leverage=${encodeURIComponent(leverage)}`),
  liquidityPools: (symbol: string) =>
    getJson<{ symbol: string; last_price: number | null; pools: Pool[] }>(
      `/api/liquidity/${encodeURIComponent(symbol)}?window_hours=1&include_grid=false`),
  marketMovers: () =>
    getJson<{ gainers: MarketMover[]; losers: MarketMover[]; tracked_symbols: string[]; core_symbols: string[]; updated_ts: number }>("/api/market-movers"),
  backtest: (fresh = false) => getJson<BacktestData>(`/api/backtest${fresh ? "?fresh=1" : ""}`),
  orderBook: (symbol: string, venue: string, limit: number) =>
    getJson<OrderBookData>(`/api/orderbook?symbol=${encodeURIComponent(symbol)}&venue=${encodeURIComponent(venue)}&limit=${limit}`),
  klines: (symbol: string, interval: string, limit = 400) =>
    getJson<{ symbol: string; interval: string; klines: Kline[] }>(
      `/api/klines?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&limit=${limit}`),
  signals: () => getJson<{ signals: SignalLogRow[] }>("/api/signals"),
  health: () => getJson<HealthData>("/api/collector-health"),
  createPlan: (body: PlanRequest) => postJson<TradePlan>("/api/trade-plan", body),
  trackSymbol: (symbol: string) =>
    postJson<{ symbol: string; tracked: boolean; already: boolean }>(`/api/symbols/${encodeURIComponent(symbol)}/track`, {}),
  untrackSymbol: (symbol: string) =>
    postJson<{ symbol: string; tracked: boolean; already: boolean }>(`/api/symbols/${encodeURIComponent(symbol)}/untrack`, {}),
  savePlan: (body: PlanRequest) => postJson<{ id: number; plan: TradePlan }>("/api/trade-plans", body),
  listPlans: () => getJson<{ plans: SavedPlan[] }>("/api/trade-plans"),
  deletePlan: (id: number) => delJson<{ ok: boolean; deleted: number }>(`/api/trade-plans/${id}`),
  ticker: (symbol: string, interval?: string) =>
    getJson<TickerData>(`/api/symbols/${encodeURIComponent(symbol)}/ticker${interval ? `?interval=${encodeURIComponent(interval)}` : ""}`),
  alerts: () => getJson<{ alerts: AlertRow[]; unread: number }>("/api/alerts"),
  markAlertsRead: (ids?: number[]) => postJson<{ ok: boolean; updated: number }>("/api/alerts/read", { ids: ids ?? null }),
};

export interface PlanRequest {
  symbol: string; direction: string; account_size: number; risk_pct: number;
  source: string; signal_kind?: string | null; score?: number | null;
}
export interface BookLevel { price: number; qty: number; notional: number; cumulative: number; }
export interface BookWall { price: number; qty: number; notional: number; }
export interface OrderBookData {
  symbol: string; venue: string; timestamp: number; nonce?: number | string | null;
  bids: BookLevel[]; asks: BookLevel[];
  best_bid: number | null; best_ask: number | null;
  spread: number | null; spread_pct: number | null; mid_price: number | null;
  bid_notional_usd: number; ask_notional_usd: number; imbalance_pct: number | null;
  walls_bids: BookWall[]; walls_asks: BookWall[];
}
/** One aggTrade print from the live tape (backend norm_agg_trade). */
export interface TapeTrade {
  id: number | null; ts_ms: number; price: number; qty: number;
  notional: number; side: "buy" | "sell"; is_buyer_maker: boolean;
}
/** Messages on /ws/orderbook (tracker/book_stream.py relay). */
export type BookStreamMessage =
  | { type: "book"; book: OrderBookData }
  | { type: "trades"; trades: TapeTrade[] }
  | { type: "status"; state: "syncing" | "live" | "resync" | "reconnecting" };
export interface SignalLogRow extends Signal { next_close?: number | null; fwd_move_pct?: number | null; }
export interface MarketMover { symbol: string; last_price: number; price_change_pct: number; quote_volume_usd: number; tracked: boolean; }
export interface BtStats { trades: number; win_rate_pct: number; avg_r_net: number; total_r_net: number; total_r_gross: number; profit_factor: number | null; max_drawdown_r: number; avg_hold_candles: number; }
export interface BtKind extends BtStats { kind: string; direction: string; }
export interface BtSymbol extends BtStats { symbol: string; }
export interface BtTrade {
  symbol: string; kind: string; direction: string; score: number; signal_ts: number;
  entry_ts: number; entry_price: number; stop_loss: number; tp1?: number | null; tp2?: number | null; tp3?: number | null;
  exit_ts: number; exit_reason: string; tp_hits: number; hold_candles: number;
  r_gross: number; cost_r: number; r_net: number;
}
export interface BtDataset { overall: BtStats; by_kind: BtKind[]; by_symbol?: BtSymbol[]; equity: Array<{ ts: number; cum_r: number }>; trades: BtTrade[]; trades_total: number; }
export interface BacktestData extends BtDataset {
  symbols: string[]; ranges: Record<string, { snapshots: number; klines: number; from_ts: number; to_ts: number }>;
  signal_counts: Record<string, number>; skipped_signals: number; max_hold_candles: number; cost_pct: number;
  sequential: BtDataset; computed_at: number;
}
export interface TickerData {
  symbol: string; interval?: string; ts_ms: number; price: number; candle: Kline; prev_close: number; live: boolean;
}
export interface AlertRow {
  id: number; ts_ms: number; plan_id?: number | null; symbol: string; kind: string;
  direction?: string | null; level_price?: number | null; trigger_price?: number | null;
  message?: string | null; read_at_ms?: number | null;
}
export interface SavedPlan {
  id: number; ts_ms: number; symbol: string; direction: string; signal_kind?: string | null; score?: number | null;
  entry_price: number; stop_loss: number; tp1?: number | null; tp2?: number | null; tp3?: number | null;
  qty?: number | null; notional_usd?: number | null;
}
export interface HealthData {
  sources: Array<{ source: string; last_ts: number; ok_count: number; n: number; latest_ok?: number }>;
  recent_errors: Array<Record<string, unknown>>;
  counts: Record<string, number>; symbols: string[]; db_path: string;
}

interface PollState<T> { data: T | null; error: string | null; loading: boolean; updatedAt: number | null; refetch: () => void; setData: React.Dispatch<React.SetStateAction<T | null>>; }

/** Polling hook: fetches now, then every intervalMs; also refetches on the
 *  global "tt-refresh" window event (header Refresh button). */
export function usePoll<T>(fetcher: () => Promise<T>, intervalMs: number, deps: unknown[] = []): PollState<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const fnRef = useRef(fetcher);
  fnRef.current = fetcher;
  const pendingRef = useRef(false);

  const refetch = useCallback(() => {
    if (pendingRef.current) return () => {}; // skip overlapping polls (slow live fetches)
    pendingRef.current = true;
    let cancelled = false;
    fnRef.current()
      .then((d) => { if (!cancelled) { setData(d); setError(null); setLoading(false); setUpdatedAt(Date.now()); } })
      .catch((e: unknown) => { if (!cancelled) { setError(e instanceof Error ? e.message : String(e)); setLoading(false); } })
      .finally(() => { pendingRef.current = false; });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    setLoading(true);
    const cancel = refetch();
    const id = window.setInterval(refetch, intervalMs);
    const onRefresh = () => refetch();
    window.addEventListener("tt-refresh", onRefresh);
    return () => { cancel(); window.clearInterval(id); window.removeEventListener("tt-refresh", onRefresh); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [intervalMs, ...deps]);

  return { data, error, loading, updatedAt, refetch, setData };
}

export const triggerRefresh = () => window.dispatchEvent(new Event("tt-refresh"));
