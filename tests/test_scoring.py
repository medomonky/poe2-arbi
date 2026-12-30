import math
import unittest
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from scripts.scoring import (
    average_price_swing,
    CHAOS_ID,
    DIVINE_ID,
    EXALTED_ID,
    IDX_PMAX,
    IDX_PMIN,
    IDX_VWAP,
    canonical_pair_key,
    gold_fee_for,
    normalize_market_row,
    orient_rows,
    score_all_modes,
    wilson_lower_bound,
)


class TestScoring(unittest.TestCase):
    def test_normalize_market_row_direction_and_invariant(self):
        # Raw GGG sample: Divine / Exalted
        market = {
            "league": "Conquerors of Wraeclast",
            "market_pair": [DIVINE_ID, EXALTED_ID],
            "volume_traded": {DIVINE_ID: 1000, EXALTED_ID: 345000},
            "lowest_stock": {DIVINE_ID: 200, EXALTED_ID: 80000},
            "highest_stock": {DIVINE_ID: 300, EXALTED_ID: 95000},
            "lowest_ratio": {DIVINE_ID: 1, EXALTED_ID: 360},
            "highest_ratio": {DIVINE_ID: 1, EXALTED_ID: 283},
        }
        res = normalize_market_row(market, 1700000000)
        self.assertIsNotNone(res)
        key, row, inv_ok = res
        self.assertTrue(inv_ok)
        # EXALTED_ID < DIVINE_ID alphabetically -> canonical is (Exalted, Divine), price = Div per Ex
        self.assertEqual(key, f"{EXALTED_ID}|{DIVINE_ID}")
        self.assertAlmostEqual(row[IDX_VWAP], 1000 / 345000, places=6)
        self.assertLessEqual(row[IDX_PMIN], row[IDX_VWAP])
        self.assertGreaterEqual(row[IDX_PMAX], row[IDX_VWAP])

        # Inverting yields Exalted per Divine (~345, min 283, max 360)
        inv = orient_rows([row], invert=True)[0]
        self.assertAlmostEqual(inv[IDX_VWAP], 345.0, places=2)
        self.assertAlmostEqual(inv[IDX_PMIN], 283.0, places=2)
        self.assertAlmostEqual(inv[IDX_PMAX], 360.0, places=2)

    def test_normalize_rejects_zero_volume(self):
        market = {
            "market_pair": [DIVINE_ID, CHAOS_ID],
            "volume_traded": {DIVINE_ID: 0, CHAOS_ID: 100},
            "lowest_ratio": {DIVINE_ID: 1, CHAOS_ID: 20},
            "highest_ratio": {DIVINE_ID: 1, CHAOS_ID: 21},
        }
        self.assertIsNone(normalize_market_row(market, 1700000000))

    def test_wilson_lower_bound_conservatism(self):
        self.assertEqual(wilson_lower_bound(0, 20), 0.0)
        # 1/2 (50% raw) must have a lower conservative bound than 10/20 (50% raw)
        self.assertLess(wilson_lower_bound(1, 2), wilson_lower_bound(10, 20))
        # Always below raw proportion for finite n
        self.assertLess(wilson_lower_bound(10, 20), 0.5)

    def test_gold_fee_never_defaults_to_zero(self):
        cat = {
            DIVINE_ID: {"id": DIVINE_ID, "gold_fee": 800, "gold_fee_verified": True},
            "unknown_orb": {"id": "unknown_orb", "gold_fee": None, "gold_fee_verified": False},
        }
        fee_div, ver_div = gold_fee_for(DIVINE_ID, cat, fallback_fee=1000)
        self.assertEqual(fee_div, 800)
        self.assertTrue(ver_div)

        fee_u, ver_u = gold_fee_for("unknown_orb", cat, fallback_fee=1000)
        self.assertEqual(fee_u, 1000)
        self.assertFalse(ver_u)

    def test_score_all_modes_end_to_end(self):
        catalog = {
            "patch": "test",
            "default_unverified_gold_fee": 1000,
            "currencies": [
                {"id": DIVINE_ID, "slug": "divine", "name": "Divine Orb", "short": "Div", "category": "Currency", "hub": True, "gold_fee": 800, "gold_fee_verified": True, "icon": ""},
                {"id": CHAOS_ID, "slug": "chaos", "name": "Chaos Orb", "short": "Chaos", "category": "Currency", "hub": True, "gold_fee": 160, "gold_fee_verified": True, "icon": ""},
                {"id": EXALTED_ID, "slug": "exalted", "name": "Exalted Orb", "short": "Ex", "category": "Currency", "hub": True, "gold_fee": 120, "gold_fee_verified": True, "icon": ""},
            ],
        }
        start_ts = 1790000000
        history = {}

        # Build 120 hours of synthetic oscillating Divine/Chaos (20c +/- 6% + occasional 15% dips)
        # and Divine/Exalted (350ex +/- 5% + occasional 15% dips)
        a_dc, b_dc, key_dc = canonical_pair_key(DIVINE_ID, CHAOS_ID)
        a_de, b_de, key_de = canonical_pair_key(DIVINE_ID, EXALTED_ID)
        a_ce, b_ce, key_ce = canonical_pair_key(CHAOS_ID, EXALTED_ID)
        history[key_dc] = []
        history[key_de] = []
        history[key_ce] = []

        for h in range(120):
            ts = start_ts + h * 3600
            dip = 0.84 if (h % 8 == 3) else 0.94
            spike = 1.15 if (h % 8 == 6) else 1.06

            # Chaos / Divine: DIVINE_ID < CHAOS_ID -> B/A = Chaos per Div (~20)
            vwap_dc = 20.0 + (0.2 if h % 2 == 0 else -0.2)
            row_dc = [ts, vwap_dc, vwap_dc * dip, vwap_dc * spike, 500, int(500 * vwap_dc), 200, 4000, 300, 6000]
            if a_dc != DIVINE_ID:
                row_dc = orient_rows([row_dc], True)[0]
            history[key_dc].append(row_dc)

            # Exalted / Divine: EXALTED_ID < DIVINE_ID -> need orientation check
            vwap_de = 350.0 + (2.0 if h % 2 == 0 else -2.0)
            row_de = [ts, vwap_de, vwap_de * dip, vwap_de * spike, 200, int(200 * vwap_de), 100, 35000, 150, 50000]
            if a_de != DIVINE_ID:
                row_de = orient_rows([row_de], True)[0]
            history[key_de].append(row_de)

            vwap_ce = 17.5
            row_ce = [ts, vwap_ce, 17.0, 18.0, 1000, 17500, 500, 9000, 600, 10000]
            if a_ce != CHAOS_ID:
                row_ce = orient_rows([row_ce], True)[0]
            history[key_ce].append(row_ce)

        latest_ts = start_ts + 119 * 3600
        out = score_all_modes(history, catalog, latest_ts, "Conquerors of Wraeclast")

        self.assertGreaterEqual(len(out["short_term"]), 2)
        self.assertGreaterEqual(len(out["passive"]), 1)
        self.assertGreaterEqual(len(out["overnight"]), 2)

        # Verify Gold asymmetry: for Divine/Exalted overnight, trade-up risks 800g vs breakdown > 40,000g
        de_ov = [x for x in out["overnight"] if x["pair_id"] == "divine_exalted"]
        trade_up = [x for x in de_ov if x["is_trade_up"]]
        breakdown = [x for x in de_ov if not x["is_trade_up"]]
        self.assertTrue(trade_up and breakdown)
        self.assertEqual(trade_up[0]["gold_risked_per_night"], 800)
        self.assertGreater(breakdown[0]["gold_risked_per_night"], 40000)

    def test_price_swing_ignores_single_silly_trades(self):
        # Averages bounce between 4.0 and 4.1 while one trade an hour goes for 1 and another for 9.
        rows = [[1000 * 3600 + h * 3600, 4.1 if h % 2 else 4.0, 1.0, 9.0, 5000, 20000, 0, 0, 0, 0] for h in range(24)]
        swing, drift = average_price_swing(rows)
        self.assertAlmostEqual(math.exp(swing) - 1, 0.025, places=6)
        self.assertAlmostEqual(math.exp(drift) - 1, 0.025, places=6)
        self.assertEqual(average_price_swing(rows[:2]), (0.0, 0.0))

    def test_three_hop_loops_detection_and_deduplication(self):
        catalog = {
            "patch": "test",
            "default_unverified_gold_fee": 1000,
            "currencies": [
                {"id": DIVINE_ID, "slug": "divine", "name": "Divine Orb", "short": "Div", "category": "Currency", "hub": True, "gold_fee": 800, "gold_fee_verified": True, "icon": ""},
                {"id": CHAOS_ID, "slug": "chaos", "name": "Chaos Orb", "short": "Chaos", "category": "Currency", "hub": True, "gold_fee": 160, "gold_fee_verified": True, "icon": ""},
                {"id": EXALTED_ID, "slug": "exalted", "name": "Exalted Orb", "short": "Ex", "category": "Currency", "hub": True, "gold_fee": 120, "gold_fee_verified": True, "icon": ""},
                {"id": "Metadata/Items/Currency/CurrencyRemoveMod", "slug": "annul", "name": "Orb of Annulment", "short": "Annul", "category": "Currency", "hub": False, "gold_fee": 1000, "gold_fee_verified": True, "icon": ""},
            ],
        }
        annul_id = "Metadata/Items/Currency/CurrencyRemoveMod"
        start_ts = 1790000000
        history = {}

        def add_pair(u, v, rate_v_per_u, spread_lo, spread_hi, vol_u):
            a, b, key = canonical_pair_key(u, v)
            rows = []
            for h in range(24):
                ts = start_ts + h * 3600
                r = [ts, rate_v_per_u, rate_v_per_u * spread_lo, rate_v_per_u * spread_hi, vol_u, int(vol_u * rate_v_per_u), 100, 1000, 200, 2000]
                if a != u:
                    r = orient_rows([r], True)[0]
                rows.append(r)
            history[key] = rows

        # Create an intentional persistent ~15% mid-market triangle:
        # 1 Div -> 20 Chaos -> 3.0 Annul (at 6.67c/Annul) -> 1.15 Div (at 0.383 Div/Annul)
        add_pair(DIVINE_ID, CHAOS_ID, 20.0, 0.96, 1.04, 1000)
        add_pair(CHAOS_ID, annul_id, 0.15, 0.92, 1.08, 50000)
        add_pair(annul_id, DIVINE_ID, 0.385, 0.90, 1.10, 1000)
        add_pair(DIVINE_ID, EXALTED_ID, 350.0, 0.98, 1.02, 500)
        add_pair(CHAOS_ID, EXALTED_ID, 17.5, 0.98, 1.02, 5000)

        out = score_all_modes(history, catalog, start_ts + 23 * 3600, "Conquerors of Wraeclast")
        self.assertGreaterEqual(len(out["loops"]), 1)

        # Must be deduplicated (only 1 rotation for Chaos->Annul->Div->Chaos) and start at Chaos
        cad = [x for x in out["loops"] if x["loop_id"] == "chaos_annul_divine"]
        self.assertEqual(len(cad), 1)
        loop = cad[0]
        self.assertGreater(loop["profit_start_unit"], 0)
        self.assertEqual(loop["pos_hours_24h"], 24)
        # Because spreads are +/-4%, +/-8%, +/-10%, worst-case taker should be negative (maker_loop!)
        self.assertLess(loop["taker_edge_pct"], 0)
        self.assertEqual(loop["loop_type"], "maker_loop")
        # Gold must equal sum of all 3 legs
        self.assertEqual(loop["gold_total"], sum(l["gold"] for l in loop["legs"]))


if __name__ == "__main__":
    unittest.main()
