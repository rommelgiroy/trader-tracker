"""Signal engine — pure functions over stored snapshots/klines.

Archetype proxies (Binance futures/data):
  retail      = globalLongShortAccountRatio
  top traders = topLongShortPositionRatio (bigger accounts' actual positions)
  taker flow  = takerlongshortRatio (aggressive buy/sell vol)
Fade logic: when retail is crowded AND top traders are not on the same side
AND takers are not chasing, the crowded side is treated as exit liquidity.
"""
from __future__ import annotations

import math

from .config import Thresholds


def _crowding_score(ratio: float | None) -> tuple[float, str]:
    """0-25 for how crowded ONE side is. Returns (score, side) side in long/short/None."""
    if not ratio or ratio <= 0:
        return 0.0, None
    if ratio >= 2.0:
        return 25.0, "long"
    if ratio <= 0.5:
        return 25.0, "short"
    if ratio >= 1.8:
        return 18.0, "long"
    if ratio <= 0.56:
        return 18.0, "short"
    if ratio >= 1.5:
        return 10.0, "long"
    if ratio <= 0.67:
        return 10.0, "short"
    return 0.0, None


def _funding_score(funding: float | None, extreme: float) -> tuple[float, str | None]:
    """0-25. Positive extreme funding = longs paying = crowded long."""
    if funding is None:
        return 0.0, None
    mag = min(abs(funding) / extreme, 1.0) * 25.0 if extreme > 0 else 0.0
    if abs(funding) < extreme * 0.5:
        return 0.0, None
    return mag, ("long" if funding > 0 else "short")


def _divergence_score(retail: float | None, top_pos: float | None) -> tuple[float, str | None]:
    """0-25 when top-trader positioning is on the opposite side of 1.0 from retail."""
    if not retail or not top_pos:
        return 0.0, None
    retail_side = "long" if retail > 1 else "short"
    top_side = "long" if top_pos > 1 else "short"
    if retail_side == top_side:
        return 0.0, None
    dist = min(abs(math.log(top_pos)), 0.7)  # log-distance from parity, capped
    return 25.0 * (dist / 0.7), retail_side


def _taker_score(taker_ratio: float | None, crowded_side: str | None) -> tuple[float, str | None]:
    """0-25 when aggressive flow is already fading the crowded side."""
    if not taker_ratio or not crowded_side:
        return 0.0, None
    # taker_ratio >1 = buyers aggressive. Exhaustion of a long crowd = ratio < 0.8.
    if crowded_side == "long" and taker_ratio < 1.0:
        return min((1.0 - taker_ratio) / 0.4, 1.0) * 25.0, crowded_side
    if crowded_side == "short" and taker_ratio > 1.0:
        return min((taker_ratio - 1.0) / 0.4, 1.0) * 25.0, crowded_side
    return 0.0, None


def fade_scores(snap: dict, th: Thresholds) -> list[dict]:
    """Score fading a crowded retail long / short from the latest snapshot."""
    retail = snap.get("retail_long_short")
    top_pos = snap.get("top_position_ls")
    funding = snap.get("funding_rate")
    taker = snap.get("taker_ratio")

    crowd_pts, crowd_side = _crowding_score(retail)
    fund_pts, fund_side = _funding_score(funding, th.funding_extreme)
    div_pts, div_side = _divergence_score(retail, top_pos)

    out = []
    for side, fade_dir in (("long", "short"), ("short", "long")):
        reasons: list[str] = []
        total = 0.0
        if crowd_side == side:
            total += crowd_pts
            reasons.append(f"retail crowded {side}: global L/S={retail:.2f}")
        if fund_side == side:
            total += fund_pts
            reasons.append(f"funding crowded {side}: {funding*100:.3f}%/8h")
        if div_side == side:
            total += div_pts
            reasons.append(f"top traders diverge from retail: top-position L/S={top_pos:.2f} vs retail {retail:.2f}")
        taker_pts, _ = _taker_score(taker, side)
        if taker_pts > 0:
            total += taker_pts
            reasons.append(f"taker flow fading the {side} crowd: buy/sell={taker:.2f}")
        if total >= 40:  # minimum to be actionable noise
            out.append({
                "kind": f"fade_retail_{side}",
                "direction": fade_dir,
                "score": round(total, 1),
                "reasons": reasons or [f"weak fade-{side} setup"],
                "price_at_signal": snap.get("mark_price"),
            })
    return out


def oi_change_pct(snapshots: list[dict], lookback: int) -> float | None:
    """% change in OI (units) from lookback bars ago to latest. None if unavailable."""
    vals = [s.get("open_interest") for s in snapshots if s.get("open_interest")]
    if len(vals) <= lookback or not vals[-lookback - 1]:
        return None
    return (vals[-1] - vals[-lookback - 1]) / vals[-lookback - 1] * 100.0


def detect_oi_flush(snapshots: list[dict], th: Thresholds) -> dict | None:
    """OI collapsing fast = forced unwind (liquidations closing positions)."""
    # 5m snapshots: 4h = 48 bars
    chg = oi_change_pct(snapshots, 48)
    if chg is None or chg > -th.oi_flush_pct_4h:
        return None
    snap = snapshots[-1]
    return {
        "kind": "oi_flush",
        "direction": "neutral",
        "score": round(min(abs(chg) / (th.oi_flush_pct_4h * 2), 1.0) * 100, 1),
        "reasons": [f"open interest flushed {chg:.1f}% over ~4h (forced unwind)"],
        "price_at_signal": snap.get("mark_price"),
    }


