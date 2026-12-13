import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from tracker.collector import attach_funding_step, flag_whale_trades, merge_shaped, shape_rows
from tracker.config import Thresholds
from tracker.db import Store
from tracker.liquidity import estimate_liquidation_clusters, liquidity_pools, swing_points
from tracker.alerts import check_entry_alerts
from tracker.signals import detect_oi_flush, detect_sweep, evaluate, fade_scores


def snap(**kw):
    base = {"ts_ms": 1_000_000, "mark_price": 100.0, "funding_rate": 0.0,
            "retail_long_short": 1.0, "top_position_ls": 1.0, "taker_ratio": 1.0,
            "open_interest": 1000.0, "oi_value_usd": 100_000.0}
    base.update(kw)
    return base


TH = Thresholds()


class TestFadeScores(unittest.TestCase):
    def test_crowded_long_divergent_fires_short(self):
        sigs = fade_scores(snap(retail_long_short=2.1, top_position_ls=0.7,
                                funding_rate=0.0006, taker_ratio=0.7), TH)
        kinds = [s["kind"] for s in sigs]
        self.assertIn("fade_retail_long", kinds)
        s = [x for x in sigs if x["kind"] == "fade_retail_long"][0]
        self.assertEqual(s["direction"], "short")
        self.assertGreaterEqual(s["score"], 40)

    def test_crowded_short_fires_long(self):
        sigs = fade_scores(snap(retail_long_short=0.45, top_position_ls=1.6,
                                funding_rate=-0.0006, taker_ratio=1.3), TH)
        s = [x for x in sigs if x["kind"] == "fade_retail_short"]
        self.assertTrue(s)
        self.assertEqual(s[0]["direction"], "long")

    def test_balanced_no_signal(self):
        self.assertEqual(fade_scores(snap(), TH), [])

    def test_crowded_but_smart_money_agrees_weak(self):
        # retail long + top traders also long + positive funding: only crowd+funding count
        sigs = fade_scores(snap(retail_long_short=2.0, top_position_ls=1.8,
                                funding_rate=0.0005, taker_ratio=1.4), TH)
        for s in sigs:
            self.assertLess(s["score"], 60)  # no divergence/taker help


class TestSweepAndFlush(unittest.TestCase):
    def _candles(self):
        ks = [{"ts_ms": i * 900_000, "open": 100.0, "high": 101.0, "low": 99.0,
               "close": 100.0, "volume": 10.0} for i in range(30)]
        return ks

    def test_sweep_high_rejection(self):
        ks = self._candles()
        ks[-1] = {"ts_ms": 29 * 900_000, "open": 100.5, "high": 102.0, "low": 100.0,
                  "close": 100.8, "volume": 50.0}
        sig = detect_sweep(ks, TH)
        self.assertIsNotNone(sig)
        self.assertEqual(sig["kind"], "liquidity_sweep_high")
        self.assertEqual(sig["direction"], "short")

    def test_no_sweep_on_normal_candle(self):
        self.assertIsNone(detect_sweep(self._candles(), TH))

    def test_oi_flush(self):
        snaps = [snap(ts_ms=i * 300_000, open_interest=1000.0) for i in range(60)]
        snaps[-1] = snap(ts_ms=59 * 300_000, open_interest=800.0)  # -20% vs 48 bars ago
        sig = detect_oi_flush(snaps, TH)
        self.assertIsNotNone(sig)
        self.assertEqual(sig["kind"], "oi_flush")


