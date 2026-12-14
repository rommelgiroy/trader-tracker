"""Long-history (2020+) BTC backtest of the price-based component.

Why not the full live strategy? The fade-retail / OI-flush components need
Binance ``futures/data`` history (global/top L/S, taker ratio, OI), which
Binance only serves for ~30 days (verified: requests for 2020 return HTTP 400,
while klines and fundingRate go back to the perp's 2019 launch). There is no
free source for 2020-2026 positioning history, so a faithful 2020-2026
backtest of fade/OI does not exist to be run — inventing L/S series would
fabricate the very signal being evaluated.

What *is* reproducible causally for the whole period is the component that
trades standalone live: liquidity sweeps on closed 15m candles
(``tracker.signals.detect_sweep``), entered at the next candle's open with
trade-plan levels from ``tracker.tradeplan.generate_trade_plan`` and the same
staged-exit / cost simulation as ``tracker.backtest.simulate_trade``
(stop wins same-candle ties, round-trip cost deducted in R).

Data: Binance USD-M 15m klines via **CCXT** (`fetch_ohlcv`), paginated and
cached as CSV under ``data/`` (gitignored) so re-runs are offline and auditable.
"""
from __future__ import annotations

import argparse
import csv
import json
import logging
import time
from collections import defaultdict
from dataclasses import replace
from datetime import datetime, timezone
from pathlib import Path

from .backtest import (_sequential, _stats, apply_entry_confirm, ema_series,
                       filter_disabled_kinds, find_retest_entry, simulate_trade, trend_gate_ok)
from .ccxt_client import CcxtClient, to_ccxt_symbol
from .config import Config, Thresholds
from .signals import detect_sweep
from .tradeplan import generate_trade_plan

log = logging.getLogger("backtest_long")

INTERVAL_MS = 15 * 60 * 1000


def _parse_date(s: str) -> int:
    return int(datetime.strptime(s, "%Y-%m-%d").replace(tzinfo=timezone.utc).timestamp() * 1000)


def _iso(ts_ms: int) -> str:
    return datetime.fromtimestamp(ts_ms / 1000, tz=timezone.utc).strftime("%Y-%m-%dT%H:%MZ")


# --------------------------------------------------------------------------
# Data fetch / cache
# --------------------------------------------------------------------------

def _fetch_range(client: CcxtClient, symbol: str, start_ms: int, end_ms: int) -> list[dict]:
    """Paginate CCXT fetch_ohlcv (1500-candle pages) over [start_ms, end_ms]."""
    out: list[dict] = []
    start = start_ms
    while start <= end_ms:
        batch = client.klines(symbol, interval="15m", limit=1500, start_ms=start, end_ms=end_ms)
        if not batch:
            break
        out.extend(batch)
        start = batch[-1]["ts_ms"] + INTERVAL_MS
        if len(batch) < 1500:
            break
        log.info("fetched %d candles, up to %s", len(out), _iso(batch[-1]["ts_ms"]))
    # only fully-closed candles
    now_ms = int(time.time() * 1000)
    return [k for k in out if k["ts_ms"] + INTERVAL_MS <= now_ms]


def _load_cache(path: Path) -> list[dict]:
    rows = []
    with open(path, newline="") as f:
        for r in csv.DictReader(f):
            rows.append({"ts_ms": int(r["ts_ms"]), "open": float(r["open"]), "high": float(r["high"]),
                         "low": float(r["low"]), "close": float(r["close"]), "volume": float(r["volume"])})
    rows.sort(key=lambda k: k["ts_ms"])
    return rows


def _save_cache(path: Path, ks: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=["ts_ms", "open", "high", "low", "close", "volume"])
        w.writeheader()
        w.writerows(ks)


