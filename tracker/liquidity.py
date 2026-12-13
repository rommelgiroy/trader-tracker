"""Liquidity pools (swing highs/lows, equal highs/lows) and a clearly-labeled
ESTIMATED liquidation-cluster model.

True liquidation levels are not public on any free venue API. The estimator
below distributes current OI across the recent trading range weighted by
traded volume per price bucket — a proxy for where leveraged entries (and
therefore liquidation clusters) are likely concentrated. Treat as a map of
*probable* hurt zones, not ground truth.
"""
from __future__ import annotations


def swing_points(klines: list[dict], left: int = 3, right: int = 3) -> list[dict]:
    """Fractal swing highs/lows. Each: {ts_ms, price, kind: high|low, volume}"""
    out = []
    for i in range(left, len(klines) - right):
        window = klines[i - left:i + right + 1]
        c = klines[i]
        if c["high"] >= max(k["high"] for k in window) and c["high"] > klines[i - 1]["high"]:
            out.append({"ts_ms": c["ts_ms"], "price": c["high"], "kind": "high", "volume": c["volume"]})
        elif c["low"] <= min(k["low"] for k in window) and c["low"] < klines[i - 1]["low"]:
            out.append({"ts_ms": c["ts_ms"], "price": c["low"], "kind": "low", "volume": c["volume"]})
    return out


def liquidity_pools(klines: list[dict], tolerance_pct: float = 0.15) -> list[dict]:
    """Cluster swing points into pools. Above-market highs collect buy-side
    liquidity (stops of shorts + short liquidations); below-market lows collect
    sell-side liquidity (stops of longs + long liquidations)."""
    swings = swing_points(klines)
    pools: list[dict] = []
    for s in swings:
        placed = False
        for p in pools:
            if p["kind"] == s["kind"] and abs(p["price"] - s["price"]) / s["price"] * 100 <= tolerance_pct:
                p["touches"] += 1
                p["price"] = (p["price"] * (p["touches"] - 1) + s["price"]) / p["touches"]
                p["last_ts_ms"] = s["ts_ms"]
                p["volume"] += s["volume"]
                placed = True
                break
        if not placed:
            pools.append({"kind": s["kind"], "price": s["price"], "touches": 1,
                          "first_ts_ms": s["ts_ms"], "last_ts_ms": s["ts_ms"], "volume": s["volume"]})
    # Strength: repeated tests + volume = more resting liquidity.
    for p in pools:
        p["strength"] = round(p["touches"] * 10 + min(p["volume"] / 1000.0, 40.0), 1)
    return sorted(pools, key=lambda p: p["price"])


def estimate_liquidation_clusters(klines: list[dict], open_interest: float | None,
                                  buckets: int = 41, range_pct: float = 10.0) -> list[dict]:
    """ESTIMATE ONLY. Buckets from -range_pct..+range_pct around last close.
    Weight = sum of candle volume whose close falls in bucket (entries happen
    where trading happened), scaled to total OI. Buckets far above price carry
    short-liquidation risk; far below carry long-liquidation risk."""
    if not klines or not open_interest:
        return []
    last = klines[-1]["close"]
    lo = last * (1 - range_pct / 100.0)
    width = (last * (1 + range_pct / 100.0) - lo) / buckets
    if width <= 0:
        return []
    weights = [0.0] * buckets
    total_vol = 0.0
    for k in klines:
        idx = int((k["close"] - lo) / width)
        if 0 <= idx < buckets:
            weights[idx] += k["volume"]
            total_vol += k["volume"]
    if total_vol <= 0:
        return []
    out = []
    for i, w in enumerate(weights):
        center = lo + width * (i + 0.5)
        est_oi = open_interest * (w / total_vol)
        side = "short_liquidation_zone" if center > last else "long_liquidation_zone"
        out.append({"price": round(center, 2), "est_open_interest": round(est_oi, 2),
                    "pct_from_last": round((center - last) / last * 100, 2), "side": side})
    return sorted(out, key=lambda r: -r["est_open_interest"])
