"""Experiment 2 grid: one-variable-at-a-time variants on (a) stored recent
history (full strategy) and (b) long BTC 15m history (sweep component only).

Every variant is run with identical costs/hold defaults unless the variant
itself overrides them. Results are ranked but NOT auto-promoted: searching
many variants on the same data creates selection bias, so a candidate must
improve sequential net expectancy/PF on recent data AND not worsen long BTC
(plus split-half consistency) before it deserves forward paper trading.

Usage:
    python -m tracker.experiments --out backtest_results/experiment2
    python -m tracker.experiments --recent-only --out /tmp/opencode/exp2_recent
    python -m tracker.experiments --long-only --out /tmp/opencode/exp2_long
"""
from __future__ import annotations

import argparse
import json
import logging
import time
from dataclasses import replace
from datetime import datetime, timezone
from pathlib import Path

from .backtest import _stats, filter_disabled_kinds, run_backtest
from .backtest_long import _parse_date, fetch_klines, run_profile, sweep_events
from .config import Config
from .db import Store

log = logging.getLogger("experiments")

SWEEP_HIGH = "liquidity_sweep_high"
SWEEP_LOW = "liquidity_sweep_low"

# Recent-history (full strategy) variants: kwargs forwarded to run_backtest.
RECENT_VARIANTS: dict[str, dict] = {
    "baseline": {},
    "confirm1": {"entry_confirm_candles": 1},
    "confirm2": {"entry_confirm_candles": 2},
    "time_stop_8": {"time_stop_candles": 8},
    "time_stop_12": {"time_stop_candles": 12},
    "time_stop_16": {"time_stop_candles": 16},
    "time_stop_24": {"time_stop_candles": 24},
    "no_standalone_sweeps": {"disable_kinds": (SWEEP_HIGH, SWEEP_LOW)},
    "disable_sweep_low": {"disable_kinds": (SWEEP_LOW,)},
    "disable_sweep_high": {"disable_kinds": (SWEEP_HIGH,)},
    "stop_mult_1": {"stop_mult": 1.0},
    "stop_mult_1.5": {"stop_mult": 1.5},
    "stop_mult_3": {"stop_mult": 3.0},
    "min_risk_0.5": {"min_risk_pct": 0.5},
    "min_risk_1.5": {"min_risk_pct": 1.5},
    "min_risk_2": {"min_risk_pct": 2.0},
    "staged": {"high_winrate_mode": False},
    "staged_stop1": {"high_winrate_mode": False, "stop_mult": 1.0},
    "max_hold_24": {"max_hold": 24},
    "max_hold_96": {"max_hold": 96},
    "sweep_pen_0.10": {"sweep_min_penetration_pct": 0.10},
    "sweep_pen_0.20": {"sweep_min_penetration_pct": 0.20},
    "sweep_lookback_10": {"sweep_lookback_candles": 10},
    "sweep_lookback_40": {"sweep_lookback_candles": 40},
    # --- Phase 2 combos (from phase-1 winners; see results.json) ---
    "stop_mult_2.5": {"stop_mult": 2.5},
    "stop_mult_4": {"stop_mult": 4.0},
    "stop_mult_5": {"stop_mult": 5.0},
    "min_risk_3": {"min_risk_pct": 3.0},
    "disable_low_staged": {"disable_kinds": (SWEEP_LOW,), "high_winrate_mode": False},
    "disable_low_staged_stop3": {"disable_kinds": (SWEEP_LOW,), "high_winrate_mode": False, "stop_mult": 3.0},
    "disable_low_stop3": {"disable_kinds": (SWEEP_LOW,), "stop_mult": 3.0},
    "disable_low_minrisk1.5": {"disable_kinds": (SWEEP_LOW,), "min_risk_pct": 1.5},
    "staged_stop3": {"high_winrate_mode": False, "stop_mult": 3.0},
    "confirm2_stop3": {"entry_confirm_candles": 2, "stop_mult": 3.0},
    "max_hold_96_stop3": {"max_hold": 96, "stop_mult": 3.0},
    # --- Phase 3: pool touches + EMA100 trend gate + fade-only combos ---
    "touches2": {"sweep_min_level_touches": 2},
    "touches3": {"sweep_min_level_touches": 3},
    "trend_with": {"trend_gate": "with"},
    "trend_against": {"trend_gate": "against"},
    "trend_with_stop3": {"trend_gate": "with", "stop_mult": 3.0},
    "trend_against_stop3": {"trend_gate": "against", "stop_mult": 3.0},
    "touches2_stop3": {"sweep_min_level_touches": 2, "stop_mult": 3.0},
    "no_standalone_staged": {"disable_kinds": (SWEEP_HIGH, SWEEP_LOW), "high_winrate_mode": False},
    "no_standalone_staged_stop3": {"disable_kinds": (SWEEP_HIGH, SWEEP_LOW), "high_winrate_mode": False, "stop_mult": 3.0},
    "disable_high_staged_stop3": {"disable_kinds": (SWEEP_HIGH,), "high_winrate_mode": False, "stop_mult": 3.0},
    # --- Phase 4: retest-limit entries + trend/staged combos ---
    "retest4": {"retest_candles": 4},
    "retest8": {"retest_candles": 8},
    "retest16": {"retest_candles": 16},
    "retest8_stop3": {"retest_candles": 8, "stop_mult": 3.0},
    "retest8_trendwith": {"retest_candles": 8, "trend_gate": "with"},
    "retest8_trendwith_stop3": {"retest_candles": 8, "trend_gate": "with", "stop_mult": 3.0},
    "trendwith_staged_stop3": {"trend_gate": "with", "high_winrate_mode": False, "stop_mult": 3.0},
    "trendwith_touches2_stop3": {"trend_gate": "with", "sweep_min_level_touches": 2, "stop_mult": 3.0},
    "trendwith_stop5": {"trend_gate": "with", "stop_mult": 5.0},
    # --- Phase 5: extend long winners ---
    "trendwith_stop8": {"trend_gate": "with", "stop_mult": 8.0},
    "trendwith_stop10": {"trend_gate": "with", "stop_mult": 10.0},
    "retest8_trendwith_stop5": {"retest_candles": 8, "trend_gate": "with", "stop_mult": 5.0},
    "trendwith_staged_stop5": {"trend_gate": "with", "high_winrate_mode": False, "stop_mult": 5.0},
    "trendwith_touches2_stop5": {"trend_gate": "with", "sweep_min_level_touches": 2, "stop_mult": 5.0},
    "retest16_trendwith_stop5": {"retest_candles": 16, "trend_gate": "with", "stop_mult": 5.0},
}

