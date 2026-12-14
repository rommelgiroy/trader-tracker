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
Heatmap is an explicit CoinGlass-style *estimate*: trades are assumed to open
leveraged positions liquidating near entry×(1−1/L) (longs) / ×(1+1/L) (shorts);
heat accumulates over time, decays as OI falls, and burns off when price sweeps
a level — labeled as such in the UI.

## Data sources (all free, no API keys) — via CCXT

All exchange data flows through **[CCXT](https://github.com/ccxt/ccxt)**
(`tracker/ccxt_client.py`; unified `fetch_ohlcv` / `fetch_trades` /
`fetch_ticker(s)` / `fetch_open_interest(_history)` /
`fetch_funding_rate(_history)` / `fetch_long_short_ratio_history`, plus
CCXT implicit calls for the Binance positioning ratios CCXT does not unify).
The old hand-rolled urllib clients were removed.

- **Binance USDⓈ-M Futures** (`binanceusdm`, primary): OI history,
  global/top-account/top-position L/S ratios, taker ratio, funding/mark,
  15m klines, aggTrades — 5m buckets
- **Bybit** (`bybit`, cross-check): ticker OI/funding/mark. (Its L/S endpoint
  returned empty in testing; code tolerates that.)
- **Hyperliquid** (`hyperliquid`, public): per-coin OI/funding/mark + optional
  per-wallet positions via `fetch_positions`

Config: `config.toml` — symbols, thresholds, whale trade size, watch wallets.

## Setup

```bash
cd Projects/trader-tracker
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

The signal engine, backtester and tests use only the standard library; the
collectors additionally need CCXT (`pip install -r requirements.txt`, step above).

## Run

```bash
# 1) Backfill ~7 days of history (one-off, a few seconds)
python -m tracker.collector --backfill

# 2) Live collector loop (polls every 60s) — keep in a terminal / tmux
python -m tracker.collector

# 3) Dashboard
streamlit run app.py
```

## Web app (React + FastAPI) — recommended UI

A full rebuild of the dashboard as a proper web app: design system in
`frontend/DESIGN.md` (dark terminal tokens, IBM Plex Sans/Mono), FastAPI backend
in `api/main.py` serving the same SQLite store, collector and signal engine.
Streamlit remains available as a fallback.

```bash
# terminal 1-2: collector as above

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
Terminal (cScalp-style multi-window workspace: simultaneous DOM+tape+sparkline per instrument with paper trading),
Liquidity Heatmap (CoinGlass-style estimated liquidation heat), Signal Log (paper-validation).

One-off single cycle: `python -m tracker.collector --once` · Tests: `python -m unittest discover tests -v`

## Dashboard pages

1. **Overview** — per-symbol fade score, funding, retail vs top-trader L/S, 24h divergence chart
2. **Symbol Deep-Dive** — price/OI/funding/positioning charts + live signals with reasons
3. **Trade Planner** — entry zone, stop loss (structure ± ATR buffer), TP1/TP2/TP3 (liquidity pools / R-multiples), position size from account + risk %; plans can be saved to the log. Saved plans are watched by the collector: when price returns to a plan's entry zone (±0.25×risk distance) after moving away, an **entry-hit alert** fires — bell badge + toast (and browser notification if granted) in the top bar; alerts persist in the DB and can be marked read from the bell panel
4. **Terminal** — cScalp-style workspace: a full-bleed navy grid of instrument windows (default BTC/ETH/SOL, add/remove any tracked symbol), each with tape-cluster bubbles, a dense size-tinted DOM ladder (click a row to place a paper limit, fills when touched), and $ lot presets over the same Binance WS relay. Windows can be **dragged to reorder** (grip in the tab strip) and **resized** (bottom-right corner; double-click resets) — order and sizes persist in localStorage. Each window has a **paper-trading panel** (size $, SL %, TP %; BUY fills at best ask / SELL at best bid, SL/TP auto-close on live mid, Close/Reverse); paper positions and the closed-trade log persist in browser localStorage only — no exchange orders, no API keys. Below the windows, candle chart windows (first 4 instruments) have **per-chart timeframe selection** (1m/5m/15m/1H/4H via live `GET /api/klines` polling, 15m also ticks via the live ticker).
5. **Liquidity Heatmap** — CoinGlass-style estimated liquidation heatmap (time×price grid; side toggle all/long/short, leverage blended/10×/20×/50×, window 24h–30d; price-path overlay, hover values)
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
python -m tracker.backtest_long       # BTCUSDT 15m sweeps 2020-01-01..today (klines cached in data/)
```

Long-history caveat: Binance `futures/data` (global/top L/S, taker ratio, OI)
only serves ~30 days, so fade/OI components cannot be backtested to 2020 with
free data (verified: 2020 requests return HTTP 400). `tracker.backtest_long`
therefore backtests only the price-based component that trades standalone
live — liquidity sweeps on closed 15m candles — over the full period Binance
klines exist, reusing the same plan/exit/cost simulation. Run 2026-12-13
(243,708 candles, 0 gaps): sweep-only BTC lost gross every year in both exit
profiles (sequential high-winrate: 5,051 trades, 62.5% win, −384R net /
−96R gross, PF 0.73; staged: PF 0.76) — standalone sweeps have no edge over
2020-2026, costs or not. Full results in `backtest_results/btc_2020_2026/`.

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

### Improvement experiment — feature logging + ablation variants

Backtest trades now carry per-trade features (`trades.csv`): fade component
scores (`crowd/funding/divergence/taker_score`), raw positioning inputs,
sweep features (`swept_level`, `penetration_pct`, `penetration_atr`,
`rejection_strength`, `atr_14`), `sweep_age_hours`, `oi_change_pct`, plan
`atr`/`risk_pct_of_entry`, plus outcome diagnostics `mae_r`, `mfe_r` and
`time_to_tp1_candles`. Two opt-in signal variants are available **in
backtests only by default** (live defaults in `config.toml` are unchanged:
no required components, both Sweep-v2 gates at 0):

- **Sweep v2** — `--sweep-v2-min-penetration-atr` / `--sweep-v2-min-rejection-strength`:
  the wick must penetrate the prior level by at least X ATRs and the close
  must reject with at least Y strength (0–1, 1 = close at the favourable
  candle extreme for the trade direction).
- **Mandatory fade components** — `--fade-require crowd,divergence,taker`:
  a fade fires only if every listed component scores > 0 (instead of any
  combination totalling ≥ 40).

```bash
# one run of each predefined variant + comparison.json (variant dirs under --out)
python -m tracker.backtest --ablate --out backtest_results/ablation

# or a single named variant:
python -m tracker.backtest --fade-require crowd,divergence,taker \
  --sweep-v2-min-penetration-atr 0.25 --sweep-v2-min-rejection-strength 0.5 \
  --variant-name combined_v1 --out backtest_results/combined_v1

# price-only component on long BTC history (fade/OI unavailable there):
python -m tracker.backtest_long --sweep-v2-min-penetration-atr 0.25 \
  --sweep-v2-min-rejection-strength 0.5 --variant-name sweep_v2 \
  --out backtest_results/btc_sweep_v2
```

Compare variants on the **sequential** (one-position-per-symbol) view: net
PF, expectancy, max drawdown and signal count versus baseline. Variant
values above are initial hypotheses, not tuned optima — do not promote a
variant to live defaults (`config.toml [thresholds]`) unless it also holds
up out-of-sample / in forward paper trading.

#### Experiment 2 results (2026-12-13, `tracker/experiments.py`)

~60 one-variable and combination variants were run on both stored recent
history (full strategy) and long BTC 15m history (sweep component):
confirmation-candle entries, retest-limit entries, time-stops (8–24
candles), disabling standalone sweeps / sweep-low / sweep-high, stop-width
grids (`stop_mult` 1–10, `min_risk_pct` 0.5–3), staged vs high-winrate
exits, max-hold 24/96, penetration/lookback grids, pool-touch gates
(`sweep_min_level_touches`), and EMA100 trend gates (`trend_with` /
`trend_against`). Full table: `backtest_results/experiment2/results.json`
(regenerate with `python -m tracker.experiments`).

Findings (sequential view):

- **Nothing was net-profitable on both samples.** The best long-history
  candidate, trend-with + `stop_mult=5`, reached PF 0.89 / −28R net with
  gross ≈ +13R over 1,759 trades — i.e. roughly breakeven before the 0.12%
  round-trip cost, not an edge.
- The only net-profitable cell anywhere was recent-only:
  `disable_sweep_low + staged + stop_mult=3` (PF 1.19, +24R, 480 trades)
  on the recent downtrend-heavy sample — but the same variant scored
  PF 0.77 / −172R on long BTC history. That is a regime bet, not a robust
  improvement, and was **not promoted**.
- Wider stops consistently helped long history (baseline PF 0.73 →
  0.81–0.89) yet hurt the recent sample; direction disabling helped one
  sample and hurt the other. Confirmation entries and time-stops never
  helped. Retest entries improved gross expectancy on both samples
  (long gross −96R → −45R) without reaching net profitability.
- With ~60 variants searched, the best cells are expected to be inflated
  by selection bias. **No Experiment-2 variant was promoted to live
  defaults** (`config.toml` remains at the baseline settings). The honest
  next step is forward paper-trading the two competing candidates
  (trend-with + wide stop vs the recent disable-sweep-low combo) — or
  adding genuinely new information (e.g. order-book/liquidation data) —
  rather than mining this signal family further.

## Layout

```
config.toml            symbols, thresholds, HL watch wallets
tracker/
  ccxt_client.py       CCXT data layer (binanceusdm / bybit / hyperliquid, no API keys)
  collector.py         polling + backfill + signal firing (python -m tracker.collector)
  db.py                SQLite store (snapshots, klines, trades, liquidations, signals)
  signals.py           fade scoring, sweep & OI-flush detection (pure, unit-tested)
  liquidity.py         swing pools + estimated clusters + CoinGlass-style liquidation heatmap builder
  tradeplan.py         entry/SL/TP/position-size generator (structure + ATR + pools, min-risk floor)
  backtest.py          causal backtest over stored history (CLI + API)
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