class TestEvaluate(unittest.TestCase):
    def test_lagged_fields_composite(self):
        # retail/taker rows lag one bucket behind OI rows (real Binance behavior);
        # confirmation gate disabled here — this test is about lag-fill only
        th = Thresholds(fade_confirm_sweep_hours=0)
        snaps = [snap(ts_ms=1000, retail_long_short=2.1, top_position_ls=0.7,
                      funding_rate=0.0006, taker_ratio=0.7, open_interest=900.0),
                 snap(ts_ms=2000, retail_long_short=None, top_position_ls=0.7,
                      funding_rate=0.0006, taker_ratio=None, open_interest=1000.0)]
        sigs = evaluate("BTCUSDT", snaps, [], th)
        self.assertTrue(any(s["kind"] == "fade_retail_long" for s in sigs))

    def test_evaluate_combines(self):
        th = Thresholds(fade_confirm_sweep_hours=0)
        snaps = [snap(ts_ms=i * 300_000, retail_long_short=2.1, top_position_ls=0.7,
                      funding_rate=0.0006, taker_ratio=0.7) for i in range(5)]
        sigs = evaluate("BTCUSDT", snaps, [], th)
        self.assertTrue(any(s["kind"] == "fade_retail_long" for s in sigs))
        self.assertTrue(all(s["symbol"] == "BTCUSDT" for s in sigs))


class TestFadeConfirmation(unittest.TestCase):
    """Optimized gate: blind fades suppressed; sweep-confirmed fades fire."""

    def _snaps(self):
        return [snap(ts_ms=i * 300_000, retail_long_short=2.1, top_position_ls=0.7,
                     funding_rate=0.0006, taker_ratio=0.7) for i in range(5)]

    def _klines(self, sweep_at=None):
        ks = [{"ts_ms": i * 900_000, "open": 100.0, "high": 101.0, "low": 99.0,
               "close": 100.0, "volume": 10.0} for i in range(30)]
        if sweep_at is not None:
            ks[sweep_at] = {"ts_ms": sweep_at * 900_000, "open": 100.5, "high": 102.0,
                            "low": 100.0, "close": 100.8, "volume": 50.0}
        return ks

    def test_fade_suppressed_without_sweep(self):
        sigs = evaluate("BTCUSDT", self._snaps(), self._klines(), TH)
        self.assertFalse(any(s["kind"] == "fade_retail_long" for s in sigs))

    def test_fade_fires_with_recent_sweep(self):
        sigs = evaluate("BTCUSDT", self._snaps(), self._klines(sweep_at=29), TH)
        fades = [s for s in sigs if s["kind"] == "fade_retail_long"]
        self.assertTrue(fades)
        self.assertTrue(any("confirmed" in r for r in fades[0]["reasons"]))

    def test_fade_suppressed_with_stale_sweep(self):
        # sweep 10 candles (2.5h) before the last closed candle -> outside 2h window
        sigs = evaluate("BTCUSDT", self._snaps(), self._klines(sweep_at=19), TH)
        self.assertFalse(any(s["kind"] == "fade_retail_long" for s in sigs))

    def test_gate_can_be_disabled(self):
        th = Thresholds(fade_confirm_sweep_hours=0)
        sigs = evaluate("BTCUSDT", self._snaps(), self._klines(), th)
        self.assertTrue(any(s["kind"] == "fade_retail_long" for s in sigs))


class TestLiquidity(unittest.TestCase):
    def test_swings_and_pools(self):
        ks = []
        base = [100, 102, 104, 102, 100, 98, 100, 103, 100, 97, 99, 101, 99, 97, 100, 102, 100, 98, 100, 101]
        for i, p in enumerate(base):
            ks.append({"ts_ms": i * 900_000, "open": float(p), "high": float(p + 1),
                       "low": float(p - 1), "close": float(p), "volume": 100.0})
        swings = swing_points(ks)
        self.assertTrue(any(s["kind"] == "high" for s in swings))
        pools = liquidity_pools(ks)
        self.assertTrue(pools)
        self.assertTrue(all("strength" in p for p in pools))

    def test_clusters_sum_to_oi(self):
        ks = [{"ts_ms": i * 900_000, "open": 100.0, "high": 101.0, "low": 99.0,
               "close": 100.0 + (i % 5), "volume": 10.0} for i in range(50)]
        clusters = estimate_liquidation_clusters(ks, 1000.0)
        total = sum(c["est_open_interest"] for c in clusters)
        self.assertAlmostEqual(total, 1000.0, delta=1.0)