# Long-BTC variants: th_overrides regenerate events; sim kwargs reuse them.
# profile: high_winrate default; staged variants set profile="staged".
LONG_VARIANTS: dict[str, dict] = {
    "baseline": {},
    "confirm1": {"entry_confirm_candles": 1},
    "confirm2": {"entry_confirm_candles": 2},
    "time_stop_8": {"time_stop_candles": 8},
    "time_stop_12": {"time_stop_candles": 12},
    "time_stop_16": {"time_stop_candles": 16},
    "time_stop_24": {"time_stop_candles": 24},
    "disable_sweep_low": {"disable_kinds": (SWEEP_LOW,)},
    "disable_sweep_high": {"disable_kinds": (SWEEP_HIGH,)},
    "stop_mult_1": {"th": {"stop_mult": 1.0}},
    "stop_mult_1.5": {"th": {"stop_mult": 1.5}},
    "stop_mult_3": {"th": {"stop_mult": 3.0}},
    "min_risk_0.5": {"th": {"min_risk_pct": 0.5}},
    "min_risk_1.5": {"th": {"min_risk_pct": 1.5}},
    "staged": {"profile": "staged"},
    "staged_stop1": {"profile": "staged", "th": {"stop_mult": 1.0}},
    "max_hold_24": {"max_hold": 24},
    "max_hold_96": {"max_hold": 96},
    "sweep_pen_0.10": {"th": {"sweep_min_penetration_pct": 0.10}},
    "sweep_pen_0.20": {"th": {"sweep_min_penetration_pct": 0.20}},
    "sweep_lookback_10": {"th": {"sweep_lookback_candles": 10}},
    "sweep_lookback_40": {"th": {"sweep_lookback_candles": 40}},
    # --- Phase 2 combos (from phase-1 winners; see results.json) ---
    "stop_mult_2.5": {"th": {"stop_mult": 2.5}},
    "stop_mult_4": {"th": {"stop_mult": 4.0}},
    "stop_mult_5": {"th": {"stop_mult": 5.0}},
    "stop_mult_6": {"th": {"stop_mult": 6.0}},
    "min_risk_2": {"th": {"min_risk_pct": 2.0}},
    "min_risk_3": {"th": {"min_risk_pct": 3.0}},
    "disable_low_staged": {"disable_kinds": (SWEEP_LOW,), "profile": "staged"},
    "disable_low_staged_stop3": {"disable_kinds": (SWEEP_LOW,), "profile": "staged", "th": {"stop_mult": 3.0}},
    "disable_low_stop3": {"disable_kinds": (SWEEP_LOW,), "th": {"stop_mult": 3.0}},
    "disable_high_stop3": {"disable_kinds": (SWEEP_HIGH,), "th": {"stop_mult": 3.0}},
    "staged_stop3": {"profile": "staged", "th": {"stop_mult": 3.0}},
    "confirm2_stop3": {"entry_confirm_candles": 2, "th": {"stop_mult": 3.0}},
    "pen20_stop3": {"th": {"sweep_min_penetration_pct": 0.20, "stop_mult": 3.0}},
    "max_hold_96_stop3": {"max_hold": 96, "th": {"stop_mult": 3.0}},
    # --- Phase 3: pool touches + EMA100 trend gate ---
    "touches2": {"th": {"sweep_min_level_touches": 2}},
    "touches3": {"th": {"sweep_min_level_touches": 3}},
    "trend_with": {"trend_gate": "with"},
    "trend_against": {"trend_gate": "against"},
    "trend_with_stop3": {"trend_gate": "with", "th": {"stop_mult": 3.0}},
    "trend_against_stop3": {"trend_gate": "against", "th": {"stop_mult": 3.0}},
    "touches2_stop3": {"th": {"sweep_min_level_touches": 2, "stop_mult": 3.0}},
    "disable_high_staged_stop3": {"disable_kinds": (SWEEP_HIGH,), "profile": "staged", "th": {"stop_mult": 3.0}},
    "disable_high_staged": {"disable_kinds": (SWEEP_HIGH,), "profile": "staged"},
    # --- Phase 4: retest-limit entries + trend/staged combos ---
    "retest4": {"retest_candles": 4},
    "retest8": {"retest_candles": 8},
    "retest16": {"retest_candles": 16},
    "retest8_stop3": {"retest_candles": 8, "th": {"stop_mult": 3.0}},
    "retest8_trendwith": {"retest_candles": 8, "trend_gate": "with"},
    "retest8_trendwith_stop3": {"retest_candles": 8, "trend_gate": "with", "th": {"stop_mult": 3.0}},
    "trendwith_staged_stop3": {"trend_gate": "with", "profile": "staged", "th": {"stop_mult": 3.0}},
    "trendwith_touches2_stop3": {"trend_gate": "with", "th": {"sweep_min_level_touches": 2, "stop_mult": 3.0}},
    "trendwith_stop5": {"trend_gate": "with", "th": {"stop_mult": 5.0}},
    # --- Phase 5: extend long winners ---
    "trendwith_stop8": {"trend_gate": "with", "th": {"stop_mult": 8.0}},
    "trendwith_stop10": {"trend_gate": "with", "th": {"stop_mult": 10.0}},
    "retest8_trendwith_stop5": {"retest_candles": 8, "trend_gate": "with", "th": {"stop_mult": 5.0}},
    "trendwith_staged_stop5": {"trend_gate": "with", "profile": "staged", "th": {"stop_mult": 5.0}},
    "trendwith_touches2_stop5": {"trend_gate": "with", "th": {"sweep_min_level_touches": 2, "stop_mult": 5.0}},
    "retest16_trendwith_stop5": {"retest_candles": 16, "trend_gate": "with", "th": {"stop_mult": 5.0}},
}

