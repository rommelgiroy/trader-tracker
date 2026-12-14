"""Trader Tracker dashboard (Streamlit).

Run the collector first (separate terminal):
  python -m tracker.collector --backfill
  python -m tracker.collector            # live loop
Then:  streamlit run app.py
"""
from __future__ import annotations

import json
import math
import sqlite3
import time
from pathlib import Path

import streamlit as st

from tracker.ccxt_client import CcxtClient
from tracker.config import Config, ROOT
from tracker.db import Store
from tracker.liquidity import build_liquidation_heatmap, liquidity_pools
from tracker.signals import evaluate, latest_composite
from tracker.tradeplan import generate_trade_plan

st.set_page_config(page_title="Trader Tracker — Fade Retail / Hunt Liquidity", layout="wide")
cfg = Config.load()
DB_PATH = cfg.db_path

st.title("🐋 Trader Tracker — Whales · Smart Money · Market Makers · Retail")
st.caption("Crypto perpetuals · behavioral archetypes from free public APIs (Binance primary, Bybit + Hyperliquid cross-check) · "
           "not financial advice — validate signals on paper first.")


@st.cache_resource
def get_store() -> Store | None:
    if not DB_PATH.exists():
        return None
    return Store(DB_PATH)


def raw_conn():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


@st.cache_data(ttl=5, show_spinner=False)
def live_order_book(symbol: str, venue: str, limit: int) -> dict:
    """Live L2 order book via CCXT fetch_order_book (cached 5s)."""
    return CcxtClient(venue).order_book(symbol, limit=limit)


store = get_store()
if store is None:
    st.warning(f"No database at `{DB_PATH}` yet. Run in a terminal:\n\n"
               "```bash\npython -m tracker.collector --backfill\npython -m tracker.collector\n```\n"
               "Then refresh this page. (Backfill pulls ~7 days of 5m history so charts/signals work immediately.)")
    st.stop()

counts = store.counts()
if counts["snapshots"] == 0:
    st.warning("Database exists but has no snapshots yet. Run `python -m tracker.collector --backfill`, then refresh.")
    st.stop()

page = st.sidebar.radio("Page", ["Overview", "Symbol Deep-Dive", "Trade Planner", "Order Book",
                                 "Liquidity Heatmap", "Signal Log", "Collector Health"])
st.sidebar.caption(f"DB rows: {counts}")
if st.sidebar.button("↻ Refresh data"):
    st.cache_resource.clear()
    st.rerun()


def fmt(x, nd=2):
    if x is None:
        return "—"
    return f"{x:,.{nd}f}"


def live_scores(symbol):
    snaps = store.snapshots(symbol, limit=600)
    ks = store.klines(symbol, cfg.kline_interval, limit=300)
    return evaluate(symbol, snaps, ks[:-1] if len(ks) > 1 else ks, cfg.thresholds)


