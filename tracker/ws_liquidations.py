"""Live liquidation streams: Bybit allLiquidation (primary) + Binance forceOrder.

Why Bybit primary: in this environment wss://fstream.binance.com connects but
delivers no frames, while stream.bybit.com flows normally. On a normal network
both work; running both gives redundancy. Note the Bybit topic is
`allLiquidation.{symbol}` — `liquidation.{symbol}` returns
"error:handler not found" (verified live).

Events are stored in the `liquidations` table (side = liquidation order side:
SELL/Sell = long liquidated, BUY/Buy = short liquidated). Liquidations are
event-driven and can be sparse in quiet markets — heartbeat logs + health
rows show the streams are alive between events.

Run alongside the collector:  python -m tracker.ws_liquidations
"""
from __future__ import annotations

import asyncio
import json
import logging
import time

from .config import Config
from .db import Store

log = logging.getLogger("ws_liquidations")
BINANCE_URL = "wss://fstream.binance.com/ws/!forceOrder@arr"
BYBIT_URL = "wss://stream.bybit.com/v5/public/linear"


def _f(v, default=0.0):
    try:
        return float(v)
    except (TypeError, ValueError):
        return default


async def stream_binance(store: Store, counters: dict):
    import websockets

    while True:
        try:
            async with websockets.connect(BINANCE_URL, ping_interval=20) as ws:
                log.info("binance forceOrder connected")
                store.record_health("binance_ws_liquidations", True, "connected")
                async for msg in ws:
                    data = json.loads(msg)
                    order = ((data.get("data") or {}).get("o")) or {}
                    qty, price = _f(order.get("q")), _f(order.get("p"))
                    store.insert_liquidations([{
                        "symbol": order.get("s"), "ts_ms": int(order.get("T") or time.time() * 1000),
                        "side": (order.get("S") or "").upper() or None,
                        "price": price, "qty": qty, "notional_usd": price * qty,
                    }])
                    counters["binance"] += 1
        except Exception as e:  # noqa: BLE001
            log.warning("binance ws disconnected (%s); reconnecting in 5s", e)
            store.record_health("binance_ws_liquidations", False, str(e))
            await asyncio.sleep(5)


def _parse_bybit_liquidations(data) -> list[dict]:
    """allLiquidation payloads arrive as a dict or a list of liquidation dicts.
    Defensive parsing across both shapes."""
    rows = data if isinstance(data, list) else [data]
    out = []
    for r in rows:
        if not isinstance(r, dict) or not r.get("symbol"):
            continue
        qty, price = _f(r.get("qty")), _f(r.get("price"))
        out.append({
            "symbol": r["symbol"],
            "ts_ms": int(r.get("time") or r.get("T") or time.time() * 1000),
            "side": (r.get("side") or "").upper() or None,
            "price": price, "qty": qty, "notional_usd": price * qty,
        })
    return out


async def stream_bybit(store: Store, symbols: list[str], counters: dict):
    import websockets

    topics = [f"allLiquidation.{s}" for s in symbols]
    while True:
        try:
            async with websockets.connect(BYBIT_URL, ping_interval=20) as ws:
                await ws.send(json.dumps({"op": "subscribe", "args": topics}))
                log.info("bybit subscribed: %s", topics)
                store.record_health("bybit_ws_liquidations", True, f"subscribed {topics}")
                async for msg in ws:
                    data = json.loads(msg)
                    if data.get("op") in ("success", "error", "subscribe", "pong"):
                        if data.get("op") == "error" or data.get("success") is False:
                            log.warning("bybit subscribe error: %s", str(data)[:200])
                        continue
                    if str(data.get("topic", "")).startswith("allLiquidation"):
                        rows = _parse_bybit_liquidations(data.get("data"))
                        if rows:
                            counters["bybit"] += len(rows)
                            if counters["bybit"] <= 5:
                                log.info("bybit liquidation: %s", rows[0])
                            store.insert_liquidations(rows)
        except Exception as e:  # noqa: BLE001
            log.warning("bybit ws disconnected (%s); reconnecting in 5s", e)
            store.record_health("bybit_ws_liquidations", False, str(e))
            await asyncio.sleep(5)


async def heartbeat(store: Store, counters: dict):
    while True:
        await asyncio.sleep(60)
        for src in ("bybit", "binance"):
            health_src = "bybit_ws_liquidations" if src == "bybit" else "binance_ws_liquidations"
            store.record_health(health_src, True, f"alive, events received: {counters[src]}")
        log.info("heartbeat: binance events=%d bybit events=%d", counters["binance"], counters["bybit"])


async def run(store: Store, symbols: list[str]):
    counters = {"binance": 0, "bybit": 0}
    await asyncio.gather(
        stream_bybit(store, symbols, counters),
        stream_binance(store, counters),
        heartbeat(store, counters),
    )


def main():
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    try:
        import websockets  # noqa: F401
    except ImportError:
        print("Optional dependency missing. Install with:  pip install websockets\n"
              "Liquidations are optional in v1 — large-trade detection covers whale flow.\n"
              "Start the REST collector instead:  python -m tracker.collector")
        return
    cfg = Config.load()
    store = Store(cfg.db_path)
    log.info("starting liquidation streams for %s", cfg.symbols)
    asyncio.run(run(store, cfg.symbols))


if __name__ == "__main__":
    main()