SPLIT_TS = int(datetime(2023, 1, 1, tzinfo=timezone.utc).timestamp() * 1000)


def _strip(obj):
    """Drop bulky trade/equity lists for JSON output."""
    if isinstance(obj, dict):
        return {k: _strip(v) for k, v in obj.items() if k not in ("trades", "sequential_trades", "equity")}
    if isinstance(obj, list):
        return [_strip(x) for x in obj]
    return obj


def _fmt(s: dict) -> str:
    return (f"n={s['trades']:5d} win={s['win_rate_pct']:4.1f}% avgNet={s['avg_r_net']:+.3f}R "
            f"totNet={s['total_r_net']:+.1f}R totGross={s['total_r_gross']:+.1f}R PF={s['profit_factor']} "
            f"maxDD={s['max_drawdown_r']}R")


def run_recent(cfg, store, variants: dict[str, dict]) -> dict:
    out = {}
    for name, kwargs in variants.items():
        t0 = time.time()
        res = run_backtest(store, cfg, variant_name=name, **kwargs)
        seq = res["sequential"]["overall"]
        by_kind = {k["kind"]: k for k in res["sequential"]["by_kind"]}
        out[name] = {
            "variant": res["variant"],
            "signal_counts": res["signal_counts"],
            "overall": res["overall"],
            "sequential_overall": seq,
            "sequential_by_kind": by_kind,
        }
        log.info("recent %-24s %s (%.1fs)", name, _fmt(seq), time.time() - t0)
    return out