# --------------------------------------------------------------------------
if page == "Overview":
    st.header("Market overview — who is crowded, who is fading them?")
    rows = []
    for sym in cfg.symbols:
        snap = latest_composite(store.snapshots(sym, limit=50))
        if not snap:
            continue
        sigs = live_scores(sym)
        fade = max([s["score"] for s in sigs if s["kind"].startswith("fade_retail")], default=0)
        rows.append({
            "Symbol": sym,
            "Price": fmt(snap.get("mark_price")),
            "Funding %/8h": fmt(snap.get("funding_rate") * 100, 3) if snap.get("funding_rate") is not None else "—",
            "Retail L/S": fmt(snap.get("retail_long_short")),
            "Top-trader pos L/S": fmt(snap.get("top_position_ls")),
            "Taker buy/sell": fmt(snap.get("taker_ratio")),
            "OI": fmt(snap.get("open_interest"), 0),
            "Fade score (0-100)": round(fade, 0),
            "Active signals": ", ".join(f"{s['kind']}@{s['score']:.0f}" for s in sigs) or "—",
        })
    import pandas as pd
    df = pd.DataFrame(rows)
    try:
        styled = df.style.background_gradient(subset=["Fade score (0-100)"], cmap="RdYlGn_r", vmin=0, vmax=100)
        st.dataframe(styled, use_container_width=True)
    except Exception:
        st.dataframe(df, use_container_width=True)
    st.caption("Fade score ≥40 fires as a signal. Retail crowded long + top traders diverging + funding extreme + takers fading = "
               "the crowd is likely exit liquidity. See Signal Log for the fired history with reasons.")

    try:
        import plotly.graph_objects as go
        fig = go.Figure()
        for sym in cfg.symbols:
            snaps = store.snapshots(sym, limit=288)  # ~24h of 5m
            ts = [time.strftime("%m-%d %H:%M", time.gmtime(s["ts_ms"] / 1000)) for s in snaps]
            for col, name in (("retail_long_short", "retail"), ("top_position_ls", "top traders")):
                vals = [s.get(col) for s in snaps]
                if any(v is not None for v in vals):
                    fig.add_trace(go.Scatter(x=ts, y=vals, name=f"{sym} {name}"))
        fig.add_hline(y=1.0, line_dash="dash", line_color="gray")
        fig.update_layout(title="Retail vs top-trader positioning (24h, 5m bars) — divergence = smart money vs crowd",
                          yaxis_title="Long/Short ratio", height=420)
        st.plotly_chart(fig, use_container_width=True)
    except ImportError:
        st.info("Install plotly for richer charts (pip install plotly). Tables above work regardless.")

# --------------------------------------------------------------------------
elif page == "Symbol Deep-Dive":
    sym = st.sidebar.selectbox("Symbol", cfg.symbols)
    snaps = store.snapshots(sym, limit=1000)
    ks = store.klines(sym, cfg.kline_interval, limit=500)
    sigs = live_scores(sym)
    snap = latest_composite(snaps)
    c1, c2, c3, c4, c5 = st.columns(5)
    c1.metric("Mark price", fmt(snap.get("mark_price")))
    c2.metric("Funding %/8h", fmt(snap.get("funding_rate") * 100, 3) if snap.get("funding_rate") is not None else "—")
    c3.metric("Retail L/S", fmt(snap.get("retail_long_short")),
              delta=f"{snap['retail_long_short']-1:+.2f} vs parity" if snap.get("retail_long_short") else None)
    c4.metric("Top-trader L/S", fmt(snap.get("top_position_ls")))
    c5.metric("Open interest", fmt(snap.get("open_interest"), 0))
    if sigs:
        st.subheader("Live signals now")
        for s in sigs:
            st.write(f"**{s['kind']}** → {s['direction']} (score {s['score']:.0f}) — " + "; ".join(s["reasons"]))
    else:
        st.info("No live fade/sweep signal on the latest snapshot.")

    try:
        import plotly.graph_objects as go
        from plotly.subplots import make_subplots
        fig = make_subplots(rows=4, cols=1, vertical_spacing=0.04,
                            subplot_titles=[f"{sym} price (15m)", "Open interest", "Funding %/8h",
                                            "Retail vs top-trader L/S"])
        if ks:
            fig.add_trace(go.Candlestick(x=[k["ts_ms"] for k in ks], open=[k["open"] for k in ks],
                                         high=[k["high"] for k in ks], low=[k["low"] for k in ks],
                                         close=[k["close"] for k in ks], name="price"), row=1, col=1)
        ts = [s["ts_ms"] for s in snaps]
        fig.add_trace(go.Scatter(x=ts, y=[s.get("open_interest") for s in snaps], name="OI"), row=2, col=1)
        fig.add_trace(go.Scatter(x=ts, y=[(s.get("funding_rate") or 0) * 100 for s in snaps], name="funding"), row=3, col=1)
        fig.add_trace(go.Scatter(x=ts, y=[s.get("retail_long_short") for s in snaps], name="retail L/S"), row=4, col=1)
        fig.add_trace(go.Scatter(x=ts, y=[s.get("top_position_ls") for s in snaps], name="top-trader L/S"), row=4, col=1)
        fig.add_hline(y=1.0, row=4, line_dash="dash", line_color="gray")
        fig.update_layout(height=900, xaxis_rangeslider_visible=False, showlegend=True)
        st.plotly_chart(fig, use_container_width=True)
    except ImportError:
        import pandas as pd
        st.line_chart(pd.DataFrame(snaps).set_index("ts_ms")[["retail_long_short", "top_position_ls", "taker_ratio"]])

    venue = store.query("SELECT venue, MAX(ts_ms) AS ts, COUNT(*) AS n FROM venue_snapshots WHERE symbol=? GROUP BY venue", (sym,))
    if venue:
        st.caption("Cross-venue snapshots: " + " · ".join(f"{v['venue']}: {v['n']} rows, latest {time.strftime('%H:%M:%S', time.gmtime(v['ts']/1000))}" for v in venue))

