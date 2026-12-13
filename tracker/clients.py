"""Public REST clients (stdlib urllib only — no API keys needed).

Binance USD-M futures is the primary source. Bybit is a cross-check.
Hyperliquid gives market-wide OI/funding plus per-wallet state for configured
watch addresses.
"""
from __future__ import annotations

import json
import time
import urllib.error
import urllib.parse
import urllib.request

BINANCE_FAPI = "https://fapi.binance.com"
BYBIT = "https://api.bybit.com"
HYPERLIQUID = "https://api.hyperliquid.xyz"


def _get_json(url: str, timeout: float = 15.0, retries: int = 2):
    last_err = None
    for attempt in range(retries + 1):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "trader-tracker/0.1"})
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode())
        except Exception as e:  # noqa: BLE001 - retry then surface
            last_err = e
            if attempt < retries:
                time.sleep(0.5 * (attempt + 1))
    raise last_err


def _post_json(url: str, payload: dict, timeout: float = 15.0, retries: int = 2):
    body = json.dumps(payload).encode()
    last_err = None
    for attempt in range(retries + 1):
        try:
            req = urllib.request.Request(url, data=body, method="POST",
                                         headers={"Content-Type": "application/json",
                                                  "User-Agent": "trader-tracker/0.1"})
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode())
        except Exception as e:  # noqa: BLE001
            last_err = e
            if attempt < retries:
                time.sleep(0.5 * (attempt + 1))
    raise last_err


class BinanceClient:
    """futures/data hist endpoints return rows bucketed by `period` (5m default),
    max 500 rows per call — paginate with startTime/endTime for backfill."""

    def __init__(self, base: str = BINANCE_FAPI):
        self.base = base

    def _hist(self, path: str, symbol: str, period: str, limit: int = 500,
              start_ms: int | None = None, end_ms: int | None = None) -> list[dict]:
        params = {"symbol": symbol, "period": period, "limit": limit}
        if start_ms is not None:
            params["startTime"] = start_ms
        if end_ms is not None:
            params["endTime"] = end_ms
        return _get_json(f"{self.base}{path}?{urllib.parse.urlencode(params)}")

    # recent (no pagination) --------------------------------------------
    def open_interest_hist(self, symbol, period="5m", **kw):
        return self._hist("/futures/data/openInterestHist", symbol, period, **kw)

    def global_ls(self, symbol, period="5m", **kw):
        return self._hist("/futures/data/globalLongShortAccountRatio", symbol, period, **kw)

    def top_account_ls(self, symbol, period="5m", **kw):
        return self._hist("/futures/data/topLongShortAccountRatio", symbol, period, **kw)

    def top_position_ls(self, symbol, period="5m", **kw):
        return self._hist("/futures/data/topLongShortPositionRatio", symbol, period, **kw)

    def taker_ratio(self, symbol, period="5m", **kw):
        return self._hist("/futures/data/takerlongshortRatio", symbol, period, **kw)

    def premium_index(self, symbol) -> dict:
        return _get_json(f"{self.base}/fapi/v1/premiumIndex?symbol={urllib.parse.quote(symbol, safe='')}")

    def funding_history(self, symbol, start_ms=None, end_ms=None, limit=1000) -> list[dict]:
        """Settled funding payments (every 8h): [{funding_time, funding_rate, mark_price}].
        The futures/data hist endpoints have no funding series, so without this,
        backfilled snapshots carry funding_rate=NULL for all but the latest bucket
        and the backtest silently scores fades with no funding component."""
        params = {"symbol": symbol, "limit": limit}
        if start_ms is not None:
            params["startTime"] = start_ms
        if end_ms is not None:
            params["endTime"] = end_ms
        raw = _get_json(f"{self.base}/fapi/v1/fundingRate?{urllib.parse.urlencode(params)}")
        return [{"funding_time": int(r["fundingTime"]), "funding_rate": float(r["fundingRate"]),
                 "mark_price": float(r["markPrice"]) if r.get("markPrice") else None} for r in raw]

    def klines(self, symbol, interval="15m", limit=500, start_ms=None, end_ms=None) -> list[dict]:
        params = {"symbol": symbol, "interval": interval, "limit": limit}
        if start_ms is not None:
            params["startTime"] = start_ms
        if end_ms is not None:
            params["endTime"] = end_ms
        raw = _get_json(f"{self.base}/fapi/v1/klines?{urllib.parse.urlencode(params)}")
        return [{"ts_ms": int(k[0]), "open": float(k[1]), "high": float(k[2]), "low": float(k[3]),
                 "close": float(k[4]), "volume": float(k[5])} for k in raw]

    def ticker_24hr(self) -> list[dict]:
        """All USD-M symbols' 24h tickers (last price, % change, quote volume)."""
        raw = _get_json(f"{self.base}/fapi/v1/ticker/24hr")
        out = []
        for r in raw:
            try:
                out.append({
                    "symbol": r["symbol"],
                    "last_price": float(r["lastPrice"]),
                    "price_change_pct": float(r["priceChangePercent"]),
                    "quote_volume_usd": float(r["quoteVolume"]),
                })
            except (KeyError, TypeError, ValueError):
                continue
        return out

    def agg_trades(self, symbol, limit=100) -> list[dict]:
        raw = _get_json(f"{self.base}/fapi/v1/aggTrades?symbol={urllib.parse.quote(symbol, safe='')}&limit={limit}")
        out = []
        for t in raw:
            price, qty = float(t["p"]), float(t["q"])
            out.append({"symbol": symbol, "ts_ms": int(t["T"]), "price": price, "qty": qty,
                        "notional_usd": price * qty, "is_buyer_maker": bool(t["m"]),
                        "agg_trade_id": int(t["a"])})
        return out