def run_long_grid(cfg, variants: dict[str, dict], profiles_default="high_winrate") -> dict:
    symbol = "BTCUSDT"
    cache = Path("data") / f"{symbol.lower()}_15m_cache.csv"
    ks = fetch_klines(symbol, _parse_date("2020-01-01"), int(time.time() * 1000), cache)
    out = {}
    events_cache: dict[tuple, list] = {}

    def events_for(th):
        key = (th.sweep_lookback_candles, th.sweep_min_penetration_pct,
               th.sweep_v2_min_penetration_atr, th.sweep_v2_min_rejection_strength,
               th.sweep_min_level_touches)
        if key not in events_cache:
            events_cache[key] = sweep_events(symbol, ks, th)
        return events_cache[key]

    for name, spec in variants.items():
        t0 = time.time()
        th = replace(cfg.thresholds, **spec.get("th", {})) if spec.get("th") else cfg.thresholds
        events = filter_disabled_kinds(list(events_for(th)), spec.get("disable_kinds"))
        r = run_profile(symbol, ks, events, th, spec.get("profile", profiles_default),
                        max_hold=spec.get("max_hold", 48),
                        time_stop_candles=spec.get("time_stop_candles"),
                        entry_confirm_candles=spec.get("entry_confirm_candles", 0),
                        trend_gate=spec.get("trend_gate"),
                        retest_candles=spec.get("retest_candles", 0))
        seq_trades = r["sequential_trades"]
        first = _stats([t for t in seq_trades if t["entry_ts"] < SPLIT_TS])
        second = _stats([t for t in seq_trades if t["entry_ts"] >= SPLIT_TS])
        by_year_pf = {y: s["profit_factor"] for y, s in sorted(r["sequential"]["by_year"].items())}
        out[name] = {
            "spec": {k: (list(v) if isinstance(v, tuple) else v) for k, v in spec.items()},
            "events": len(events),
            "skipped": r["skipped_signals"],
            "overall": r["all"]["overall"],
            "sequential_overall": r["sequential"]["overall"],
            "sequential_by_kind": {k["kind"]: k for k in r["sequential"]["by_kind"]},
            "split_first_half_to_2022": first,
            "split_second_half_2023plus": second,
            "by_year_sequential_pf": by_year_pf,
        }
        log.info("long   %-24s %s | 1H PF=%s 2H PF=%s (%.1fs)",
                 name, _fmt(r["sequential"]["overall"]),
                 first["profit_factor"], second["profit_factor"], time.time() - t0)
    return out


def main():
    ap = argparse.ArgumentParser(description="Experiment 2 variant grid (recent + long BTC)")
    ap.add_argument("--out", default="backtest_results/experiment2")
    ap.add_argument("--recent-only", action="store_true")
    ap.add_argument("--long-only", action="store_true")
    ap.add_argument("--variants", default=None,
                    help="comma list subset of variant names (applies to both grids)")
    args = ap.parse_args()

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
    cfg = Config.load()
    wanted = ({s.strip() for s in args.variants.split(",") if s.strip()}
              if args.variants else None)
    results: dict = {}

    if not args.long_only:
        recent_variants = {k: v for k, v in RECENT_VARIANTS.items()
                           if wanted is None or k in wanted}
        store = Store(cfg.db_path)
        try:
            results["recent"] = run_recent(cfg, store, recent_variants)
        finally:
            store.close()

    if not args.recent_only:
        long_variants = {k: v for k, v in LONG_VARIANTS.items()
                         if wanted is None or k in wanted}
        results["long_btc"] = run_long_grid(cfg, long_variants)

    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "results.json").write_text(json.dumps(_strip(results), indent=1))

    for section in ("recent", "long_btc"):
        if section not in results:
            continue
        print(f"\n=== {section} ranked by sequential PF ===")
        ranked = sorted(results[section].items(),
                        key=lambda kv: ((kv[1]["sequential_overall"]["profit_factor"] or 0),
                                        kv[1]["sequential_overall"]["avg_r_net"]),
                        reverse=True)
        for name, v in ranked:
            extra = ""
            if section == "long_btc":
                extra = (f" | 1H PF={v['split_first_half_to_2022']['profit_factor']} "
                         f"2H PF={v['split_second_half_2023plus']['profit_factor']}")
            print(f"  {name:24s} {_fmt(v['sequential_overall'])}{extra}")
    print(f"\nresults written to {out_dir}/results.json")


if __name__ == "__main__":
    main()
