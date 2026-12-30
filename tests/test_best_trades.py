import json
import math
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from scripts.best_trades import Market, plan_order, rank_trades, replay, track_record, write_best_trades

HOUR = 1000


def market(prices, vol=100000, extra=None):
    """prices[h] = Chaos per 1 X in hour h (the last one is HOUR); 1 Div = 10 Chaos all the time."""
    start = HOUR - len(prices) + 1
    pairs = {
        "c|x": [[start + i, round(vol * p), vol] for i, p in enumerate(prices)],
        "c|d": [[start + i, 100000, 10000] for i in range(len(prices))],
        **(extra or {}),
    }
    return Market(pairs, ["d", "c", "e"]), pairs


def wave(hours, period=24, size=0.1):
    return [5 * (1 + size * math.sin(2 * math.pi * h / period)) for h in range(hours)]


class TestBestTrades(unittest.TestCase):
    def test_values_go_through_the_busiest_route(self):
        m, _ = market([5.0] * 30)
        self.assertAlmostEqual(m.value("x", HOUR), 0.5)
        self.assertEqual(m.value("d", HOUR), 1.0)

    def test_replay_fills_on_averages_only(self):
        prices = [5.0] * 30 + [4.5] + [5.0] * 5 + [5.5] + [5.0] * 63
        m, _ = market(prices)
        start = HOUR - 100 + 1
        won = replay(m, "x", "c", start + 28, (10, 45, 55))
        self.assertAlmostEqual(won[0], 55 / 45 - 1)
        self.assertTrue(won[2])
        self.assertIsNone(replay(m, "x", "c", start + 28, (10, 44, 55)))  # price never got that low
        never_sold = replay(m, "x", "c", start + 28, (10, 45, 60))
        self.assertAlmostEqual(never_sold[0], 50 / 45 * 0.98 - 1)
        self.assertFalse(never_sold[2])

    def test_an_order_too_big_for_the_market_does_not_fill(self):
        m, _ = market([4.5] * 60, vol=50)
        self.assertIsNone(replay(m, "x", "c", HOUR - 50, (10, 45, 50)))

    def test_ranking_finds_a_swinging_pair_and_ignores_a_flat_or_falling_one(self):
        m, _ = market(wave(400))
        best = rank_trades(m, HOUR)
        self.assertEqual({best[0]["item"], best[0]["other"]}, {"x", "c"})
        self.assertGreater(best[0]["avg_return"], 0.03)
        flat, _ = market([5.0] * 400)
        self.assertEqual(rank_trades(flat, HOUR), [])

    def test_ranking_never_uses_newer_data(self):
        prices = wave(400)
        m1, _ = market(prices + [5.0] * 60)
        m2, _ = market(prices + [50.0] * 60)
        self.assertEqual(rank_trades(m1, HOUR - 60), rank_trades(m2, HOUR - 60))

    def test_plan_rejects_prices_whole_items_cannot_express(self):
        m, _ = market([5.0] * 60)
        self.assertIsNone(plan_order(m, "x", "d", HOUR, 0.0, 0.04))
        self.assertEqual(plan_order(m, "x", "c", HOUR, 0.0, 0.08), (10, 50, 54))

    def test_file_is_written_and_errors_never_escape(self):
        cur = lambda i, slug: {"id": i, "slug": slug, "name": slug.title(), "gold_fee": 100 if i != "x" else None, "gold_fee_verified": i != "x"}
        catalog = {"currencies": [cur("d", "divine"), cur("c", "chaos"), cur("e", "exalted"), cur("x", "xorb")]}
        _, pairs = market(wave(450, period=17))
        with tempfile.TemporaryDirectory() as d:
            write_best_trades({"league": "L", "pairs": pairs}, catalog, HOUR, Path(d))
            out = json.loads((Path(d) / "best.json").read_text())
            t = out["trades"][0]
            self.assertEqual(t["gold_total"], sum(q * (100 if i != "x" else 1000) for i, q in ((t["base_id"], t["qty"]), (t["quote_id"], t["get_back"]))))
            self.assertFalse(t["gold_exact"])
            self.assertGreater(out["track_record"]["bought"], 0)
            write_best_trades({"league": "L", "pairs": {"broken": 1}}, catalog, HOUR, Path(d))
            write_best_trades(None, catalog, HOUR, Path(d))


if __name__ == "__main__":
    unittest.main()
