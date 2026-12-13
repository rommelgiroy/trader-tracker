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
from pathlib import Path

from .config import Config, Thresholds
from .db import Store
from .signals import COMPOSITE_COLS, detect_sweep, fade_scores
from .tradeplan import generate_trade_plan

log = logging.getLogger("backtest")

EXTRA_COLS = COMPOSITE_COLS + ("mark_price", "funding_rate")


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
                           "reasons": sig["reasons"]})
        if i >= 48 and oi_series[-1] and oi_series[-49]:
            chg = (oi_series[-1] - oi_series[-49]) / oi_series[-49] * 100.0
            if chg <= -th.oi_flush_pct_4h:
                events.append({"ts_ms": s["ts_ms"], "symbol": symbol, "kind": "oi_flush",
                               "direction": "neutral",
                               "score": round(min(abs(chg) / (th.oi_flush_pct_4h * 2), 1.0) * 100, 1),
                               "reasons": [f"open interest flushed {chg:.1f}% over ~4h (forced unwind)"]})

    # Sweeps from closed candles only.
    for idx in range(len(ks)):
        sig = detect_sweep(ks[:idx + 1], th)
        if sig:
            events.append({"ts_ms": ks[idx]["ts_ms"], "symbol": symbol, "kind": sig["kind"],
                           "direction": sig["direction"], "score": sig["score"],
                           "reasons": sig["reasons"]})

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
                e = {**e, "reasons": [*e["reasons"],
                                      f"confirmed: same-direction liquidity sweep "
                                      f"{(e['ts_ms'] - prior[i]) / 3_600_000:.1f}h ago"]}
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


def simulate_trade(event: dict, ks: list[dict], entry_idx: int, plan: dict,
                   max_hold: int = 48, cost_pct: float = 0.0012) -> dict | None:
    """Staged-exit simulation from entry_idx. Returns a trade record or None."""
    if entry_idx < 0 or entry_idx >= len(ks):
        return None
    direction = event["direction"]
    is_long = direction == "long"
    entry = ks[entry_idx]["open"]
    sl = plan["stop_loss"]
    risk = plan["risk_distance"]
    if risk <= 0:
        return None
    stages = [{"price": tp["price"], "frac": tp["exit_pct"] / 100.0, "r": tp["r_multiple"]}
              for tp in plan["take_profits"]]
    remaining = 1.0
    realized = 0.0
    tp_hits = 0
    end_idx = min(entry_idx + max_hold - 1, len(ks) - 1)
    exit_ts = ks[end_idx]["ts_ms"]
    exit_reason = "timeout"

    for j in range(entry_idx, end_idx + 1):
        c = ks[j]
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
        if remaining <= 1e-9:
            exit_ts = c["ts_ms"]
            exit_reason = "target"
            break
    else:
        last_close = ks[end_idx]["close"]
        r_last = ((last_close - entry) / risk) if is_long else ((entry - last_close) / risk)
        realized += remaining * r_last

    cost_r = cost_pct * entry / risk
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
                 max_hold: int = 48, cost_pct: float = 0.0012) -> dict:
    symbols = symbols or cfg.symbols
    th = cfg.thresholds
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
        events = generate_events(sym, snaps, ks, th)
        for e in events:
            signal_counts[e["kind"]] = signal_counts.get(e["kind"], 0) + 1
        kts = [k["ts_ms"] for k in ks]
        for e in events:
            if e["direction"] not in ("long", "short"):
                skipped += 1
                continue
            entry_idx = bisect.bisect_right(kts, e["ts_ms"])  # first candle opening after signal
            if entry_idx < 20 or entry_idx >= len(ks):
                skipped += 1
                continue
            plan = generate_trade_plan(
                symbol=sym, direction=e["direction"], entry_price=ks[entry_idx]["open"],
                klines=ks[max(0, entry_idx - 300):entry_idx],
                source="backtest", signal_kind=e["kind"], score=e["score"],
                min_risk_pct=th.min_risk_pct, stop_mult=th.stop_mult,
                high_winrate=th.high_winrate_mode)
            trade = simulate_trade(e, ks, entry_idx, plan, max_hold=max_hold, cost_pct=cost_pct)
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
        **_summarize(all_trades, symbols),
        "sequential": sequential, "trades": all_trades,
    }


def main():
    import argparse
    ap = argparse.ArgumentParser(description="Backtest fade-retail / hunt-liquidity strategy")
    ap.add_argument("--symbols", default=None, help="comma-separated; default: config symbols")
    ap.add_argument("--max-hold", type=int, default=48, help="max hold in 15m candles (48 = 12h)")
    ap.add_argument("--cost-pct", type=float, default=0.0012, help="round-trip cost fraction of entry (default 0.0012)")
    ap.add_argument("--out", default="backtest_results")
    args = ap.parse_args()

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
    cfg = Config.load()
    store = Store(cfg.db_path)
    symbols = [s.strip() for s in args.symbols.split(",")] if args.symbols else None
    result = run_backtest(store, cfg, symbols=symbols, max_hold=args.max_hold, cost_pct=args.cost_pct)
    store.close()

    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    (out / "summary.json").write_text(json.dumps(result, indent=1))
    with open(out / "trades.csv", "w", newline="") as f:
        if result["trades"]:
            w = csv.DictWriter(f, fieldnames=list(result["trades"][0].keys()))
            w.writeheader()
            w.writerows(result["trades"])

    o = result["overall"]
    print(f"\n=== Backtest: {o['trades']} trades | win {o['win_rate_pct']}% | avg {o['avg_r_net']}R net | "
          f"total {o['total_r_net']}R (gross {o['total_r_gross']}R) | PF {o['profit_factor']} | maxDD {o['max_drawdown_r']}R")
    print(f"signals by kind: {result['signal_counts']}  skipped: {result['skipped_signals']}")
    for k in result["by_kind"]:
        print(f"  {k['kind']:24s} -> {k['direction']:5s} trades={k['trades']:4d} win={k['win_rate_pct']}% avgR={k['avg_r_net']:+.3f} totalR={k['total_r_net']:+.1f} PF={k['profit_factor']}")
    sq = result["sequential"]["overall"]
    print(f"ONE POSITION PER SYMBOL: {sq['trades']} trades | win {sq['win_rate_pct']}% | avg {sq['avg_r_net']}R net | "
          f"total {sq['total_r_net']}R (gross {sq['total_r_gross']}R) | PF {sq['profit_factor']} | maxDD {sq['max_drawdown_r']}R")
    for k in result["sequential"]["by_kind"]:
        print(f"  [seq] {k['kind']:24s} -> {k['direction']:5s} trades={k['trades']:4d} win={k['win_rate_pct']}% avgR={k['avg_r_net']:+.3f} totalR={k['total_r_net']:+.1f} PF={k['profit_factor']}")
    print(f"results written to {out}/summary.json and trades.csv")


if __name__ == "__main__":
    main()
