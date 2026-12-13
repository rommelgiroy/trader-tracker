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
    # Optimized defaults (see backtest.py): a fade only fires when a
    # same-direction liquidity sweep closed within this window before it
    # (0 disables the confirmation gate). Blind fades lost money gross+net
    # over stored history; sweep-confirmed fades were the only fade subset
    # with positive gross expectancy.
    fade_confirm_sweep_hours: float = 2.0
    # Planner stop-distance floor as % of entry. Below ~0.6% the 0.12%
    # round-trip cost alone eats >0.2R and 1xATR stops whipsaw out.
    min_risk_pct: float = 1.0
    # High-winrate exit profile (chosen 2026-12-13): stop widened stop_mult x
    # after the floor, exits 80% @ +0.4R / 20% @ +1.2R. In-sample ~75% winrate,
    # PF ~1.11, both halves positive. Set high_winrate_mode=false (and
    # stop_mult=1.0) to restore the staged pool-target profile.
    stop_mult: float = 2.0
    high_winrate_mode: bool = True
    # --- Strategy-improvement experiment (defaults preserve live behavior) ---
    # Fade components that must ALL be present (score > 0) for a fade to fire.
    # Empty = legacy behavior (any combination totalling >= 40 fires).
    # Valid names: "crowd", "funding", "divergence", "taker".
    fade_required_components: tuple[str, ...] = ()
    # Sweep-v2 gates; 0 disables each gate independently.
    # penetration is measured against ATR(14) of the candle window;
    # rejection_strength is 0..1 in the trade direction (1 = close at the
    # favourable extreme of the sweep candle).
    sweep_v2_min_penetration_atr: float = 0.0
    sweep_v2_min_rejection_strength: float = 0.0
    # Minimum number of prior candles (within the sweep lookback) that touched
    # the swept level within 0.15% (equal highs/lows = a real liquidity pool).
    # 0 disables. The swept level itself always counts as 1 touch.
    sweep_min_level_touches: int = 0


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
                fade_confirm_sweep_hours=float(t.get("fade_confirm_sweep_hours", 2.0)),
                min_risk_pct=float(t.get("min_risk_pct", 1.0)),
                stop_mult=float(t.get("stop_mult", 2.0)),
                high_winrate_mode=bool(t.get("high_winrate_mode", True)),
                fade_required_components=tuple(
                    str(x).strip().lower() for x in t.get("fade_required_components", [])
                ),
                sweep_v2_min_penetration_atr=float(t.get("sweep_v2_min_penetration_atr", 0.0)),
                sweep_v2_min_rejection_strength=float(t.get("sweep_v2_min_rejection_strength", 0.0)),
                sweep_min_level_touches=int(t.get("sweep_min_level_touches", 0)),
            ),
            watch_addresses=list(hl.get("watch_addresses", [])),
            db_path=db_path,
        )

    def hl_coin(self, symbol: str) -> str:
        return symbol[:-4] if symbol.endswith("USDT") else symbol
