"""Causal backtest of the fade-retail / hunt-liquidity strategy over stored history.

Methodology (no lookahead):
- Signals are generated exactly as live, but only from data available at that
  moment: fade/flush from a forward-filled snapshot composite, sweeps from
  closed 15m candles. Live dedupe (15m bucket per kind+symbol+direction) is replicated.
- Fade entries require confirmation (tracker.signals.evaluate semantics):
  a same-direction sweep must have closed within
  `thresholds.fade_confirm_sweep_hours` before the fade snapshot. Blind fades
  are not traded. Standalone sweeps trade on their own.
- Entry is the NEXT 15m candle open after the signal timestamp.
- Trade levels come from tracker.tradeplan.generate_trade_plan computed on
  closed candles before entry (same code path as the live Trade Planner),
  including its min-risk floor (`thresholds.min_risk_pct`), stop multiplier
  (`thresholds.stop_mult`) and exit profile (`thresholds.high_winrate_mode`).
- Exits simulate candle-by-candle over the plan's targets (high-winrate
  profile by default: 80% at +0.4R, 20% at +1.2R on the widened stop; staged
  profile: 50% TP1 / 30% TP2 / 20% TP3), rest at the stop; if both stop and a
  target are touched in one candle the stop fills first (conservative).
  Max hold 48 candles (12h) by default, then market close.

Optimization evidence (7d stored history, one downtrend regime — treat as
indicative, not proof): blind all-signals lost gross and net (PF 0.73 seq);
sweep-confirmed fades were the only fade subset with positive gross; stops
with cost_R>0.25 lost at PF 0.43 while wider/floored stops cut both cost drag
and whipsaw. Filters that were tested and *rejected* for making things worse
or adding nothing: trend/EMA alignment gates, score-threshold hikes (max
realized fade score is ~50 in calm funding regimes), breakeven-after-TP1,
episode cooldowns on top of confirmation, and TP reallocation.
- PnL is in R multiples (1R = stop distance), fixed-risk, no compounding.
  Round-trip cost (fees+slippage, default 0.12% of entry) is deducted in R.

Data caveat: stored history is whatever the collector has ingested (7d backfill
+ live). Results over short/confined samples are indicative, not proof of edge.
"""
from __future__ import annotations

import bisect
import csv
import json
import logging
from dataclasses import replace
from pathlib import Path

from .config import Config, Thresholds
from .db import Store
from .signals import COMPOSITE_COLS, detect_sweep, fade_scores
from .tradeplan import generate_trade_plan

log = logging.getLogger("backtest")

EXTRA_COLS = COMPOSITE_COLS + ("mark_price", "funding_rate")

# Feature fields flattened onto every simulated trade (None when not
# applicable to the signal kind) so trades.csv can be segmented offline.
TRADE_FEATURE_COLS = (
    "crowd_score", "funding_score", "divergence_score", "taker_score",
    "retail_long_short", "top_position_ls", "funding_rate", "taker_ratio",
    "swept_level", "penetration_pct", "penetration_atr", "rejection_strength",
    "atr_14", "oi_change_pct", "sweep_age_hours", "entry_confirm_candles",
    "level_touches", "trend_up", "close_vs_ema100_pct", "retest_candles",
)

FADE_COMPONENT_CHOICES = ("crowd", "funding", "divergence", "taker")

# Predefined one-variable-at-a-time variants for --ablate. Values are
# hypotheses to test, not tuned optima; defaults elsewhere stay live-safe.
ABLATION_VARIANTS: dict[str, dict] = {
    "baseline": {},
    "sweep_v2": {"sweep_v2_min_penetration_atr": 0.25,
                 "sweep_v2_min_rejection_strength": 0.5},
    "fade_core": {"fade_required_components": ("crowd", "divergence", "taker")},
    "combined_v1": {"sweep_v2_min_penetration_atr": 0.25,
                    "sweep_v2_min_rejection_strength": 0.5,
                    "fade_required_components": ("crowd", "divergence", "taker")},
}


