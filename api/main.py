"""FastAPI backend for the Trader Tracker web app.

Read/write JSON API over the existing SQLite store + signal engine + trade
planner. The REST collector (tracker.collector) remains the ingest process;
this API only reads (and saves trade plans). Serves the built frontend from
frontend/dist when present.

Run:  uvicorn api.main:app --port 8000
Dev:  frontend runs on Vite :5173 and proxies /api here.
"""
from __future__ import annotations

import asyncio
import re
import time
from pathlib import Path

from fastapi import FastAPI, HTTPException, Query, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from tracker.backtest import run_backtest
from tracker.book_stream import BOOK_FEEDS
from tracker.ccxt_client import BYBIT_ID, EXCHANGE_ID, HYPERLIQUID_ID, CcxtClient
from tracker.config import Config
from tracker.db import Store
from tracker.collector import FIELD_BUILDERS, merge_shaped, shape_rows
from tracker.liquidity import build_liquidation_heatmap, liquidity_pools
from tracker.signals import evaluate, latest_composite
from tracker.tradeplan import generate_trade_plan

CFG = Config.load()
STORE = Store(CFG.db_path)
BINANCE = CcxtClient()
# Order-book venues (CCXT fetch_order_book; live-only, never stored).
VENUE_CLIENTS = {EXCHANGE_ID: BINANCE, BYBIT_ID: CcxtClient(BYBIT_ID),
                 HYPERLIQUID_ID: CcxtClient(HYPERLIQUID_ID)}
ROOT = Path(__file__).resolve().parent.parent
FRONTEND_DIST = ROOT / "frontend" / "dist"

# The original majors universe — shown without untrack affordances in the UI
# (the API still allows untracking them for power users via config).
CORE_SYMBOLS = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT", "DOGEUSDT",
                "BNBUSDT", "ADAUSDT", "LINKUSDT", "AVAXUSDT", "NEARUSDT"]

app = FastAPI(title="Trader Tracker API")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173", "http://127.0.0.1:5173"],
    allow_methods=["*"],
    allow_headers=["*"],
)

_live_cache: dict[str, tuple[float, list[dict]]] = {}
_orderbook_cache: dict[tuple, tuple[float, dict]] = {}
_klines_cache: dict[tuple, tuple[float, dict]] = {}
_replay_cache: dict[tuple, tuple[float, dict]] = {}
_liquidity_cache: dict[tuple, tuple[float, dict]] = {}


def _check_symbol(symbol: str) -> str:
    if symbol not in CFG.symbols:
        raise HTTPException(404, f"unknown symbol {symbol}; configured: {CFG.symbols}")
    return symbol


_SYMBOL_RE = re.compile(r"^[^\s/?&=#%]+USDT$")


def _validate_symbol(symbol: str) -> str:
    """Any Binance USDT perp symbol is viewable; tracked ones use stored
    history, others are fetched live on demand."""
    if not _SYMBOL_RE.match(symbol):
        raise HTTPException(404, f"invalid symbol {symbol!r}")
    return symbol


def _set_cached_tracked(symbol: str, tracked: bool):
    """Flip the tracked flag on cached live payloads (instead of dropping them,
    which would force a slow re-fetch) and invalidate the movers cache so
    gainer/loser tracked flags reflect the change immediately."""
    for k, (_ts, payload) in list(_live_cache.items()):
        if isinstance(k, tuple) and k[0] == symbol and isinstance(payload, dict):
            payload["tracked"] = tracked
    _live_cache.pop("__movers__", None)


def _fetch_live_snapshots(symbol: str, limit: int = 288) -> list[dict]:
    shaped = {}
    for name, (method, _) in FIELD_BUILDERS.items():
        try:
            shaped[name] = shape_rows(name, getattr(BINANCE, method)(symbol, period=CFG.snapshot_period, limit=limit))
        except Exception:  # noqa: BLE001 - endpoint may lag/be empty for exotic symbols
            shaped[name] = []
    rows = merge_shaped(shaped)
    if rows:
        try:
            px = BINANCE.premium_index(symbol)
            rows[-1]["mark_price"] = float(px["markPrice"])
            rows[-1]["funding_rate"] = float(px["lastFundingRate"])
        except Exception:  # noqa: BLE001
            pass
    return rows


