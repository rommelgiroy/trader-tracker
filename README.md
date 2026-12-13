# Trader Tracker — Whales · Smart Money · Market Makers · Retail (fade / hunt liquidity)

Tracks crypto perpetuals positioning from **free public APIs** and turns it into
signals for a **fade-retail / hunt-liquidity** strategy: when the retail crowd is
extremely one-sided, top traders are positioned the other way, funding is extreme
and aggressive takers stop chasing, the crowded side is treated as exit liquidity.
Also detects liquidity sweeps (wick grabs of prior highs/lows with rejection) and
forced-unwind OI flushes.

> ⚠️ Behavioral proxies, not verified identities, and not financial advice.
> Paper-trade / journal signals for weeks before risking capital.

## Labeling — read this first

Binance/Bybit accounts are anonymous; no free API names the institution or market
maker behind an account. So traders are labeled **by behavior**:

| Archetype | Proxy used |
|---|---|
| Retail (to fade) | Binance `globalLongShortAccountRatio` |
| Smart money / top traders | `topLongShortPositionRatio` (larger accounts' actual positions) |
| Aggressive flow ("whales pushing") | `takerlongshortRatio` + whale-sized aggTrades (≥ $1M notional, configurable) |
| Market makers | Inferred indirectly: book liquidity shows up as price rejections at pools + sweeps; true MM identity/flow needs paid order-book data |
| Real whale wallets | **Hyperliquid** is transparent: add public addresses to `watch_addresses` in `config.toml` and their positions are tracked directly |

True liquidation price levels are **not published** anywhere free. The Liquidity
Map's liquidation clusters are an explicit *estimate* (OI distributed across the
recent range by volume) — labeled as such in the UI.

## Data sources (all free, no API keys)

- **Binance USDⓈ-M Futures** (primary): OI history, global/top-account/top-position
  L/S ratios, taker ratio, funding/mark, 15m klines, aggTrades — REST, 5m buckets
- **Bybit v5** (cross-check): ticker OI/funding/mark. (Its L/S endpoint returned
  empty in testing; code tolerates that.)
- **Hyperliquid** (public): per-coin OI/funding/mark + optional per-wallet state/fills
- **Binance WebSocket `!forceOrder@arr`** (optional, needs `websockets`): live liquidations

Config: `config.toml` — symbols, thresholds, whale trade size, watch wallets.

## Setup

```bash
cd Projects/trader-tracker
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

The collectors, signal engine and tests use only the standard library, so they
run even before `pip install` finishes.

## Run

```bash
# 1) Backfill ~7 days of history (one-off, a few seconds)
python -m tracker.collector --backfill

# 2) Live collector loop (polls every 60s) — keep in a terminal / tmux
python -m tracker.collector

# 3) Dashboard
streamlit run app.py
```

Optional, in a third terminal: live liquidations feed

```bash
python -m tracker.ws_liquidations
```

## Web app (React + FastAPI) — recommended UI

A full rebuild of the dashboard as a proper web app: design system in
`frontend/DESIGN.md` (dark terminal tokens, IBM Plex Sans/Mono), FastAPI backend
in `api/main.py` serving the same SQLite store, collector and signal engine.
Streamlit remains available as a fallback.

```bash
# terminal 1-2: collector (+ optional ws_liquidations) as above

# terminal 3: API + built frontend on :8000
pip install -r requirements.txt
uvicorn api.main:app --port 8000