class TestFundingAttach(unittest.TestCase):
    def test_step_function_causal(self):
        rows = [{"ts_ms": 300}, {"ts_ms": 1000}, {"ts_ms": 2000}, {"ts_ms": 3000}]
        funding = [{"funding_time": 500, "funding_rate": 0.001},
                   {"funding_time": 2500, "funding_rate": -0.002}]
        out = attach_funding_step(rows, funding)
        self.assertNotIn("funding_rate", out[0])          # before first settlement: untouched
        self.assertEqual(out[1]["funding_rate"], 0.001)
        self.assertEqual(out[2]["funding_rate"], 0.001)   # last settled, not next
        self.assertEqual(out[3]["funding_rate"], -0.002)


class TestMerge(unittest.TestCase):
    def test_shape_and_merge(self):
        raw_oi = [{"timestamp": 300_000, "sumOpenInterest": "10", "sumOpenInterestValue": "1000"},
                  {"timestamp": 600_000, "sumOpenInterest": "11", "sumOpenInterestValue": "1100"}]
        raw_ls = [{"timestamp": 600_000, "longShortRatio": "2.0", "longAccount": "0.66"}]
        merged = merge_shaped({"oi": shape_rows("oi", raw_oi), "retail": shape_rows("retail", raw_ls)})
        self.assertEqual(len(merged), 2)
        self.assertEqual(merged[1]["open_interest"], 11.0)
        self.assertEqual(merged[1]["retail_long_short"], 2.0)
        self.assertEqual(merged[1]["retail_long_pct"], 66.0)


class TestWhaleFlagging(unittest.TestCase):
    def _trades(self, notionals):
        return [{"notional_usd": float(n)} for n in notionals]

    def test_absolute_threshold(self):
        trades = self._trades([1_000] * 20 + [300_000])
        flagged = flag_whale_trades(trades, threshold_usd=250_000)
        self.assertEqual([t["notional_usd"] for t in flagged], [300_000.0])

    def test_adaptive_median_rule_with_floor(self):
        # median $2k -> adaptive cutoff floored at $100k; $150k print flags, $50k does not
        trades = self._trades([2_000] * 21 + [150_000, 50_000])
        flagged = flag_whale_trades(trades, threshold_usd=250_000)
        self.assertEqual([t["notional_usd"] for t in flagged], [150_000.0])

    def test_empty(self):
        self.assertEqual(flag_whale_trades([], 250_000), [])


class TestStore(unittest.TestCase):
    def test_upsert_merge_and_signal_dedupe(self):
        with tempfile.TemporaryDirectory() as d:
            st = Store(Path(d) / "t.db")
            st.upsert_snapshots("BTCUSDT", [{"ts_ms": 1000, "open_interest": 5.0}])
            st.upsert_snapshots("BTCUSDT", [{"ts_ms": 1000, "retail_long_short": 2.0}])
            row = st.latest_snapshot("BTCUSDT")
            self.assertEqual(row["open_interest"], 5.0)      # preserved
            self.assertEqual(row["retail_long_short"], 2.0)  # merged
            sig = {"ts_ms": 1000, "symbol": "BTCUSDT", "kind": "fade_retail_long",
                   "direction": "short", "score": 80.0, "reasons": ["x"], "price_at_signal": 100.0}
            self.assertTrue(st.insert_signal(sig))
            self.assertFalse(st.insert_signal(sig))  # dedupe within cooldown bucket
            st.close()
            conn = sqlite3.connect(Path(d) / "t.db")
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM signals").fetchone()[0], 1)


from tracker.tradeplan import atr, generate_trade_plan


def _klines(n=60, base=100.0, drift=0.0):
    ks = []
    for i in range(n):
        c = base + drift * i + (0.5 if i % 2 else -0.5)
        ks.append({"ts_ms": i * 900_000, "open": c, "high": c + 1.0, "low": c - 1.0,
                   "close": c, "volume": 100.0})
    return ks