def _fetch_live_klines(symbol: str, limit: int = 300) -> list[dict]:
    return BINANCE.klines(symbol, CFG.kline_interval, limit=limit)


def _symbol_data(symbol: str, snaps_limit: int = 288, klines_limit: int = 2880) -> dict:
    """Stored history for tracked symbols; live Binance fetch as fallback /
    for untracked symbols (gainers & losers from the movers board).
    Live results are cached 30s — without this, every 20s UI poll re-fetches
    7 Binance endpoints (~1-3s) and symbol switches feel stuck."""
    tracked = symbol in CFG.symbols
    snaps = STORE.snapshots(symbol, limit=snaps_limit) if tracked else []
    ks = STORE.klines(symbol, CFG.kline_interval, limit=klines_limit) if tracked else []
    if snaps and ks:
        latest = latest_composite(snaps)
        sigs = evaluate(symbol, snaps, ks[:-1] if len(ks) > 1 else ks, CFG.thresholds)
        return {"tracked": tracked, "core": symbol in CORE_SYMBOLS, "latest": latest,
                "snapshots": snaps, "klines": ks, "signals": sigs}

    cache_key = (symbol, snaps_limit, klines_limit)
    hit = _live_cache.get(cache_key)  # type: ignore[arg-type]
    if hit and time.time() - hit[0] < 30:
        return hit[1]

    if not snaps:
        try:
            snaps = _fetch_live_snapshots(symbol, limit=min(snaps_limit, 500))
        except Exception as e:  # noqa: BLE001
            raise HTTPException(404, f"symbol {symbol} not found on Binance: {e}")
    if not ks:
        try:
            ks = _fetch_live_klines(symbol, limit=min(klines_limit, 1000))  # Binance per-request cap
        except Exception:
            ks = []
    if not snaps and not ks:
        raise HTTPException(404, f"symbol {symbol} not found on Binance")
    latest = latest_composite(snaps) if snaps else {}
    if not latest.get("mark_price") and ks:
        latest["mark_price"] = ks[-1]["close"]
    sigs = evaluate(symbol, snaps, ks[:-1] if len(ks) > 1 else ks, CFG.thresholds) if snaps else []
    payload = {"tracked": tracked, "core": symbol in CORE_SYMBOLS, "latest": latest,
               "snapshots": snaps, "klines": ks, "signals": sigs}
    _live_cache[cache_key] = (time.time(), payload)  # type: ignore[assignment]
    return payload


def _live_signals(symbol: str) -> list[dict]:
    snaps = STORE.snapshots(symbol, limit=600)
    ks = STORE.klines(symbol, CFG.kline_interval, limit=300)
    return evaluate(symbol, snaps, ks[:-1] if len(ks) > 1 else ks, CFG.thresholds)


def _latest_venue(symbol: str) -> list[dict]:
    return STORE.query(
        "SELECT venue, mark_price, funding_rate, open_interest, oi_value_usd, MAX(ts_ms) AS ts_ms "
        "FROM venue_snapshots WHERE symbol=? GROUP BY venue", (symbol,))


_ticker_cache: dict[tuple[str, str], tuple[float, dict]] = {}


@app.get("/api/symbols/{symbol}/ticker")
def ticker(symbol: str, interval: str | None = None):
    """Live current-candle snapshot for chart ticking (Binance klines, 3s cache;
    falls back to the latest stored kline if the live fetch fails). The
    interval defaults to the collector's stored interval (15m); charts on
    other timeframes pass theirs so the forming candle ticks at that spacing."""
    _validate_symbol(symbol)
    iv = interval or CFG.kline_interval
    if iv not in KLINE_INTERVALS:
        raise HTTPException(422, f"unknown interval {iv!r}; valid: {sorted(KLINE_INTERVALS)}")
    now = time.time()
    key = (symbol, iv)
    hit = _ticker_cache.get(key)
    if hit and now - hit[0] < 3:
        return hit[1]
    payload = None
    try:
        ks = BINANCE.klines(symbol, iv, limit=2)
        if ks:
            last = ks[-1]
            payload = {"symbol": symbol, "interval": iv, "ts_ms": int(now * 1000), "price": last["close"],
                       "candle": last, "prev_close": ks[-2]["close"] if len(ks) > 1 else last["close"],
                       "live": True}
    except Exception:  # noqa: BLE001 - fall back to stored data below
        payload = None
    if payload is None:
        ks = STORE.klines(symbol, iv, limit=2)
        if not ks:
            raise HTTPException(404, f"no candle data for symbol {symbol} at {iv}")
        last = ks[-1]
        payload = {"symbol": symbol, "interval": iv, "ts_ms": int(now * 1000), "price": last["close"],
                   "candle": last, "prev_close": ks[-2]["close"] if len(ks) > 1 else last["close"],
                   "live": False}
    _ticker_cache[key] = (now, payload)
    return payload


