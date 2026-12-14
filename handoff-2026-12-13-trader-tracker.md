# Handoff — Trader Tracker (crypto perp positioning dashboard + backtester)

Written: 2026-12-13 ~21:30 PST (2026-12-13 ~13:30 UTC), by the OpenCode agent that built everything below.

> **Staleness warning:** every claim here was true at writing time but state moves fast — processes die, the user tracks/untracks symbols in the UI, data accumulates. Check before acting: `pgrep -af "tracker|uvicorn|streamlit"`, `curl localhost:8000/api/health`, `git -C /home/pogi/Projects/trader-tracker status`, and the Collector Health view.

## What this is

A trader tracker for crypto perpetuals at `/home/pogi/Projects/trader-tracker/`: tracks whales / smart-money-proxy / market-maker / retail positioning from free public APIs and turns it into fade-retail & liquidity-hunt signals plus trade plans (entry/SL/TPs/size). Solo desktop trader, hourly checks. No API keys anywhere — all data sources are public endpoints.

Full user docs: `README.md` (run instructions, labeling caveats). Design system: `frontend/DESIGN.md` + `frontend/src/styles/tokens.css`. Backtest raw results: `backtest_results/summary.json` and `trades.csv` (regenerate with `python -m tracker.backtest`). Do not duplicate those documents — read them.

## Verified state at handoff time

Processes (all detached via `nohup`, logs in `/tmp/opencode/{collector,ws_liquidations,api,streamlit}.log`):

| Process | Port | Notes |
|---|---|---|
| `tracker.collector` (PID 28531) | — | 60s poll loop; hot-reloads `config.toml` symbols each cycle |
| `tracker.ws_liquidations` (PID 23255) | — | Dual stream: Bybit `allLiquidation.*` + Binance `forceOrder`; subscribed at startup to symbols in config at that time |
| `uvicorn api.main:app` (PID 73991) | 8000 | FastAPI backend + serves `frontend/dist` |
| Streamlit `app.py` (PID 21699) | 8501 | Legacy fallback UI, older code in memory; harmless |

- Tracked symbols (from `config.toml`, user-editable via UI): BTC, ETH, SOL, XRP, DOGE, BNB, ADA, LINK, AVAX, NEAR (core 10) + HYPEUSDT, ICNTUSDT.
- DB (`data/tracker.db`, SQLite): ~21k snapshots, ~7.4k klines, ~2.4k large trades, 102 signals, 0 liquidations (see limitations).
- Git: repo exists (commits present); working tree had uncommitted modifications at handoff (recent session edits). Check `git status` before assuming clean.
- Incident resolved just before writing: two collector processes were running simultaneously (a restart missed one) double-writing the DB; older PID killed, single collector verified.

## Architecture map (paths only)

- Ingest: `tracker/collector.py` (+ `--backfill`, `--once`), `tracker/clients.py` (Binance/Bybit/Hyperliquid REST, stdlib urllib), `tracker/ws_liquidations.py`
- Engine: `tracker/db.py`, `tracker/signals.py` (fade/sweep/OI-flush, pure), `tracker/liquidity.py`, `tracker/tradeplan.py` (entry/SL/TP/size)
- Backtest: `tracker/backtest.py` (causal; CLI + shared by API)
- API: `api/main.py` (FastAPI; overview, deepdive incl. live-fetch fallback for untracked symbols, whales, movers, signals, liquidity, trade-plan(s), backtest cached 10 min, collector-health, track/untrack)
- Frontend: `frontend/src/` React+TS+Vite — views: Overview, Top10 (+ market movers), Symbol, Trade Planner, Whales, Liquidity Map, Backtest, Signal Log. Charts: lightweight-charts (candles) + hand-rolled SVG line charts.
- Legacy UI: `app.py` (Streamlit, still runnable)
- Tests: `tests/test_tracker.py` (stdlib unittest, 23 tests incl. backtest mechanics)

## Key decisions & limitations (read before extending)

- **Labeling is behavioral, not identity.** Binance/Bybit accounts are anonymous; “smart money” = top-trader position ratio, “whales” = adaptive large-trade flagging (≥$250k or ≥10× median, floored $100k), “market makers” inferred from pools/sweeps. Hyperliquid watch-wallet tracking exists (`[hyperliquid] watch_addresses`) but is unused.
- **Liquidations stream:** correct dual-source code (Bybit topic is `allLiquidation.{symbol}` — `liquidation.{symbol}` errors “handler not found”), subscriptions accepted, heartbeat health rows present, parser unit-checked — but zero events have ever arrived in this sandbox environment (Binance futures WS host also delivers no frames here, while spot/Bybit/Hyperliquid WS do; REST works everywhere). On a normal network events should flow. UI shows live stream status honestly.
- **Track/Untrack:** Symbol view + movers rows can add/remove symbols; writes `config.toml` (collector hot-reloads); core 10 are UI-protected from untrack (API allows it); stored history is kept after untrack; untracked coins are served via live on-demand fetch (30s backend cache). Unicode symbols (e.g. `龙虾USDT`) are supported end-to-end (validation + URL quoting + encoding).
- **Backtest verdict (important):** over ~7 days stored history the blind signal stream loses money — all-signals: 3,053 trades, −612R net PF 0.67; one-position-per-symbol: 408 trades, −86R net PF 0.70, gross ≈ breakeven, costs (0.12% round-trip) are decisive; no fade-score bucket is net-positive. The persistent 15m-bucket signal overtrades trends. Numbers will drift as history grows — re-run `python -m tracker.backtest` or the Backtest view rather than trusting these figures.
- **Performance notes already handled:** live-symbol deep-dive cached 30s (was 1–3s/request), polling hook skips overlapping fetches, backtest endpoint cached 10 min (~9.5s compute).
- **Known leftover:** `tracker.ws_liquidations` reads symbols only at startup (restart it after UI track/untrack sprees if liquidation coverage for new coins matters). Streamlit on :8501 runs stale in-memory code — restart it if anyone points users there.

## Suggested next steps (not committed — user had not chosen)

1. Stricter backtest variant: fade only with sweep/pool confirmation (the intended discretionary workflow) vs current blind-signal entry.
2. Accumulate more history (collector already does) and re-run backtest across regimes before any parameter tuning — avoid overfitting 7 days.
3. Optional: Telegram/Discord alerts on signals; liquidation-stream symbol hot-reload to match collector behavior.

## Suggested skills

Call the Skill tool for these before acting:

- **`browser`** — before any in-app browser tool use (open/screenshot/verify the web UI at :8000; load it first per its instructions). UI verification in this session was done this way.
- **`opencode`** — only if the next session involves questions about OpenCode itself (config, agents, skills, troubleshooting). Not needed for app work.
- (The `handoff` skill itself is `disable-model-invocation` — invoke it manually again when another handoff is wanted.)

No secrets exist to redact: the project uses only public, unauthenticated market-data endpoints.