def detect_sweep(klines: list[dict], th: Thresholds) -> dict | None:
    """Last closed candle wicks beyond the prior N-candle high/low then closes
    back inside — classic liquidity grab. Uses the last *closed* candle
    (second-to-last if the final bar is the still-forming one is caller's job;
    here we simply use the final bar and require a rejection close)."""
    n = th.sweep_lookback_candles
    if len(klines) < n + 1:
        return None
    last = klines[-1]
    prior = klines[-n - 1:-1]
    prior_high = max(k["high"] for k in prior)
    prior_low = min(k["low"] for k in prior)
    pen = th.sweep_min_penetration_pct / 100.0

    # Sweep of highs: wick above, close below the prior high (rejection).
    if last["high"] > prior_high * (1 + pen) and last["close"] < prior_high:
        return {
            "kind": "liquidity_sweep_high",
            "direction": "short",
            "score": 70.0,
            "reasons": [f"15m wick swept prior {n}-candle high {prior_high:.2f} (high {last['high']:.2f}) "
                        f"and closed back below at {last['close']:.2f}"],
            "price_at_signal": last["close"],
        }
    if last["low"] < prior_low * (1 - pen) and last["close"] > prior_low:
        return {
            "kind": "liquidity_sweep_low",
            "direction": "long",
            "score": 70.0,
            "reasons": [f"15m wick swept prior {n}-candle low {prior_low:.2f} (low {last['low']:.2f}) "
                        f"and closed back above at {last['close']:.2f}"],
            "price_at_signal": last["close"],
        }
    return None


COMPOSITE_COLS = ("retail_long_short", "retail_long_pct", "top_account_ls",
                  "top_position_ls", "taker_buy_vol", "taker_sell_vol", "taker_ratio",
                  "open_interest", "oi_value_usd")


def latest_composite(snapshots: list[dict], lookback: int = 12) -> dict:
    """Latest value per field across recent bars.

    Binance hist endpoints lag each other by 1-2 buckets (OI/top-trader rows
    arrive a bucket ahead of retail/taker rows), so the final merged row often
    has None for some fields. Forward-fill each missing field from the most
    recent bar that has it (within `lookback` bars = 1h at 5m)."""
    if not snapshots:
        return {}
    base = dict(snapshots[-1])
    recent = snapshots[-lookback:]
    for col in COMPOSITE_COLS:
        if base.get(col) is None:
            for s in reversed(recent):
                if s.get(col) is not None:
                    base[col] = s[col]
                    break
    return base


def _recent_sweep(klines: list[dict], th: Thresholds) -> tuple[str, int] | None:
    """(direction, ts_ms) of the most recent sweep whose candle closed within
    `fade_confirm_sweep_hours` of the last candle, else None. The last candle
    in `klines` is the most recent *closed* one (caller's job to drop the
    still-forming bar, as live/backtest do)."""
    window_ms = th.fade_confirm_sweep_hours * 3_600_000
    if not klines or window_ms <= 0:
        return None
    last_ts = klines[-1]["ts_ms"]
    for end in range(len(klines), 0, -1):
        if last_ts - klines[end - 1]["ts_ms"] > window_ms:
            break
        sig = detect_sweep(klines[:end], th)
        if sig:
            return sig["direction"], klines[end - 1]["ts_ms"]
    return None


def evaluate(symbol: str, snapshots: list[dict], klines: list[dict], th: Thresholds) -> list[dict]:
    """All signals for one symbol from latest data. Snapshots/klines ascending by ts.

    Fade signals are gated on price confirmation when
    `th.fade_confirm_sweep_hours > 0`: a same-direction liquidity sweep must
    have closed within that window (recent wick rejection = the crowded side
    just got hunted). Blind fades (persistent positioning extremes with no
    rejection) were loss-making gross and net in backtest; the confirmed
    subset was the only fade variant with positive gross expectancy.
    Set the threshold to 0 to restore blind fade emission. With the gate on
    and no klines, no fade can confirm, so none fire. Sweeps themselves and
    OI flushes are always emitted standalone."""
    if not snapshots:
        return []
    snap = latest_composite(snapshots)
    ts = snapshots[-1]["ts_ms"]
    out = []
    fades = fade_scores(snap, th)
    if fades and th.fade_confirm_sweep_hours > 0:
        recent = _recent_sweep(klines, th)
        fades = [s for s in fades if recent and s["direction"] == recent[0]]
        for s in fades:
            gap_h = (klines[-1]["ts_ms"] - recent[1]) / 3_600_000 if klines else 0.0
            s["reasons"] = [*s["reasons"],
                            f"confirmed: same-direction liquidity sweep {gap_h:.1f}h ago"]
    for sig in fades:
        out.append({"ts_ms": ts, "symbol": symbol, **sig})
    flush = detect_oi_flush(snapshots, th)
    if flush:
        out.append({"ts_ms": ts, "symbol": symbol, **flush})
    sweep = detect_sweep(klines, th)
    if sweep:
        # timestamp the sweep at its candle, not snapshot time
        out.append({"ts_ms": klines[-1]["ts_ms"], "symbol": symbol, **sweep})
    return out