class TestTradePlan(unittest.TestCase):
    def test_atr_value(self):
        ks = _klines()
        a = atr(ks)
        self.assertIsNotNone(a)
        self.assertGreater(a, 1.0)

    def test_short_plan_geometry(self):
        # staged profile explicitly (the default is now high-winrate; see below)
        ks = _klines()
        plan = generate_trade_plan(symbol="BTCUSDT", direction="short", entry_price=100.0,
                                   klines=ks, account_size=10_000, risk_pct=1.0,
                                   signal_kind="fade_retail_long", score=70,
                                   high_winrate=False, stop_mult=1.0)
        self.assertGreater(plan["stop_loss"], plan["entry_price"])       # stop above entry
        prices = [t["price"] for t in plan["take_profits"]]
        self.assertEqual(len(prices), 3)
        self.assertTrue(all(p < 100.0 for p in prices))
        self.assertEqual(prices, sorted(prices, reverse=True))           # descending TPs
        self.assertAlmostEqual(plan["risk_amount"], 100.0, places=2)     # 1% of 10k
        self.assertGreater(plan["qty"], 0)
        self.assertAlmostEqual(plan["notional_usd"], plan["qty"] * 100.0, places=2)
        trs = [t["r_multiple"] for t in plan["take_profits"]]
        self.assertEqual(trs, sorted(trs))                               # R grows TP1->TP3
        self.assertGreaterEqual(trs[0], 0.5)

    def test_long_plan_geometry(self):
        ks = _klines()
        plan = generate_trade_plan(symbol="ETHUSDT", direction="long", entry_price=100.0, klines=ks,
                                   high_winrate=False, stop_mult=1.0)
        self.assertLess(plan["stop_loss"], plan["entry_price"])
        prices = [t["price"] for t in plan["take_profits"]]
        self.assertTrue(all(p > 100.0 for p in prices))
        self.assertEqual(prices, sorted(prices))                         # ascending TPs

    def test_short_history_fallback(self):
        plan = generate_trade_plan(symbol="SOLUSDT", direction="short", entry_price=50.0, klines=[],
                                   high_winrate=False, stop_mult=1.0)
        self.assertGreater(plan["stop_loss"], 50.0)
        self.assertEqual(len(plan["take_profits"]), 3)
        self.assertTrue(all(t["price"] < 50.0 for t in plan["take_profits"]))

    def test_min_risk_floor_widens_stop(self):
        # near-flat candles: ATR ~0.2 on a $100 coin -> structure risk ~$0.20,
        # floored to 1% of entry = $1.00 unless disabled
        ks = [{"ts_ms": i * 900_000, "open": 100.0, "high": 100.1, "low": 99.9,
               "close": 100.0, "volume": 10.0} for i in range(40)]
        plan = generate_trade_plan(symbol="BTCUSDT", direction="short", entry_price=100.0, klines=ks,
                                   stop_mult=1.0)
        self.assertAlmostEqual(plan["risk_distance"], 1.0, places=6)
        self.assertAlmostEqual(plan["stop_loss"], 101.0, places=6)
        self.assertTrue(any("min 1.0%" in r for r in plan["reasons"]))
        plan_off = generate_trade_plan(symbol="BTCUSDT", direction="short", entry_price=100.0,
                                       klines=ks, min_risk_pct=0, stop_mult=1.0)
        self.assertLess(plan_off["risk_distance"], 1.0)

    def test_high_winrate_profile_geometry(self):
        # default profile: floor 1% -> stop x2 (=2% risk), 80% @ +0.4R, 20% @ +1.2R
        ks = [{"ts_ms": i * 900_000, "open": 100.0, "high": 100.1, "low": 99.9,
               "close": 100.0, "volume": 10.0} for i in range(40)]
        plan = generate_trade_plan(symbol="BTCUSDT", direction="short", entry_price=100.0, klines=ks)
        self.assertEqual(plan["exit_profile"], "high_winrate")
        self.assertAlmostEqual(plan["risk_distance"], 2.0, places=6)
        self.assertAlmostEqual(plan["stop_loss"], 102.0, places=6)
        self.assertEqual(len(plan["take_profits"]), 2)
        self.assertAlmostEqual(plan["take_profits"][0]["price"], 99.2, places=6)
        self.assertAlmostEqual(plan["take_profits"][1]["price"], 97.6, places=6)
        self.assertEqual([t["exit_pct"] for t in plan["take_profits"]], [80, 20])
        self.assertEqual([t["r_multiple"] for t in plan["take_profits"]], [0.4, 1.2])
        long_plan = generate_trade_plan(symbol="BTCUSDT", direction="long", entry_price=100.0, klines=ks)
        self.assertAlmostEqual(long_plan["stop_loss"], 98.0, places=6)
        self.assertAlmostEqual(long_plan["take_profits"][0]["price"], 100.8, places=6)
        self.assertAlmostEqual(long_plan["take_profits"][1]["price"], 102.4, places=6)