@app.get("/api/health")
def health():
    return {"ok": True, "counts": STORE.counts(), "symbols": CFG.symbols,
            "large_trade_usd": CFG.large_trade_usd}


@app.get("/api/overview")
def overview():
    rows = []
    for sym in CFG.symbols:
        snap = latest_composite(STORE.snapshots(sym, limit=50))
        if not snap:
            continue
        sigs = _live_signals(sym)
        fade = max([s["score"] for s in sigs if s["kind"].startswith("fade_retail")], default=0)
        ks = STORE.klines(sym, CFG.kline_interval, limit=200)
        chg24 = None
        if len(ks) >= 97 and ks[-97]["close"]:
            chg24 = round((ks[-1]["close"] - ks[-97]["close"]) / ks[-97]["close"] * 100, 2)
        qv24 = round(sum(k["close"] * k["volume"] for k in ks[-96:]), 2) if ks else None
        rows.append({**snap, "symbol": sym, "fade_score": fade, "signals": sigs,
                     "price_change_24h_pct": chg24, "quote_volume_24h_usd": qv24,
                     "venues": _latest_venue(sym)})
    return {"symbols": rows, "counts": STORE.counts()}


@app.get("/api/symbols/{symbol}/deepdive")
def deepdive(symbol: str, snaps_limit: int = Query(288, ge=10, le=2000),
             klines_limit: int = Query(2880, ge=10, le=5000)):
    _validate_symbol(symbol)
    d = _symbol_data(symbol, snaps_limit, klines_limit)
    return {
        "symbol": symbol,
        "tracked": d["tracked"],
        "core": d["core"],
        "latest": d["latest"],
        "snapshots": d["snapshots"],
        "klines": d["klines"],
        "signals": d["signals"],
        "venues": _latest_venue(symbol),
    }


@app.post("/api/symbols/{symbol}/track")
def track_symbol(symbol: str):
    """Add a symbol to the tracked universe (config.toml). The collector
    hot-reloads its symbol list each cycle, so no restart is needed."""
    _validate_symbol(symbol)
    if symbol in CFG.symbols:
        return {"symbol": symbol, "tracked": True, "already": True}
    try:
        BINANCE.premium_index(symbol)  # must exist on Binance USD-M
    except Exception as e:  # noqa: BLE001
        raise HTTPException(404, f"symbol {symbol} not found on Binance: {e}")
    cfg_path = ROOT / "config.toml"
    text = cfg_path.read_text()
    m = re.search(r"symbols\s*=\s*\[([^\]]*)\]", text)
    if not m:
        raise HTTPException(500, "could not locate symbols list in config.toml")
    current = re.findall(r'"([^"]+)"', m.group(1))
    if symbol not in current:
        current.append(symbol)
    new_line = "symbols = [" + ", ".join(f'"{s}"' for s in current) + "]"
    cfg_path.write_text(text[:m.start()] + new_line + text[m.end():])
    CFG.symbols.append(symbol)
    _set_cached_tracked(symbol, True)
    return {"symbol": symbol, "tracked": True, "already": False, "symbols": CFG.symbols}


@app.post("/api/symbols/{symbol}/untrack")
def untrack_symbol(symbol: str):
    """Remove a symbol from the tracked universe (config.toml). The collector
    hot-reloads its symbol list each cycle, so no restart is needed. Stored
    history in the DB is kept; the coin remains viewable via live data."""
    _validate_symbol(symbol)
    if symbol not in CFG.symbols:
        return {"symbol": symbol, "tracked": False, "already": True, "symbols": CFG.symbols}
    if len(CFG.symbols) <= 1:
        raise HTTPException(400, "cannot untrack the last remaining symbol")
    cfg_path = ROOT / "config.toml"
    text = cfg_path.read_text()
    m = re.search(r"symbols\s*=\s*\[([^\]]*)\]", text)
    if not m:
        raise HTTPException(500, "could not locate symbols list in config.toml")
    current = [s for s in re.findall(r'"([^"]+)"', m.group(1)) if s != symbol]
    new_line = "symbols = [" + ", ".join(f'"{s}"' for s in current) + "]"
    cfg_path.write_text(text[:m.start()] + new_line + text[m.end():])
    CFG.symbols.remove(symbol)
    _set_cached_tracked(symbol, False)
    return {"symbol": symbol, "tracked": False, "already": False, "symbols": CFG.symbols}


