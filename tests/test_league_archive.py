import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from scripts.league_archive import backfill, empty_archive, merge_recent, update_archive

LEAGUE = "L"
START = 1000  # the league's first hour


def market(league, a, b, va, vb):
    return {"league": league, "market_pair": [a, b], "volume_traded": {a: va, b: vb},
            "lowest_ratio": {a: 1, b: 1}, "highest_ratio": {a: 1, b: 9}}


def server(fail=()):
    def fetch(ts):
        hour = ts // 3600
        if hour in fail:
            return None
        markets = [market("Old", "a", "b", 7, 7)]
        if hour >= START:
            markets += [market(LEAGUE, "a", "b", 10, hour), market(LEAGUE, "a", "untracked", 1, 1)]
        return {"markets": markets}
    return fetch


def recent(first, last):
    return {"a|b": [[h * 3600, h / 10, 1, 9, 10, h, 0, 0, 0, 0] for h in range(first, last + 1)]}


class TestLeagueArchive(unittest.TestCase):
    def test_backfills_to_league_start_over_several_runs(self):
        arch = empty_archive(LEAGUE)
        merge_recent(arch, recent(1050, 1060))
        self.assertEqual(backfill(arch, server(), {"a", "b"}, max_hours=30, delay=0), 30)
        self.assertEqual((arch["first_hour"], arch["complete"]), (1020, False))
        merge_recent(arch, recent(1051, 1061))
        backfill(arch, server(), {"a", "b"}, max_hours=30, delay=0)
        self.assertEqual((arch["first_hour"], arch["complete"]), (START, True))
        self.assertEqual(arch["pairs"], {"a|b": [[h, 10, h] for h in range(START, 1062)]})
        self.assertEqual(backfill(arch, server(), {"a", "b"}, delay=0), 0)

    def test_one_missing_hour_is_skipped_but_an_outage_is_retried_later(self):
        arch = empty_archive(LEAGUE)
        merge_recent(arch, recent(1050, 1060))
        backfill(arch, server(fail={1040, *range(1028, 1031)}), {"a", "b"}, delay=0)
        self.assertEqual((arch["first_hour"], arch["complete"]), (1031, False))
        self.assertNotIn(1040, [r[0] for r in arch["pairs"]["a|b"]])
        backfill(arch, server(), {"a", "b"}, delay=0)
        self.assertEqual((arch["first_hour"], arch["complete"]), (START, True))

    def test_new_league_starts_over_and_errors_never_escape(self):
        catalog = {"currencies": [{"id": "a", "slug": "aa"}, {"id": "b", "slug": "bb"}]}
        with tempfile.TemporaryDirectory() as d:
            out = Path(d)
            (out / "league.json").write_text(json.dumps({**empty_archive("Old"), "pairs": {"a|b": [[1, 1, 1]]}}))
            fetch = lambda url, **_: server()(int(url))
            update_archive(LEAGUE, recent(1005, 1010), catalog, out, fetch, "{ts}", None, delay=0)
            pair = json.loads((out / "league" / "aa_bb.json").read_text())
            self.assertEqual([r[0] for r in pair["rows"]], list(range(START, 1011)))
            self.assertTrue(pair["complete"])

            def broken(url, **_):
                raise OSError("down")
            update_archive(LEAGUE, recent(1005, 1010), catalog, out, broken, "{ts}", "http://x/league.json", delay=0)


if __name__ == "__main__":
    unittest.main()
