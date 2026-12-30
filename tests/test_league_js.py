import json
import math
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


@unittest.skipUnless(shutil.which("node"), "node is not installed")
class TestLeagueJs(unittest.TestCase):
    def analyze(self, prices, base="a", vol=1000):
        """prices[h] = b per 1 a in hour h."""
        rows = [[5000 + h, v, round(v * p)] for h, (p, v) in enumerate(
            (p if isinstance(p, tuple) else (p, vol)) for p in prices)]
        script = (
            f"const L=require({json.dumps(str(ROOT / 'docs' / 'league.js'))});"
            "const [f,b]=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log(JSON.stringify(L.analyze(f,b)))"
        )
        out = subprocess.run(["node", "-e", script], capture_output=True, text=True, check=True,
                             input=json.dumps([{"a": "a", "b": "b", "complete": True, "rows": rows}, base]))
        return json.loads(out.stdout)

    def test_records_moves_and_rank(self):
        # 10 days at 100, one day at 200, back to 100, one day at 50, then 80
        r = self.analyze([100] * 240 + [200] * 24 + [100] * 120 + [50] * 24 + [80] * 24)
        self.assertEqual((r["league"]["high"]["price"], r["league"]["low"]["price"], r["now"]["price"]), (200, 50, 80))
        self.assertAlmostEqual(r["league"]["rise"]["pct"], 100)
        self.assertAlmostEqual(r["league"]["drop"]["pct"], -50)
        self.assertEqual(r["last7d"]["high"]["price"], 100)
        self.assertEqual(r["league"]["cheaperThanPct"], round(384 / 432 * 100))
        self.assertEqual(r["average"]["nowPct"] < 0, True)

    def test_flipped_pair_and_too_little_data(self):
        r = self.analyze([4] * 100 + [5] * 20, base="b")
        self.assertAlmostEqual(r["now"]["price"], 0.2)
        self.assertAlmostEqual(r["league"]["high"]["price"], 0.25)
        self.assertIsNone(self.analyze([4] * 5))

    def test_a_nearly_empty_hour_cannot_set_a_record(self):
        prices = [100] * 200
        prices[96:100] = [(900, 1)] * 4
        self.assertEqual(self.analyze(prices)["league"]["high"]["price"], 100)

    def test_floor_and_ceiling_come_from_repeated_turns(self):
        wave = [100 + 20 * math.sin(h / 48 * 2 * math.pi) for h in range(336)]
        r = self.analyze(wave + [100] * 4, vol=100000)
        self.assertAlmostEqual(r["levels"]["floor"]["price"], 80, delta=1)
        self.assertAlmostEqual(r["levels"]["ceiling"]["price"], 120, delta=1)
        self.assertGreaterEqual(r["levels"]["floor"]["times"], 4)
        self.assertIsNone(self.analyze([100 + h for h in range(336)])["levels"]["ceiling"])


if __name__ == "__main__":
    unittest.main()
