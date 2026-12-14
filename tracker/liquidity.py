"""Liquidity pools (swing highs/lows, equal highs/lows), a clearly-labeled
ESTIMATED liquidation-cluster model, and a CoinGlass-style liquidation
HEATMAP builder.

True liquidation levels are not public on any free venue API. The estimators
below are models: the cluster estimator distributes current OI across the
recent trading range weighted by traded volume per price bucket; the
heatmap accumulates estimated liquidation risk over time (trades at price P
are assumed to open leveraged positions liquidating near P×(1−1/L) for longs
and P×(1+1/L) for shorts, CoinGlass-style), decays it as OI falls, and burns
it off when price sweeps a level. Treat both as maps of *probable* hurt
zones, not ground truth.
"""
from __future__ import annotations

import bisect

# CoinGlass-style blended leverage tiers (leverage, weight): positions are
# assumed spread across these leverages, so liquidation risk smears from
# −10% (10×) to −2% (50×) below entry for longs (mirrored above for shorts).
LEVERAGE_TIERS = [(10.0, 0.40), (20.0, 0.35), (50.0, 0.25)]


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


def _resolve_tiers(leverage) -> list[tuple[float, float]]:
    """leverage: 'blended' | number | list[(L, w)] -> [(L, w), ...] normalized."""
    if leverage is None or (isinstance(leverage, str) and leverage.lower() == "blended"):
        return list(LEVERAGE_TIERS)
    if isinstance(leverage, (int, float)):
        return [(float(leverage), 1.0)]
    tiers = [(float(l), float(w)) for l, w in leverage]
    total = sum(w for _, w in tiers)
    return [(l, w / total) for l, w in tiers] if total > 0 else list(LEVERAGE_TIERS)


