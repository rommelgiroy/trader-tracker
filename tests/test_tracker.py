import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from tracker.collector import attach_funding_step, flag_whale_trades, merge_shaped, shape_rows
from tracker.config import Config, Thresholds
from tracker.db import Store
from tracker.liquidity import (build_liquidation_heatmap, estimate_liquidation_clusters,
                              liquidity_pools, swing_points)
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

    def test_features_logged(self):
        sigs = fade_scores(snap(retail_long_short=2.1, top_position_ls=0.7,
                                funding_rate=0.0006, taker_ratio=0.7), TH)
        s = [x for x in sigs if x["kind"] == "fade_retail_long"][0]
        f = s["features"]
        self.assertGreater(f["crowd_score"], 0)
        self.assertGreater(f["funding_score"], 0)
        self.assertGreater(f["divergence_score"], 0)
        self.assertGreater(f["taker_score"], 0)
        self.assertEqual(f["retail_long_short"], 2.1)
        self.assertEqual(f["taker_ratio"], 0.7)

    def test_required_components_gate(self):
        # crowd+funding only (top traders agree, takers chase): baseline may
        # score, but requiring divergence+taker must suppress it entirely
        crowded_only = snap(retail_long_short=2.1, top_position_ls=1.8,
                            funding_rate=0.0006, taker_ratio=1.4)
        th_req = Thresholds(fade_required_components=("crowd", "divergence", "taker"))
        self.assertEqual(fade_scores(crowded_only, th_req), [])
        full = snap(retail_long_short=2.1, top_position_ls=0.7,
                    funding_rate=0.0006, taker_ratio=0.7)
        sigs = fade_scores(full, th_req)
        self.assertTrue(any(s["kind"] == "fade_retail_long" for s in sigs))

    def test_required_components_unknown_raises(self):
        with self.assertRaises(ValueError):
            fade_scores(snap(), Thresholds(fade_required_components=("bogus",)))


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

    def test_sweep_features_and_v2_gate(self):
        # prior candles: high=101 low=99 close=100 -> ATR(14)=2.0
        # strong sweep: wick to 102 (1.0 penetration = 0.5 ATR), close 100.8
        # on a 100..102 candle -> rejection (102-100.8)/2 = 0.6
        ks = self._candles()
        ks[-1] = {"ts_ms": 29 * 900_000, "open": 100.5, "high": 102.0, "low": 100.0,
                  "close": 100.8, "volume": 50.0}
        sig = detect_sweep(ks, TH)
        self.assertIsNotNone(sig)
        f = sig["features"]
        self.assertEqual(f["swept_level"], 101.0)
        self.assertAlmostEqual(f["penetration_atr"], 0.5, places=3)
        self.assertAlmostEqual(f["rejection_strength"], 0.6, places=3)
        th_v2 = Thresholds(sweep_v2_min_penetration_atr=0.25,
                           sweep_v2_min_rejection_strength=0.5)
        self.assertIsNotNone(detect_sweep(ks, th_v2))  # strong sweep passes v2

        # weak sweep: wick 101.2 (0.2 = 0.1 ATR), close 100.9 -> rejection 0.25
        ks[-1] = {"ts_ms": 29 * 900_000, "open": 100.5, "high": 101.2, "low": 100.0,
                  "close": 100.9, "volume": 50.0}
        self.assertIsNotNone(detect_sweep(ks, TH))       # baseline still fires
        self.assertIsNone(detect_sweep(ks, th_v2))       # v2 rejects it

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


