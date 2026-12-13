"""Collector: polls Binance futures/data (primary), Bybit + Hyperliquid
(cross-checks), merges 5m-aligned rows into snapshots, stores klines and
whale-sized trades, then runs the signal engine.

Usage:
  python -m tracker.collector --backfill   # pull history first (7d default)
  python -m tracker.collector --once       # one live cycle
  python -m tracker.collector              # loop every poll_seconds
"""
from __future__ import annotations

import argparse
import bisect
import logging
import time

from .clients import BinanceClient, BybitClient, HyperliquidClient
from .alerts import check_entry_alerts
from .config import Config
from .db import Store
from .signals import evaluate

log = logging.getLogger("collector")
PAGE = 500  # Binance hist/klines max rows per call


def merge_hist(rows_by_field: dict[str, list[dict]], field_map: dict[str, str]) -> list[dict]:
    """Merge endpoint rows (keyed by their timestamp) into unified snapshot dicts.
    field_map: endpoint-name -> snapshot column. Pure function (unit-tested)."""
    merged: dict[int, dict] = {}
    for name, rows in rows_by_field.items():
        col = field_map[name]
        for r in rows:
            ts = int(r["timestamp"])
            merged.setdefault(ts, {"ts_ms": ts})[col] = r
    return [merged[ts] for ts in sorted(merged)]


def attach_funding_step(rows: list[dict], funding_rows: list[dict]) -> list[dict]:
    """Stamp each snapshot row with the most recently *settled* funding rate
    (funding_time <= row ts) — a causal step function: the value known at that
    moment, never a future settlement. Rows keep any existing funding_rate
    if no settlement precedes them. Pure function (unit-tested)."""
    if not rows or not funding_rows:
        return rows
    times = [r["funding_time"] for r in funding_rows]
    rates = [r["funding_rate"] for r in funding_rows]
    for r in rows:
        i = bisect.bisect_right(times, r["ts_ms"]) - 1
        if i >= 0:
            r["funding_rate"] = rates[i]
    return rows


def fetch_funding_history(client, symbol: str, start_ms: int, end_ms: int) -> list[dict]:
    """All settled funding rows in [start_ms, end_ms], paginating by last time."""
    out, cursor = [], start_ms
    while cursor <= end_ms:
        batch = client.funding_history(symbol, start_ms=cursor, end_ms=end_ms, limit=1000)
        if not batch:
            break
        out.extend(batch)
        nxt = batch[-1]["funding_time"] + 1
        if nxt <= cursor or len(batch) < 1000:
            break
        cursor = nxt
    return out


