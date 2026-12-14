"""CCXT data layer — replaces the hand-rolled Binance/Bybit/Hyperliquid REST
clients (formerly tracker/clients.py, urllib-based).

All market data flows through CCXT unified methods where they exist
(fetch_ohlcv, fetch_trades, fetch_ticker(s), fetch_open_interest(_history),
fetch_funding_rate(_history), fetch_long_short_ratio_history). Binance
futures/data positioning endpoints that CCXT does not unify (top-trader
account/position ratios, taker flow) are called via CCXT implicit methods
(fapiDataGet*) — still inside CCXT, no raw urllib anywhere.

Symbol conventions:
- Internal/config symbols stay Binance-style ("BTCUSDT") for the DB, UI and
  existing stored history. CCXT symbols are "BTC/USDT:USDT" (perp).
- Hyperliquid via CCXT uses "BTC/USDC:USDC".

Public data only — no API keys. Raises ccxt exceptions on failure; callers
log health and continue, exactly as the old clients behaved.
"""
from __future__ import annotations

import logging
import time

import ccxt

log = logging.getLogger("ccxt_client")

EXCHANGE_ID = "binanceusdm"      # Binance USD-M futures via CCXT
BYBIT_ID = "bybit"
HYPERLIQUID_ID = "hyperliquid"


def to_ccxt_symbol(symbol: str) -> str:
    """'BTCUSDT' -> 'BTC/USDT:USDT' (no-op if already CCXT-style)."""
    if ":" in symbol:
        return symbol
    if symbol.endswith("USDT") and len(symbol) > 4:
        return f"{symbol[:-4]}/USDT:USDT"
    return symbol


def to_legacy_symbol(ccxt_symbol: str) -> str:
    """'BTC/USDT:USDT' -> 'BTCUSDT' (no-op if already legacy-style)."""
    base = ccxt_symbol.split(":")[0].split("/")[0]
    quote = ccxt_symbol.split(":")[0].split("/")[1] if "/" in ccxt_symbol.split(":")[0] else "USDT"
    return f"{base}{quote}"


def hyperliquid_symbol(symbol: str) -> str:
    """'BTCUSDT' -> 'BTC/USDC:USDC' (Hyperliquid's CCXT perp symbol)."""
    if ":" in symbol:
        return symbol
    base = symbol[:-4] if symbol.endswith("USDT") else symbol
    return f"{base}/USDC:USDC"


def _f(v, default=None):
    try:
        return float(v) if v is not None else default
    except (TypeError, ValueError):
        return default


def _i(v, default=None):
    try:
        return int(v) if v is not None else default
    except (TypeError, ValueError):
        return default


def _norm_ohlcv(rows) -> list[dict]:
    """CCXT [ts, o, h, l, c, v] lists -> internal kline dicts."""
    out = []
    for r in rows or []:
        out.append({"ts_ms": _i(r[0]), "open": _f(r[1]), "high": _f(r[2]),
                    "low": _f(r[3]), "close": _f(r[4]), "volume": _f(r[5])})
    return out


def _norm_trade(t: dict, symbol: str) -> dict:
    """CCXT unified trade -> internal large-trade dict. `is_buyer_maker` comes
    from the raw info flag `m` (True = buyer is maker, i.e. taker sold)."""
    info = t.get("info") or {}
    price, qty = _f(t.get("price")), _f(t.get("amount"))
    is_buyer_maker = info.get("m")
    if is_buyer_maker is None and t.get("side"):
        is_buyer_maker = t["side"] == "sell"
    return {"symbol": symbol, "ts_ms": _i(t.get("timestamp")), "price": price,
            "qty": qty, "notional_usd": (price or 0.0) * (qty or 0.0),
            "is_buyer_maker": bool(is_buyer_maker) if is_buyer_maker is not None else None,
            "agg_trade_id": _i(t.get("id")) if str(t.get("id", "")).isdigit() else None}