from tracker.backtest import generate_events, simulate_trade


def _candle(i, o, h, l, c):
    return {"ts_ms": i * 900_000, "open": o, "high": h, "low": l, "close": c, "volume": 1.0}


PLAN_LONG = {"stop_loss": 90.0, "risk_distance": 10.0,
             "take_profits": [{"price": 110.0, "r_multiple": 1.0, "exit_pct": 50},
                              {"price": 120.0, "r_multiple": 2.0, "exit_pct": 30},
                              {"price": 130.0, "r_multiple": 3.0, "exit_pct": 20}]}


class TestBacktestMechanics(unittest.TestCase):
    def test_tp1_then_stop(self):
        ks = [_candle(0, 100, 101, 99, 100),      # entry candle
              _candle(1, 100, 111, 99, 110),      # hits TP1 (+1R on 50%)
              _candle(2, 110, 111, 89, 95)]       # stop out remainder (-1R on 50%)
        ev = {"symbol": "BTCUSDT", "kind": "fade_retail_short", "direction": "short", "score": 70, "ts_ms": 0}
        # use long plan mirrored: flip via long direction against PLAN_LONG
        ev["direction"] = "long"
        t = simulate_trade(ev, ks, 0, PLAN_LONG, cost_pct=0.0012)
        self.assertEqual(t["tp_hits"], 1)
        self.assertEqual(t["exit_reason"], "stop")
        self.assertAlmostEqual(t["r_gross"], 0.0, places=3)          # 0.5*1 + 0.5*-1
        self.assertAlmostEqual(t["cost_r"], 0.012, places=4)          # 0.12% of 100 / 10R
        self.assertAlmostEqual(t["r_net"], -0.012, places=3)

    def test_stop_first_same_candle_conservative(self):
        ks = [_candle(0, 100, 115, 85, 100)]  # touches both TP1 and SL -> SL fills, no TP credit
        ev = {"symbol": "BTCUSDT", "kind": "x", "direction": "long", "score": 50, "ts_ms": 0}
        t = simulate_trade(ev, ks, 0, PLAN_LONG)
        self.assertEqual(t["tp_hits"], 0)
        self.assertEqual(t["exit_reason"], "stop")
        self.assertAlmostEqual(t["r_gross"], -1.0, places=3)

    def test_event_dedupe_bucket(self):
        snaps = []
        for i in range(10):  # 5m apart; crowded-long setup sustained
            snaps.append({"ts_ms": i * 300_000, "retail_long_short": 2.2, "retail_long_pct": 69.0,
                          "top_position_ls": 0.7, "top_account_ls": 1.2, "taker_ratio": 0.6,
                          "funding_rate": 0.0006, "open_interest": 1000.0, "mark_price": 100.0})
        events = generate_events("BTCUSDT", snaps, [], Thresholds(fade_confirm_sweep_hours=0))
        fade = [e for e in events if e["kind"] == "fade_retail_long"]
        # 10 snapshots = 50 min -> buckets of 15m: at most 4 firings (t=0,15,30,45m buckets)
        self.assertTrue(1 <= len(fade) <= 4)
        self.assertTrue(all(e["direction"] == "short" for e in fade))

    def test_event_sweep_confirmation_gate(self):
        # crowded-long snapshots; klines carry a sweep_high at candle 25 (ts=22.5M)
        def snaps_from(ts0, n=10):
            return [{"ts_ms": ts0 + i * 300_000, "retail_long_short": 2.2, "retail_long_pct": 69.0,
                     "top_position_ls": 0.7, "top_account_ls": 1.2, "taker_ratio": 0.6,
                     "funding_rate": 0.0006, "open_interest": 1000.0, "mark_price": 100.0}
                    for i in range(n)]
        ks = [{"ts_ms": i * 900_000, "open": 100.0, "high": 101.0, "low": 99.0,
               "close": 100.0, "volume": 10.0} for i in range(40)]
        ks[25] = {"ts_ms": 25 * 900_000, "open": 100.5, "high": 102.0, "low": 100.0,
                  "close": 100.8, "volume": 50.0}
        th = Thresholds()  # confirmation on (2h)
        after = generate_events("BTCUSDT", snaps_from(25 * 900_000), ks, th)
        self.assertTrue(any(e["kind"] == "fade_retail_long" for e in after))
        before = generate_events("BTCUSDT", snaps_from(0), ks, th)
        self.assertFalse(any(e["kind"] == "fade_retail_long" for e in before))