@app.get("/api/orderbook")
def orderbook(symbol: str | None = None, venue: str = EXCHANGE_ID,
              limit: int = Query(100, ge=5, le=500)):
    """Live L2 order book via CCXT fetch_order_book (Binance USDM / Bybit /
    Hyperliquid). Snapshot only — never stored. Cached 2s in-process so the
    UI's 5s polling doesn't hammer the venue."""
    sym = symbol or CFG.symbols[0]
    _validate_symbol(sym)
    client = VENUE_CLIENTS.get(venue)
    if client is None:
        raise HTTPException(422, f"unknown venue {venue!r}; valid: {sorted(VENUE_CLIENTS)}")
    key = (venue, sym, limit)
    now = time.time()
    hit = _orderbook_cache.get(key)
    if hit and now - hit[0] < 2:
        return hit[1]
    try:
        payload = client.order_book(sym, limit=limit)
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"order book fetch failed for {venue} {sym}: {e}")
    _orderbook_cache[key] = (now, payload)
    return payload


KLINE_INTERVALS = {"1m", "3m", "5m", "15m", "30m", "1h", "2h", "4h", "1d", "1w"}


@app.get("/api/klines")
def klines(symbol: str | None = None, interval: str = "15m",
           limit: int = Query(400, ge=10, le=1000)):
    """Live candles for the Terminal chart windows (Binance USDM via CCXT
    fetch_ohlcv — any interval, not just the collector's stored 15m).
    Cached 8s in-process; the frontend polls so charts keep ticking."""
    sym = symbol or CFG.symbols[0]
    _validate_symbol(sym)
    if interval not in KLINE_INTERVALS:
        raise HTTPException(422, f"unknown interval {interval!r}; valid: {sorted(KLINE_INTERVALS)}")
    key = (sym, interval, limit)
    now = time.time()
    hit = _klines_cache.get(key)
    if hit and now - hit[0] < 8:
        return hit[1]
    try:
        rows = BINANCE.klines(sym, interval=interval, limit=limit)
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"klines fetch failed for {sym} {interval}: {e}")
    payload = {"symbol": sym, "interval": interval, "klines": rows}
    _klines_cache[key] = (now, payload)
    return payload


_REPLAY_INTERVAL_MS = {"1m": 60_000, "3m": 180_000, "5m": 300_000, "15m": 900_000,
                       "30m": 1_800_000, "1h": 3_600_000, "2h": 7_200_000,
                       "4h": 14_400_000, "1d": 86_400_000, "1w": 604_800_000}