class BybitClient:
    def __init__(self, base: str = BYBIT):
        self.base = base

    def tickers(self, symbol) -> dict | None:
        raw = _get_json(f"{self.base}/v5/market/tickers?category=linear&symbol={urllib.parse.quote(symbol, safe='')}")
        lst = (raw.get("result") or {}).get("list") or []
        return lst[0] if lst else None

    def open_interest_hist(self, symbol, interval="5min", limit=500) -> list[dict]:
        raw = _get_json(f"{self.base}/v5/market/open-interest?category=linear&symbol={urllib.parse.quote(symbol, safe='')}"
                        f"&intervalTime={interval}&limit={limit}")
        lst = (raw.get("result") or {}).get("list") or []
        return [{"ts_ms": int(r["timestamp"]), "open_interest": float(r["openInterest"])} for r in lst]

    def long_short_ratio(self, symbol, period="5min", limit=12) -> list[dict]:
        # NOTE: returned an empty list for BTCUSDT in live testing (2026-12-13).
        # Kept defensively — callers must tolerate [].
        raw = _get_json(f"{self.base}/v5/market/long-short-ratio?category=linear&symbol={urllib.parse.quote(symbol, safe='')}"
                        f"&period={period}&limit={limit}")
        lst = (raw.get("result") or {}).get("list") or []
        return [{"ts_ms": int(r["timestamp"]), "buy_ratio": float(r["buyRatio"]),
                 "sell_ratio": float(r["sellRatio"]),
                 "long_short_ratio": float(r["buyRatio"]) / float(r["sellRatio"]) if float(r["sellRatio"]) else None}
                for r in lst]


class HyperliquidClient:
    def __init__(self, base: str = HYPERLIQUID):
        self.base = base

    def meta_and_asset_ctxs(self) -> dict[str, dict]:
        """coin -> {mark_px, funding (per hour), open_interest (base units), day_ntl_vlm}"""
        raw = _post_json(f"{self.base}/info", {"type": "metaAndAssetCtxs"})
        universe = raw[0]["universe"]
        ctxs = raw[1]
        out = {}
        for meta, ctx in zip(universe, ctxs):
            out[meta["name"]] = {
                "mark_price": float(ctx["markPx"]) if ctx.get("markPx") else None,
                "funding_rate_hourly": float(ctx["funding"]) if ctx.get("funding") else None,
                "open_interest": float(ctx["openInterest"]) if ctx.get("openInterest") else None,
                "day_volume_usd": float(ctx["dayNtlVlm"]) if ctx.get("dayNtlVlm") else None,
            }
        return out

    def user_state(self, address: str) -> dict | None:
        try:
            return _post_json(f"{self.base}/info", {"type": "clearinghouseState", "user": address})
        except Exception:
            return None

    def user_fills(self, address: str, limit: int = 100) -> list[dict]:
        try:
            raw = _post_json(f"{self.base}/info", {"type": "userFills", "user": address})
            return raw[:limit] if isinstance(raw, list) else []
        except Exception:
            return []

    def positions_for(self, address: str) -> list[dict]:
        """Flattened per-coin positions for a watch address (whale wallets you configure)."""
        state = self.user_state(address)
        if not state:
            return []
        out = []
        for ap in state.get("assetPositions", []):
            p = ap.get("position") or {}
            lev = p.get("leverage") or {}
            out.append({
                "address": address.lower(),
                "coin": p.get("coin"),
                "szi": float(p["szi"]) if p.get("szi") else None,
                "leverage": float(lev["value"]) if lev.get("value") else None,
                "entry_px": float(p["entryPx"]) if p.get("entryPx") else None,
                "liquidation_px": float(p["liquidationPx"]) if p.get("liquidationPx") else None,
                "margin_used": float(p["marginUsed"]) if p.get("marginUsed") else None,
                "unrealized_pnl": float(p["unrealizedPnl"]) if p.get("unrealizedPnl") else None,
            })
        return out