def build_liquidation_heatmap(klines: list[dict], snapshots: list[dict], *,
                              window_hours: float = 168, price_bins: int = 56,
                              leverage="blended", target_buckets: int = 200,
                              scale_to_oi: bool = True) -> dict:
    """CoinGlass-style liquidation heatmap over stored klines/snapshots.

    ESTIMATE ONLY (see module docstring). Walks candles chronologically:
    - Decay: when OI falls vs the previous candle, all pending heat scales
      down by the OI ratio (positions closing).
    - Burn-off: long-liquidation bins at/above the candle low, and
      short-liquidation bins at/below the candle high, are zeroed (price
      swept the level → those liquidations triggered).
    - Accumulation: candle notional (close×volume) is added at each tier's
      liquidation price — close×(1−1/L) longs, close×(1+1/L) shorts —
      weighted by tier.
    - Per emitted time bucket, pending totals are rescaled so long+short
      equals current OI notional (OI_amount × close) when `scale_to_oi` —
      the *shape* comes from accumulation, the *magnitude* from real OI.

    The price grid is fixed for the whole window: closes' range extended by
    the largest leverage offset (1/min_L) + 2% padding, so liquidation zones
    beyond the traded range are visible. Only buckets ending within
    `window_hours` of the last candle are emitted, but accumulation runs
    from the first supplied candle (pass extra history to seed older bands).

    Returns {times, prices (bin centers asc), grid_long, grid_short,
    closes, last_price, leverage, tiers, window_hours, source}.
    grid_*[bucket][bin] = estimated liquidation USD at that time/price.
    """
    empty = {"times": [], "prices": [], "grid_long": [], "grid_short": [],
             "closes": [], "last_price": None, "leverage": leverage,
             "tiers": _resolve_tiers(leverage), "window_hours": window_hours,
             "source": "model"}
    if not klines or price_bins <= 0:
        return empty
    tiers = _resolve_tiers(leverage)
    ks = sorted(klines, key=lambda k: k["ts_ms"])
    end_t = ks[-1]["ts_ms"]
    start_t = end_t - int(window_hours * 3_600_000)

    closes_w = [k["close"] for k in ks if k["ts_ms"] >= start_t] or [k["close"] for k in ks]
    max_off = 1.0 / min(l for l, _ in tiers)
    lo = min(closes_w) * (1 - max_off - 0.02)
    hi = max(closes_w) * (1 + max_off + 0.02)
    if hi <= lo:
        return empty
    width = (hi - lo) / price_bins
    centers = [lo + width * (i + 0.5) for i in range(price_bins)]

    # OI forward-fill series (causal): latest non-None OI at or before ts.
    oi_times, oi_vals = [], []
    last_oi = None
    for s in sorted(snapshots or [], key=lambda s: s.get("ts_ms") or 0):
        if s.get("open_interest"):
            last_oi = float(s["open_interest"])
        if last_oi is not None and s.get("ts_ms") is not None:
            oi_times.append(s["ts_ms"])
            oi_vals.append(last_oi)

    def oi_at(ts):
        i = bisect.bisect_right(oi_times, ts) - 1
        return oi_vals[i] if i >= 0 else None

    candle_ms = 900_000
    if len(ks) > 1:
        diffs = [b["ts_ms"] - a["ts_ms"] for a, b in zip(ks, ks[1:]) if b["ts_ms"] > a["ts_ms"]]
        if diffs:
            candle_ms = sorted(diffs)[len(diffs) // 2]
    bucket_ms = max(candle_ms, int((end_t - start_t) / max(target_buckets, 1)) if end_t > start_t else candle_ms)

    pending_long = [0.0] * price_bins
    pending_short = [0.0] * price_bins
    times, grid_long, grid_short, closes_out = [], [], [], []
    bucket_start = (start_t // bucket_ms) * bucket_ms
    cur_bucket = bucket_start
    prev_oi = None
    last_close_bucket = None

    def emit(bucket_ts, close):
        oi = oi_at(bucket_ts + bucket_ms)
        gl = list(pending_long)
        gs = list(pending_short)
        if scale_to_oi and oi:
            total = sum(gl) + sum(gs)
            target = oi * close
            if total > 0 and target > 0:
                f = target / total
                gl = [v * f for v in gl]
                gs = [v * f for v in gs]
        times.append(bucket_ts)
        grid_long.append([round(v, 2) for v in gl])
        grid_short.append([round(v, 2) for v in gs])
        closes_out.append(close)

    for k in ks:
        # emit finished buckets before this candle (using last close seen)
        while cur_bucket + bucket_ms <= k["ts_ms"]:
            if cur_bucket + bucket_ms > start_t and last_close_bucket is not None:
                emit(cur_bucket, last_close_bucket)
            cur_bucket += bucket_ms
        # OI decay
        oi_now = oi_at(k["ts_ms"])
        if prev_oi and oi_now and oi_now < prev_oi:
            f = oi_now / prev_oi
            pending_long = [v * f for v in pending_long]
            pending_short = [v * f for v in pending_short]
        if oi_now:
            prev_oi = oi_now
        # burn-off: price swept these levels this candle
        for i in range(price_bins):
            if centers[i] >= k["low"] and pending_long[i]:
                pending_long[i] = 0.0
            if centers[i] <= k["high"] and pending_short[i]:
                pending_short[i] = 0.0
        # accumulation at assumed liquidation prices
        notional = k["close"] * k["volume"]
        if notional > 0:
            for lev, w in tiers:
                li = int((k["close"] * (1 - 1.0 / lev) - lo) / width)
                if 0 <= li < price_bins:
                    pending_long[li] += notional * w
                si = int((k["close"] * (1 + 1.0 / lev) - lo) / width)
                if 0 <= si < price_bins:
                    pending_short[si] += notional * w
        last_close_bucket = k["close"]
    # final partial bucket
    if last_close_bucket is not None and (not times or times[-1] < cur_bucket):
        emit(cur_bucket, last_close_bucket)

    return {"times": times, "prices": [round(p, 4) for p in centers],
            "grid_long": grid_long, "grid_short": grid_short,
            "closes": closes_out, "last_price": ks[-1]["close"],
            "leverage": leverage, "tiers": tiers,
            "window_hours": window_hours, "source": "model"}