@app.get("/api/replay/klines")
def replay_klines(symbol: str | None = None, interval: str = "15m",
                  start_ms: int = Query(..., ge=0), end_ms: int = Query(..., gt=0),
                  max_bars: int = Query(10000, ge=10, le=20000)):
    """Historical candles for the FX Replay-style workspace: an arbitrary
    [start_ms, end_ms] window paginated through Binance (CCXT `since`,
    1,000 bars per chunk), falling back to the stored 15m klines when the
    live fetch fails. Cached 60s. `truncated` flags windows cut by max_bars."""
    sym = symbol or CFG.symbols[0]
    _validate_symbol(sym)
    if interval not in _REPLAY_INTERVAL_MS:
        raise HTTPException(422, f"unknown interval {interval!r}; valid: {sorted(_REPLAY_INTERVAL_MS)}")
    if end_ms <= start_ms:
        raise HTTPException(422, "end_ms must be after start_ms")
    key = (sym, interval, start_ms, end_ms, max_bars)
    now = time.time()
    hit = _replay_cache.get(key)
    if hit and now - hit[0] < 60:
        return hit[1]
    step = _REPLAY_INTERVAL_MS[interval]
    rows_by_ts: dict[int, dict] = {}
    source = "binance"
    try:
        cursor = start_ms
        while cursor < end_ms and len(rows_by_ts) < max_bars:
            chunk = BINANCE.klines(sym, interval=interval, limit=1000,
                                   start_ms=cursor, end_ms=end_ms)
            if not chunk:
                break
            for r in chunk:
                if start_ms <= r["ts_ms"] <= end_ms:
                    rows_by_ts[r["ts_ms"]] = r
            last = chunk[-1]["ts_ms"]
            if last >= end_ms:
                break
            cursor = last + step
    except Exception:  # noqa: BLE001 - fall back to stored history below
        rows_by_ts = {}
        source = "stored"
    if not rows_by_ts:
        source = "stored"
        for r in STORE.klines(sym, interval, limit=20000):
            if start_ms <= r["ts_ms"] <= end_ms:
                rows_by_ts[r["ts_ms"]] = r
    if not rows_by_ts:
        raise HTTPException(404, f"no candle data for {sym} {interval} in the requested window")
    rows = [rows_by_ts[t] for t in sorted(rows_by_ts)][:max_bars]
    payload = {"symbol": sym, "interval": interval, "klines": rows, "source": source,
               "count": len(rows), "from_ts": rows[0]["ts_ms"], "to_ts": rows[-1]["ts_ms"],
               "truncated": len(rows) >= max_bars and rows[-1]["ts_ms"] < end_ms}
    _replay_cache[key] = (now, payload)
    return payload


@app.websocket("/ws/orderbook")
async def ws_orderbook(ws: WebSocket, symbol: str | None = None, venue: str = EXCHANGE_ID):
    """Live cScalp-style DOM relay (Binance USDM only for now): throttled
    normalized book snapshots + batched aggTrade tape, fed by one shared
    upstream Binance WS per symbol (tracker/book_stream.py). Read-only —
    no order placement, no API keys, nothing stored. The UI keeps the
    REST endpoint above as fallback when the stream is stale."""
    sym = symbol or CFG.symbols[0]
    if venue != EXCHANGE_ID:
        await ws.close(code=1008, reason=f"orderbook stream venue {venue!r} not supported yet; use {EXCHANGE_ID}")
        return
    if not _SYMBOL_RE.match(sym):
        await ws.close(code=1008, reason=f"invalid symbol {sym!r}")
        return
    await ws.accept()
    queue: asyncio.Queue = asyncio.Queue(maxsize=32)
    await BOOK_FEEDS.subscribe(sym, queue)

    async def _watch_disconnect() -> None:
        try:
            while True:
                await ws.receive_text()
        except Exception:  # noqa: BLE001 - any receive failure = client gone
            pass

    watcher = asyncio.create_task(_watch_disconnect())
    try:
        while True:
            msg = await queue.get()
            await ws.send_json(msg)
    except (WebSocketDisconnect, RuntimeError):
        pass
    finally:
        watcher.cancel()
        await BOOK_FEEDS.unsubscribe(sym, queue)


@app.get("/api/market-movers")
def market_movers():
    """Top 10 gainers / losers by 24h % across all Binance USDT perps (cached 30s)."""
    now = time.time()
    hit = _live_cache.get("__movers__")
    if hit and now - hit[0] < 30:
        return hit[1]
    try:
        rows = [r for r in BINANCE.ticker_24hr()
                if r["symbol"].endswith("USDT")
                and not any(x in r["symbol"] for x in ("UPUSDT", "DOWNUSDT", "BULLUSDT", "BEARUSDT"))]
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"Binance ticker fetch failed: {e}")
    tracked = set(CFG.symbols)
    for r in rows:
        r["tracked"] = r["symbol"] in tracked
    gainers = sorted(rows, key=lambda r: -r["price_change_pct"])[:10]
    losers = sorted(rows, key=lambda r: r["price_change_pct"])[:10]
    payload = {"gainers": gainers, "losers": losers, "tracked_symbols": CFG.symbols,
               "core_symbols": CORE_SYMBOLS, "updated_ts": int(now * 1000)}
    _live_cache["__movers__"] = (now, payload)
    return payload


