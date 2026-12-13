"""SQLite storage. Core store is Binance-aligned 5m snapshots merged from the
futures/data endpoints; other venues land in venue_snapshots."""
from __future__ import annotations

import json
import sqlite3
import threading
import time
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS snapshots (
    symbol TEXT NOT NULL,
    ts_ms INTEGER NOT NULL,
    mark_price REAL,
    funding_rate REAL,
    open_interest REAL,
    oi_value_usd REAL,
    retail_long_short REAL,
    retail_long_pct REAL,
    top_account_ls REAL,
    top_position_ls REAL,
    taker_buy_vol REAL,
    taker_sell_vol REAL,
    taker_ratio REAL,
    PRIMARY KEY (symbol, ts_ms)
);
CREATE TABLE IF NOT EXISTS klines (
    symbol TEXT NOT NULL,
    interval TEXT NOT NULL,
    ts_ms INTEGER NOT NULL,
    open REAL, high REAL, low REAL, close REAL, volume REAL,
    PRIMARY KEY (symbol, interval, ts_ms)
);
CREATE TABLE IF NOT EXISTS venue_snapshots (
    symbol TEXT NOT NULL,
    venue TEXT NOT NULL,
    ts_ms INTEGER NOT NULL,
    mark_price REAL,
    funding_rate REAL,
    open_interest REAL,
    oi_value_usd REAL,
    PRIMARY KEY (venue, symbol, ts_ms)
);
CREATE TABLE IF NOT EXISTS large_trades (
    symbol TEXT NOT NULL,
    ts_ms INTEGER NOT NULL,
    price REAL,
    qty REAL,
    notional_usd REAL,
    is_buyer_maker INTEGER,
    agg_trade_id INTEGER,
    PRIMARY KEY (symbol, agg_trade_id)
);
CREATE TABLE IF NOT EXISTS liquidations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    symbol TEXT NOT NULL,
    ts_ms INTEGER NOT NULL,
    side TEXT,            -- side of the liquidation order: SELL = long liquidated, BUY = short liquidated
    price REAL,
    qty REAL,
    notional_usd REAL
);
CREATE TABLE IF NOT EXISTS hl_positions (
    address TEXT NOT NULL,
    coin TEXT NOT NULL,
    ts_ms INTEGER NOT NULL,
    szi REAL,
    leverage REAL,
    entry_px REAL,
    liquidation_px REAL,
    margin_used REAL,
    unrealized_pnl REAL,
    PRIMARY KEY (address, coin, ts_ms)
);
CREATE TABLE IF NOT EXISTS signals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts_ms INTEGER NOT NULL,
    symbol TEXT NOT NULL,
    kind TEXT NOT NULL,       -- fade_retail_long, fade_retail_short, liquidity_sweep_high/low, oi_flush
    direction TEXT NOT NULL,  -- short/long suggestion implied by fade (fade long crowd => short)
    score REAL NOT NULL,
    reasons_json TEXT NOT NULL,
    price_at_signal REAL,
    dedupe_key TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS trade_plans (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts_ms INTEGER NOT NULL,
    symbol TEXT NOT NULL,
    direction TEXT NOT NULL,
    source TEXT,
    signal_kind TEXT,
    score REAL,
    entry_price REAL,
    stop_loss REAL,
    tp1 REAL, tp2 REAL, tp3 REAL,
    risk_distance REAL,
    account_size REAL,
    risk_pct REAL,
    risk_amount REAL,
    qty REAL,
    notional_usd REAL,
    reasons_json TEXT
);
CREATE TABLE IF NOT EXISTS alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts_ms INTEGER NOT NULL,
    plan_id INTEGER,           -- trade_plans.id this alert belongs to (nullable for future kinds)
    symbol TEXT NOT NULL,
    kind TEXT NOT NULL,        -- entry_hit (price returned to a saved plan's entry zone)
    direction TEXT,
    level_price REAL,          -- the level that was hit (plan entry)
    trigger_price REAL,        -- price observed when it fired
    message TEXT,
    dedupe_key TEXT NOT NULL UNIQUE,
    read_at_ms INTEGER         -- NULL = unread
);
CREATE TABLE IF NOT EXISTS alert_state (
    key TEXT PRIMARY KEY,      -- e.g. "plan:123:entry"
    alerted INTEGER NOT NULL DEFAULT 0,
    updated_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS collector_health (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts_ms INTEGER NOT NULL,
    source TEXT NOT NULL,
    ok INTEGER NOT NULL,
    detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_snapshots_symbol_ts ON snapshots(symbol, ts_ms);
CREATE INDEX IF NOT EXISTS idx_klines_symbol_ts ON klines(symbol, interval, ts_ms);
CREATE INDEX IF NOT EXISTS idx_signals_symbol_ts ON signals(symbol, ts_ms);
CREATE INDEX IF NOT EXISTS idx_alerts_ts ON alerts(ts_ms);
"""

SNAPSHOT_COLS = ["mark_price", "funding_rate", "open_interest", "oi_value_usd",
                 "retail_long_short", "retail_long_pct", "top_account_ls",
                 "top_position_ls", "taker_buy_vol", "taker_sell_vol", "taker_ratio"]


class Store:
    def __init__(self, db_path: str | Path):
        self.path = Path(db_path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self.conn = sqlite3.connect(self.path, check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript(SCHEMA)
        self.conn.commit()

    def close(self):
        self.conn.close()

    # -- writes -------------------------------------------------------------
    def upsert_snapshots(self, symbol: str, rows: list[dict]) -> int:
        """rows: dicts with ts_ms + any SNAPSHOT_COLS. COALESCE-merges so partial
        endpoint data never clobbers known values."""
        if not rows:
            return 0
        cols = SNAPSHOT_COLS
        updates = ",".join(f"{c}=COALESCE(excluded.{c}, snapshots.{c})" for c in cols)
        sql = (f"INSERT INTO snapshots(symbol, ts_ms, {','.join(cols)}) VALUES (?, ?, {','.join('?'*len(cols))}) "
               f"ON CONFLICT(symbol, ts_ms) DO UPDATE SET {updates}")
        data = [(symbol, r["ts_ms"], *[r.get(c) for c in cols]) for r in rows]
        with self._lock:
            self.conn.executemany(sql, data)
            self.conn.commit()
        return len(data)

    def upsert_klines(self, symbol: str, interval: str, rows: list[dict]) -> int:
        if not rows:
            return 0
        sql = ("INSERT OR REPLACE INTO klines(symbol, interval, ts_ms, open, high, low, close, volume) "
               "VALUES (?,?,?,?,?,?,?,?)")
        data = [(symbol, interval, r["ts_ms"], r["open"], r["high"], r["low"], r["close"], r["volume"]) for r in rows]
        with self._lock:
            self.conn.executemany(sql, data)
            self.conn.commit()
        return len(data)

    def upsert_venue_snapshots(self, rows: list[dict]) -> int:
        if not rows:
            return 0
        sql = ("INSERT OR REPLACE INTO venue_snapshots(symbol, venue, ts_ms, mark_price, funding_rate, open_interest, oi_value_usd) "
               "VALUES (?,?,?,?,?,?,?)")
        data = [(r["symbol"], r["venue"], r["ts_ms"], r.get("mark_price"), r.get("funding_rate"),
                 r.get("open_interest"), r.get("oi_value_usd")) for r in rows]
        with self._lock:
            self.conn.executemany(sql, data)
            self.conn.commit()
        return len(data)

    def insert_large_trades(self, rows: list[dict]) -> int:
        if not rows:
            return 0
        sql = ("INSERT OR IGNORE INTO large_trades(symbol, ts_ms, price, qty, notional_usd, is_buyer_maker, agg_trade_id) "
               "VALUES (?,?,?,?,?,?,?)")
        data = [(r["symbol"], r["ts_ms"], r["price"], r["qty"], r["notional_usd"],
                 int(bool(r["is_buyer_maker"])), r["agg_trade_id"]) for r in rows]
        with self._lock:
            self.conn.executemany(sql, data)
            self.conn.commit()
        return len(data)

    def insert_liquidations(self, rows: list[dict]) -> int:
        if not rows:
            return 0
        sql = "INSERT INTO liquidations(symbol, ts_ms, side, price, qty, notional_usd) VALUES (?,?,?,?,?,?)"
        data = [(r["symbol"], r["ts_ms"], r.get("side"), r.get("price"), r.get("qty"), r.get("notional_usd")) for r in rows]
        with self._lock:
            self.conn.executemany(sql, data)
            self.conn.commit()
        return len(data)

    def upsert_hl_positions(self, rows: list[dict], ts_ms: int | None = None) -> int:
        if not rows:
            return 0
        ts_ms = ts_ms or int(time.time() * 1000)
        sql = ("INSERT OR REPLACE INTO hl_positions(address, coin, ts_ms, szi, leverage, entry_px, "
               "liquidation_px, margin_used, unrealized_pnl) VALUES (?,?,?,?,?,?,?,?,?)")
        data = [(r["address"], r["coin"], ts_ms, r.get("szi"), r.get("leverage"), r.get("entry_px"),
                 r.get("liquidation_px"), r.get("margin_used"), r.get("unrealized_pnl")) for r in rows]
        with self._lock:
            self.conn.executemany(sql, data)
            self.conn.commit()
        return len(data)

    def insert_signal(self, sig: dict, cooldown_ms: int = 15 * 60 * 1000) -> bool:
        """Insert unless same kind+symbol+direction fired within cooldown.
        Returns True if inserted."""
        dedupe_key = f"{sig['symbol']}:{sig['kind']}:{sig['direction']}:{sig['ts_ms'] // cooldown_ms}"
        with self._lock:
            cur = self.conn.execute(
                "INSERT OR IGNORE INTO signals(ts_ms, symbol, kind, direction, score, reasons_json, price_at_signal, dedupe_key) "
                "VALUES (?,?,?,?,?,?,?,?)",
                (sig["ts_ms"], sig["symbol"], sig["kind"], sig["direction"], float(sig["score"]),
                 json.dumps(sig["reasons"]), sig.get("price_at_signal"), dedupe_key))
            self.conn.commit()
        return cur.rowcount > 0

    def save_trade_plan(self, plan: dict) -> int:
        tps = plan.get("take_profits") or []
        def tp(i):
            return tps[i]["price"] if len(tps) > i else None
        with self._lock:
            cur = self.conn.execute(
                "INSERT INTO trade_plans(ts_ms, symbol, direction, source, signal_kind, score, entry_price, "
                "stop_loss, tp1, tp2, tp3, risk_distance, account_size, risk_pct, risk_amount, qty, notional_usd, reasons_json) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (int(time.time() * 1000), plan["symbol"], plan["direction"], plan.get("source"),
                 plan.get("signal_kind"), plan.get("score"), plan.get("entry_price"), plan.get("stop_loss"),
                 tp(0), tp(1), tp(2), plan.get("risk_distance"), plan.get("account_size"), plan.get("risk_pct"),
                 plan.get("risk_amount"), plan.get("qty"), plan.get("notional_usd"),
                 json.dumps(plan.get("reasons", []))))
            self.conn.commit()
        return cur.lastrowid

    def recent_trade_plans(self, limit: int = 20) -> list[dict]:
        return self.query("SELECT * FROM trade_plans ORDER BY ts_ms DESC LIMIT ?", (limit,))

    def delete_trade_plan(self, plan_id: int) -> bool:
        """Delete a saved plan and its alert watch-state. Fired alerts are kept
        as history (their message carries the details). Returns True if a plan
        row was deleted."""
        with self._lock:
            cur = self.conn.execute("DELETE FROM trade_plans WHERE id=?", (plan_id,))
            if cur.rowcount > 0:
                self.conn.execute("DELETE FROM alert_state WHERE key=?", (f"plan:{plan_id}:entry",))
            self.conn.commit()
        return cur.rowcount > 0

    def plans_for_watch(self, limit: int = 200) -> list[dict]:
        """Saved plans the alert engine watches for entry hits (most recent first)."""
        return self.query("SELECT * FROM trade_plans ORDER BY ts_ms DESC LIMIT ?", (limit,))

    # -- alerts ---------------------------------------------------------------
    def insert_alert(self, alert: dict) -> bool:
        """Insert an alert unless its dedupe_key already exists. Returns True if inserted."""
        dedupe_key = alert.get("dedupe_key") or (
            f"plan:{alert.get('plan_id')}:{alert['kind']}:{int(alert['ts_ms']) // 60_000}")
        with self._lock:
            cur = self.conn.execute(
                "INSERT OR IGNORE INTO alerts(ts_ms, plan_id, symbol, kind, direction, "
                "level_price, trigger_price, message, dedupe_key) VALUES (?,?,?,?,?,?,?,?,?)",
                (int(alert["ts_ms"]), alert.get("plan_id"), alert["symbol"], alert["kind"],
                 alert.get("direction"), alert.get("level_price"), alert.get("trigger_price"),
                 alert.get("message"), dedupe_key))
            self.conn.commit()
        return cur.rowcount > 0

    def recent_alerts(self, limit: int = 50) -> list[dict]:
        return self.query("SELECT * FROM alerts ORDER BY ts_ms DESC LIMIT ?", (limit,))

    def unread_alert_count(self) -> int:
        return self.query("SELECT COUNT(*) AS n FROM alerts WHERE read_at_ms IS NULL")[0]["n"]

    def mark_alerts_read(self, ids: list[int] | None = None) -> int:
        """Mark alerts read (all unread, or only the given ids). Returns rows updated."""
        now = int(time.time() * 1000)
        with self._lock:
            if ids:
                ph = ",".join("?" * len(ids))
                cur = self.conn.execute(
                    f"UPDATE alerts SET read_at_ms=? WHERE read_at_ms IS NULL AND id IN ({ph})",
                    (now, *ids))
            else:
                cur = self.conn.execute(
                    "UPDATE alerts SET read_at_ms=? WHERE read_at_ms IS NULL", (now,))
            self.conn.commit()
        return cur.rowcount

    def get_alert_state(self, key: str) -> dict | None:
        rows = self.query("SELECT * FROM alert_state WHERE key=?", (key,))
        return rows[0] if rows else None

    def set_alert_state(self, key: str, alerted: bool, now_ms: int):
        with self._lock:
            self.conn.execute(
                "INSERT INTO alert_state(key, alerted, updated_ms) VALUES (?,?,?) "
                "ON CONFLICT(key) DO UPDATE SET alerted=excluded.alerted, updated_ms=excluded.updated_ms",
                (key, int(bool(alerted)), int(now_ms)))
            self.conn.commit()

    def record_health(self, source: str, ok: bool, detail: str = ""):
        with self._lock:
            self.conn.execute("INSERT INTO collector_health(ts_ms, source, ok, detail) VALUES (?,?,?,?)",
                              (int(time.time() * 1000), source, int(ok), detail[:500]))
            self.conn.commit()

    # -- reads --------------------------------------------------------------
    def query(self, sql: str, params: tuple = ()) -> list[dict]:
        with self._lock:
            return [dict(r) for r in self.conn.execute(sql, params).fetchall()]

    def snapshots(self, symbol: str, limit: int = 500) -> list[dict]:
        return self.query(
            "SELECT * FROM snapshots WHERE symbol=? ORDER BY ts_ms DESC LIMIT ?", (symbol, limit))[::-1]

    def klines(self, symbol: str, interval: str, limit: int = 500) -> list[dict]:
        return self.query(
            "SELECT * FROM klines WHERE symbol=? AND interval=? ORDER BY ts_ms DESC LIMIT ?",
            (symbol, interval, limit))[::-1]

    def latest_snapshot(self, symbol: str) -> dict | None:
        rows = self.query("SELECT * FROM snapshots WHERE symbol=? ORDER BY ts_ms DESC LIMIT 1", (symbol,))
        return rows[0] if rows else None

    def counts(self) -> dict[str, int]:
        out = {}
        for t in ("snapshots", "klines", "venue_snapshots", "large_trades", "liquidations", "hl_positions", "signals", "trade_plans"):
            out[t] = self.query(f"SELECT COUNT(*) AS n FROM {t}")[0]["n"]
        return out