# --------------------------------------------------------------------------
elif page == "Trade Planner":
    st.header("Trade Planner — entry · stop loss · take profits · size")
    st.caption("Built from your live signals + structure (recent swing extreme ± ATR buffer) and liquidity pools. "
               "Estimates for paper trading/education — confirm with your own setup and risk rules. Not financial advice.")

    col_a, col_b, col_c = st.columns(3)
    plan_symbol = col_a.selectbox("Symbol", cfg.symbols, key="plan_sym")
    account_size = col_b.number_input("Account size (USD)", min_value=100.0, value=10_000.0, step=500.0)
    risk_pct = col_c.slider("Risk per trade (%)", 0.25, 3.0, 1.0, 0.25)

    snaps_all = store.snapshots(plan_symbol, limit=600)
    snap = latest_composite(snaps_all)
    ks = store.klines(plan_symbol, cfg.kline_interval, limit=300)
    ks_closed = ks[:-1] if len(ks) > 1 else ks
    live_sigs = [s for s in evaluate(plan_symbol, snaps_all, ks_closed, cfg.thresholds)
                 if s["direction"] in ("long", "short")]
    entry_price = snap.get("mark_price") or (ks[-1]["close"] if ks else None)

    mode = st.radio("Plan source", ["Latest signal", "Manual direction"], horizontal=True)
    direction = signal_kind = score = None
    if mode == "Latest signal":
        if live_sigs:
            labels = [f"{s['kind']} → {s['direction']} (score {s['score']:.0f})" for s in live_sigs]
            pick = st.selectbox("Signal", labels)
            chosen = live_sigs[labels.index(pick)]
            direction, signal_kind, score = chosen["direction"], chosen["kind"], chosen["score"]
            st.write("**Reasons:** " + "; ".join(chosen["reasons"]))
        else:
            st.info("No live fade/sweep signal for this symbol right now — switch to **Manual direction** to draft a plan anyway.")
            direction = st.radio("Direction", ["short", "long"], horizontal=True, key="plan_dir_fallback")
    else:
        direction = st.radio("Direction", ["short", "long"], horizontal=True, key="plan_dir")
        signal_kind = f"manual_{direction}"

    if entry_price and direction:
        plan = generate_trade_plan(symbol=plan_symbol, direction=direction, entry_price=float(entry_price),
                                   klines=ks_closed, account_size=float(account_size), risk_pct=float(risk_pct),
                                   source="signal" if mode == "Latest signal" and live_sigs else "manual",
                                   signal_kind=signal_kind, score=score)
        m = st.columns(5)
        m[0].metric("Entry (mark)", fmt(plan["entry_price"]))
        m[1].metric("Entry zone (±0.25×ATR)", f"{fmt(plan['entry_zone'][0])} – {fmt(plan['entry_zone'][1])}")
        m[2].metric("Stop loss", fmt(plan["stop_loss"]),
                    delta=f"{(plan['stop_loss']-plan['entry_price'])/plan['entry_price']*100:+.2f}%")
        for i, tp in enumerate(plan["take_profits"][:2]):
            m[3 + i].metric(f"TP{i+1} ({tp['r_multiple']}R, exit {tp['exit_pct']}%)",
                            fmt(tp["price"]), delta=f"{tp['pct_from_entry']:+.2f}%")
        if len(plan["take_profits"]) > 2:
            tp3 = plan["take_profits"][2]
            st.metric("TP3", fmt(tp3["price"]), delta=f"{tp3['pct_from_entry']:+.2f}% ({tp3['r_multiple']}R)")

        import pandas as pd
        rows = [{"Level": "Entry", "Price": round(plan["entry_price"], 2), "Dist %": 0.0, "R": 0.0,
                 "Close % of position": "—", "Note": f"zone {plan['entry_zone'][0]:.2f}–{plan['entry_zone'][1]:.2f}"},
                {"Level": "Stop loss", "Price": round(plan["stop_loss"], 2),
                 "Dist %": round((plan["stop_loss"]-plan["entry_price"])/plan["entry_price"]*100, 2),
                 "R": -1.0, "Close % of position": "—", "Note": "exit all"}]
        for i, tp in enumerate(plan["take_profits"]):
            rows.append({"Level": f"TP{i+1}", "Price": round(tp["price"], 2), "Dist %": tp["pct_from_entry"],
                         "R": tp["r_multiple"], "Close % of position": f"{tp['exit_pct']}%", "Note": tp["label"]})
        st.dataframe(pd.DataFrame(rows), use_container_width=True)

        s1, s2, s3, s4 = st.columns(4)
        s1.metric("Risk amount", f"${plan['risk_amount']:,.2f}")
        s2.metric("Quantity (base units)", fmt(plan["qty"], 4))
        s3.metric("Notional", f"${plan['notional_usd']:,.2f}")
        s4.metric("Risk distance (1R)", fmt(plan["risk_distance"]))
        exits_txt = ", ".join(f"close {tp['exit_pct']}% at TP{i+1}" for i, tp in enumerate(plan["take_profits"]))
        st.write(f"**Suggested exits:** {exits_txt}."
                 + (f" (optionally trail the last piece below the last higher low for longs / above the last lower high for shorts)." if len(plan["take_profits"])==3 else ""))
        st.write(f"**Invalidation:** {plan['invalidation']}")
        st.write("**Plan logic:** " + "; ".join(plan["reasons"]))

        try:
            import plotly.graph_objects as go
            from plotly.subplots import make_subplots
            from datetime import datetime, timedelta, timezone

            def _dt(ts_ms):
                return datetime.fromtimestamp(ts_ms / 1000, tz=timezone.utc)

            def _fmt_price(v):
                dec = 0 if abs(v) >= 1000 else 1 if abs(v) >= 100 else 2
                return f"${v:,.{dec}f}"

            recent = ks[-120:]
            xs = [_dt(k["ts_ms"]) for k in recent]
            span = xs[-1] - xs[0] if len(xs) > 1 else timedelta(hours=1)
            x_end = xs[-1] + span * 0.24  # room on the right for level labels
            entry = plan["entry_price"]
            sl = plan["stop_loss"]
            tps = plan["take_profits"]
            tp_last = tps[-1]["price"] if tps else entry
            risk = plan["risk_distance"]
            rr_tp3 = round(abs(tp_last - entry) / risk, 2) if risk else 0

            UP, DOWN = "#26a69a", "#ef5350"
            BG = "#0e1117"

            fig = make_subplots(rows=2, cols=1, shared_xaxes=True, vertical_spacing=0.04,
                                row_heights=[0.78, 0.22],
                                subplot_titles=[None, None])
            fig.add_trace(go.Candlestick(
                x=xs, open=[k["open"] for k in recent], high=[k["high"] for k in recent],
                low=[k["low"] for k in recent], close=[k["close"] for k in recent],
                increasing_line_color=UP, decreasing_line_color=DOWN,
                increasing_fillcolor=UP, decreasing_fillcolor=DOWN,
                line_width=1, name="Price",
                hovertemplate="%{x|%m-%d %H:%M}<br>Open %{open:,.2f}<br>High %{high:,.2f}<br>Low %{low:,.2f}<br>Close %{close:,.2f}<extra></extra>",
            ), row=1, col=1)
            fig.add_trace(go.Bar(
                x=xs, y=[k["volume"] for k in recent], name="Volume",
                marker_color=[UP if k["close"] >= k["open"] else DOWN for k in recent],
                opacity=0.55, hovertemplate="Vol %{y:,.0f}<extra></extra>",
            ), row=2, col=1)

            # Shaded risk / reward zones (drawn on the price panel)
            def _zone(y0, y1, color):
                fig.add_shape(type="rect", xref="x", yref="y", x0=xs[0], x1=x_end,
                              y0=min(y0, y1), y1=max(y0, y1), fillcolor=color,
                              line=dict(width=0), layer="below", row=1, col=1)

            _zone(entry, sl, "rgba(244,67,54,0.10)")                 # risk zone
            if tps:
                _zone(entry, tp_last, "rgba(38,166,154,0.08)")       # reward zone
                _zone(tps[0]["price"], tp_last, "rgba(38,166,154,0.07)")

            # Level lines with price labels on the right (row=1 only — add_hline defaults to ALL subplots)
            fig.add_hline(y=entry, line_color="#4da3ff", line_width=2, row=1, col=1,
                          annotation_text=f"Entry {_fmt_price(entry)}",
                          annotation_position="right",
                          annotation_font=dict(color="#cfe6ff", size=12),
                          annotation=dict(bgcolor="rgba(21,101,192,0.85)", bordercolor="#4da3ff", borderpad=3))
            fig.add_hline(y=sl, line_color="#ef5350", line_width=2, row=1, col=1,
                          annotation_text=f"Stop {_fmt_price(sl)}  (−1R)",
                          annotation_position="right",
                          annotation_font=dict(color="#ffd9d9", size=12),
                          annotation=dict(bgcolor="rgba(183,28,28,0.85)", bordercolor="#ef5350", borderpad=3))
            for i, tp in enumerate(tps):
                fig.add_hline(y=tp["price"], line_color="#26a69a", line_width=1.5, line_dash="dash", row=1, col=1,
                              annotation_text=f"TP{i+1} {_fmt_price(tp['price'])}  ({tp['r_multiple']}R)",
                              annotation_position="right",
                              annotation_font=dict(color="#c8f5ef", size=11),
                              annotation=dict(bgcolor="rgba(0,105,92,0.85)", bordercolor="#26a69a", borderpad=3))

            # Liquidity pool markers within the visible window
            win_start = recent[0]["ts_ms"]
            pools_plot = [p for p in liquidity_pools(ks_closed) if p["last_ts_ms"] >= win_start]
            y_lo = min([sl, tp_last, entry] + [k["low"] for k in recent])
            y_hi = max([sl, tp_last, entry] + [k["high"] for k in recent])
            pad = (y_hi - y_lo) * 0.08 or entry * 0.01
            y_lo -= pad
            y_hi += pad
            for kind, color, label in (("high", "#ffb74d", "Buy-side pool"), ("low", "#64b5f6", "Sell-side pool")):
                pts = [p for p in pools_plot if p["kind"] == kind and y_lo <= p["price"] <= y_hi + pad]
                if pts:
                    fig.add_trace(go.Scatter(
                        x=[_dt(p["last_ts_ms"]) for p in pts], y=[p["price"] for p in pts],
                        mode="markers", name=f"{label} ({len(pts)})",
                        marker=dict(symbol="diamond", size=[max(7, min(16, p["strength"] / 6)) for p in pts],
                                    color=color, line=dict(color="#0e1117", width=1), opacity=0.95),
                        text=[f"{label} ${p['price']:,.2f} · {p['touches']} touch{'es' if p['touches']!=1 else ''}" for p in pts],
                        hovertemplate="%{text}<extra></extra>",
                    ), row=1, col=1)

            fig.update_layout(
                height=640, template="plotly_dark", paper_bgcolor=BG, plot_bgcolor=BG,
                margin=dict(l=10, r=175, t=52, b=30), showlegend=False,
                title=dict(text=f"<b>{plan_symbol} — {direction.upper()} plan</b>" +
                                (f" · {signal_kind} (score {score:.0f})" if score else ""),
                           font=dict(size=17, color="#e6edf3"), x=0.01, xanchor="left"),
                hovermode="x",
            )
            fig.update_xaxes(range=[xs[0] - span * 0.01, x_end], showgrid=False, rangeslider_visible=False,
                             tickfont=dict(color="#8b949e"))
            fig.update_yaxes(row=1, col=1, range=[y_lo, y_hi], showgrid=True, gridcolor="rgba(139,148,158,0.15)",
                             tickprefix="$", tickformat=",.2f" if entry < 1000 else ",.0f",
                             tickfont=dict(color="#8b949e"), title="Price")
            fig.update_yaxes(row=2, col=1, showgrid=True, gridcolor="rgba(139,148,158,0.12)",
                             tickfont=dict(color="#8b949e"), title="Vol")
            st.plotly_chart(fig, use_container_width=True)
            st.caption(f"Reward/Risk to last target: **{rr_tp3}R** · "
                       "◆ orange = buy-side liquidity pools (above highs) · ◆ blue = sell-side pools (below lows) · "
                       "red shade = risk zone (entry→stop) · green shade = reward zone (entry→TP3). Hover any diamond/candle for details.")
        except ImportError:
            st.info("Install plotly for the chart (pip install plotly) — the table above works regardless.")

        if st.button("💾 Save this plan to log"):
            pid = store.save_trade_plan(plan)
            st.success(f"Plan #{pid} saved. See saved plans below / it persists in data/tracker.db.")
    else:
        st.warning("No price data for this symbol yet — run the collector first.")

    st.subheader("Saved plans")
    saved = store.recent_trade_plans(20)
    if saved:
        import pandas as pd
        df = pd.DataFrame(saved)
        df["time"] = df["ts_ms"].map(lambda t: time.strftime("%m-%d %H:%M", time.gmtime(t / 1000)))
        st.dataframe(df[["time", "symbol", "direction", "signal_kind", "score", "entry_price",
                         "stop_loss", "tp1", "tp2", "tp3", "qty", "notional_usd"]], use_container_width=True)
    else:
        st.caption("No saved plans yet — generate one above and click Save.")