def fetch_klines(symbol: str, start_ms: int, end_ms: int, cache_path: Path,
                 client: CcxtClient | None = None, refresh: bool = False) -> list[dict]:
    """Candles in [start_ms, end_ms] (open times), fetching only missing ranges via CCXT."""
    client = client or CcxtClient()
    client.ensure_symbol(symbol)  # fail fast on unknown symbols; loads markets once
    ks: list[dict] = []
    if cache_path.exists() and not refresh:
        ks = _load_cache(cache_path)
        log.info("cache %s: %d candles", cache_path, len(ks))
    have = {k["ts_ms"] for k in ks}
    lo = min(have) if have else None
    hi = max(have) if have else None
    ranges = []
    if lo is None or lo > start_ms:
        ranges.append((start_ms, (lo - INTERVAL_MS) if lo else end_ms))
    if hi is None or hi < end_ms:
        ranges.append(((hi + INTERVAL_MS) if hi else start_ms, end_ms))
    # when cache is empty both ranges above describe the same fetch; dedupe
    seen_ranges = set()
    for a, b in ranges:
        if (a, b) in seen_ranges or a > b:
            continue
        seen_ranges.add((a, b))
        log.info("fetching %s .. %s", _iso(a), _iso(b))
        ks.extend(_fetch_range(client, symbol, a, b))
    by_ts = {k["ts_ms"]: k for k in ks}
    ks = [by_ts[t] for t in sorted(by_ts) if start_ms <= t <= end_ms]
    if cache_path.exists() and not refresh:
        merged = {k["ts_ms"]: k for k in _load_cache(cache_path)}
        merged.update({k["ts_ms"]: k for k in ks})
        _save_cache(cache_path, [merged[t] for t in sorted(merged)])
    else:
        _save_cache(cache_path, ks)
        merged = ks
    log.info("candles in range: %d (%s .. %s)", len(ks),
             _iso(ks[0]["ts_ms"]) if ks else "-", _iso(ks[-1]["ts_ms"]) if ks else "-")
    return ks


def continuity(ks: list[dict]) -> dict:
    gaps = [(ks[i - 1]["ts_ms"], ks[i]["ts_ms"]) for i in range(1, len(ks))
            if ks[i]["ts_ms"] - ks[i - 1]["ts_ms"] != INTERVAL_MS]
    expected = (ks[-1]["ts_ms"] - ks[0]["ts_ms"]) // INTERVAL_MS + 1 if ks else 0
    return {"candles": len(ks), "expected": expected, "gaps": len(gaps),
            "gap_examples": [{"from": _iso(a), "to": _iso(b)} for a, b in gaps[:5]]}


# --------------------------------------------------------------------------
# Backtest (sweep-only, same mechanics as tracker.backtest)
# --------------------------------------------------------------------------