# development (hot reload on :5173, proxies /api to :8000):
cd frontend && npm install && npm run dev
# production rebuild after frontend changes:
cd frontend && npm run build
```

Views: Overview (positioning table + divergence chart + collector status),
Symbol (candlestick/volume/pool markers, positioning small-multiples, live
signals), Trade Planner (entry/SL/TPs/size with price-line chart, saved plans),
Whales & Large Trades (live tape + stored tape + liquidations + Hyperliquid),
Liquidity Map (pools + estimated clusters), Signal Log (paper-validation).

One-off single cycle: `python -m tracker.collector --once` · Tests: `python -m unittest discover tests -v`

## Dashboard pages

1. **Overview** — per-symbol fade score, funding, retail vs top-trader L/S, 24h divergence chart
2. **Symbol Deep-Dive** — price/OI/funding/positioning charts + live signals with reasons
3. **Trade Planner** — entry zone, stop loss (structure ± ATR buffer), TP1/TP2/TP3 (liquidity pools / R-multiples), position size from account + risk %; plans can be saved to the log. Saved plans are watched by the collector: when price returns to a plan's entry zone (±0.25×risk distance) after moving away, an **entry-hit alert** fires — bell badge + toast (and browser notification if granted) in the top bar; alerts persist in the DB and can be marked read from the bell panel
4. **Whales & Large Trades** — flagged whale-sized trades, liquidations (if WS running), Hyperliquid watch wallets
5. **Liquidity Map** — swing pools (equal highs/lows = resting stop liquidity) + estimated liquidation clusters
6. **Signal Log** — every fired signal with its reasoning and a crude next-close move check
7. **Collector Health** — per-source uptime/errors, row counts

## Signals

| Kind | Meaning |
|---|---|
| `fade_retail_long` / `fade_retail_short` | Crowd extreme + funding extreme + smart-money divergence + taker exhaustion (score ≥ 40), **confirmed by a same-direction liquidity sweep within 2h** |
| `liquidity_sweep_high` / `liquidity_sweep_low` | 15m wick beyond prior 20-candle high/low, closes back inside |
| `oi_flush` | Open interest down ≥15% in ~4h — forced unwind |

All thresholds live in `config.toml` `[thresholds]`. Signals are logged with a
15-minute dedupe cooldown per kind+symbol+direction. Nothing auto-trades.

The Trade Planner floors stop distance at `min_risk_pct` (default 1% of entry):
below ~0.6% risk the 0.12% round-trip cost alone eats >0.2R per trade. It then
widens the stop by `stop_mult` (default ×2) and uses the high-winrate exit
profile (`high_winrate_mode`): 80% out at +0.4R, 20% at +1.2R. Set
`high_winrate_mode=false` and `stop_mult=1.0` for the original staged
pool-target exits (50/30/20).

## Backtest

```bash
python -m tracker.backtest            # causal, writes backtest_results/{summary,trades.csv}
python -m tracker.backtest --max-hold 96 --cost-pct 0.0006   # variants
```

Method: signals generated causally from stored snapshots/klines (fade scoring
on a forward-filled composite, sweeps on closed candles, confirmation gate as
live), entry at the next 15m open, exits 50/30/20 across TP1/TP2/TP3 vs the
stop (stop wins same-candle ties), costs deducted in R. Report both views:
**all signals** (overlapping re-entries — what blind signal-following earns)
and **sequential** (one open position per symbol — the planner workflow).
Historical funding is backfilled from Binance `fundingRate` settlements as a
causal step function (last settled rate), since the snapshot endpoints carry
no funding history.

Optimization findings (7 days of stored history, one downtrend-heavy regime —
indicative only, re-run as history grows): the blind signal stream lost money
gross *and* net (sequential PF 0.69, −89R). Requiring sweep confirmation for
fades flipped gross to +42R; the planner's 1% min-risk floor then offset the
0.12% costs. The default exit profile is now the high-winrate one (stop ×2,
80% @ +0.4R / 20% @ +1.2R; `high_winrate_mode` in `[thresholds]`): sequential
**74% winrate, PF 1.13, +5.7R, maxDD 9.8R** vs the staged profile's 51% wins /
PF 1.08 / maxDD 23R at similar expectancy. A pure +0.3R scalp reached 80%
wins on BTC but *lost* money (PF 0.68) — winrate without payoff is worthless.
All of these are statistically indistinguishable from breakeven at this
sample size; paper-trade forward and re-run as history grows. Trend/EMA
alignment gates, higher score thresholds (max fade score in calm-funding
regimes is ~50), breakeven-after-TP1 and episode cooldowns were tested and
rejected.

## Layout

```
config.toml            symbols, thresholds, HL watch wallets
tracker/
  clients.py           Binance / Bybit / Hyperliquid public REST (stdlib urllib)
  collector.py         polling + backfill + signal firing (python -m tracker.collector)
  db.py                SQLite store (snapshots, klines, trades, liquidations, signals)
  signals.py           fade scoring, sweep & OI-flush detection (pure, unit-tested)
  liquidity.py         swing pools + estimated liquidation clusters
  tradeplan.py         entry/SL/TP/position-size generator (structure + ATR + pools, min-risk floor)
  backtest.py          causal backtest over stored history (CLI + API)
  ws_liquidations.py   optional live liquidation stream
app.py                 Streamlit dashboard
tests/test_tracker.py  stdlib unittest suite
data/tracker.db        created on first run (gitignored)
```

## Caveats

- Public endpoints rate-limit and can geo-restrict; the collector retries and logs health.
- Binance `futures/data` history is capped around 30 days.
- A fade signal is a *condition*, not an entry: combine with your own structure/confirmation.
- Next steps if you validate signals: Telegram alerts, Postgres, FastAPI serving the same engine, execution bot.
# trader-tracker
# trader-tracker
# trader-tracker