# --------------------------------------------------------------------------
elif page == "Order Book":
    st.header("Order book")
    import pandas as pd
    ob_sym = st.sidebar.selectbox("Symbol", cfg.symbols, key="ob_sym")
    venue_label = st.sidebar.selectbox("Venue", ["Binance USDM", "Bybit", "Hyperliquid"], key="ob_venue")
    venue_id = {"Binance USDM": "binanceusdm", "Bybit": "bybit", "Hyperliquid": "hyperliquid"}[venue_label]
    ob_limit = st.sidebar.selectbox("Levels", [20, 50, 100, 500], index=2, key="ob_limit")

    st.caption("Live L2 depth via CCXT fetch_order_book (cached 5s). Displayed liquidity can vanish "
               "instantly (cancels/spoofing) — book imbalance is a snapshot, not a direction guarantee.")
    try:
        book = live_order_book(ob_sym, venue_id, ob_limit)
    except Exception as e:  # noqa: BLE001
        st.warning(f"Order book fetch failed for {venue_label} {ob_sym} ({e}).")
        book = None

    if book:
        m1, m2, m3, m4, m5 = st.columns(5)
        m1.metric("Best bid", f"{book['best_bid']:,.0f}" if book.get("best_bid") else "—")
        m2.metric("Best ask", f"{book['best_ask']:,.0f}" if book.get("best_ask") else "—")
        m3.metric("Spread", f"{book['spread']:,.0f}" if book.get("spread") is not None else "—",
                  f"{book['spread_pct']:.3f}%" if book.get("spread_pct") is not None else None)
        m4.metric("Mid", f"{book['mid_price']:,.0f}" if book.get("mid_price") else "—")
        m5.metric("Imbalance (bid %)", f"{book['imbalance_pct']:.1f}%" if book.get("imbalance_pct") is not None else "—",
                  f"bid ${book['bid_notional_usd']:,.0f} · ask ${book['ask_notional_usd']:,.0f}")

        show_n = min(ob_limit, 25)
        col_a, col_b = st.columns(2)
        with col_a:
            st.subheader("Asks")
            asks = list(reversed(book["asks"][:show_n]))
            st.dataframe(pd.DataFrame(asks, columns=["price", "qty", "notional", "cumulative"]) if asks
                         else pd.DataFrame(columns=["price", "qty", "notional", "cumulative"]),
                         use_container_width=True)
        with col_b:
            st.subheader("Bids")
            bids = book["bids"][:show_n]
            st.dataframe(pd.DataFrame(bids, columns=["price", "qty", "notional", "cumulative"]) if bids
                         else pd.DataFrame(columns=["price", "qty", "notional", "cumulative"]),
                         use_container_width=True)
        st.caption(f"Snapshot {time.strftime('%H:%M:%SZ', time.gmtime(book['timestamp'] / 1000))} · "
                   f"{venue_label} · top {show_n} levels per side in ladder (stats use full depth).")

