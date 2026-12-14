"""Live Binance USDM order-book stream for the cScalp-style DOM view.

Backend relay: one upstream Binance futures WebSocket per symbol
(diff-depth @100ms + aggTrade) is shared by every browser subscriber of
``/ws/orderbook`` (see api/main.py). The feed maintains the book locally
(snapshot + diff application with the documented U/u/pu sequence rules),
broadcasts throttled normalized books (same shape as the REST
``/api/orderbook`` payload, via ``_norm_order_book``) and batched tape
prints. Nothing is stored. The tape pairs the aggTrade WS stream with a
deduped REST aggTrades poll (2s): futures aggTrade WS is silently
dropped on some networks (observed in this project's sandbox), and the
poll keeps Time & Sales alive there without double-printing when both
sources flow.

Binance USDM diff-depth sync (developers.binance.com/docs/derivatives/
usds-margined-futures/websocket-market-streams):
  1. Buffer depth events while fetching a REST snapshot.
  2. Drop buffered events with final update id u < snapshot lastUpdateId.
  3. The first applied event must satisfy U <= lastUpdateId+1 <= u.
  4. Every later event must have pu == previous event's u, else resync.
"""
from __future__ import annotations

import asyncio
import json
import logging
import time
import urllib.request
from collections import deque

import websockets

from tracker.ccxt_client import _norm_order_book

log = logging.getLogger("book_stream")

FSTREAM_WS = "wss://fstream.binance.com/stream"
DEPTH_REST = "https://fapi.binance.com/fapi/v1/depth"
SNAPSHOT_LIMIT = 100          # levels kept/broadcast; UI displays a subset
BROADCAST_INTERVAL_S = 0.1    # 10fps book + tape flush to subscribers
TAPE_POLL_INTERVAL_S = 2.0    # REST aggTrades supplement poll (deduped by agg id)
RECONNECT_BACKOFF_S = (1.0, 2.0, 5.0)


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


def _parse_levels(rows) -> list[tuple[float, float]]:
    out = []
    for r in rows or []:
        price, qty = _f(r[0]), _f(r[1])
        if price is not None and qty is not None:
            out.append((price, qty))
    return out


def norm_agg_trade(ev: dict) -> dict | None:
    """Binance aggTrade event -> tape row. `m` = buyer is maker, so the
    taker side is sell when m is True, buy otherwise."""
    price, qty = _f(ev.get("p")), _f(ev.get("q"))
    if price is None or qty is None:
        return None
    is_buyer_maker = bool(ev.get("m"))
    return {
        "id": _i(ev.get("a")),
        "ts_ms": _i(ev.get("T")) or int(time.time() * 1000),
        "price": price,
        "qty": qty,
        "notional": round(price * qty, 2),
        "side": "sell" if is_buyer_maker else "buy",
        "is_buyer_maker": is_buyer_maker,
    }


class BookApplier:
    """Pure snapshot+diff book. No I/O — feed_event() returns
    "buffered" (not yet seeded), "applied", or "gap" (caller resyncs)."""

    def __init__(self, symbol: str):
        self.symbol = symbol
        self.bids: dict[float, float] = {}
        self.asks: dict[float, float] = {}
        self.last_update_id: int | None = None
        self.synced = False
        self._buffer: list[dict] = []

    def reset(self):
        self.bids, self.asks = {}, {}
        self.last_update_id = None
        self.synced = False
        self._buffer = []

    @staticmethod
    def _apply_levels(book: dict, rows) -> None:
        for price, qty in _parse_levels(rows):
            if qty == 0:
                book.pop(price, None)
            else:
                book[price] = qty

    def _apply_event(self, ev: dict) -> None:
        self._apply_levels(self.bids, ev.get("b"))
        self._apply_levels(self.asks, ev.get("a"))
        self.last_update_id = _i(ev.get("u"))

    def feed_event(self, ev: dict) -> str:
        if not self.synced:
            self._buffer.append(ev)
            return "buffered"
        if _i(ev.get("pu")) != self.last_update_id:
            return "gap"
        self._apply_event(ev)
        return "applied"

    def seed(self, last_update_id: int, bids, asks) -> bool:
        """Load a REST snapshot and replay buffered diffs until synced.
        Returns False when no buffered event bridges the snapshot (caller
        should discard and fetch a fresh snapshot)."""
        self.bids = {p: q for p, q in _parse_levels(bids) if q > 0}
        self.asks = {p: q for p, q in _parse_levels(asks) if q > 0}
        self.last_update_id = last_update_id
        events = sorted(self._buffer, key=lambda e: _i(e.get("u")) or 0)
        self._buffer = []
        bridge, rest = None, []
        for ev in events:
            if (_i(ev.get("u")) or 0) <= last_update_id:
                continue
            if bridge is None:
                bridge = ev
            else:
                rest.append(ev)
        if bridge is None or not ((_i(bridge.get("U")) or 0) <= last_update_id + 1 <= (_i(bridge.get("u")) or 0)):
            self.synced = False
            return False
        self._apply_event(bridge)
        for ev in rest:
            if _i(ev.get("pu")) != self.last_update_id:
                self.synced = False
                return False
            self._apply_event(ev)
        self.synced = True
        return True

    def book(self, limit: int = SNAPSHOT_LIMIT, timestamp: int | None = None) -> dict:
        bids = sorted(self.bids.items(), reverse=True)[:limit]
        asks = sorted(self.asks.items())[:limit]
        out = _norm_order_book(
            {"bids": [[p, q] for p, q in bids], "asks": [[p, q] for p, q in asks],
             "timestamp": timestamp or int(time.time() * 1000), "nonce": self.last_update_id},
            self.symbol, "binanceusdm")
        return out