def flag_whale_trades(trades: list[dict], threshold_usd: float,
                      median_mult: float = 10.0, floor_usd: float = 100_000.0) -> list[dict]:
    """Flag whale-sized aggTrades. A trade qualifies if it is >= the configured
    absolute threshold OR >= median_mult × the sample median (floored, so quiet
    symbols like SOL don't flag noise). Pure function (unit-tested)."""
    if not trades:
        return []
    notionals = sorted(t["notional_usd"] for t in trades)
    median = notionals[len(notionals) // 2]
    adaptive = max(floor_usd, median_mult * median)
    cutoff = min(threshold_usd, adaptive)
    return [t for t in trades if t["notional_usd"] >= cutoff]


def _oi_row(r):
    merged_extra = {}
    try:
        merged_extra["oi_value_usd"] = float(r["sumOpenInterestValue"])
    except (KeyError, TypeError, ValueError):
        pass
    return {"open_interest": float(r["sumOpenInterest"]), **merged_extra}


def _ls_row(r):
    return {"retail_long_short": float(r["longShortRatio"]), "retail_long_pct": float(r["longAccount"]) * 100}


def _top_row(col):
    def f(r):
        return {col: float(r["longShortRatio"])}
    return f


def _taker_row(r):
    return {"taker_buy_vol": float(r["buyVol"]), "taker_sell_vol": float(r["sellVol"]),
            "taker_ratio": float(r["buySellRatio"])}


FIELD_BUILDERS = {
    "oi": ("open_interest_hist", _oi_row),
    "retail": ("global_ls", _ls_row),
    "top_account": ("top_account_ls", _top_row("top_account_ls")),
    "top_position": ("top_position_ls", _top_row("top_position_ls")),
    "taker": ("taker_ratio", _taker_row),
}
# snapshot column per endpoint (for merge_hist bookkeeping of raw shapes we
# instead pre-transform rows, so merge works on already-shaped dicts)
COLUMNS = {"oi": "open_interest", "retail": "retail_long_short",
           "top_account": "top_account_ls", "top_position": "top_position_ls",
           "taker": "taker_ratio"}


def shape_rows(name: str, raw_rows: list[dict]) -> list[dict]:
    builder = FIELD_BUILDERS[name][1]
    out = []
    for r in raw_rows:
        shaped = builder(r)
        shaped["timestamp"] = int(r["timestamp"])
        out.append(shaped)
    return out


def merge_shaped(shaped_by_name: dict[str, list[dict]]) -> list[dict]:
    merged: dict[int, dict] = {}
    for rows in shaped_by_name.values():
        for r in rows:
            ts = r.pop("timestamp")
            merged.setdefault(ts, {"ts_ms": ts}).update(r)
    return [merged[ts] for ts in sorted(merged)]


class Collector:
    def __init__(self, cfg: Config):
        self.cfg = cfg
        self.store = Store(cfg.db_path)
        self.binance = BinanceClient()
        self.bybit = BybitClient()
        self.hl = HyperliquidClient()

    # -- Binance ------------------------------------------------------------
    def fetch_binance_snapshots(self, symbol: str, start_ms=None, end_ms=None, limit=PAGE) -> list[dict]:
        period = self.cfg.snapshot_period
        shaped = {}
        for name, (method, _) in FIELD_BUILDERS.items():
            kwargs = {"period": period, "limit": limit}
            if start_ms is not None:
                kwargs["start_ms"] = start_ms
            if end_ms is not None:
                kwargs["end_ms"] = end_ms
            try:
                shaped[name] = shape_rows(name, getattr(self.binance, method)(symbol, **kwargs))
            except Exception as e:  # noqa: BLE001
                log.warning("%s %s failed: %s", symbol, name, e)
                shaped[name] = []
        return merge_shaped(shaped)

    def attach_live_funding(self, symbol: str, rows: list[dict]) -> list[dict]:
        """premiumIndex gives current mark/funding; stamp onto the latest bucket."""
        if not rows:
            rows = [{"ts_ms": int(time.time() * 1000)}]
        try:
            px = self.binance.premium_index(symbol)
            rows[-1]["mark_price"] = float(px["markPrice"])
            rows[-1]["funding_rate"] = float(px["lastFundingRate"])
        except Exception as e:  # noqa: BLE001
            log.warning("%s premiumIndex failed: %s", symbol, e)
        return rows

    def _period_ms(self, period: str) -> int:
        unit_ms = period[-1]
        mult = {"m": 60_000, "h": 3_600_000, "d": 86_400_000}[unit_ms]
        return int(period[:-1]) * mult

    def backfill_symbol(self, symbol: str):
        days = self.cfg.backfill_days
        end = int(time.time() * 1000)
        start = end - days * 24 * 3600 * 1000
        total = 0
        # futures/data hist endpoints are END-anchored: a call returns the latest
        # `limit` rows within [startTime, endTime]. Page backwards in
        # limit*period-sized windows (verified live against the API).
        # Settled funding history (step function) so backfilled snapshots carry
        # a causal funding_rate instead of NULL — tolerant of endpoint failure.
        funding_rows: list[dict] = []
        try:
            funding_rows = fetch_funding_history(self.binance, symbol, start - 8 * 3600_000, end)
        except Exception as e:  # noqa: BLE001
            log.warning("%s funding history failed: %s", symbol, e)
        window = PAGE * self._period_ms(self.cfg.snapshot_period)
        page_end = end
        first_page = True
        while page_end > start:
            page_start = max(page_end - window, start)
            rows = self.fetch_binance_snapshots(symbol, start_ms=page_start, end_ms=page_end)
            if not rows:
                break
            attach_funding_step(rows, funding_rows)
            if first_page:
                self.attach_live_funding(symbol, rows)
                first_page = False
            total += self.store.upsert_snapshots(symbol, rows)
            nxt_end = rows[0]["ts_ms"] - 1
            if nxt_end >= page_end:  # no progress guard
                break
            page_end = nxt_end
            time.sleep(0.15)
        # klines backfill: at least 30d regardless of snapshot backfill_days, so
        # long-period indicators (e.g. EMA200 on 1H) have enough warmup candles
        k_total = 0
        cursor = end - max(days, 30) * 24 * 3600 * 1000
        while cursor < end:
            ks = self.binance.klines(symbol, self.cfg.kline_interval, PAGE, start_ms=cursor, end_ms=end)
            if not ks:
                break
            k_total += self.store.upsert_klines(symbol, self.cfg.kline_interval, ks)
            nxt = ks[-1]["ts_ms"] + 1
            if nxt <= cursor:
                break
            cursor = nxt
            time.sleep(0.15)
        log.info("%s backfill: %d snapshots, %d klines", symbol, total, k_total)

    # -- other venues --------------------------------------------------------
    def collect_bybit(self, symbol: str):
        try:
            t = self.bybit.tickers(symbol)
            if t:
                oi = float(t["openInterest"]) if t.get("openInterest") else None
                mark = float(t["markPrice"]) if t.get("markPrice") else None
                self.store.upsert_venue_snapshots([{
                    "symbol": symbol, "venue": "bybit", "ts_ms": int(time.time() * 1000),
                    "mark_price": mark,
                    "funding_rate": float(t["fundingRate"]) if t.get("fundingRate") else None,
                    "open_interest": oi,
                    "oi_value_usd": oi * mark if (oi and mark) else None,
                }])
            self.store.record_health("bybit", True)
        except Exception as e:  # noqa: BLE001
            self.store.record_health("bybit", False, str(e))
            log.warning("bybit %s: %s", symbol, e)

    def collect_hyperliquid(self):
        try:
            ctxs = self.hl.meta_and_asset_ctxs()
            rows = []
            now = int(time.time() * 1000)
            for sym in self.cfg.symbols:
                coin = self.cfg.hl_coin(sym)
                c = ctxs.get(coin)
                if c:
                    rows.append({
                        "symbol": sym, "venue": "hyperliquid", "ts_ms": now,
                        "mark_price": c["mark_price"],
                        # HL funding is hourly; convert to 8h-equivalent for comparability
                        "funding_rate": c["funding_rate_hourly"] * 8 if c["funding_rate_hourly"] is not None else None,
                        "open_interest": c["open_interest"],
                        "oi_value_usd": c["open_interest"] * c["mark_price"]
                        if c["open_interest"] and c["mark_price"] else None,
                    })
            if rows:
                self.store.upsert_venue_snapshots(rows)
            # configured whale wallets
            for addr in self.cfg.watch_addresses:
                pos = self.hl.positions_for(addr)
                if pos:
                    self.store.upsert_hl_positions(pos, now)
            self.store.record_health("hyperliquid", True)
        except Exception as e:  # noqa: BLE001
            self.store.record_health("hyperliquid", False, str(e))
            log.warning("hyperliquid: %s", e)

    def collect_large_trades(self, symbol: str):
        try:
            trades = self.binance.agg_trades(symbol, limit=500)
            big = flag_whale_trades(trades, self.cfg.large_trade_usd)
            if big:
                self.store.insert_large_trades(big)
                log.info("%s: %d whale-sized trades flagged", symbol, len(big))
        except Exception as e:  # noqa: BLE001
            log.warning("%s aggTrades: %s", symbol, e)

    # -- one full cycle ------------------------------------------------------
    def run_once(self, with_signals: bool = True) -> dict:
        summary = {}
        for symbol in self.cfg.symbols:
            try:
                rows = self.fetch_binance_snapshots(symbol, limit=60)
                self.attach_live_funding(symbol, rows)
                n = self.store.upsert_snapshots(symbol, rows)
                ks = self.binance.klines(symbol, self.cfg.kline_interval, limit=100)
                self.store.upsert_klines(symbol, self.cfg.kline_interval, ks)
                self.store.record_health("binance", True)
                summary[symbol] = {"snapshots": n, "klines": len(ks)}
            except Exception as e:  # noqa: BLE001
                self.store.record_health("binance", False, str(e))
                summary[symbol] = {"error": str(e)}
                continue
            self.collect_large_trades(symbol)
            self.collect_bybit(symbol)
        self.collect_hyperliquid()

        fired = 0
        if with_signals:
            for symbol in self.cfg.symbols:
                snaps = self.store.snapshots(symbol, limit=600)
                ks = self.store.klines(symbol, self.cfg.kline_interval, limit=300)
                # drop the still-forming last kline for sweep detection
                ks_closed = ks[:-1] if len(ks) > 1 else ks
                for sig in evaluate(symbol, snaps, ks_closed, self.cfg.thresholds):
                    if self.store.insert_signal(sig):
                        fired += 1
                        log.info("SIGNAL %s %s %s score=%.0f %s", symbol, sig["kind"],
                                 sig["direction"], sig["score"], "; ".join(sig["reasons"]))
        summary["_signals_fired"] = fired

        # entry-hit alerts for saved trade plans (price back at a plan's entry)
        summary["_alerts_fired"] = 0
        try:
            prices: dict[str, float] = {}
            for plan in self.store.plans_for_watch(limit=200):
                sym = plan["symbol"]
                if sym in prices:
                    continue
                last_ks = self.store.klines(sym, self.cfg.kline_interval, limit=1)
                # freshness guard: never alert off a stale close (untracked symbol)
                if last_ks and time.time() * 1000 - last_ks[-1]["ts_ms"] < 2 * 3600_000:
                    prices[sym] = last_ks[-1]["close"]
            fired_alerts = check_entry_alerts(self.store, prices, int(time.time() * 1000))
            for a in fired_alerts:
                log.info("ALERT %s", a["message"])
            summary["_alerts_fired"] = len(fired_alerts)
        except Exception as e:  # noqa: BLE001
            log.warning("entry alerts failed: %s", e)

        summary["_counts"] = self.store.counts()
        return summary

    def run_backfill(self):
        for symbol in self.cfg.symbols:
            try:
                self.backfill_symbol(symbol)
                self.store.record_health("binance_backfill", True)
            except Exception as e:  # noqa: BLE001
                self.store.record_health("binance_backfill", False, str(e))
                log.warning("%s backfill failed: %s", symbol, e)
        self.run_once()

    def loop(self):
        log.info("collector loop every %ss for %s", self.cfg.poll_seconds, self.cfg.symbols)
        while True:
            # Hot-reload the symbol list so symbols added via the web app
            # ("Track this symbol") are picked up without a restart.
            try:
                fresh = Config.load()
                if fresh.symbols != self.cfg.symbols:
                    log.info("tracked symbols updated: %s", fresh.symbols)
                    self.cfg.symbols = fresh.symbols
            except Exception as e:  # noqa: BLE001
                log.warning("config reload failed: %s", e)
            t0 = time.time()
            try:
                s = self.run_once()
                log.info("cycle done in %.1fs: %s", time.time() - t0, s)
            except Exception as e:  # noqa: BLE001
                log.exception("cycle failed: %s", e)
            time.sleep(max(self.cfg.poll_seconds - (time.time() - t0), 5))


def main():
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    ap = argparse.ArgumentParser(description="Trader tracker collector")
    ap.add_argument("--once", action="store_true", help="run one collection cycle and exit")
    ap.add_argument("--backfill", action="store_true", help="backfill history then one cycle")
    args = ap.parse_args()
    col = Collector(Config.load())
    if args.backfill:
        col.run_backfill()
    elif args.once:
        print(col.run_once())
    else:
        col.loop()


if __name__ == "__main__":
    main()