class TestLiquidationHeatmap(unittest.TestCase):
    def _series(self, n=200, oi=1000.0):
        ks, px = [], 100.0
        for i in range(n):
            px *= 1.001  # slow uptrend 100 -> ~122
            ks.append({"ts_ms": i * 900_000, "open": px, "high": px * 1.002,
                       "low": px * 0.998, "close": px, "volume": 50.0})
        snaps = [{"ts_ms": i * 900_000, "open_interest": oi} for i in range(0, n, 3)]
        return ks, snaps

    def test_grid_shape_and_oi_totals(self):
        from tracker.liquidity import build_liquidation_heatmap
        ks, snaps = self._series()
        hm = build_liquidation_heatmap(ks, snaps, window_hours=48, price_bins=40, leverage=20)
        self.assertTrue(hm["times"])
        self.assertEqual(len(hm["prices"]), 40)
        self.assertEqual(len(hm["grid_long"]), len(hm["times"]))
        self.assertEqual(len(hm["grid_short"]), len(hm["times"]))
        self.assertEqual(len(hm["closes"]), len(hm["times"]))
        self.assertTrue(all(len(r) == 40 for r in hm["grid_long"] + hm["grid_short"]))
        # scaled to OI notional: per-bucket long+short ≈ OI × close
        total_last = sum(hm["grid_long"][-1]) + sum(hm["grid_short"][-1])
        self.assertAlmostEqual(total_last, 1000.0 * hm["closes"][-1], delta=1.0)
        # long heat sits below price, short heat above (latest bucket)
        prices = hm["prices"]
        long_idx = max(range(40), key=lambda i: hm["grid_long"][-1][i])
        short_idx = max(range(40), key=lambda i: hm["grid_short"][-1][i])
        self.assertLess(prices[long_idx], hm["closes"][-1])
        self.assertGreater(prices[short_idx], hm["closes"][-1])

    def test_burnoff_on_sweep(self):
        from tracker.liquidity import build_liquidation_heatmap
        ks, snaps = self._series(n=120)
        # find a long-heat bin in a mid bucket, then crash through it with a wick
        hm0 = build_liquidation_heatmap(ks, snaps, window_hours=30, price_bins=40, leverage=10)
        mid = len(hm0["times"]) // 2
        hot = max(range(40), key=lambda i: hm0["grid_long"][mid][i])
        self.assertGreater(hm0["grid_long"][mid][hot], 0)
        crash_price = hm0["prices"][hot]
        n = len(ks)
        ks2 = ks + [{"ts_ms": n * 900_000, "open": crash_price * 1.01,
                     "high": crash_price * 1.02, "low": crash_price * 0.99,
                     "close": crash_price * 1.005, "volume": 1.0}]
        snaps2 = snaps + [{"ts_ms": n * 900_000, "open_interest": 1000.0}]
        hm = build_liquidation_heatmap(ks2, snaps2, window_hours=30, price_bins=40, leverage=10)
        # grid geometry may shift with the crash candle; check the bin nearest
        # the crash price in the final bucket is burned to (near) zero relative
        # to the pre-crash hot value at the same price level.
        j = min(range(len(hm["prices"])), key=lambda i: abs(hm["prices"][i] - crash_price))
        self.assertLess(hm["grid_long"][-1][j], hm0["grid_long"][mid][hot] * 0.5)

    def test_empty_inputs(self):
        from tracker.liquidity import build_liquidation_heatmap
        hm = build_liquidation_heatmap([], [])
        self.assertEqual(hm["times"], [])
        self.assertEqual(hm["grid_long"], [])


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
    def test_ccxt_symbol_conversions(self):
        from tracker.ccxt_client import (hyperliquid_symbol, to_ccxt_symbol,
                                         to_legacy_symbol)
        self.assertEqual(to_ccxt_symbol("BTCUSDT"), "BTC/USDT:USDT")
        self.assertEqual(to_ccxt_symbol("BTC/USDT:USDT"), "BTC/USDT:USDT")
        self.assertEqual(to_legacy_symbol("BTC/USDT:USDT"), "BTCUSDT")
        self.assertEqual(to_legacy_symbol("ETH/USDT:USDT"), "ETHUSDT")
        self.assertEqual(hyperliquid_symbol("BTCUSDT"), "BTC/USDC:USDC")
        self.assertEqual(to_legacy_symbol(to_ccxt_symbol("SOLUSDT")), "SOLUSDT")

    def test_ccxt_row_normalizers(self):
        from tracker.ccxt_client import _norm_ohlcv, _norm_trade
        ks = _norm_ohlcv([[1000, 1.0, 2.0, 0.5, 1.5, 10.0]])
        self.assertEqual(ks, [{"ts_ms": 1000, "open": 1.0, "high": 2.0,
                               "low": 0.5, "close": 1.5, "volume": 10.0}])
        t = _norm_trade({"timestamp": 5, "price": 100.0, "amount": 2.0, "id": "42",
                         "side": "buy", "info": {"m": True}}, "BTCUSDT")
        self.assertEqual(t["notional_usd"], 200.0)
        self.assertTrue(t["is_buyer_maker"])
        self.assertEqual(t["agg_trade_id"], 42)
        t2 = _norm_trade({"timestamp": 6, "price": 50.0, "amount": 1.0, "id": "7",
                          "side": "sell", "info": {}}, "BTCUSDT")
        self.assertTrue(t2["is_buyer_maker"])  # sell-side taker -> buyer was maker

    def test_order_book_normalizer(self):
        from tracker.ccxt_client import _norm_order_book
        # deliberately unsorted inputs; normalizer must sort + accumulate
        book = _norm_order_book(
            {"bids": [[99.0, 1.0], [100.0, 2.0]], "asks": [[102.0, 1.0], [101.0, 3.0]],
             "timestamp": 1234, "nonce": 7}, "BTCUSDT", "binanceusdm")
        self.assertEqual([b["price"] for b in book["bids"]], [100.0, 99.0])
        self.assertEqual([a["price"] for a in book["asks"]], [101.0, 102.0])
        self.assertEqual(book["bids"][0]["notional"], 200.0)
        self.assertEqual(book["bids"][1]["cumulative"], 299.0)   # 200 + 99
        self.assertEqual(book["asks"][1]["cumulative"], 405.0)   # 303 + 102
        self.assertEqual(book["best_bid"], 100.0)
        self.assertEqual(book["best_ask"], 101.0)
        self.assertEqual(book["spread"], 1.0)
        self.assertAlmostEqual(book["mid_price"], 100.5)
        self.assertAlmostEqual(book["imbalance_pct"], 299.0 / 704.0 * 100, places=2)
        self.assertEqual(book["walls_bids"][0]["price"], 100.0)  # largest notional
        self.assertEqual(book["walls_asks"][0]["price"], 101.0)
        self.assertEqual(book["timestamp"], 1234)
        empty = _norm_order_book({"bids": [], "asks": []}, "BTCUSDT", "bybit")
        self.assertIsNone(empty["best_bid"])
        self.assertIsNone(empty["imbalance_pct"])

    def test_book_applier_snapshot_bridge_and_gap(self):
        from tracker.book_stream import BookApplier
        ap = BookApplier("BTCUSDT")
        # events arriving before seeding are buffered, not applied
        self.assertEqual(ap.feed_event({"U": 98, "u": 100, "pu": 97,
                                        "b": [["100", "5"]], "a": []}), "buffered")
        self.assertEqual(ap.feed_event({"U": 101, "u": 103, "pu": 100,
                                        "b": [["100", "0"], ["99", "2"]],
                                        "a": [["101", "3"]]}), "buffered")
        self.assertTrue(ap.seed(100, [["100", "1"], ["98", "4"]], [["101", "1"]]))
        self.assertTrue(ap.synced)
        self.assertEqual(ap.last_update_id, 103)
        self.assertNotIn(100.0, ap.bids)          # qty=0 removed the level
        self.assertEqual(ap.bids[99.0], 2.0)
        self.assertEqual(ap.asks[101.0], 3.0)
        # chained event applies; a pu mismatch reports a gap for resync
        self.assertEqual(ap.feed_event({"U": 104, "u": 104, "pu": 103,
                                        "b": [], "a": []}), "applied")
        self.assertEqual(ap.feed_event({"U": 106, "u": 106, "pu": 105,
                                        "b": [], "a": []}), "gap")
        book = ap.book()
        self.assertEqual(book["best_bid"], 99.0)
        self.assertEqual(book["best_ask"], 101.0)
        self.assertEqual(book["nonce"], 104)

    def test_book_applier_seed_without_bridge_fails(self):
        from tracker.book_stream import BookApplier
        ap = BookApplier("BTCUSDT")
        self.assertFalse(ap.seed(100, [["100", "1"]], [["101", "1"]]))  # no buffered events
        ap2 = BookApplier("BTCUSDT")
        ap2.feed_event({"U": 105, "u": 106, "pu": 104, "b": [], "a": []})
        self.assertFalse(ap2.seed(100, [["100", "1"]], [["101", "1"]]))  # U too far ahead

    def test_norm_agg_trade_side(self):
        from tracker.book_stream import norm_agg_trade
        buy = norm_agg_trade({"a": 1, "p": "100.5", "q": "2", "T": 1234, "m": False})
        self.assertEqual(buy["side"], "buy")       # taker bought
        self.assertEqual(buy["notional"], 201.0)
        sell = norm_agg_trade({"a": 2, "p": "100", "q": "1", "T": 1235, "m": True})
        self.assertEqual(sell["side"], "sell")     # buyer was maker -> taker sold
        self.assertTrue(sell["is_buyer_maker"])
        self.assertIsNone(norm_agg_trade({"p": None, "q": "1"}))

    def test_shape_and_merge(self):
        raw_oi = [{"timestamp": 300_000, "sumOpenInterest": "10", "sumOpenInterestValue": "1000"},
                  {"timestamp": 600_000, "sumOpenInterest": "11", "sumOpenInterestValue": "1100"}]
        raw_ls = [{"timestamp": 600_000, "longShortRatio": "2.0", "longAccount": "0.66"}]
        merged = merge_shaped({"oi": shape_rows("oi", raw_oi), "retail": shape_rows("retail", raw_ls)})
        self.assertEqual(len(merged), 2)
        self.assertEqual(merged[1]["open_interest"], 11.0)
        self.assertEqual(merged[1]["retail_long_short"], 2.0)
        self.assertEqual(merged[1]["retail_long_pct"], 66.0)


