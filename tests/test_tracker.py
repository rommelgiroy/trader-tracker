import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from tracker.collector import flag_whale_trades, merge_shaped, shape_rows
from tracker.config import Thresholds
from tracker.db import Store
from tracker.liquidity import estimate_liquidation_clusters, liquidity_pools, swing_points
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
        # retail/taker rows lag one bucket behind OI rows (real Binance behavior)
        snaps = [snap(ts_ms=1000, retail_long_short=2.1, top_position_ls=0.7,
                      funding_rate=0.0006, taker_ratio=0.7, open_interest=900.0),
                 snap(ts_ms=2000, retail_long_short=None, top_position_ls=0.7,
                      funding_rate=0.0006, taker_ratio=None, open_interest=1000.0)]
        sigs = evaluate("BTCUSDT", snaps, [], TH)
        self.assertTrue(any(s["kind"] == "fade_retail_long" for s in sigs))

    def test_evaluate_combines(self):
        snaps = [snap(ts_ms=i * 300_000, retail_long_short=2.1, top_position_ls=0.7,
                      funding_rate=0.0006, taker_ratio=0.7) for i in range(5)]
        sigs = evaluate("BTCUSDT", snaps, [], TH)
        self.assertTrue(any(s["kind"] == "fade_retail_long" for s in sigs))
        self.assertTrue(all(s["symbol"] == "BTCUSDT" for s in sigs))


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
        ks = _klines()
        plan = generate_trade_plan(symbol="BTCUSDT", direction="short", entry_price=100.0,
                                   klines=ks, account_size=10_000, risk_pct=1.0,
                                   signal_kind="fade_retail_long", score=70)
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
        plan = generate_trade_plan(symbol="ETHUSDT", direction="long", entry_price=100.0, klines=ks)
        self.assertLess(plan["stop_loss"], plan["entry_price"])
        prices = [t["price"] for t in plan["take_profits"]]
        self.assertTrue(all(p > 100.0 for p in prices))
        self.assertEqual(prices, sorted(prices))                         # ascending TPs

    def test_short_history_fallback(self):
        plan = generate_trade_plan(symbol="SOLUSDT", direction="short", entry_price=50.0, klines=[])
        self.assertGreater(plan["stop_loss"], 50.0)
        self.assertEqual(len(plan["take_profits"]), 3)
        self.assertTrue(all(t["price"] < 50.0 for t in plan["take_profits"]))


if __name__ == "__main__":
    unittest.main()
