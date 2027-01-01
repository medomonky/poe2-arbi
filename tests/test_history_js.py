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

from scripts.scoring import _partition_windows, normalize_market_row, score_all_modes, summarize_blocks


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
                self.assertEqual(r["strip"], c["hit_strip"])
                self.assertAlmostEqual(r["touchPct"], c["recent_hit_pct"], delta=0.56)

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

    def test_recent_hits_count_more_than_old_ones(self):
        def pair(hit_hours):
            return [[1000 * 3600 + h * 3600, 100.0, 80.0 if h in hit_hours else 99.0, 101.0, 50, 5000, 0, 0, 0, 0]
                    for h in range(168)]
        # 10 of the 20 blocks hit: only in the newest half, or only in the oldest half.
        newest = pair({167 - 8 * b for b in range(10)})
        oldest = pair({167 - 8 * b for b in range(10, 20)})
        order = {"baseId": "a", "baseQty": 1, "quoteQty": 85, "minVolume": 1, "direction": "buy_dip"}
        new, old = self.check({"latest_hour_ts": 1167 * 3600, "pairs": {"a|b": newest, "a|c": oldest}},
                              [{**order, "quoteId": "b"}, {**order, "quoteId": "c"}])
        self.assertEqual((new["touched"], new["total"], new["strip"]), (10, 20, "0" * 10 + "1" * 10))
        self.assertEqual((old["touched"], old["total"], old["strip"]), (10, 20, "1" * 10 + "0" * 10))
        self.assertGreater(new["touchPct"], 70)
        self.assertLess(old["touchPct"], 26)
        self.assertGreater(new["lowerBound"], old["lowerBound"] * 3)

    def test_quiet_blocks_leave_a_gap_in_the_timeline(self):
        # No trades at all in the 3rd and 4th newest blocks, and none in the newest one.
        quiet = {167 - h for h in (*range(0, 8), *range(16, 32))}
        rows = [[1000 * 3600 + h * 3600, 100.0, 80.0, 101.0, 50, 5000, 0, 0, 0, 0] for h in range(168) if h not in quiet]
        latest = 1167 * 3600
        [r] = self.check({"latest_hour_ts": latest, "pairs": {"a|b": rows}}, [
            {"baseId": "a", "quoteId": "b", "baseQty": 1, "quoteQty": 85, "minVolume": 1, "direction": "buy_dip"}])
        self.assertEqual((r["total"], r["strip"]), (17, "1" * 16 + "--1-"))
        blocks = [(w[-1][0], True, False) for w in _partition_windows(rows, 8, latest)]
        self.assertEqual(summarize_blocks(blocks, latest, 8)["strip"], r["strip"])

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

    def check_loop(self, history, payload):
        script = (
            f"const H=require({json.dumps(str(ROOT / 'docs' / 'history.js'))});"
            "const {history,payload}=JSON.parse(require('fs').readFileSync(0,'utf8'));"
            "console.log(JSON.stringify(H.checkLoop(history,payload)))"
        )
        out = subprocess.run(
            ["node", "-e", script], input=json.dumps({"history": history, "payload": payload}),
            capture_output=True, text=True, check=True,
        )
        return json.loads(out.stdout)

    def test_loop_sequential_ordering_vs_simultaneous(self):
        # Construct 100 hours where inside every 8h block:
        #   Leg 1 (a->b) spikes ONLY at hour offset 5 (late in block)
        #   Leg 2 (b->c) spikes ONLY at hour offset 2 (earlier in block!)
        #   Leg 3 (c->a) spikes ONLY at hour offset 6
        # Simultaneous should hit EVERY block (all 3 occur in the block),
        # while Sequential (t1 <= t2 <= t3) must be 0 because Leg 2 happened BEFORE Leg 1!
        base_ts = 1000 * 3600
        # Canonical pairs: a|b, b|c, a|c (note c->a is inverted a|c!)
        ab, bc, ac = [], [], []
        for h in range(100):
            ts = base_ts + h * 3600
            off = h % 8
            # a->b: normal 10, spikes to 12 at off==5
            ab.append([ts, 10.0, 9.8, 12.0 if off == 5 else 10.2, 500, 5000, 0, 0, 0, 0])
            # b->c: normal 2, spikes to 2.5 at off==2
            bc.append([ts, 2.0, 1.9, 2.5 if off == 2 else 2.05, 5000, 10000, 0, 0, 0, 0])
            # a|c (so c->a is 1/p_min!): normal a->c is 20 (c->a=0.05), dip p_min=16 at off==6 => c->a best=0.0625
            ac.append([ts, 20.0, 16.0 if off == 6 else 19.6, 20.4, 500, 10000, 0, 0, 0, 0])

        history = {"latest_hour_ts": base_ts + 99 * 3600, "pairs": {"a|b": ab, "b|c": bc, "a|c": ac}}
        legs = [
            {"fromId": "a", "toId": "b", "giveQty": 10, "wantQty": 115},   # 11.5 (needs spike at off 5)
            {"fromId": "b", "toId": "c", "giveQty": 100, "wantQty": 240},  # 2.4  (needs spike at off 2)
            {"fromId": "c", "toId": "a", "giveQty": 160, "wantQty": 10},   # 0.0625 (needs dip at off 6)
        ]
        sim = self.check_loop(history, {"legs": legs, "sequential": False})
        seq = self.check_loop(history, {"legs": legs, "sequential": True})

        self.assertIsNotNone(sim)
        self.assertIsNotNone(seq)
        # Each individual leg hits every block via spike (touchPct == 100), never via avg (avgPct == 0)
        for leg_stat in sim["legs"]:
            self.assertEqual(leg_stat["touchPct"], 100)
            self.assertEqual(leg_stat["avgPct"], 0)
        # Simultaneous hits all blocks; Sequential hits 0 because t2 (off 2) < t1 (off 5)
        self.assertEqual(sim["total"]["touchPct"], 100)
        self.assertEqual(seq["total"]["touchPct"], 0)

    def test_round_trip_both_sides_hit_and_impossible_spread(self):
        base_ts = 1000 * 3600
        # Pair a|b: 1 a = 20 b average, oscillating 18..22 every hour
        rows = [[base_ts + h * 3600, 20.0, 18.0, 22.0, 500, 10000, 0, 0, 0, 0] for h in range(100)]
        history = {"latest_hour_ts": base_ts + 99 * 3600, "pairs": {"a|b": rows}}
        script = (
            f"const H=require({json.dumps(str(ROOT / 'docs' / 'history.js'))});"
            "const {history,cases}=JSON.parse(require('fs').readFileSync(0,'utf8'));"
            "console.log(JSON.stringify(cases.map(c=>H.checkRoundTrip(history,c))))"
        )
        cases = [
            # Buy 1 a for 19 b (within 18..22), sell 1 a for 21 b (within 18..22) -> spikes hit 100%
            {"buyId": "a", "sellId": "b", "buyQty": 1, "payQty": 19, "receiveQty": 21},
            # Buy 1 a for 15 b (never reached), sell 1 a for 25 b (never reached) -> 0%
            {"buyId": "a", "sellId": "b", "buyQty": 1, "payQty": 15, "receiveQty": 25},
        ]
        out = subprocess.run(
            ["node", "-e", script], input=json.dumps({"history": history, "cases": cases}),
            capture_output=True, text=True, check=True,
        )
        realistic, impossible = json.loads(out.stdout)
        self.assertEqual(realistic["buy"]["touchPct"], 100)
        self.assertEqual(realistic["sell"]["touchPct"], 100)
        self.assertEqual(realistic["both"]["touchPct"], 100)
        self.assertEqual(realistic["both"]["avgPct"], 0)
        # 4-hour blocks like the Passive cards: 88 hours after the 12h warm-up
        self.assertEqual((realistic["both"]["total"], realistic["both"]["strip"]), (22, "1" * 22))
        self.assertEqual(impossible["both"]["touchPct"], 0)

    def test_hub_trends_basket_isolates_single_currency_drop(self):
        # Simulate Divine dropping -10% against everything over 4h, while Chaos, Ex, and 5
        # basket currencies (m1..m5) stay completely flat against each other.
        # Basket median must show Divine ~ -10% (▼▼), Chaos ~ 0% (flat), Ex ~ 0% (flat).
        base_ts = 1000 * 3600
        div, ch, ex = "div", "ch", "ex"
        others = ["m1", "m2", "m3", "m4", "m5"]
        pairs = {}

        def add_pair(a, b, r_start, r_end):
            inv = a > b
            key = f"{b}|{a}" if inv else f"{a}|{b}"
            rows = []
            for h in range(25):
                frac = 0.0 if h < 20 else (h - 20) / 4.0
                rate = r_start + (r_end - r_start) * frac
                val = (1.0 / rate) if inv else rate
                rows.append([base_ts + h * 3600, val, val * 0.99, val * 1.01, 100, 100, 0, 0, 0, 0])
            pairs[key] = rows

        # Divine drops 10% vs Chaos, Ex, and all 5 basket items
        add_pair(div, ch, 20.0, 18.0)
        add_pair(div, ex, 400.0, 360.0)
        for m in others:
            add_pair(div, m, 10.0, 9.0)
            add_pair(ch, m, 0.5, 0.5)
            add_pair(ex, m, 0.025, 0.025)
        add_pair(ch, ex, 20.0, 20.0)

        history = {"latest_hour_ts": base_ts + 24 * 3600, "pairs": pairs}
        script = (
            f"const H=require({json.dumps(str(ROOT / 'docs' / 'history.js'))});"
            "const h=JSON.parse(require('fs').readFileSync(0,'utf8'));"
            "console.log(JSON.stringify(H.computeHubTrends(h,{divineId:'div',chaosId:'ch',exaltedId:'ex',windowHours:4})))"
        )
        out = subprocess.run(
            ["node", "-e", script], input=json.dumps(history),
            capture_output=True, text=True, check=True,
        )
        res = json.loads(out.stdout)
        self.assertAlmostEqual(res["currencies"]["divine"]["pctMain"], -10.0, places=2)
        self.assertEqual(res["currencies"]["divine"]["trend"]["arrows"], "▼▼")
        self.assertAlmostEqual(res["currencies"]["chaos"]["pctMain"], 0.0, places=2)
        self.assertEqual(res["currencies"]["chaos"]["trend"]["dir"], "flat")
        self.assertAlmostEqual(res["currencies"]["exalted"]["pctMain"], 0.0, places=2)
        self.assertEqual(res["currencies"]["exalted"]["trend"]["dir"], "flat")
        self.assertAlmostEqual(res["pairs"]["div_chaos"]["pctMain"], -10.0, places=2)
        self.assertEqual(res["pairs"]["div_chaos"]["trend"]["arrows"], "▼▼")
        self.assertAlmostEqual(res["pairs"]["chaos_ex"]["pctMain"], 0.0, places=2)
        self.assertEqual(res["pairs"]["chaos_ex"]["trend"]["dir"], "flat")

    def test_hub_trends_handles_zero_price_stale_and_sparse_basket(self):
        # Inverted key ("ch|div" when querying div->ch) with raw 0 price must not turn into -100%;
        # stale pairs (>2h old) must be ignored; <3 basket pairs must yield null pctMain.
        base_ts = 1000 * 3600
        now_ts = base_ts + 24 * 3600
        pairs = {
            # Inverted key ch|div with a bad 0 raw price at 4h ago
            "ch|div": [
                [now_ts - 4 * 3600, 0.0, 0.0, 0.0, 100, 100, 0, 0, 0, 0],
                [now_ts, 0.05, 0.04, 0.06, 100, 100, 0, 0, 0, 0],
            ],
            # Stale pair (5h old latest row)
            "div|ex": [
                [now_ts - 9 * 3600, 300.0, 290.0, 310.0, 100, 100, 0, 0, 0, 0],
                [now_ts - 5 * 3600, 400.0, 390.0, 410.0, 100, 100, 0, 0, 0, 0],
            ],
        }
        history = {"latest_hour_ts": now_ts, "pairs": pairs}
        script = (
            f"const H=require({json.dumps(str(ROOT / 'docs' / 'history.js'))});"
            "const h=JSON.parse(require('fs').readFileSync(0,'utf8'));"
            "console.log(JSON.stringify(H.computeHubTrends(h,{divineId:'div',chaosId:'ch',exaltedId:'ex',windowHours:4})))"
        )
        out = subprocess.run(
            ["node", "-e", script], input=json.dumps(history),
            capture_output=True, text=True, check=True,
        )
        res = json.loads(out.stdout)
        self.assertIsNone(res["pairs"]["div_chaos"]["pctMain"])
        self.assertIsNone(res["pairs"]["div_ex"]["latest"])
        self.assertIsNone(res["pairs"]["div_ex"]["pctMain"])
        self.assertIsNone(res["currencies"]["divine"]["pctMain"])
        self.assertEqual(res["currencies"]["divine"]["trend"]["dir"], "none")


if __name__ == "__main__":
    unittest.main()