class TestBookFeedLifecycle(unittest.IsolatedAsyncioTestCase):
    async def test_resubscribe_during_unsubscribe_gets_fresh_feed(self):
        # Regression: unsubscribe used to await task cancellation BEFORE
        # popping the feed, so a reload-time subscribe joined the dying
        # feed, was orphaned when it was popped, and never got data again.
        import asyncio
        from tracker.book_stream import BookFeedManager

        mgr = BookFeedManager()

        async def fake_run(self_, feed):  # never connects; just parks
            await asyncio.sleep(3600)
        mgr._run = fake_run.__get__(mgr, BookFeedManager)

        q1: asyncio.Queue = asyncio.Queue()
        feed1 = await mgr.subscribe("ETHUSDT", q1)
        await mgr.unsubscribe("ETHUSDT", q1)
        q2: asyncio.Queue = asyncio.Queue()
        feed2 = await mgr.subscribe("ETHUSDT", q2)  # immediately, mid-cancellation
        self.assertIsNot(feed2, feed1)
        self.assertIn(q2, feed2.subscribers)
        self.assertIs(mgr._feeds["ETHUSDT"], feed2)
        await mgr.unsubscribe("ETHUSDT", q2)
        await asyncio.sleep(0)  # let cancellations land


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


from tracker.backtest import (apply_entry_confirm, ema_series, filter_disabled_kinds,
                              find_retest_entry, generate_events, simulate_trade, trend_gate_ok)