def sweep_events(symbol: str, ks: list[dict], th: Thresholds) -> list[dict]:
    """Sweep events from closed candles, deduped in 15m buckets like live.

    detect_sweep only inspects the last candle and the prior
    ``sweep_lookback_candles`` ones, so a 21-candle window is equivalent to
    the full-history slice tracker.backtest used — but O(N) instead of O(N^2),
    which matters at ~210k candles."""
    n = th.sweep_lookback_candles
    events = []
    seen = set()
    emas = ema_series([k["close"] for k in ks])
    for idx in range(len(ks)):
        sig = detect_sweep(ks[max(0, idx - n):idx + 1], th)
        if not sig:
            continue
        key = (sig["kind"], sig["direction"], ks[idx]["ts_ms"] // INTERVAL_MS)
        if key in seen:
            continue
        seen.add(key)
        feats = dict(sig.get("features", {}))
        if idx >= 100 and emas[idx]:
            feats["trend_up"] = ks[idx]["close"] > emas[idx]
            feats["close_vs_ema100_pct"] = round((ks[idx]["close"] / emas[idx] - 1) * 100.0, 4)
        else:
            feats["trend_up"] = None
            feats["close_vs_ema100_pct"] = None
        events.append({"ts_ms": ks[idx]["ts_ms"], "symbol": symbol, "kind": sig["kind"],
                       "direction": sig["direction"], "score": sig["score"],
                       "reasons": sig["reasons"], "features": feats,
                       "candle_idx": idx})
    return events


def run_profile(symbol: str, ks: list[dict], events: list[dict], th: Thresholds,
                profile: str, max_hold: int = 48, cost_pct: float = 0.0012,
                time_stop_candles: int | None = None, entry_confirm_candles: int = 0,
                trend_gate: str | None = None, retest_candles: int = 0) -> dict:
    high_winrate = profile == "high_winrate"
    trades, skipped = [], 0
    for e in events:
        entry_idx = e["candle_idx"] + 1  # next candle open (backtest semantics)
        entry_override = None
        if entry_confirm_candles:
            confirmed = apply_entry_confirm(
                ks, e["candle_idx"], (e.get("features") or {}).get("swept_level"),
                e["direction"], entry_confirm_candles)
            if confirmed is None:
                skipped += 1
                continue
            entry_idx = confirmed
            e = {**e, "features": {**(e.get("features") or {}),
                                    "entry_confirm_candles": entry_confirm_candles}}
        if trend_gate and not trend_gate_ok(e["direction"], (e.get("features") or {}).get("trend_up"), trend_gate):
            skipped += 1
            continue
        if retest_candles:
            level = (e.get("features") or {}).get("swept_level")
            j = find_retest_entry(ks, e["candle_idx"], level, e["direction"], retest_candles)
            if j is None:
                skipped += 1
                continue
            entry_idx = j
            entry_override = level
            e = {**e, "features": {**(e.get("features") or {}), "retest_candles": retest_candles}}
        if entry_idx < 20 or entry_idx >= len(ks):
            skipped += 1
            continue
        plan = generate_trade_plan(
            symbol=symbol, direction=e["direction"],
            entry_price=entry_override if entry_override is not None else ks[entry_idx]["open"],
            klines=ks[max(0, entry_idx - 300):entry_idx],
            source="backtest_long", signal_kind=e["kind"], score=e["score"],
            min_risk_pct=th.min_risk_pct, stop_mult=th.stop_mult,
            high_winrate=high_winrate)
        trade = simulate_trade(e, ks, entry_idx, plan, max_hold=max_hold, cost_pct=cost_pct,
                               time_stop_candles=time_stop_candles,
                               entry_price_override=entry_override)
        if trade is None:
            skipped += 1
            continue
        trades.append({"profile": profile, **trade})
    trades.sort(key=lambda t: t["entry_ts"])
    seq = _sequential(trades)
    return {"profile": profile, "skipped_signals": skipped,
            "all": _summarize_custom(trades), "sequential": _summarize_custom(seq),
            "trades": trades, "sequential_trades": seq}


def _summarize_custom(trades: list[dict]) -> dict:
    by_kind = []
    for kind in sorted({t["kind"] for t in trades}):
        subset = [t for t in trades if t["kind"] == kind]
        by_kind.append({"kind": kind, "direction": subset[0]["direction"], **_stats(subset)})
    by_year = {}
    years = sorted({datetime.fromtimestamp(t["entry_ts"] / 1000, tz=timezone.utc).year for t in trades})
    for y in years:
        subset = [t for t in trades if datetime.fromtimestamp(t["entry_ts"] / 1000, tz=timezone.utc).year == y]
        by_year[str(y)] = {**_stats(subset),
                           "by_kind": {kind: _stats([t for t in subset if t["kind"] == kind])
                                       for kind in sorted({t["kind"] for t in subset})}}
    equity, cum = [], 0.0
    for t in sorted(trades, key=lambda x: x["exit_ts"]):
        cum += t["r_net"]
        equity.append({"ts": t["exit_ts"], "cum_r": round(cum, 2)})
    return {"overall": _stats(trades), "by_kind": by_kind, "by_year": by_year, "equity": equity}


def benchmarks(ks: list[dict]) -> dict:
    if not ks:
        return {}
    first, last = ks[0], ks[-1]
    year_ends = {}
    for y in range(2020, 2027):
        cutoff = _parse_date(f"{y}-12-31")
        in_year = [k for k in ks if k["ts_ms"] <= cutoff + 86_399_999 and
                   datetime.fromtimestamp(k["ts_ms"] / 1000, tz=timezone.utc).year == y]
        if in_year:
            year_ends[str(y)] = {"close": in_year[-1]["close"], "ts": in_year[-1]["ts_ms"]}
    return {
        "buy_and_hold": {"from_price": first["open"], "to_price": last["close"],
                         "pct": round((last["close"] / first["open"] - 1) * 100, 1),
                         "from_ts": first["ts_ms"], "to_ts": last["ts_ms"]},
        "year_end_close": year_ends,
    }


def run_long(symbol: str, ks: list[dict], th: Thresholds, profiles=("high_winrate", "staged"),
             max_hold: int = 48, cost_pct: float = 0.0012, variant_name: str | None = None,
             time_stop_candles: int | None = None, entry_confirm_candles: int = 0,
             disable_kinds: tuple[str, ...] | None = None, trend_gate: str | None = None,
             retest_candles: int = 0) -> dict:
    events = filter_disabled_kinds(sweep_events(symbol, ks, th), disable_kinds)
    counts = defaultdict(int)
    for e in events:
        counts[e["kind"]] += 1
    results = {}
    for p in profiles:
        log.info("simulating profile=%s (%d events)", p, len(events))
        t0 = time.time()
        r = run_profile(symbol, ks, events, th, p, max_hold=max_hold, cost_pct=cost_pct,
                        time_stop_candles=time_stop_candles, entry_confirm_candles=entry_confirm_candles,
                        trend_gate=trend_gate, retest_candles=retest_candles)
        log.info("profile=%s done in %.1fs: %d trades", p, time.time() - t0, len(r["trades"]))
        results[p] = r
    return {
        "symbol": symbol, "interval": "15m",
        "coverage": {"from_ts": ks[0]["ts_ms"], "to_ts": ks[-1]["ts_ms"],
                     "from": _iso(ks[0]["ts_ms"]), "to": _iso(ks[-1]["ts_ms"]),
                     **continuity(ks)},
        "components": {
            "included": ["liquidity_sweep_high", "liquidity_sweep_low (price-only, standalone as live)"],
            "excluded": {"fade_retail_*": "needs Binance futures/data L/S + taker history (~30d max, HTTP 400 for 2020)",
                         "oi_flush": "needs openInterestHist (~30d max, HTTP 400 for 2020)"},
        },
        "signal_counts": dict(counts),
        "max_hold_candles": max_hold, "cost_pct": cost_pct,
        "variant": {"name": variant_name or "baseline",
                    "sweep_v2_min_penetration_atr": th.sweep_v2_min_penetration_atr,
                    "sweep_v2_min_rejection_strength": th.sweep_v2_min_rejection_strength,
                    "time_stop_candles": time_stop_candles,
                    "entry_confirm_candles": entry_confirm_candles,
                    "trend_gate": trend_gate,
                    "retest_candles": retest_candles,
                    "disable_kinds": list(disable_kinds or ())},
        "thresholds": {"sweep_lookback_candles": th.sweep_lookback_candles,
                       "sweep_min_penetration_pct": th.sweep_min_penetration_pct,
                       "sweep_v2_min_penetration_atr": th.sweep_v2_min_penetration_atr,
                       "sweep_v2_min_rejection_strength": th.sweep_v2_min_rejection_strength,
                       "min_risk_pct": th.min_risk_pct, "stop_mult": th.stop_mult,
                       "high_winrate_mode": th.high_winrate_mode},
        "benchmarks": benchmarks(ks),
        "profiles": {p: {k: v for k, v in r.items() if k not in ("trades", "sequential_trades")}
                     | {"trades": len(r["trades"]), "sequential_trades": len(r["sequential_trades"])}
                     for p, r in results.items()},
        "_results": results,
    }


def main():
    ap = argparse.ArgumentParser(description="Long-history BTC sweep backtest (2020-2026)")
    ap.add_argument("--symbol", default="BTCUSDT")
    ap.add_argument("--from", dest="from_date", default="2020-01-01")
    ap.add_argument("--to", dest="to_date", default=None, help="YYYY-MM-DD (default: today)")
    ap.add_argument("--out", default="backtest_results/btc_2020_2026")
    ap.add_argument("--cache", default=None)
    ap.add_argument("--refresh", action="store_true", help="refetch all candles")
    ap.add_argument("--max-hold", type=int, default=48)
    ap.add_argument("--cost-pct", type=float, default=0.0012)
    ap.add_argument("--profiles", default="high_winrate,staged")
    ap.add_argument("--sweep-v2-min-penetration-atr", type=float, default=None,
                    help="Sweep-v2 gate: minimum wick penetration in ATR units (0=off)")
    ap.add_argument("--sweep-v2-min-rejection-strength", type=float, default=None,
                    help="Sweep-v2 gate: minimum rejection strength 0..1 (0=off)")
    ap.add_argument("--variant-name", default=None, help="label recorded in summary.json")
    ap.add_argument("--time-stop-candles", type=int, default=None)
    ap.add_argument("--entry-confirm-candles", type=int, default=0)
    ap.add_argument("--disable-kinds", default=None,
                    help="comma list of signal kinds to exclude, e.g. liquidity_sweep_low")
    ap.add_argument("--stop-mult", type=float, default=None)
    ap.add_argument("--min-risk-pct", type=float, default=None)
    args = ap.parse_args()

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
    cfg = Config.load()
    start_ms = _parse_date(args.from_date)
    end_ms = _parse_date(args.to_date) + 86_399_999 if args.to_date else int(time.time() * 1000)
    cache = Path(args.cache) if args.cache else Path("data") / f"{args.symbol.lower()}_15m_cache.csv"
    ks = fetch_klines(args.symbol, start_ms, end_ms, cache, refresh=args.refresh)
    if len(ks) < 1000:
        raise SystemExit(f"only {len(ks)} candles fetched — aborting")

    th_overrides = {}
    if args.sweep_v2_min_penetration_atr is not None:
        th_overrides["sweep_v2_min_penetration_atr"] = args.sweep_v2_min_penetration_atr
    if args.sweep_v2_min_rejection_strength is not None:
        th_overrides["sweep_v2_min_rejection_strength"] = args.sweep_v2_min_rejection_strength
    if args.stop_mult is not None:
        th_overrides["stop_mult"] = args.stop_mult
    if args.min_risk_pct is not None:
        th_overrides["min_risk_pct"] = args.min_risk_pct
    th = replace(cfg.thresholds, **th_overrides) if th_overrides else cfg.thresholds
    result = run_long(args.symbol, ks, th,
                      profiles=tuple(p.strip() for p in args.profiles.split(",") if p.strip()),
                      max_hold=args.max_hold, cost_pct=args.cost_pct,
                      variant_name=args.variant_name,
                      time_stop_candles=args.time_stop_candles,
                      entry_confirm_candles=args.entry_confirm_candles,
                      disable_kinds=tuple(s.strip() for s in args.disable_kinds.split(",") if s.strip()) if args.disable_kinds else None)
    results = result.pop("_results")

    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    (out / "summary.json").write_text(json.dumps(result, indent=1))

    all_rows, seq_rows = [], []
    for p, r in results.items():
        all_rows.extend(r["trades"])
        seq_rows.extend(r["sequential_trades"])
    for name, rows in (("trades.csv", all_rows), ("sequential_trades.csv", seq_rows)):
        rows.sort(key=lambda t: (t["entry_ts"], t["profile"]))
        with open(out / name, "w", newline="") as f:
            w = csv.DictWriter(f, fieldnames=list(rows[0].keys()))
            w.writeheader()
            w.writerows(rows)

    cov = result["coverage"]
    print(f"\n=== {args.symbol} 15m {cov['from']} .. {cov['to']} | {cov['candles']} candles, {cov['gaps']} gaps")
    print(f"signals: {result['signal_counts']}")
    bh = result["benchmarks"]["buy_and_hold"]
    print(f"buy & hold (context only): ${bh['from_price']:,.2f} -> ${bh['to_price']:,.2f} ({bh['pct']:+.1f}%)")
    for p, r in results.items():
        for label, view in (("ALL SIGNALS", "all"), ("SEQUENTIAL", "sequential")):
            o = r[view]["overall"]
            print(f"[{p}] {label}: {o['trades']} trades | win {o['win_rate_pct']}% | avg {o['avg_r_net']:+.3f}R net | "
                  f"total {o['total_r_net']:+.1f}R (gross {o['total_r_gross']:+.1f}R) | PF {o['profit_factor']} | maxDD {o['max_drawdown_r']}R")
        print("  by year (sequential):")
        for y, s in sorted(r["sequential"]["by_year"].items()):
            print(f"    {y}: trades={s['trades']:5d} win={s['win_rate_pct']}% avgR={s['avg_r_net']:+.3f} totalR={s['total_r_net']:+.1f} PF={s['profit_factor']} maxDD={s['max_drawdown_r']}R")
    print(f"results written to {out}/summary.json, trades.csv, sequential_trades.csv")


if __name__ == "__main__":
    main()