@app.get("/api/signals")
def signals(limit: int = Query(300, ge=1, le=1000)):
    rows = STORE.query("SELECT * FROM signals ORDER BY ts_ms DESC LIMIT ?", (limit,))
    out = []
    for s in rows:
        fwd = None
        nxt = STORE.query(
            "SELECT close FROM klines WHERE symbol=? AND interval=? AND ts_ms>=? ORDER BY ts_ms LIMIT 1",
            (s["symbol"], CFG.kline_interval, s["ts_ms"]))
        if nxt and s.get("price_at_signal"):
            fwd = round((nxt[0]["close"] - s["price_at_signal"]) / s["price_at_signal"] * 100, 2)
        import json as _json
        out.append({**s, "reasons": _json.loads(s["reasons_json"]), "next_close": nxt[0]["close"] if nxt else None,
                    "fwd_move_pct": fwd})
    return {"signals": out}


@app.get("/api/liquidity/{symbol}")
def liquidity(symbol: str, window_hours: float = Query(168, ge=1, le=720),
              bins: int = Query(56, ge=20, le=120), leverage: str = "blended",
              include_grid: bool = True):
    """Swing pools + CoinGlass-style estimated liquidation HEATMAP (model).

    Heatmap grid is built from stored klines/snapshots (tracked symbols);
    untracked symbols fall back to the live-data path (thinner history).
    Cached 60s — the model only moves with new candles/OI snapshots."""
    _validate_symbol(symbol)
    if leverage == "blended":
        lev: object = "blended"
    else:
        try:
            lev = float(leverage)
        except ValueError:
            raise HTTPException(422, f"invalid leverage {leverage!r}; use 'blended' or a number")
        if not (2 <= lev <= 200):
            raise HTTPException(422, f"leverage {lev} out of range (2..200)")
    key = (symbol, window_hours, bins, str(lev), include_grid)
    now = time.time()
    hit = _liquidity_cache.get(key)
    if hit and now - hit[0] < 60:
        return hit[1]

    tracked = symbol in CFG.symbols
    if tracked:
        ks_all = STORE.klines(symbol, CFG.kline_interval, limit=20000)
        snaps_all = STORE.snapshots(symbol, limit=20000)
    else:
        ks_all, snaps_all = [], []
    if ks_all and snaps_all:
        ks = ks_all
        pool_ks = ks_all[-500:]
        snap = latest_composite(snaps_all)
    else:
        d = _symbol_data(symbol, snaps_limit=288, klines_limit=1000)
        ks, snaps_all = d["klines"], d["snapshots"]
        pool_ks = ks
        snap = d["latest"]
    pools = liquidity_pools(pool_ks)
    last = snap.get("mark_price") or (ks[-1]["close"] if ks else None)
    for p in pools:
        p["side_label"] = "buy-side (above highs)" if p["kind"] == "high" else "sell-side (below lows)"
        p["dist_pct"] = round((p["price"] - last) / last * 100, 2) if last else None
    if include_grid:
        heatmap = build_liquidation_heatmap(ks, snaps_all, window_hours=window_hours,
                                            price_bins=bins, leverage=lev)
    else:  # pools-only callers (Symbol deep-dive markers) skip the grid payload
        heatmap = {"times": [], "prices": [], "grid_long": [], "grid_short": [],
                   "closes": [], "last_price": last, "leverage": lev, "tiers": [],
                   "window_hours": window_hours, "source": "model"}
    payload = {"symbol": symbol, "last_price": last, "pools": pools, "heatmap": heatmap}
    _liquidity_cache[key] = (now, payload)
    return payload


class TradePlanRequest(BaseModel):
    symbol: str
    direction: str  # long | short
    entry_price: float | None = None
    account_size: float = 10_000.0
    risk_pct: float = 1.0
    source: str = "manual"
    signal_kind: str | None = None
    score: float | None = None