from tracker.backtest_long import sweep_events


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


    def test_simulate_trade_logs_features_and_excursions(self):
        ks = [_candle(0, 100, 104, 96, 102),     # entry candle: MFE +0.4R, MAE -0.4R raw
              _candle(1, 102, 111, 101, 110)]     # TP1 (+1R) hit on 2nd candle
        ev = {"symbol": "BTCUSDT", "kind": "liquidity_sweep_low", "direction": "long",
              "score": 70, "ts_ms": 0,
              "features": {"penetration_atr": 0.5, "rejection_strength": 0.6,
                           "crowd_score": None}}
        t = simulate_trade(ev, ks, 0, PLAN_LONG, cost_pct=0.0012)
        self.assertEqual(t["penetration_atr"], 0.5)
        self.assertEqual(t["rejection_strength"], 0.6)
        self.assertIsNone(t["crowd_score"])       # inapplicable features stay None
        self.assertIsNone(t["retail_long_short"])
        self.assertEqual(t["time_to_tp1_candles"], 2)
        self.assertAlmostEqual(t["mfe_r"], 1.1, places=3)
        self.assertAlmostEqual(t["mae_r"], -0.4, places=3)
        self.assertAlmostEqual(t["risk_pct_of_entry"], 10.0, places=3)

    def test_generate_events_fade_require_gate(self):
        # crowd+funding only (top agrees, takers chase the crowd): baseline
        # fade confirms off the sweep; requiring divergence/taker suppresses it
        def snaps_from(ts0, n=10):
            return [{"ts_ms": ts0 + i * 300_000, "retail_long_short": 2.2, "retail_long_pct": 69.0,
                     "top_position_ls": 1.8, "top_account_ls": 1.2, "taker_ratio": 1.4,
                     "funding_rate": 0.0006, "open_interest": 1000.0, "mark_price": 100.0}
                    for i in range(n)]
        ks = [{"ts_ms": i * 900_000, "open": 100.0, "high": 101.0, "low": 99.0,
               "close": 100.0, "volume": 10.0} for i in range(40)]
        ks[25] = {"ts_ms": 25 * 900_000, "open": 100.5, "high": 102.0, "low": 100.0,
                  "close": 100.8, "volume": 50.0}
        base = generate_events("BTCUSDT", snaps_from(25 * 900_000), ks, Thresholds())
        th_req = Thresholds(fade_required_components=("crowd", "divergence", "taker"))
        req = generate_events("BTCUSDT", snaps_from(25 * 900_000), ks, th_req)
        self.assertTrue(any(e["kind"] == "fade_retail_long" for e in base))
        self.assertFalse(any(e["kind"] == "fade_retail_long" for e in req))
        # events carry feature dicts for trade logging
        fade_ev = [e for e in base if e["kind"] == "fade_retail_long"][0]
        self.assertIn("crowd_score", fade_ev["features"])
        self.assertIn("sweep_age_hours", fade_ev["features"])


