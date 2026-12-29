"""The calculator (docs/history.js) must count overnight hits exactly like the Overnight cards."""

import json
import random
import shutil
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from scripts.scoring import normalize_market_row, score_all_modes


@unittest.skipUnless(shutil.which("node"), "Node.js not installed")
class TestHistoryJs(unittest.TestCase):
    def check(self, history, orders):
        script = (
            f"const H=require({json.dumps(str(ROOT / 'docs' / 'history.js'))});"
            "const {history,orders}=JSON.parse(require('fs').readFileSync(0,'utf8'));"
            "console.log(JSON.stringify(orders.map(o=>H.checkOrder(history,o))))"
        )
        out = subprocess.run(
            ["node", "-e", script], input=json.dumps({"history": history, "orders": orders}),
            capture_output=True, text=True, check=True,
        )
        return json.loads(out.stdout)

    def test_matches_overnight_cards(self):
        for seed in range(12):
            with self.subTest(seed=seed):
                self.check_cards(random.Random(seed))

    def check_cards(self, rng):
        catalog = json.loads((ROOT / "data" / "currencies.json").read_text(encoding="utf-8"))
        cs = [c for c in catalog["currencies"] if c["category"] == "Currency"][:9]
        value = {c["id"]: v for c, v in zip(cs, (1, 1 / 21, 1 / 360, 900, 2.4, 0.4, 0.05, 0.009, 4.5))}
        now = 1798484400
        pairs = {}
        for i, a in enumerate(cs):
            for b in cs[i + 1:]:
                a_id, b_id = a["id"], b["id"]
                drift = 1.0
                for h in range(168):
                    if rng.random() < 0.05:
                        continue  # gaps, as in the real feed
                    drift *= rng.uniform(0.97, 1.03)
                    rate = value[a_id] / value[b_id] * drift
                    vol_a = max(1, int(20000 * rng.uniform(0.2, 2) / value[a_id]))
                    row = normalize_market_row({
                        "market_pair": [a_id, b_id],
                        "volume_traded": {a_id: vol_a, b_id: max(1, int(vol_a * rate))},
                        "lowest_ratio": {a_id: 10**6, b_id: 10**6 * rate * rng.uniform(0.65, 1)},
                        "highest_ratio": {a_id: 10**6, b_id: 10**6 * rate * rng.uniform(1, 1.4)},
                    }, now - (167 - h) * 3600)
                    if row:
                        pairs.setdefault(row[0], []).append(row[1])
        cards = score_all_modes(pairs, {**catalog, "currencies": cs}, now, "Test")["overnight"]
        self.assertGreater(len(cards), 20)
        results = self.check({"latest_hour_ts": now, "pairs": pairs}, [{
            "baseId": c["base"]["id"], "quoteId": c["quote"]["id"],
            "baseQty": c["order_base_qty"], "quoteQty": c["order_quote_qty"],
            "minVolume": c["order_base_qty"], "direction": c["direction"],
        } for c in cards])
        for c, r in zip(cards, results):
            with self.subTest(pair=c["pair_id"], direction=c["direction"]):
                self.assertEqual((r["touched"], r["total"]), (c["hits"], c["total_windows"]))
                self.assertAlmostEqual(r["lowerBound"] * 100, c["wilson_lb_pct"], delta=0.06)

    def test_touch_without_average_and_missing_pair(self):
        rows = [[1000 * 3600 + h * 3600, 380.0, 250.0 if h % 8 == 0 else 370.0, 390.0, 50, 19000, 0, 0, 0, 0]
                for h in range(100)]
        history = {"latest_hour_ts": rows[-1][0], "pairs": {"a|b": rows}}
        order = {"baseId": "a", "quoteId": "b", "baseQty": 1, "quoteQty": 264, "minVolume": 1, "direction": "buy_dip"}
        spiky, never, missing = self.check(history, [order, {**order, "quoteQty": 200}, {**order, "quoteId": "c"}])
        self.assertEqual(spiky["touched"], spiky["total"])
        self.assertEqual(spiky["avgReached"], 0)
        self.assertEqual(never["touched"], 0)
        self.assertIsNone(missing)

    def test_tiny_order_is_judged_at_its_real_price(self):
        # 1 b for 3 a when 1 b is worth ~8.2 a: a terrible price, so not a "6% dip".
        rows = [[1000 * 3600 + h * 3600, 0.121, 0.11, 0.13, 5000, 600, 0, 0, 0, 0] for h in range(100)]
        [r] = self.check({"latest_hour_ts": rows[-1][0], "pairs": {"a|b": rows}}, [
            {"baseId": "a", "quoteId": "b", "baseQty": 3, "quoteQty": 1, "minVolume": 3, "direction": "buy_dip"}])
        self.assertLess(r["dev"], 0)

    def test_custom_current_price_anchors_deviation(self):
        # 24h median is 20, but user enters live currentPrice = 25 and bids 20 (a 20% dip vs live price).
        rows = [[1000 * 3600 + h * 3600, 20.0, 15.0 if h % 8 == 0 else 19.5, 21.0, 100, 2000, 0, 0, 0, 0]
                for h in range(100)]
        history = {"latest_hour_ts": rows[-1][0], "pairs": {"a|b": rows}}
        [default_r, custom_r] = self.check(history, [
            {"baseId": "a", "quoteId": "b", "baseQty": 1, "quoteQty": 20, "minVolume": 1, "direction": "buy_dip"},
            {"baseId": "a", "quoteId": "b", "baseQty": 1, "quoteQty": 20, "minVolume": 1, "direction": "buy_dip", "currentPrice": 25},
        ])
        self.assertAlmostEqual(default_r["dev"], 0.0, places=5)
        self.assertAlmostEqual(custom_r["dev"], 0.20, places=5)
        self.assertEqual(custom_r["touched"], custom_r["total"])


if __name__ == "__main__":
    unittest.main()