class TestEntryAlerts(unittest.TestCase):
    def _plan(self):
        return {"symbol": "BTCUSDT", "direction": "short", "entry_price": 100.0,
                "stop_loss": 104.0, "risk_distance": 4.0,
                "take_profits": [{"price": 98.0}, {"price": 95.0}],
                "account_size": 10_000.0, "risk_pct": 1.0, "risk_amount": 100.0,
                "qty": 25.0, "notional_usd": 2500.0, "reasons": []}

    def test_state_machine_init_fire_no_refire_rearm(self):
        # entry 100, risk 4 -> zone [99,101], re-arm beyond 102 / below 98
        with tempfile.TemporaryDirectory() as d:
            st = Store(Path(d) / "t.db")
            pid = st.save_trade_plan(self._plan())
            self.assertTrue(pid)
            seq = [(100.0, 0),   # first sight at entry: init only, no fire
                   (105.0, 0),   # moved away: re-arms
                   (100.5, 1),   # back in zone: fires
                   (99.5, 0),    # still in zone: no re-fire
                   (104.0, 0),   # leaves zone: re-arms
                   (99.9, 1)]    # returns: fires again
            for i, (px, expected) in enumerate(seq):
                fired = check_entry_alerts(st, {"BTCUSDT": px}, 1_000_000 + i * 60_000)
                self.assertEqual(len(fired), expected, f"step {i} price {px}")
                if fired:
                    self.assertEqual(fired[0]["kind"], "entry_hit")
                    self.assertIn("BTCUSDT", fired[0]["message"])
            alerts = st.recent_alerts()
            self.assertEqual(len(alerts), 2)
            self.assertEqual(st.unread_alert_count(), 2)
            st.mark_alerts_read([alerts[0]["id"]])
            self.assertEqual(st.unread_alert_count(), 1)
            st.mark_alerts_read()
            self.assertEqual(st.unread_alert_count(), 0)
            st.close()

    def test_delete_saved_plan_cleans_watch_state_keeps_alerts(self):
        with tempfile.TemporaryDirectory() as d:
            st = Store(Path(d) / "t.db")
            pid = st.save_trade_plan(self._plan())
            st.set_alert_state(f"plan:{pid}:entry", True, 1_000)
            self.assertTrue(st.insert_alert({
                "ts_ms": 1_000, "plan_id": pid, "symbol": "BTCUSDT", "kind": "entry_hit",
                "direction": "short", "level_price": 100.0, "trigger_price": 100.0,
                "message": "test", "dedupe_key": "test-del"}))
            self.assertTrue(st.delete_trade_plan(pid))
            self.assertEqual(st.plans_for_watch(), [])
            self.assertIsNone(st.get_alert_state(f"plan:{pid}:entry"))
            self.assertEqual(len(st.recent_alerts()), 1)  # fired alerts stay as history
            self.assertFalse(st.delete_trade_plan(pid))   # already gone
            st.close()

    def test_no_price_no_fire(self):
        with tempfile.TemporaryDirectory() as d:
            st = Store(Path(d) / "t.db")
            st.save_trade_plan(self._plan())
            self.assertEqual(check_entry_alerts(st, {}, 1_000_000), [])
            self.assertEqual(check_entry_alerts(st, {"ETHUSDT": 100.0}, 1_000_000), [])
            st.close()


if __name__ == "__main__":
    unittest.main()