def parse_fade_require(spec: str | None) -> tuple[str, ...]:
    """Parse '--fade-require crowd,divergence,taker' into a validated tuple."""
    if not spec:
        return ()
    parts = tuple(p.strip().lower() for p in spec.split(",") if p.strip())
    unknown = [p for p in parts if p not in FADE_COMPONENT_CHOICES]
    if unknown:
        raise ValueError(f"unknown fade components {unknown}; valid: {list(FADE_COMPONENT_CHOICES)}")
    return parts


def filter_disabled_kinds(events: list[dict], disable_kinds: tuple[str, ...] | None) -> list[dict]:
    """Drop events whose kind is in ``disable_kinds`` (Experiment 2 ablation:
    e.g. disable standalone sweeps or only ``liquidity_sweep_low``)."""
    if not disable_kinds:
        return events
    disabled = set(disable_kinds)
    return [e for e in events if e["kind"] not in disabled]


def apply_entry_confirm(ks: list[dict], signal_idx: int, swept_level: float | None,
                        direction: str, confirm_candles: int) -> int | None:
    """Experiment 2 confirmation-entry rule for sweep events.

    Baseline entry is the open of candle ``signal_idx + 1``. With
    ``confirm_candles >= 1``, the next N candles must ALL close back inside
    the swept level (short: close < level; long: close > level); entry is
    then delayed to the open after the last confirmation candle. Returns
    the entry candle index, or None if confirmation fails / data is missing.
    """
    if confirm_candles <= 0:
        return signal_idx + 1
    if swept_level is None or signal_idx < 0:
        return None
    start = signal_idx + 1
    end = start + confirm_candles  # exclusive; entry candle index == end
    if end >= len(ks):
        return None
    for c in ks[start:end]:
        if direction == "short" and not c["close"] < swept_level:
            return None
        if direction == "long" and not c["close"] > swept_level:
            return None
    return end


def ema_series(closes: list[float], period: int = 100) -> list[float]:
    """Incremental EMA (seeded with the first close); O(N)."""
    alpha = 2.0 / (period + 1)
    out: list[float] = []
    ema = None
    for c in closes:
        ema = c if ema is None else alpha * c + (1 - alpha) * ema
        out.append(ema)
    return out


def trend_gate_ok(direction: str, trend_up: bool | None, gate: str | None) -> bool:
    """Experiment-3 trend gate for sweep events. ``trend_up`` = signal-candle
    close above EMA100 of closes. gate="with": long only in uptrend, short
    only in downtrend. gate="against": the reverse (pure mean-reversion).
    None gate or unknown trend (warmup) always passes."""
    if not gate or trend_up is None:
        return True
    if gate == "with":
        return trend_up if direction == "long" else not trend_up
    if gate == "against":
        return (not trend_up) if direction == "long" else trend_up
    raise ValueError(f"unknown trend_gate {gate!r} (valid: 'with', 'against')")


