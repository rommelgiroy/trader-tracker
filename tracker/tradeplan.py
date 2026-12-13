"""Trade plan generator: entry zone, stop loss, take profits, position size.

Inputs are a direction (from a fade/sweep signal or manual), the current price,
and recent klines. Stops anchor to structure (the swept swing / recent extreme)
with an ATR buffer and ATR-based fallbacks; targets anchor to liquidity pools
in the trade direction, falling back to R-multiples. Everything is returned
with human-readable reasons so the plan is auditable — these are estimates
for education/paper trading, not financial advice.
"""
from __future__ import annotations

from .liquidity import liquidity_pools

EXIT_ALLOCATION = [50, 30, 20]  # % of position suggested to close at TP1/TP2/TP3


def atr(klines: list[dict], period: int = 14) -> float | None:
    """Average True Range over the last `period` candles."""
    if len(klines) < period + 1:
        return None
    trs = []
    for prev, cur in zip(klines[-period - 1:-1], klines[-period:]):
        tr = max(cur["high"] - cur["low"],
                 abs(cur["high"] - prev["close"]),
                 abs(cur["low"] - prev["close"]))
        trs.append(tr)
    return sum(trs) / len(trs) if trs else None


def _fallback_atr(entry: float) -> float:
    return entry * 0.005  # 0.5% of price when history is too short for ATR


def generate_trade_plan(*, symbol: str, direction: str, entry_price: float,
                        klines: list[dict], account_size: float = 10_000.0,
                        risk_pct: float = 1.0, source: str = "manual",
                        signal_kind: str | None = None, score: float | None = None,
                        lookback: int = 20) -> dict:
    if direction not in ("long", "short"):
        raise ValueError(f"direction must be long/short, got {direction!r}")
    is_short = direction == "short"
    sign = -1.0 if is_short else 1.0  # direction of travel from entry to targets

    reasons: list[str] = []
    atr_val = atr(klines)
    if atr_val is None:
        atr_val = _fallback_atr(entry_price)
        reasons.append(f"ATR unavailable (short history) — using 0.5% of price (${atr_val:.2f}) as volatility proxy")
    else:
        reasons.append(f"ATR(14) = ${atr_val:.2f}")

    # ---- Stop loss ---------------------------------------------------------
    recent = klines[-lookback:] if klines else []
    if is_short:
        struct_level = max((k["high"] for k in recent), default=None)
    else:
        struct_level = min((k["low"] for k in recent), default=None)

    sl = risk = None
    if struct_level is not None:
        # short: stop ABOVE the recent high; long: stop BELOW the recent low
        struct_sl = struct_level + 0.25 * atr_val if is_short else struct_level - 0.25 * atr_val
        struct_dist = abs(struct_sl - entry_price)
        if 0 < struct_dist <= 3 * atr_val:
            risk = max(struct_dist, 1.0 * atr_val)
            sl = entry_price - sign * risk
            kind = "high" if is_short else "low"
            reasons.append(
                f"Stop beyond {lookback}-candle swing {kind} ${struct_level:.2f} + 0.25×ATR buffer "
                f"(min risk 1.0×ATR) → risk distance ${risk:.2f}")
    if sl is None:  # structure missing or too far away
        risk = 1.5 * atr_val
        sl = entry_price - sign * risk
        reasons.append(f"No usable structure stop within 3×ATR — using 1.5×ATR stop (risk ${risk:.2f})")

    # ---- Take profits --------------------------------------------------------
    pools = liquidity_pools(klines) if klines else []
    if is_short:
        cand = sorted([p for p in pools if p["kind"] == "low" and p["price"] < entry_price],
                      key=lambda p: -p["price"])
    else:
        cand = sorted([p for p in pools if p["kind"] == "high" and p["price"] > entry_price],
                      key=lambda p: p["price"])

    tps: list[dict] = []
    for p in cand:
        dist = abs(p["price"] - entry_price)
        if dist < 0.5 * risk:
            continue
        if tps and dist <= tps[-1]["dist"] * 1.15:
            continue  # too close to previous target
        tps.append({"price": float(p["price"]), "dist": dist,
                    "label": f"liquidity pool ${p['price']:.2f} ({p['touches']} touch{'es' if p['touches']!=1 else ''}, strength {p['strength']})"})
        if len(tps) == 3:
            break
    mult = 1.0
    while len(tps) < 3:
        dist = mult * risk
        if not tps or dist > tps[-1]["dist"] * 1.15:
            tps.append({"price": entry_price + sign * dist, "dist": dist,
                        "label": f"{mult:.0f}R target"})
        mult += 1.0
        if mult > 10:  # safety
            break

    # ---- Position size -------------------------------------------------------
    risk_amount = account_size * risk_pct / 100.0
    qty = risk_amount / risk if risk > 0 else 0.0

    plan = {
        "symbol": symbol,
        "direction": direction,
        "source": source,
        "signal_kind": signal_kind,
        "score": score,
        "entry_price": float(entry_price),
        "entry_zone": [round(entry_price - 0.25 * atr_val, 2), round(entry_price + 0.25 * atr_val, 2)],
        "stop_loss": float(sl),
        "risk_distance": float(risk),
        "atr": float(atr_val),
        "take_profits": [
            {**tp, "price": float(tp["price"]), "r_multiple": round(tp["dist"] / risk, 2) if risk else None,
             "pct_from_entry": round(sign * tp["dist"] / entry_price * 100, 2) if entry_price else None,
             "exit_pct": EXIT_ALLOCATION[i]}
            for i, tp in enumerate(tps[:3])
        ],
        "account_size": float(account_size),
        "risk_pct": float(risk_pct),
        "risk_amount": float(risk_amount),
        "qty": float(qty),
        "notional_usd": float(qty * entry_price),
        "invalidation": (f"Close back above ${struct_level:.2f} invalidates the short fade."
                         if is_short and struct_level else
                         f"Close back below ${struct_level:.2f} invalidates the long fade."
                         if struct_level else "Flip of the entry candle structure invalidates."),
        "reasons": reasons,
    }
    return plan