def _fetch_depth_rest(symbol: str, limit: int = SNAPSHOT_LIMIT) -> dict:
    """Blocking REST depth snapshot (run via asyncio.to_thread)."""
    url = f"{DEPTH_REST}?symbol={symbol}&limit={limit}"
    req = urllib.request.Request(url, headers={"User-Agent": "trader-tracker/1.0"})
    with urllib.request.urlopen(req, timeout=15) as resp:  # noqa: S310 - fixed Binance host
        return json.loads(resp.read().decode())


def _fetch_agg_trades_rest(symbol: str, limit: int = 50) -> list:
    """Blocking recent aggTrades (tape supplement; same field shape as the
    WS aggTrade events, so norm_agg_trade handles both)."""
    url = f"https://fapi.binance.com/fapi/v1/aggTrades?symbol={symbol}&limit={limit}"
    req = urllib.request.Request(url, headers={"User-Agent": "trader-tracker/1.0"})
    with urllib.request.urlopen(req, timeout=10) as resp:  # noqa: S310 - fixed Binance host
        return json.loads(resp.read().decode())


class _Feed:
    def __init__(self, symbol: str):
        self.symbol = symbol
        self.applier = BookApplier(symbol)
        self.subscribers: set[asyncio.Queue] = set()
        self.task: asyncio.Task | None = None
        self._tape: deque[dict] = deque(maxlen=2000)