# --------------------------------------------------------------------------
elif page == "Liquidity Heatmap":
    sym = st.sidebar.selectbox("Symbol", cfg.symbols, key="liq_sym")
    win_label = st.sidebar.selectbox("Window", ["24h", "3d", "7d", "30d · max"], index=2, key="hm_window")
    win_h = {"24h": 24, "3d": 72, "7d": 168, "30d · max": 720}[win_label]
    lev_label = st.sidebar.selectbox("Assumed leverage", ["Blended", "10×", "20×", "50×"], key="hm_lev")
    lev = {"Blended": "blended", "10×": 10, "20×": 20, "50×": 50}[lev_label]
    ks_all = store.klines(sym, cfg.kline_interval, limit=20000)
    snaps_all = store.snapshots(sym, limit=20000)
    snap = store.latest_snapshot(sym) or {}
    last = snap.get("mark_price") or (ks_all[-1]["close"] if ks_all else None)
    st.header(f"{sym} liquidation heatmap — MODEL, not ground truth")
    st.warning("CoinGlass-style ESTIMATE: trades are assumed to open leveraged positions liquidating near "
               "entry×(1−1/L) (longs) / ×(1+1/L) (shorts); heat persists, decays as OI falls, and burns off when "
               "price sweeps a level. True liquidation levels are not published by any free API.")
    hm = build_liquidation_heatmap(ks_all, snaps_all, window_hours=win_h, leverage=lev)
    if hm["times"]:
        def _hottest(grid):
            if not grid:
                return None
            row = grid[-1]
            i = row.index(max(row))
            return hm["prices"][i], row[i]
        hl_, hs_ = _hottest(hm["grid_long"]), _hottest(hm["grid_short"])
        m1, m2, m3 = st.columns(3)
        m1.metric("Last price", f"{last:,.0f}" if last else "—")
        m2.metric("Hottest long-liq zone", f"{hl_[0]:,.0f}" if hl_ else "—", f"${hl_[1]:,.0f}" if hl_ else None)
        m3.metric("Hottest short-liq zone", f"{hs_[0]:,.0f}" if hs_ else "—", f"${hs_[1]:,.0f}" if hs_ else None)
        try:
            import plotly.express as px
            combined = [[l + s for l, s in zip(rl, rs)] for rl, rs in zip(hm["grid_long"], hm["grid_short"])]
            z = [list(reversed(row)) for row in zip(*combined)] if combined else []
            xlabels = [time.strftime("%m-%d %H:%M", time.gmtime(t / 1000)) for t in hm["times"]]
            fig = px.imshow(z, x=xlabels, y=list(reversed(hm["prices"])), aspect="auto",
                            color_continuous_scale="inferno", origin="upper",
                            labels={"x": "time (UTC)", "y": "price", "color": "est. liquidation $"})
            fig.update_layout(height=520, title=f"{sym} estimated liquidation heat ({win_label})")
            st.plotly_chart(fig, use_container_width=True)
        except Exception as e:  # noqa: BLE001
            st.info(f"Heatmap chart unavailable ({e}).")
    else:
        st.info("No heatmap history yet — needs stored candle + OI snapshots (tracked symbols accumulate them each cycle).")