@app.post("/api/trade-plan")
def trade_plan(req: TradePlanRequest):
    _validate_symbol(req.symbol)
    if req.direction not in ("long", "short"):
        raise HTTPException(422, "direction must be long or short")
    ks = STORE.klines(req.symbol, CFG.kline_interval, limit=300)
    if not ks:
        try:
            ks = _fetch_live_klines(req.symbol, limit=300)
        except Exception as e:  # noqa: BLE001
            raise HTTPException(404, f"symbol {req.symbol} not found on Binance: {e}")
    ks_closed = ks[:-1] if len(ks) > 1 else ks
    entry = req.entry_price
    if entry is None:
        snap = latest_composite(STORE.snapshots(req.symbol, limit=50))
        entry = snap.get("mark_price") or (ks[-1]["close"] if ks else None)
        if not entry:
            try:
                entry = float(BINANCE.premium_index(req.symbol)["markPrice"])
            except Exception:
                entry = None
    if not entry:
        raise HTTPException(409, "no price data for symbol yet; run the collector")
    plan = generate_trade_plan(
        symbol=req.symbol, direction=req.direction, entry_price=float(entry), klines=ks_closed,
        account_size=req.account_size, risk_pct=req.risk_pct, source=req.source,
        signal_kind=req.signal_kind, score=req.score,
        min_risk_pct=CFG.thresholds.min_risk_pct, stop_mult=CFG.thresholds.stop_mult,
        high_winrate=CFG.thresholds.high_winrate_mode)
    plan["klines"] = ks_closed[-120:]
    return plan


@app.post("/api/trade-plans")
def save_trade_plan(req: TradePlanRequest):
    plan = trade_plan(req)
    pid = STORE.save_trade_plan(plan)
    return {"id": pid, "plan": plan}


@app.get("/api/trade-plans")
def list_trade_plans(limit: int = Query(20, ge=1, le=100)):
    return {"plans": STORE.recent_trade_plans(limit)}


@app.delete("/api/trade-plans/{plan_id}")
def delete_trade_plan(plan_id: int):
    if not STORE.delete_trade_plan(plan_id):
        raise HTTPException(404, "saved plan not found")
    return {"ok": True, "deleted": plan_id}


@app.get("/api/alerts")
def list_alerts(limit: int = Query(50, ge=1, le=200)):
    """Entry-hit alerts fired by the collector for saved plans (newest first)."""
    return {"alerts": STORE.recent_alerts(limit), "unread": STORE.unread_alert_count()}


class AlertReadRequest(BaseModel):
    ids: list[int] | None = None  # None = mark all unread as read


@app.post("/api/alerts/read")
def read_alerts(req: AlertReadRequest):
    return {"ok": True, "updated": STORE.mark_alerts_read(req.ids)}


@app.get("/api/backtest")
def backtest(fresh: bool = False):
    """Causal backtest over stored history (cached 10 min; ~8s compute)."""
    now = time.time()
    hit = _live_cache.get("__backtest__")
    if hit and not fresh and now - hit[0] < 600:
        return hit[1]
    result = run_backtest(STORE, CFG)
    trades_sorted = sorted(result["trades"], key=lambda t: -t["entry_ts"])
    seq_sorted = sorted(result["sequential"]["trades"], key=lambda t: -t["entry_ts"])
    payload = {
        "symbols": result["symbols"], "ranges": result["ranges"],
        "signal_counts": result["signal_counts"], "skipped_signals": result["skipped_signals"],
        "max_hold_candles": result["max_hold_candles"], "cost_pct": result["cost_pct"],
        "overall": result["overall"], "by_kind": result["by_kind"],
        "by_symbol": result["by_symbol"], "equity": result["equity"],
        "trades": trades_sorted[:500], "trades_total": len(result["trades"]),
        "sequential": {
            "overall": result["sequential"]["overall"], "by_kind": result["sequential"]["by_kind"],
            "by_symbol": result["sequential"]["by_symbol"], "equity": result["sequential"]["equity"],
            "trades": seq_sorted[:500], "trades_total": len(result["sequential"]["trades"]),
        },
        "computed_at": int(now * 1000),
    }
    _live_cache["__backtest__"] = (now, payload)
    return payload


@app.get("/api/collector-health")
def collector_health():
    grouped = STORE.query(
        "SELECT source, MAX(ts_ms) AS last_ts, SUM(ok) AS ok_count, COUNT(*) AS n, "
        "(SELECT ok FROM collector_health h2 WHERE h2.source=collector_health.source ORDER BY ts_ms DESC LIMIT 1) AS latest_ok "
        "FROM collector_health GROUP BY source ORDER BY source")
    errors = STORE.query("SELECT * FROM collector_health WHERE ok=0 ORDER BY ts_ms DESC LIMIT 20")
    return {"sources": grouped, "recent_errors": errors, "counts": STORE.counts(),
            "symbols": CFG.symbols, "db_path": str(CFG.db_path)}


if FRONTEND_DIST.exists():
    app.mount("/", StaticFiles(directory=FRONTEND_DIST, html=True), name="frontend")
