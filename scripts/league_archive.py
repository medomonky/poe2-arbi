"""
Keeps every hour of the current league for the History screen (the rolling history.json only holds 7 days).

Published next to the other data files:
  league.json            everything, read back by the next run so nothing has to be fetched twice
  league/<a>_<b>.json    one small file per pair, loaded by the app when History is opened

A row is [hour, volume_a, volume_b] with hour = unix time / 3600. The hour's average price is
volume_b / volume_a. The feed's lowest/highest prices are left out: those are single trades.
"""

from __future__ import annotations

import json
import sys
import time
from pathlib import Path
from typing import Any, Callable

from scripts.scoring import IDX_TS, IDX_VOL_A, IDX_VOL_B, normalize_market_row

SCHEMA_VERSION = 1
MAX_BACKFILL_HOURS = 400  # per run (about 2 minutes); later runs continue where this one stopped
EMPTY_HOURS_BEFORE_LEAGUE = 3  # this many hours in a row without the league = it hadn't started yet
MAX_FAILED_HOURS = 3


def empty_archive(league: str) -> dict[str, Any]:
    return {
        "schema_version": SCHEMA_VERSION,
        "league": league,
        "first_hour": None,  # every hour from here on has been fetched
        "complete": False,  # True once first_hour is the start of the league
        "pairs": {},
    }


def usable(archive: Any, league: str) -> bool:
    return (
        isinstance(archive, dict)
        and archive.get("schema_version") == SCHEMA_VERSION
        and archive.get("league") == league
        and isinstance(archive.get("pairs"), dict)
    )


def merge_recent(archive: dict[str, Any], recent_pairs: dict[str, list[list[float | int]]]) -> None:
    """Adds the rolling history's hours, replacing hours that were already there."""
    first = None
    for key, rows in recent_pairs.items():
        by_hour = {r[0]: r for r in archive["pairs"].get(key, [])}
        for r in rows:
            hour = int(r[IDX_TS]) // 3600
            by_hour[hour] = [hour, int(r[IDX_VOL_A]), int(r[IDX_VOL_B])]
            first = hour if first is None else min(first, hour)
        archive["pairs"][key] = [by_hour[h] for h in sorted(by_hour)]
    if archive["first_hour"] is None:
        archive["first_hour"] = first


def backfill(
    archive: dict[str, Any],
    fetch_hour: Callable[[int], dict[str, Any] | None],
    tracked_ids: set[str],
    max_hours: int = MAX_BACKFILL_HOURS,
    delay: float = 0.08,
) -> int:
    """Walks back from the oldest hour we have towards the start of the league. Returns hours fetched."""
    if archive["complete"] or archive["first_hour"] is None:
        return 0
    found: dict[str, list[list[int]]] = {}
    empty = failed = fetched = 0
    hour = archive["first_hour"]
    while fetched < max_hours and empty < EMPTY_HOURS_BEFORE_LEAGUE and failed < MAX_FAILED_HOURS:
        hour -= 1
        fetched += 1
        payload = fetch_hour(hour * 3600)
        if not payload or not isinstance(payload.get("markets"), list):
            failed += 1
            continue
        failed = 0
        seen_league = False
        for m in payload["markets"]:
            if m.get("league") != archive["league"]:
                continue
            seen_league = True
            mp = m.get("market_pair")
            if not isinstance(mp, list) or len(mp) != 2 or mp[0] not in tracked_ids or mp[1] not in tracked_ids:
                continue
            norm = normalize_market_row(m, hour * 3600)
            if norm:
                key, row, _ = norm
                found.setdefault(key, []).append([hour, int(row[IDX_VOL_A]), int(row[IDX_VOL_B])])
        if seen_league:
            empty = 0
            archive["first_hour"] = hour
        else:
            empty += 1
        if delay > 0:
            time.sleep(delay)
    if empty >= EMPTY_HOURS_BEFORE_LEAGUE:
        archive["complete"] = True
    for key, rows in found.items():
        archive["pairs"][key] = sorted(rows + archive["pairs"].get(key, []))
    return fetched


def write_archive(archive: dict[str, Any], output_dir: Path, slug_by_id: dict[str, str]) -> int:
    """Writes league.json and the per-pair files. Returns the number of pair files."""
    (output_dir / "league.json").write_text(json.dumps(archive, separators=(",", ":")), encoding="utf-8")
    pair_dir = output_dir / "league"
    pair_dir.mkdir(parents=True, exist_ok=True)
    written = 0
    for key, rows in archive["pairs"].items():
        id_a, id_b = key.split("|", 1)
        if id_a not in slug_by_id or id_b not in slug_by_id or not rows:
            continue
        out = {"league": archive["league"], "complete": archive["complete"], "a": id_a, "b": id_b, "rows": rows}
        (pair_dir / f"{slug_by_id[id_a]}_{slug_by_id[id_b]}.json").write_text(
            json.dumps(out, separators=(",", ":")), encoding="utf-8"
        )
        written += 1
    return written


def update_archive(
    league: str,
    recent_pairs: dict[str, list[list[float | int]]],
    catalog: dict[str, Any],
    output_dir: Path,
    fetch_json: Callable[..., dict[str, Any] | None],
    hour_url: str,
    remote_url: str | None,
    max_hours: int = MAX_BACKFILL_HOURS,
    delay: float = 0.08,
) -> dict[str, Any] | None:
    """Returns the updated archive. Never raises: a problem here must not stop the hourly prices from being published."""
    try:
        previous = None
        if remote_url:
            previous = fetch_json(f"{remote_url}?t={int(time.time())}", timeout=60, retries=4)
        elif (output_dir / "league.json").exists():
            previous = json.loads((output_dir / "league.json").read_text(encoding="utf-8"))
        archive = previous if usable(previous, league) else empty_archive(league)
        merge_recent(archive, recent_pairs)
        ids = {c["id"]: c["slug"] for c in catalog["currencies"]}
        fetched = backfill(archive, lambda ts: fetch_json(hour_url.format(ts=ts)), set(ids), max_hours, delay)
        files = write_archive(archive, output_dir, ids)
        print(
            f"[info] League archive: {files} pairs from hour {archive['first_hour']}, "
            f"complete={archive['complete']}, fetched {fetched} older hour(s)"
        )
        return archive
    except Exception as e:  # noqa: BLE001
        print(f"[warn] League archive not updated: {e!r}", file=sys.stderr)
        return None