def generate_events(symbol: str, snaps: list[dict], ks: list[dict], th: Thresholds,
                    cooldown_ms: int = 15 * 60 * 1000) -> list[dict]:
    """All deduped causal signals for one symbol, sorted by time."""
    events: list[dict] = []

    # Fade + OI flush from a forward-only snapshot composite.
    last_vals: dict = {}
    oi_series: list[float | None] = []
    for i, s in enumerate(snaps):
        for col in EXTRA_COLS:
            if s.get(col) is not None:
                last_vals[col] = s[col]
        oi_series.append(last_vals.get("open_interest"))
        composite = {**last_vals, "ts_ms": s["ts_ms"]}
        for sig in fade_scores(composite, th):
            events.append({"ts_ms": s["ts_ms"], "symbol": symbol, "kind": sig["kind"],
                           "direction": sig["direction"], "score": sig["score"],
                           "reasons": sig["reasons"], "features": sig.get("features", {})})
        if i >= 48 and oi_series[-1] and oi_series[-49]:
            chg = (oi_series[-1] - oi_series[-49]) / oi_series[-49] * 100.0
            if chg <= -th.oi_flush_pct_4h:
                events.append({"ts_ms": s["ts_ms"], "symbol": symbol, "kind": "oi_flush",
                               "direction": "neutral",
                               "score": round(min(abs(chg) / (th.oi_flush_pct_4h * 2), 1.0) * 100, 1),
                               "reasons": [f"open interest flushed {chg:.1f}% over ~4h (forced unwind)"],
                               "features": {"oi_change_pct": round(chg, 3)}})

    # Sweeps from closed candles only. detect_sweep inspects just the last
    # candle + prior lookback, so a window slice is equivalent to the full
    # history slice but O(N) instead of O(N^2) (matters for 2020+ data).
    emas = ema_series([k["close"] for k in ks]) if ks else []
    for idx in range(len(ks)):
        sig = detect_sweep(ks[max(0, idx - th.sweep_lookback_candles):idx + 1], th)
        if sig:
            feats = dict(sig.get("features", {}))
            if idx >= 100 and emas[idx]:
                feats["trend_up"] = ks[idx]["close"] > emas[idx]
                feats["close_vs_ema100_pct"] = round((ks[idx]["close"] / emas[idx] - 1) * 100.0, 4)
            else:
                feats["trend_up"] = None
                feats["close_vs_ema100_pct"] = None
            events.append({"ts_ms": ks[idx]["ts_ms"], "symbol": symbol, "kind": sig["kind"],
                           "direction": sig["direction"], "score": sig["score"],
                           "reasons": sig["reasons"], "features": feats})

    events.sort(key=lambda e: e["ts_ms"])

    # Sweep confirmation gate (mirrors signals.evaluate): drop fade events
    # with no same-direction sweep closed within the configured window before
    # the fade snapshot. Standalone sweeps and OI flushes pass through.
    window_ms = th.fade_confirm_sweep_hours * 3_600_000
    if window_ms > 0:
        sweep_ts = {"long": [], "short": []}
        for e in events:
            if e["kind"].startswith("liquidity_sweep") and e["direction"] in sweep_ts:
                sweep_ts[e["direction"]].append(e["ts_ms"])
        kept = []
        for e in events:
            if e["kind"].startswith("fade_"):
                prior = sweep_ts.get(e["direction"], [])
                i = bisect.bisect_right(prior, e["ts_ms"]) - 1
                if i < 0 or e["ts_ms"] - prior[i] > window_ms:
                    continue
                age_h = (e["ts_ms"] - prior[i]) / 3_600_000
                e = {**e, "reasons": [*e["reasons"],
                                      f"confirmed: same-direction liquidity sweep {age_h:.1f}h ago"],
                     "features": {**e.get("features", {}), "sweep_age_hours": round(age_h, 3)}}
            kept.append(e)
        events = kept

    seen: set[tuple] = set()
    out = []
    for e in events:
        key = (e["kind"], e["direction"], e["ts_ms"] // cooldown_ms)
        if key in seen:
            continue
        seen.add(key)
        out.append(e)
    return out


def find_retest_entry(ks: list[dict], signal_idx: int, level: float | None,
                      direction: str, max_candles: int) -> int | None:
    """First candle after the signal that touches the swept level again
    (short: high >= level; long: low <= level), searching at most
    ``max_candles`` candles. Returns its index or None (skip the signal)."""
    if level is None or signal_idx < 0 or max_candles <= 0:
        return None
    end = min(len(ks), signal_idx + 1 + max_candles)
    for j in range(signal_idx + 1, end):
        if direction == "short" and ks[j]["high"] >= level:
            return j
        if direction == "long" and ks[j]["low"] <= level:
            return j
    return None


def simulate_trade(event: dict, ks: list[dict], entry_idx: int, plan: dict,
                   max_hold: int = 48, cost_pct: float = 0.0012,
                   time_stop_candles: int | None = None,
                   entry_price_override: float | None = None) -> dict | None:
    """Staged-exit simulation from entry_idx. Returns a trade record or None.

    ``time_stop_candles`` (Experiment 2): if TP1 has not been hit within that
    many candles from entry, exit the remainder at that candle's close
    (exit_reason="time_stop"). None/0 disables. This tests cutting the
    large cohort of trades that never reach TP1 and otherwise run to a
    full −1R stop."""
    if entry_idx < 0 or entry_idx >= len(ks):
        return None
    direction = event["direction"]
    is_long = direction == "long"
    entry = entry_price_override if entry_price_override is not None else ks[entry_idx]["open"]
    sl = plan["stop_loss"]
    risk = plan["risk_distance"]
    if risk <= 0:
        return None
    stages = [{"price": tp["price"], "frac": tp["exit_pct"] / 100.0, "r": tp["r_multiple"]}
              for tp in plan["take_profits"]]
    remaining = 1.0
    realized = 0.0
    tp_hits = 0
    # Raw intrabar excursion diagnostics (order within a candle is unknown,
    # so these can exceed the realised exit levels; they are features for
    # offline segmentation, not fills).
    mfe_r = 0.0
    mae_r = 0.0
    time_to_tp1_candles = None
    end_idx = min(entry_idx + max_hold - 1, len(ks) - 1)
    exit_ts = ks[end_idx]["ts_ms"]
    exit_reason = "timeout"

    for j in range(entry_idx, end_idx + 1):
        c = ks[j]
        if is_long:
            mfe_r = max(mfe_r, (c["high"] - entry) / risk)
            mae_r = min(mae_r, (c["low"] - entry) / risk)
        else:
            mfe_r = max(mfe_r, (entry - c["low"]) / risk)
            mae_r = min(mae_r, (entry - c["high"]) / risk)
        # stop first if touched this candle (conservative)
        if (is_long and c["low"] <= sl) or (not is_long and c["high"] >= sl):
            realized += remaining * -1.0
            remaining = 0.0
            exit_ts = c["ts_ms"]
            exit_reason = "stop"
            break
        while tp_hits < len(stages):
            stg = stages[tp_hits]
            hit = c["high"] >= stg["price"] if is_long else c["low"] <= stg["price"]
            if not hit:
                break
            realized += stg["frac"] * stg["r"]
            remaining -= stg["frac"]
            tp_hits += 1
            if tp_hits == 1 and time_to_tp1_candles is None:
                time_to_tp1_candles = j - entry_idx + 1
        if remaining <= 1e-9:
            exit_ts = c["ts_ms"]
            exit_reason = "target"
            break
        if time_stop_candles and tp_hits == 0 and (j - entry_idx + 1) >= time_stop_candles:
            r_close = ((c["close"] - entry) / risk) if is_long else ((entry - c["close"]) / risk)
            realized += remaining * r_close
            remaining = 0.0
            exit_ts = c["ts_ms"]
            exit_reason = "time_stop"
            break
    else:
        last_close = ks[end_idx]["close"]
        r_last = ((last_close - entry) / risk) if is_long else ((entry - last_close) / risk)
        realized += remaining * r_last

    cost_r = cost_pct * entry / risk
    feats = event.get("features") or {}
    return {
        "symbol": event["symbol"], "kind": event["kind"], "direction": direction,
        "score": event["score"], "signal_ts": event["ts_ms"],
        "entry_ts": ks[entry_idx]["ts_ms"], "entry_price": round(entry, 6),
        "stop_loss": round(sl, 6),
        "tp1": round(stages[0]["price"], 6) if stages else None,
        "tp2": round(stages[1]["price"], 6) if len(stages) > 1 else None,
        "tp3": round(stages[2]["price"], 6) if len(stages) > 2 else None,
        "exit_ts": exit_ts, "exit_reason": exit_reason, "tp_hits": tp_hits,
        "hold_candles": int((exit_ts - ks[entry_idx]["ts_ms"]) // 900_000) + 1,
        "r_gross": round(realized, 4), "cost_r": round(cost_r, 4),
        "r_net": round(realized - cost_r, 4),
        # --- feature logging for segmentation / ablation analysis ---
        **{col: feats.get(col) for col in TRADE_FEATURE_COLS},
        "plan_atr": plan.get("atr"),
        "risk_pct_of_entry": round(risk / entry * 100.0, 4) if entry else None,
        "mae_r": round(mae_r, 4), "mfe_r": round(mfe_r, 4),
        "time_to_tp1_candles": time_to_tp1_candles,
    }


def _stats(trades: list[dict]) -> dict:
    if not trades:
        return {"trades": 0, "win_rate_pct": 0.0, "avg_r_net": 0.0, "total_r_net": 0.0,
                "total_r_gross": 0.0, "profit_factor": 0.0, "max_drawdown_r": 0.0, "avg_hold_candles": 0.0}
    rs = [t["r_net"] for t in trades]
    wins = [r for r in rs if r > 0]
    losses = [r for r in rs if r <= 0]
    # equity by exit time -> max drawdown
    equity = sorted(trades, key=lambda t: t["exit_ts"])
    cum = peak = max_dd = 0.0
    for t in equity:
        cum += t["r_net"]
        peak = max(peak, cum)
        max_dd = max(max_dd, peak - cum)
    gross_profit = sum(wins)
    gross_loss = abs(sum(losses))
    return {
        "trades": len(trades),
        "win_rate_pct": round(len(wins) / len(trades) * 100, 1),
        "avg_r_net": round(sum(rs) / len(rs), 4),
        "total_r_net": round(sum(rs), 2),
        "total_r_gross": round(sum(t["r_gross"] for t in trades), 2),
        "profit_factor": round(gross_profit / gross_loss, 2) if gross_loss > 0 else None,
        "max_drawdown_r": round(max_dd, 2),
        "avg_hold_candles": round(sum(t["hold_candles"] for t in trades) / len(trades), 1),
    }


def _sequential(trades: list[dict]) -> list[dict]:
    """One open position per symbol: skip signals that arrive while a trade
    in the same symbol is still open. This is how a discretionary trader
    following the planner would actually take these signals."""
    kept = []
    open_until: dict[str, int] = {}
    for t in sorted(trades, key=lambda x: x["entry_ts"]):
        if t["entry_ts"] > open_until.get(t["symbol"], -1):
            kept.append(t)
            open_until[t["symbol"]] = t["exit_ts"]
    return kept


def _summarize(trades: list[dict], symbols: list[str] | None = None) -> dict:
    by_kind = []
    for kind in sorted({t["kind"] for t in trades}):
        subset = [t for t in trades if t["kind"] == kind]
        by_kind.append({"kind": kind, "direction": subset[0]["direction"], **_stats(subset)})
    equity = []
    cum = 0.0
    for t in sorted(trades, key=lambda x: x["exit_ts"]):
        cum += t["r_net"]
        equity.append({"ts": t["exit_ts"], "cum_r": round(cum, 2)})
    out = {"overall": _stats(trades), "by_kind": by_kind, "equity": equity}
    if symbols:
        out["by_symbol"] = [{"symbol": s, **_stats([t for t in trades if t["symbol"] == s])}
                            for s in symbols if any(t["symbol"] == s for t in trades)]
    return out


def run_backtest(store: Store, cfg: Config, symbols: list[str] | None = None,
                 max_hold: int = 48, cost_pct: float = 0.0012,
                 fade_required_components: tuple[str, ...] | None = None,
                 sweep_v2_min_penetration_atr: float | None = None,
                 sweep_v2_min_rejection_strength: float | None = None,
                 variant_name: str | None = None,
                 time_stop_candles: int | None = None,
                 entry_confirm_candles: int = 0,
                 disable_kinds: tuple[str, ...] | None = None,
                 stop_mult: float | None = None,
                 min_risk_pct: float | None = None,
                 high_winrate_mode: bool | None = None,
                 sweep_min_penetration_pct: float | None = None,
                 sweep_lookback_candles: int | None = None,
                 sweep_min_level_touches: int | None = None,
                 trend_gate: str | None = None,
                 retest_candles: int = 0) -> dict:
    """Backtest stored history. Optional kwargs override experiment gates
    for this run only (live thresholds in cfg are never mutated)."""
    symbols = symbols or cfg.symbols
    overrides = {}
    if fade_required_components is not None:
        overrides["fade_required_components"] = tuple(fade_required_components)
    if sweep_v2_min_penetration_atr is not None:
        overrides["sweep_v2_min_penetration_atr"] = float(sweep_v2_min_penetration_atr)
    if sweep_v2_min_rejection_strength is not None:
        overrides["sweep_v2_min_rejection_strength"] = float(sweep_v2_min_rejection_strength)
    if stop_mult is not None:
        overrides["stop_mult"] = float(stop_mult)
    if min_risk_pct is not None:
        overrides["min_risk_pct"] = float(min_risk_pct)
    if high_winrate_mode is not None:
        overrides["high_winrate_mode"] = bool(high_winrate_mode)
    if sweep_min_penetration_pct is not None:
        overrides["sweep_min_penetration_pct"] = float(sweep_min_penetration_pct)
    if sweep_lookback_candles is not None:
        overrides["sweep_lookback_candles"] = int(sweep_lookback_candles)
    if sweep_min_level_touches is not None:
        overrides["sweep_min_level_touches"] = int(sweep_min_level_touches)
    th = replace(cfg.thresholds, **overrides) if overrides else cfg.thresholds
    variant = {
        "name": variant_name or ("baseline" if not overrides else "custom"),
        "fade_required_components": list(th.fade_required_components or ()),
        "sweep_v2_min_penetration_atr": th.sweep_v2_min_penetration_atr,
        "sweep_v2_min_rejection_strength": th.sweep_v2_min_rejection_strength,
        "time_stop_candles": time_stop_candles,
        "entry_confirm_candles": entry_confirm_candles,
        "disable_kinds": list(disable_kinds or ()),
        "stop_mult": th.stop_mult,
        "min_risk_pct": th.min_risk_pct,
        "high_winrate_mode": th.high_winrate_mode,
        "sweep_min_penetration_pct": th.sweep_min_penetration_pct,
        "sweep_lookback_candles": th.sweep_lookback_candles,
        "sweep_min_level_touches": th.sweep_min_level_touches,
        "trend_gate": trend_gate,
        "retest_candles": retest_candles,
        "max_hold_candles": max_hold,
    }
    all_trades: list[dict] = []
    signal_counts: dict[str, int] = {}
    ranges: dict[str, dict] = {}
    skipped = 0
    for sym in symbols:
        snaps = store.snapshots(sym, limit=100_000)
        ks = store.klines(sym, cfg.kline_interval, limit=100_000)
        if not snaps or not ks:
            continue
        ranges[sym] = {"snapshots": len(snaps), "klines": len(ks),
                       "from_ts": snaps[0]["ts_ms"], "to_ts": snaps[-1]["ts_ms"]}
        events = filter_disabled_kinds(generate_events(sym, snaps, ks, th), disable_kinds)
        for e in events:
            signal_counts[e["kind"]] = signal_counts.get(e["kind"], 0) + 1
        kts = [k["ts_ms"] for k in ks]
        for e in events:
            if e["direction"] not in ("long", "short"):
                skipped += 1
                continue
            entry_idx = bisect.bisect_right(kts, e["ts_ms"])  # first candle opening after signal
            entry_override = None
            if entry_confirm_candles and e["kind"].startswith("liquidity_sweep"):
                signal_idx = bisect.bisect_left(kts, e["ts_ms"])
                confirmed = apply_entry_confirm(
                    ks, signal_idx, (e.get("features") or {}).get("swept_level"),
                    e["direction"], entry_confirm_candles)
                if confirmed is None:
                    skipped += 1
                    continue
                entry_idx = confirmed
                e = {**e, "features": {**(e.get("features") or {}),
                                        "entry_confirm_candles": entry_confirm_candles}}
            if trend_gate and e["kind"].startswith("liquidity_sweep"):
                if not trend_gate_ok(e["direction"], (e.get("features") or {}).get("trend_up"), trend_gate):
                    skipped += 1
                    continue
            if retest_candles and e["kind"].startswith("liquidity_sweep"):
                level = (e.get("features") or {}).get("swept_level")
                signal_idx = bisect.bisect_left(kts, e["ts_ms"])
                j = find_retest_entry(ks, signal_idx, level, e["direction"], retest_candles)
                if j is None:
                    skipped += 1
                    continue
                entry_idx = j
                entry_override = level
                e = {**e, "features": {**(e.get("features") or {}),
                                        "retest_candles": retest_candles}}
            if entry_idx < 20 or entry_idx >= len(ks):
                skipped += 1
                continue
            plan = generate_trade_plan(
                symbol=sym, direction=e["direction"],
                entry_price=entry_override if entry_override is not None else ks[entry_idx]["open"],
                klines=ks[max(0, entry_idx - 300):entry_idx],
                source="backtest", signal_kind=e["kind"], score=e["score"],
                min_risk_pct=th.min_risk_pct, stop_mult=th.stop_mult,
                high_winrate=th.high_winrate_mode)
            trade = simulate_trade(e, ks, entry_idx, plan, max_hold=max_hold, cost_pct=cost_pct,
                                   time_stop_candles=time_stop_candles,
                                   entry_price_override=entry_override)
            if trade is None:
                skipped += 1
                continue
            all_trades.append(trade)
        log.info("%s: %d events, %d trades so far", sym, len(events), len(all_trades))

    all_trades.sort(key=lambda t: t["entry_ts"])
    seq_trades = _sequential(all_trades)
    sequential = {**_summarize(seq_trades, symbols), "trades": seq_trades}

    return {
        "symbols": symbols, "ranges": ranges, "signal_counts": signal_counts,
        "skipped_signals": skipped, "max_hold_candles": max_hold, "cost_pct": cost_pct,
        "variant": variant,
        **_summarize(all_trades, symbols),
        "sequential": sequential, "trades": all_trades,
    }


def _write_result(out: Path, result: dict, strip_trades: bool = False) -> None:
    out.mkdir(parents=True, exist_ok=True)
    payload = result
    if strip_trades:
        payload = {k: v for k, v in result.items() if k != "trades"}
        payload = {**payload,
                   "sequential": {k: v for k, v in result["sequential"].items() if k != "trades"}}
    (out / "summary.json").write_text(json.dumps(payload, indent=1))
    with open(out / "trades.csv", "w", newline="") as f:
        if result["trades"]:
            w = csv.DictWriter(f, fieldnames=list(result["trades"][0].keys()))
            w.writeheader()
            w.writerows(result["trades"])


def _print_result(result: dict, label: str | None = None) -> None:
    o = result["overall"]
    tag = f"[{label}] " if label else ""
    print(f"\n=== {tag}Backtest: {o['trades']} trades | win {o['win_rate_pct']}% | avg {o['avg_r_net']}R net | "
          f"total {o['total_r_net']}R (gross {o['total_r_gross']}R) | PF {o['profit_factor']} | maxDD {o['max_drawdown_r']}R")
    print(f"signals by kind: {result['signal_counts']}  skipped: {result['skipped_signals']}")
    for k in result["by_kind"]:
        print(f"  {k['kind']:24s} -> {k['direction']:5s} trades={k['trades']:4d} win={k['win_rate_pct']}% avgR={k['avg_r_net']:+.3f} totalR={k['total_r_net']:+.1f} PF={k['profit_factor']}")
    sq = result["sequential"]["overall"]
    print(f"ONE POSITION PER SYMBOL: {sq['trades']} trades | win {sq['win_rate_pct']}% | avg {sq['avg_r_net']}R net | "
          f"total {sq['total_r_net']}R (gross {sq['total_r_gross']}R) | PF {sq['profit_factor']} | maxDD {sq['max_drawdown_r']}R")
    for k in result["sequential"]["by_kind"]:
        print(f"  [seq] {k['kind']:24s} -> {k['direction']:5s} trades={k['trades']:4d} win={k['win_rate_pct']}% avgR={k['avg_r_net']:+.3f} totalR={k['total_r_net']:+.1f} PF={k['profit_factor']}")


def main():
    import argparse
    ap = argparse.ArgumentParser(description="Backtest fade-retail / hunt-liquidity strategy")
    ap.add_argument("--symbols", default=None, help="comma-separated; default: config symbols")
    ap.add_argument("--max-hold", type=int, default=48, help="max hold in 15m candles (48 = 12h)")
    ap.add_argument("--cost-pct", type=float, default=0.0012, help="round-trip cost fraction of entry (default 0.0012)")
    ap.add_argument("--out", default="backtest_results")
    ap.add_argument("--fade-require", default=None,
                    help="comma list of required fade components (crowd,funding,divergence,taker)")
    ap.add_argument("--sweep-v2-min-penetration-atr", type=float, default=None,
                    help="Sweep-v2 gate: minimum wick penetration in ATR units (0=off)")
    ap.add_argument("--sweep-v2-min-rejection-strength", type=float, default=None,
                    help="Sweep-v2 gate: minimum rejection strength 0..1 (0=off)")
    ap.add_argument("--variant-name", default=None, help="label recorded in summary.json")
    ap.add_argument("--time-stop-candles", type=int, default=None,
                    help="exit remainder if TP1 not hit within N candles (Experiment 2)")
    ap.add_argument("--entry-confirm-candles", type=int, default=0,
                    help="sweep entries wait N candles that must close back inside the swept level")
    ap.add_argument("--disable-kinds", default=None,
                    help="comma list of signal kinds to exclude, e.g. liquidity_sweep_low")
    ap.add_argument("--stop-mult", type=float, default=None, help="override planner stop multiplier")
    ap.add_argument("--min-risk-pct", type=float, default=None, help="override planner min-risk floor %%")
    ap.add_argument("--staged", action="store_true", help="use staged pool-target exits instead of high-winrate")
    ap.add_argument("--ablate", action="store_true",
                    help="run ABLATION_VARIANTS (baseline/sweep_v2/fade_core/combined_v1) into <out>/<variant>/ + comparison.json")
    args = ap.parse_args()

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
    cfg = Config.load()
    store = Store(cfg.db_path)
    symbols = [s.strip() for s in args.symbols.split(",")] if args.symbols else None
    out = Path(args.out)

    if args.ablate:
        comparison = {}
        for name, kwargs in ABLATION_VARIANTS.items():
            result = run_backtest(store, cfg, symbols=symbols, max_hold=args.max_hold,
                                  cost_pct=args.cost_pct, variant_name=name, **kwargs)
            _write_result(out / name, result, strip_trades=True)
            _print_result(result, label=name)
            comparison[name] = {
                "variant": result["variant"],
                "signal_counts": result["signal_counts"],
                "overall": result["overall"],
                "sequential_overall": result["sequential"]["overall"],
                "sequential_by_kind": result["sequential"]["by_kind"],
            }
        store.close()
        out.mkdir(parents=True, exist_ok=True)
        (out / "comparison.json").write_text(json.dumps({"variants": comparison}, indent=1))
        print(f"\nablation results written to {out}/<variant>/ and {out}/comparison.json")
        return

    try:
        fade_require = parse_fade_require(args.fade_require)
    except ValueError as e:
        ap.error(str(e))
    result = run_backtest(store, cfg, symbols=symbols, max_hold=args.max_hold, cost_pct=args.cost_pct,
                          fade_required_components=fade_require or None,
                          sweep_v2_min_penetration_atr=args.sweep_v2_min_penetration_atr,
                          sweep_v2_min_rejection_strength=args.sweep_v2_min_rejection_strength,
                          variant_name=args.variant_name,
                          time_stop_candles=args.time_stop_candles,
                          entry_confirm_candles=args.entry_confirm_candles,
                          disable_kinds=tuple(s.strip() for s in args.disable_kinds.split(",") if s.strip()) if args.disable_kinds else None,
                          stop_mult=args.stop_mult,
                          min_risk_pct=args.min_risk_pct,
                          high_winrate_mode=False if args.staged else None)
    store.close()
    _write_result(out, result)
    _print_result(result, label=result["variant"]["name"])
    print(f"results written to {out}/summary.json and trades.csv")


if __name__ == "__main__":
    main()
