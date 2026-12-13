"""Config loading (stdlib tomllib, sensible defaults if file/keys missing)."""
from __future__ import annotations

import tomllib
from dataclasses import dataclass, field
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_CONFIG = ROOT / "config.toml"


@dataclass
class Thresholds:
    retail_extreme_long: float = 1.8
    retail_extreme_short: float = 0.56
    funding_extreme: float = 0.0005
    oi_flush_pct_4h: float = 15.0
    sweep_lookback_candles: int = 20
    sweep_min_penetration_pct: float = 0.05


@dataclass
class Config:
    symbols: list[str] = field(default_factory=lambda: ["BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT", "DOGEUSDT", "BNBUSDT", "ADAUSDT", "LINKUSDT", "AVAXUSDT", "NEARUSDT"])
    poll_seconds: int = 60
    snapshot_period: str = "5m"
    kline_interval: str = "15m"
    backfill_days: int = 7
    large_trade_usd: float = 250_000.0
    thresholds: Thresholds = field(default_factory=Thresholds)
    watch_addresses: list[str] = field(default_factory=list)
    db_path: Path = field(default_factory=lambda: ROOT / "data" / "tracker.db")

    @classmethod
    def load(cls, path: Path | None = None) -> "Config":
        path = path or DEFAULT_CONFIG
        raw: dict = {}
        if path.exists():
            with open(path, "rb") as f:
                raw = tomllib.load(f)
        c = raw.get("collector", {})
        t = raw.get("thresholds", {})
        hl = raw.get("hyperliquid", {})
        st = raw.get("storage", {})
        db_path = Path(st.get("db_path", "data/tracker.db"))
        if not db_path.is_absolute():
            db_path = ROOT / db_path
        return cls(
            symbols=c.get("symbols", ["BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT", "DOGEUSDT", "BNBUSDT", "ADAUSDT", "LINKUSDT", "AVAXUSDT", "NEARUSDT"]),
            poll_seconds=int(c.get("poll_seconds", 60)),
            snapshot_period=c.get("snapshot_period", "5m"),
            kline_interval=c.get("kline_interval", "15m"),
            backfill_days=int(c.get("backfill_days", 7)),
            large_trade_usd=float(c.get("large_trade_usd", 250_000.0)),
            thresholds=Thresholds(
                retail_extreme_long=float(t.get("retail_extreme_long", 1.8)),
                retail_extreme_short=float(t.get("retail_extreme_short", 0.56)),
                funding_extreme=float(t.get("funding_extreme", 0.0005)),
                oi_flush_pct_4h=float(t.get("oi_flush_pct_4h", 15.0)),
                sweep_lookback_candles=int(t.get("sweep_lookback_candles", 20)),
                sweep_min_penetration_pct=float(t.get("sweep_min_penetration_pct", 0.05)),
            ),
            watch_addresses=list(hl.get("watch_addresses", [])),
            db_path=db_path,
        )

    def hl_coin(self, symbol: str) -> str:
        return symbol[:-4] if symbol.endswith("USDT") else symbol