class CcxtClient:
    """One CCXT exchange instance + the shaped snapshot/trade builders the
    collector and API already consume. Rows returned match the old
    tracker/clients.py output shapes exactly, so DB/API code is untouched."""

    def __init__(self, exchange_id: str = EXCHANGE_ID, markets_loaded: bool = False):
        self.exchange_id = exchange_id
        self.ex = getattr(ccxt, exchange_id)({"enableRateLimit": True})
        if markets_loaded:
            self.ex.load_markets()

    # -- symbol helpers ------------------------------------------------------
    def ccxt_symbol(self, symbol: str) -> str:
        return to_ccxt_symbol(symbol)

    def ensure_symbol(self, symbol: str) -> str:
        """CCXT symbol for `symbol`, loading markets once. Raises if unknown."""
        self.ex.load_markets()
        cs = to_ccxt_symbol(symbol)
        if cs not in self.ex.symbols:
            raise ccxt.BadSymbol(f"{self.exchange_id} has no market {cs}")
        return cs

    # -- candles / trades ----------------------------------------------------
    def klines(self, symbol, interval="15m", limit=500, start_ms=None, end_ms=None) -> list[dict]:
        cs = self.ccxt_symbol(symbol)
        rows = self.ex.fetch_ohlcv(cs, interval, since=start_ms, limit=limit)
        out = _norm_ohlcv(rows)
        if end_ms is not None:
            out = [k for k in out if k["ts_ms"] <= end_ms]
        return out

    def agg_trades(self, symbol, limit=100) -> list[dict]:
        cs = self.ccxt_symbol(symbol)
        trades = self.ex.fetch_trades(cs, limit=limit)
        return [_norm_trade(t, symbol) for t in trades]

    def ticker_24hr(self) -> list[dict]:
        """All USDT perp 24h tickers (for the market-movers board)."""
        tickers = self.ex.fetch_tickers()
        out = []
        for sym, t in (tickers or {}).items():
            if not sym.endswith("/USDT:USDT"):
                continue
            legacy = to_legacy_symbol(sym)
            info = t.get("info") or {}
            pct = t.get("percentage")
            if pct is None:
                pct = _f(info.get("priceChangePercent"))
            qv = t.get("quoteVolume")
            if qv is None:
                qv = _f(info.get("quoteVolume"))
            out.append({"symbol": legacy, "last_price": _f(t.get("last")),
                        "price_change_pct": _f(pct), "quote_volume_usd": _f(qv)})
        return out

    # -- funding / premium ---------------------------------------------------
    def premium_index(self, symbol) -> dict:
        """Current mark + funding (CCXT fetch_funding_rate; raw info kept)."""
        cs = self.ccxt_symbol(symbol)
        fr = self.ex.fetch_funding_rate(cs)
        info = fr.get("info") or {}
        return {"symbol": symbol, "markPrice": str(fr.get("markPrice") or info.get("markPrice")),
                "lastFundingRate": str(fr.get("fundingRate") or info.get("lastFundingRate"))}

    def funding_history(self, symbol, start_ms=None, end_ms=None, limit=1000) -> list[dict]:
        cs = self.ccxt_symbol(symbol)
        rows = self.ex.fetch_funding_rate_history(cs, since=start_ms, limit=limit)
        out = [{"funding_time": _i(r.get("timestamp")),
                "funding_rate": _f(r.get("fundingRate")),
                "mark_price": _f((r.get("info") or {}).get("markPrice"))} for r in rows or []]
        if end_ms is not None:
            out = [r for r in out if r["funding_time"] is not None and r["funding_time"] <= end_ms]
        return out

    # -- positioning history (feeds snapshots) -------------------------------
    # Each returns raw Binance-shaped rows (as before) so collector.shape_rows
    # is unchanged. Unified fetch_*_history where available; implicit
    # fapiDataGet* for top-trader/taker ratios CCXT does not unify.
    def _hist_params(self, symbol: str, period: str, limit, start_ms, end_ms) -> dict:
        params: dict = {"symbol": symbol, "period": period, "limit": limit}
        if start_ms is not None:
            params["startTime"] = int(start_ms)
        if end_ms is not None:
            params["endTime"] = int(end_ms)
        return params

    def open_interest_hist(self, symbol, period="5m", limit=500, start_ms=None, end_ms=None) -> list[dict]:
        cs = self.ccxt_symbol(symbol)
        try:
            rows = self.ex.fetch_open_interest_history(cs, period, since=start_ms, limit=limit)
            if rows:
                out = [{"symbol": symbol, "sumOpenInterest": str(r.get("openInterestAmount")),
                        "sumOpenInterestValue": str(r.get("openInterestValue")),
                        "timestamp": _i(r.get("timestamp"))} for r in rows]
                if end_ms is not None:
                    out = [r for r in out if r["timestamp"] <= end_ms]
                return out
        except Exception as e:  # noqa: BLE001 - fall back to implicit below
            log.debug("fetch_open_interest_history %s failed (%s); using implicit", symbol, e)
        rows = self.ex.fapiDataGetOpenInterestHist(self._hist_params(symbol, period, limit, start_ms, end_ms))
        return list(rows or [])

    def global_ls(self, symbol, period="5m", limit=500, start_ms=None, end_ms=None) -> list[dict]:
        cs = self.ccxt_symbol(symbol)
        try:
            rows = self.ex.fetch_long_short_ratio_history(cs, period, since=start_ms, limit=limit)
            if rows:
                out = []
                for r in rows:
                    info = r.get("info") or {}
                    out.append({"symbol": symbol,
                                "longAccount": info.get("longAccount"),
                                "longShortRatio": str(r.get("longShortRatio")),
                                "shortAccount": info.get("shortAccount"),
                                "timestamp": _i(r.get("timestamp"))})
                if end_ms is not None:
                    out = [r for r in out if r["timestamp"] <= end_ms]
                return out
        except Exception as e:  # noqa: BLE001
            log.debug("fetch_long_short_ratio_history %s failed (%s); using implicit", symbol, e)
        rows = self.ex.fapiDataGetGlobalLongShortAccountRatio(
            self._hist_params(symbol, period, limit, start_ms, end_ms))
        return list(rows or [])

    def top_account_ls(self, symbol, period="5m", limit=500, start_ms=None, end_ms=None) -> list[dict]:
        rows = self.ex.fapiDataGetTopLongShortAccountRatio(
            self._hist_params(symbol, period, limit, start_ms, end_ms))
        return list(rows or [])

    def top_position_ls(self, symbol, period="5m", limit=500, start_ms=None, end_ms=None) -> list[dict]:
        rows = self.ex.fapiDataGetTopLongShortPositionRatio(
            self._hist_params(symbol, period, limit, start_ms, end_ms))
        return list(rows or [])

    def taker_ratio(self, symbol, period="5m", limit=500, start_ms=None, end_ms=None) -> list[dict]:
        rows = self.ex.fapiDataGetTakerlongshortRatio(
            self._hist_params(symbol, period, limit, start_ms, end_ms))
        return list(rows or [])

    # -- cross-check venues ----------------------------------------------------
    def venue_ticker(self, symbol) -> dict | None:
        """Unified ticker for cross-check venues (bybit / hyperliquid).
        Returns {mark_price, funding_rate, open_interest, oi_value_usd}."""
        if self.exchange_id == HYPERLIQUID_ID:
            cs = hyperliquid_symbol(symbol)
        else:
            cs = to_ccxt_symbol(symbol)
        t = self.ex.fetch_ticker(cs)
        info = t.get("info") or {}
        oi = None
        try:
            o = self.ex.fetch_open_interest(cs)
            oi = _f(o.get("openInterestAmount"))
        except Exception:  # noqa: BLE001 - OI is best-effort cross-check
            pass
        funding = None
        try:
            funding = _f(self.ex.fetch_funding_rate(cs).get("fundingRate"))
        except Exception:  # noqa: BLE001
            pass
        mark = _f(t.get("markPrice")) or _f(info.get("markPrice")) or _f(t.get("last"))
        return {"symbol": symbol, "venue": self.exchange_id, "ts_ms": _i(t.get("timestamp")) or int(time.time() * 1000),
                "mark_price": mark, "funding_rate": funding,
                "open_interest": oi,
                "oi_value_usd": (oi * mark) if (oi and mark) else None}

    def hyperliquid_positions(self, address: str) -> list[dict]:
        """Watch-wallet positions via CCXT fetch_positions (params address).
        Hyperliquid CCXT may not support address-scoped positions on every
        version; failures return [] (the feature is opt-in and unused by
        default, exactly as before)."""
        try:
            positions = self.ex.fetch_positions(params={"user": address})
        except Exception as e:  # noqa: BLE001
            log.debug("hyperliquid fetch_positions failed: %s", e)
            return []
        out = []
        for p in positions or []:
            info = p.get("info") or {}
            lev = info.get("leverage") or {}
            out.append({
                "address": address.lower(),
                "coin": (p.get("symbol") or "").split("/")[0],
                "szi": _f(p.get("contracts")) if p.get("side") != "short" else
                       (-_f(p.get("contracts")) if p.get("contracts") is not None else None),
                "leverage": _f(lev.get("value")) if isinstance(lev, dict) else None,
                "entry_px": _f(p.get("entryPrice")),
                "liquidation_px": _f(info.get("liquidationPx")),
                "margin_used": _f(p.get("initialMargin")),
                "unrealized_pnl": _f(p.get("unRealizedPnl")),
            })
        return out