class TestExperimentConfig(unittest.TestCase):
    def test_thresholds_parse_experiment_keys(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "c.toml"
            p.write_text(
                '[collector]\nsymbols = ["BTCUSDT"]\n[thresholds]\n'
                'fade_required_components = ["crowd", "Divergence", "taker"]\n'
                'sweep_v2_min_penetration_atr = 0.25\n'
                'sweep_v2_min_rejection_strength = 0.5\n'
                '[storage]\ndb_path = "x.db"\n')
            cfg = Config.load(p)
            self.assertEqual(cfg.thresholds.fade_required_components,
                             ("crowd", "divergence", "taker"))
            self.assertEqual(cfg.thresholds.sweep_v2_min_penetration_atr, 0.25)
            self.assertEqual(cfg.thresholds.sweep_v2_min_rejection_strength, 0.5)

    def test_defaults_preserve_live_behavior(self):
        th = Thresholds()
        self.assertEqual(th.fade_required_components, ())
        self.assertEqual(th.sweep_v2_min_penetration_atr, 0.0)
        self.assertEqual(th.sweep_v2_min_rejection_strength, 0.0)


class TestExperiment2Mechanics(unittest.TestCase):
    def test_time_stop_exits_when_tp1_not_hit(self):
        ks = [_candle(0, 100, 101, 99, 100),
              _candle(1, 100, 102, 99, 101),   # elapsed 2, no TP1 (110) -> time-stop at close 101
              _candle(2, 101, 115, 100, 114)]  # would have hit TP1; must not be reached
        ev = {"symbol": "BTCUSDT", "kind": "liquidity_sweep_low", "direction": "long",
              "score": 70, "ts_ms": 0}
        t = simulate_trade(ev, ks, 0, PLAN_LONG, time_stop_candles=2)
        self.assertEqual(t["exit_reason"], "time_stop")
        self.assertEqual(t["hold_candles"], 2)
        self.assertEqual(t["tp_hits"], 0)
        self.assertAlmostEqual(t["r_gross"], 0.1, places=3)  # (101-100)/10

    def test_time_stop_does_not_exit_after_tp1(self):
        ks = [_candle(0, 100, 101, 99, 100),
              _candle(1, 100, 111, 99, 110),   # TP1 hit
              _candle(2, 110, 111, 109, 110),
              _candle(3, 110, 111, 109, 110)]  # time-stop window passes with TP1 already hit
        ev = {"symbol": "BTCUSDT", "kind": "x", "direction": "long", "score": 50, "ts_ms": 0}
        t = simulate_trade(ev, ks, 0, PLAN_LONG, max_hold=4, time_stop_candles=2)
        self.assertNotEqual(t["exit_reason"], "time_stop")
        self.assertEqual(t["tp_hits"], 1)

    def test_entry_confirm_helper(self):
        # signal candle idx0 swept high 101 (short); candles 1.. are confirmations
        ks = [_candle(0, 100, 102, 100, 100.8),
              _candle(1, 100.8, 101, 100, 100.5),   # closes back inside (<101): pass
              _candle(2, 100.5, 101, 99, 100.4),    # also inside
              _candle(3, 100.4, 100.6, 99, 100.3)]
        self.assertEqual(apply_entry_confirm(ks, 0, 101.0, "short", 1), 2)
        self.assertEqual(apply_entry_confirm(ks, 0, 101.0, "short", 2), 3)
        ks[1] = _candle(1, 100.8, 102, 100, 101.5)  # closes back above level: fail
        self.assertIsNone(apply_entry_confirm(ks, 0, 101.0, "short", 1))
        # long mirror: close (100.5) must stay above a swept low of 101 -> fails
        ks[1] = _candle(1, 100.8, 101, 97, 100.5)
        self.assertIsNone(apply_entry_confirm(ks, 0, 101.0, "long", 1))
        self.assertEqual(apply_entry_confirm(ks, 0, 100.0, "long", 1), 2)

    def test_level_touches_feature_and_gate(self):
        # prior highs all 101 -> swept level touched by 20 candles
        ks = [{"ts_ms": i * 900_000, "open": 100.0, "high": 101.0, "low": 99.0,
               "close": 100.0, "volume": 10.0} for i in range(30)]
        ks[-1] = {"ts_ms": 29 * 900_000, "open": 100.5, "high": 102.0, "low": 100.0,
                  "close": 100.8, "volume": 50.0}
        sig = detect_sweep(ks, TH)
        self.assertEqual(sig["features"]["level_touches"], 20)
        self.assertIsNotNone(detect_sweep(ks, Thresholds(sweep_min_level_touches=3)))
        # isolated high: only the max itself touches the level
        ks2 = [{"ts_ms": i * 900_000, "open": 100.0, "high": 100.0, "low": 99.0,
                "close": 100.0, "volume": 10.0} for i in range(30)]
        ks2[28]["high"] = 101.0
        ks2[-1].update({"high": 102.0, "low": 100.0, "close": 100.8})
        sig2 = detect_sweep(ks2, TH)
        self.assertIsNotNone(sig2)
        self.assertEqual(sig2["features"]["level_touches"], 1)
        self.assertIsNone(detect_sweep(ks2, Thresholds(sweep_min_level_touches=2)))

    def test_trend_gate_ok(self):
        self.assertTrue(trend_gate_ok("long", True, "with"))
        self.assertFalse(trend_gate_ok("long", False, "with"))
        self.assertTrue(trend_gate_ok("short", False, "with"))
        self.assertFalse(trend_gate_ok("short", True, "with"))
        self.assertTrue(trend_gate_ok("long", False, "against"))
        self.assertTrue(trend_gate_ok("short", True, "against"))
        self.assertTrue(trend_gate_ok("long", None, "with"))   # warmup passes
        self.assertTrue(trend_gate_ok("long", True, None))
        with self.assertRaises(ValueError):
            trend_gate_ok("long", True, "bogus")

    def test_ema_series(self):
        out = ema_series([100.0, 110.0, 110.0], period=100)
        self.assertEqual(out[0], 100.0)
        self.assertGreater(out[1], 100.0)
        self.assertGreater(out[2], out[1])

    def test_find_retest_entry(self):
        ks = [_candle(0, 100, 102, 100, 100.8),   # signal: swept high 101
              _candle(1, 100.5, 100.9, 99, 100.2),
              _candle(2, 100.2, 101.0, 99, 100.6),  # retests 101 -> entry candle 2
              _candle(3, 100.6, 100.8, 99, 100.4)]
        self.assertEqual(find_retest_entry(ks, 0, 101.0, "short", 4), 2)
        self.assertIsNone(find_retest_entry(ks, 0, 101.0, "short", 1))  # window too short
        self.assertIsNone(find_retest_entry(ks, 0, None, "short", 4))

    def test_simulate_trade_entry_price_override(self):
        ks = [_candle(0, 100, 102, 94, 101)]  # open 100 but limit entry at 95
        ev = {"symbol": "BTCUSDT", "kind": "x", "direction": "long", "score": 50, "ts_ms": 0}
        t = simulate_trade(ev, ks, 0, PLAN_LONG, max_hold=1, entry_price_override=95.0)
        self.assertEqual(t["entry_price"], 95.0)
        self.assertAlmostEqual(t["r_gross"], 0.6, places=3)  # timeout at close 101: (101-95)/10

    def test_filter_disabled_kinds(self):
        evs = [{"kind": "liquidity_sweep_low"}, {"kind": "fade_retail_long"},
               {"kind": "liquidity_sweep_high"}]
        out = filter_disabled_kinds(evs, ("liquidity_sweep_low",))
        self.assertEqual([e["kind"] for e in out],
                         ["fade_retail_long", "liquidity_sweep_high"])
        self.assertEqual(filter_disabled_kinds(evs, None), evs)


class TestLongSweepEvents(unittest.TestCase):
    def test_windowed_sweeps_match_generate_events(self):
        # deterministic pseudo-random walk with injected sweeps; the O(N)
        # windowed scan (backtest_long / generate_events) must produce the
        # same sweep events as brute-force full-history detect_sweep calls.
        import random
        rng = random.Random(42)
        ks, px = [], 100.0
        for i in range(600):
            px *= 1 + rng.uniform(-0.004, 0.004)
            ks.append({"ts_ms": i * 900_000, "open": px, "high": px * 1.001,
                       "low": px * 0.999, "close": px, "volume": 10.0})
        ks[100]["high"], ks[100]["close"] = 130.0, 101.0   # sweep of prior highs? (rejection)
        ks[300]["low"], ks[300]["close"] = 70.0, 99.0      # sweep of prior lows (rejection)
        th = Thresholds()
        brute = []
        for idx in range(len(ks)):
            sig = detect_sweep(ks[:idx + 1], th)
            if sig:
                brute.append((ks[idx]["ts_ms"], sig["kind"], sig["direction"]))
        windowed = [(e["ts_ms"], e["kind"], e["direction"]) for e in sweep_events("BTCUSDT", ks, th)]
        gen = [(e["ts_ms"], e["kind"], e["direction"]) for e in generate_events("BTCUSDT", [], ks, th)
               if e["kind"].startswith("liquidity_sweep")]
        self.assertEqual(windowed, brute)
        self.assertEqual(gen, brute)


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