class BookFeedManager:
    """One upstream Binance WS per symbol, refcounted by subscribers."""

    def __init__(self):
        self._feeds: dict[str, _Feed] = {}

    async def subscribe(self, symbol: str, queue: asyncio.Queue) -> _Feed:
        feed = self._feeds.get(symbol)
        if feed is None:
            feed = self._feeds[symbol] = _Feed(symbol)
        feed.subscribers.add(queue)
        if feed.task is None or feed.task.done():
            feed.task = asyncio.create_task(self._run(feed))
        elif feed.applier.synced:
            self._offer(queue, {"type": "book", "book": feed.applier.book()})
        return feed

    async def unsubscribe(self, symbol: str, queue: asyncio.Queue) -> None:
        feed = self._feeds.get(symbol)
        if feed is None:
            return
        feed.subscribers.discard(queue)
        if not feed.subscribers:
            # Pop FIRST (no await before this point): a concurrent subscribe
            # must create a fresh feed, never join this dying one. The old
            # code awaited task cancellation before popping, so a reload-time
            # subscribe could join the cancelled feed, get orphaned when it
            # was popped, and never receive data again (socket stays open).
            if self._feeds.get(symbol) is feed:
                del self._feeds[symbol]
            if feed.task is not None and not feed.task.done():
                feed.task.cancel()  # not awaited: cancellation lands next loop tick

    @staticmethod
    def _offer(queue: asyncio.Queue, msg: dict) -> None:
        try:
            queue.put_nowait(msg)
        except asyncio.QueueFull:
            try:
                queue.get_nowait()  # drop oldest; a fresher book is coming
                queue.put_nowait(msg)
            except (asyncio.QueueEmpty, asyncio.QueueFull):
                pass

    def _broadcast(self, feed: _Feed, msg: dict) -> None:
        for q in list(feed.subscribers):
            self._offer(q, msg)

    async def _run(self, feed: _Feed) -> None:
        symbol = feed.symbol
        lower = symbol.lower()
        url = f"{FSTREAM_WS}?streams={lower}@depth@100ms/{lower}@aggTrade"
        backoff = 0
        last_agg_id: int | None = None   # shared WS+REST tape dedupe baseline
        last_tape_poll = 0.0
        while feed.subscribers:
            try:
                async with websockets.connect(url, ping_interval=20, ping_timeout=20) as ws:
                    backoff = 0
                    feed.applier.reset()
                    snapshot_task = asyncio.create_task(
                        asyncio.to_thread(_fetch_depth_rest, symbol))
                    last_broadcast = 0.0
                    dirty = False
                    self._broadcast(feed, {"type": "status", "state": "syncing"})
                    while feed.subscribers:
                        if snapshot_task is not None and snapshot_task.done():
                            snap = snapshot_task.result()
                            snapshot_task = None
                            ok = feed.applier.seed(
                                _i(snap.get("lastUpdateId")) or 0,
                                snap.get("bids"), snap.get("asks"))
                            if ok:
                                dirty = True
                                self._broadcast(feed, {"type": "status", "state": "live"})
                                log.info("book synced %s at %s", symbol, feed.applier.last_update_id)
                            else:
                                snapshot_task = asyncio.create_task(
                                    asyncio.to_thread(_fetch_depth_rest, symbol))
                        try:
                            raw = await asyncio.wait_for(ws.recv(), timeout=BROADCAST_INTERVAL_S)
                        except asyncio.TimeoutError:
                            raw = None
                        if raw is not None:
                            try:
                                payload = json.loads(raw)
                            except (ValueError, TypeError):
                                payload = None
                            ev = (payload or {}).get("data") or payload or {}
                            etype = ev.get("e")
                            if etype == "depthUpdate":
                                status = feed.applier.feed_event(ev)
                                if status == "gap":
                                    log.warning("book seq gap %s — resyncing", symbol)
                                    self._broadcast(feed, {"type": "status", "state": "resync"})
                                    feed.applier.reset()
                                    if snapshot_task is not None:
                                        snapshot_task.cancel()
                                    snapshot_task = asyncio.create_task(
                                        asyncio.to_thread(_fetch_depth_rest, symbol))
                                elif status == "applied":
                                    dirty = True
                            elif etype == "aggTrade":
                                trade = norm_agg_trade(ev)
                                if trade is not None and (last_agg_id is None or (trade["id"] or 0) > last_agg_id):
                                    feed._tape.append(trade)
                                    last_agg_id = max(last_agg_id or 0, trade["id"] or 0)
                        now = asyncio.get_running_loop().time()
                        if now - last_tape_poll >= TAPE_POLL_INTERVAL_S:
                            last_tape_poll = now
                            try:
                                rows = await asyncio.to_thread(_fetch_agg_trades_rest, symbol)
                                for ev in sorted(rows or [], key=lambda r: _i(r.get("a")) or 0):
                                    trade = norm_agg_trade(ev)
                                    if trade is not None and (last_agg_id is None or (trade["id"] or 0) > last_agg_id):
                                        feed._tape.append(trade)
                                        last_agg_id = max(last_agg_id or 0, trade["id"] or 0)
                            except Exception as e:  # noqa: BLE001 - WS aggTrade may still be flowing
                                log.debug("tape REST poll %s failed: %s", symbol, e)
                            now = asyncio.get_running_loop().time()
                        if now - last_broadcast >= BROADCAST_INTERVAL_S:
                            if feed._tape:
                                self._broadcast(feed, {"type": "trades", "trades": list(feed._tape)})
                                feed._tape.clear()
                            if dirty and feed.applier.synced:
                                self._broadcast(feed, {"type": "book", "book": feed.applier.book()})
                                dirty = False
                            last_broadcast = now
                    if snapshot_task is not None:
                        snapshot_task.cancel()
            except asyncio.CancelledError:
                raise
            except Exception as e:  # noqa: BLE001 - upstream drop/geo/timeout: back off + retry
                log.warning("book feed %s upstream error: %s", symbol, e)
                feed.applier.reset()
                self._broadcast(feed, {"type": "status", "state": "reconnecting"})
                await asyncio.sleep(RECONNECT_BACKOFF_S[min(backoff, len(RECONNECT_BACKOFF_S) - 1)])
                backoff += 1


BOOK_FEEDS = BookFeedManager()