# --------------------------------------------------------------------------
elif page == "Signal Log":
    st.header("Signal log + simple forward-return check")
    sigs = store.query("SELECT * FROM signals ORDER BY ts_ms DESC LIMIT 300")
    if not sigs:
        st.info("No signals fired yet. Fade signals need retail crowding extremes; sweeps need a 15m rejection wick. "
                "They will appear here automatically as the collector runs.")
    else:
        rows = []
        conn = raw_conn()
        for s in sigs:
            # first close at/after signal time per symbol (simple fwd-return proxy)
            now_price = None
            r = conn.execute("SELECT close FROM klines WHERE symbol=? AND interval=? AND ts_ms>=? ORDER BY ts_ms LIMIT 1",
                             (s["symbol"], cfg.kline_interval, s["ts_ms"])).fetchone()
            if r:
                now_price = r["close"]
            fwd = None
            if s.get("price_at_signal") and now_price:
                fwd = round((now_price - s["price_at_signal"]) / s["price_at_signal"] * 100, 2)
            rows.append({
                "time": time.strftime("%m-%d %H:%M", time.gmtime(s["ts_ms"] / 1000)),
                "symbol": s["symbol"], "kind": s["kind"], "direction": s["direction"],
                "score": s["score"], "price_at_signal": s.get("price_at_signal"),
                "next_close": now_price, "move_to_next_close_%": fwd,
                "reasons": "; ".join(json.loads(s["reasons_json"])),
            })
        conn.close()
        import pandas as pd
        st.dataframe(pd.DataFrame(rows), use_container_width=True)
        st.caption("`move_to_next_close_%` is a crude check: for a fade-long signal (direction=short) a negative next-close move supports the thesis. "
                   "Proper validation = paper-trading journal over weeks — see README.")

# --------------------------------------------------------------------------
else:  # Collector Health
    st.header("Collector health")
    health = store.query("SELECT source, MAX(ts_ms) AS last_ts, SUM(ok) AS ok_count, COUNT(*) AS n FROM collector_health GROUP BY source")
    import pandas as pd
    if health:
        df = pd.DataFrame(health)
        df["last_seen"] = df["last_ts"].map(lambda t: time.strftime("%m-%d %H:%M:%S", time.gmtime(t / 1000)))
        df["healthy"] = df["ok_count"] == df["n"]
        st.dataframe(df[["source", "n", "ok_count", "healthy", "last_seen"]], use_container_width=True)
    recent_err = store.query("SELECT * FROM collector_health WHERE ok=0 ORDER BY ts_ms DESC LIMIT 20")
    if recent_err:
        st.subheader("Recent errors")
        st.dataframe(pd.DataFrame(recent_err), use_container_width=True)
    st.json({k: v for k, v in counts.items()} | {"db_path": str(DB_PATH)})
    st.caption("If Binance health goes stale, check the collector terminal — public APIs rate-limit and geo-restrict; "
               "the loop retries automatically. Symbols: " + ", ".join(cfg.symbols))
