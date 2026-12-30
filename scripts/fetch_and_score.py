"""
Fetch PoE 2 Currency Exchange hourly digests from GGG's public CDN,
maintain a rolling 168-hour history, and emit scored opportunities.json.

Zero third-party dependencies (Python 3.10+ stdlib only).
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

# Allow running both as `python scripts/fetch_and_score.py` and as a module
ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from scripts.best_trades import write_best_trades
from scripts.league_archive import MAX_BACKFILL_HOURS, update_archive
from scripts.scoring import IDX_TS, normalize_market_row, score_all_modes

GGG_ENDPOINT = "https://web.poecdn.com/api/currency-exchange/poe2/{ts}"
USER_AGENT = "PoE2CurrencyArbPWA/1.0 (github-pages-static-analytics)"
HISTORY_HOURS = 168  # 7 days rolling window


def http_get_json(url: str, timeout: int = 20, retries: int = 3) -> dict[str, Any] | None:
    """Fetch JSON with polite retry/backoff. Returns None on 404 or persistent failure."""
    headers = {
        "User-Agent": USER_AGENT,
        "Accept": "application/json",
    }
    for attempt in range(retries):
        req = urllib.request.Request(url, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None
            if e.code in (429, 500, 502, 503, 504) and attempt < retries - 1:
                time.sleep(2.0 * (attempt + 1))
                continue
            print(f"[warn] HTTP {e.code} fetching {url}", file=sys.stderr)
            return None
        except Exception as e:
            if attempt < retries - 1:
                time.sleep(1.5 * (attempt + 1))
                continue
            print(f"[warn] Error fetching {url}: {e}", file=sys.stderr)
            return None
    return None


def load_existing_history(
    local_path: Path, remote_url: str | None = None
) -> dict[str, Any]:
    """
    Load prior rolling history from either:
      1. Remote deployed GitHub Pages URL (stateless CI mode — avoids git repo bloat), or
      2. Local file path if present.
    """
    if remote_url:
        sep = "&" if "?" in remote_url else "?"
        bust_url = f"{remote_url}{sep}t={int(time.time())}"
        print(f"[info] Checking remote history at {bust_url}")
        remote = http_get_json(bust_url, timeout=15, retries=2)
        if isinstance(remote, dict) and isinstance(remote.get("pairs"), dict):
            print(f"[info] Loaded remote history ({len(remote['pairs'])} pairs, last_ts={remote.get('latest_hour_ts')})")
            return remote
        print("[info] No remote history found; will backfill from GGG CDN.")

    if local_path.exists():
        try:
            data = json.loads(local_path.read_text(encoding="utf-8"))
            if isinstance(data, dict) and isinstance(data.get("pairs"), dict):
                print(f"[info] Loaded local history ({len(data['pairs'])} pairs, last_ts={data.get('latest_hour_ts')})")
                return data
        except Exception as e:
            print(f"[warn] Could not read local history: {e}", file=sys.stderr)

    return {"schema_version": 1, "league": "", "latest_hour_ts": 0, "pairs": {}}


def merge_hour_into_history(
    pairs_map: dict[str, list[list[float | int]]],
    markets: list[dict[str, Any]],
    hour_ts: int,
    league: str,
    tracked_ids: set[str],
) -> tuple[int, int, int]:
    """
    Merge one completed hour of GGG markets into pairs_map (idempotent by hour_ts).
    Returns (markets_added, invariants_ok, invariants_total).
    """
    added = 0
    inv_ok = 0
    inv_total = 0

    for m in markets:
        if m.get("league") != league:
            continue
        mp = m.get("market_pair")
        if not isinstance(mp, list) or len(mp) != 2:
            continue
        if mp[0] not in tracked_ids or mp[1] not in tracked_ids:
            continue

        norm = normalize_market_row(m, hour_ts)
        if norm is None:
            continue
        key, row, is_ok = norm
        inv_total += 1
        if is_ok:
            inv_ok += 1

        existing = pairs_map.setdefault(key, [])
        # Replace existing row with same hour_ts (idempotent re-fetch of recent hours)
        replaced = False
        for i in range(len(existing) - 1, -1, -1):
            if existing[i][IDX_TS] == hour_ts:
                existing[i] = row
                replaced = True
                break
        if not replaced:
            existing.append(row)
        added += 1

    return added, inv_ok, inv_total


def prune_history(
    pairs_map: dict[str, list[list[float | int]]], latest_ts: int, max_hours: int = HISTORY_HOURS
) -> None:
    """Drop rows older than max_hours and sort each pair chronologically."""
    cutoff = latest_ts - max_hours * 3600
    empty_keys: list[str] = []
    for key, rows in pairs_map.items():
        kept = [r for r in rows if r[IDX_TS] >= cutoff]
        if kept:
            kept.sort(key=lambda r: r[IDX_TS])
            pairs_map[key] = kept
        else:
            empty_keys.append(key)
    for k in empty_keys:
        del pairs_map[k]


def write_github_output(key: str, value: str) -> None:
    gh_out = os.environ.get("GITHUB_OUTPUT")
    if gh_out:
        with open(gh_out, "a", encoding="utf-8") as f:
            f.write(f"{key}={value}\n")


def run_pipeline(
    catalog_path: Path,
    output_dir: Path,
    league: str | None = None,
    backfill_hours: int = HISTORY_HOURS,
    remote_history_url: str | None = None,
    request_delay: float = 0.12,
    categories: list[str] | None = None,
    skip_if_current: bool = False,
    archive_hours: int = MAX_BACKFILL_HOURS,
) -> dict[str, Any] | None:
    catalog = json.loads(catalog_path.read_text(encoding="utf-8"))
    active_league = league or catalog["default_league"]

    active_cats = set(categories) if categories else {"Currency"}
    filtered_currencies = [c for c in catalog["currencies"] if c.get("category") in active_cats]
    tracked_ids = {c["id"] for c in filtered_currencies}
    active_catalog = {**catalog, "currencies": filtered_currencies}

    output_dir.mkdir(parents=True, exist_ok=True)
    history_path = output_dir / "history.json"
    opps_path = output_dir / "opportunities.json"

    state = load_existing_history(history_path, remote_history_url)
    if state.get("league") and state.get("league") != active_league:
        print(f"[info] League changed ({state.get('league')} -> {active_league}); resetting history.")
        state = {"schema_version": 1, "league": active_league, "latest_hour_ts": 0, "pairs": {}}

    pairs_map: dict[str, list[list[float | int]]] = state.get("pairs", {})

    # Latest completed UTC hour is current_hour - 1h
    now_ts = int(time.time())
    latest_completed_ts = ((now_ts // 3600) - 1) * 3600

    # Determine which hour buckets to fetch
    existing_latest = int(state.get("latest_hour_ts") or 0)
    if skip_if_current and existing_latest >= latest_completed_ts and pairs_map:
        print(
            f"[info] Already up to date through completed hour {latest_completed_ts}; "
            "skipping redundant fetch and deploy."
        )
        write_github_output("changed", "false")
        return None

    if not pairs_map or existing_latest == 0:
        # Fresh backfill
        hours_to_fetch = [
            latest_completed_ts - h * 3600
            for h in range(backfill_hours - 1, -1, -1)
        ]
        print(f"[info] Backfilling {len(hours_to_fetch)} hours for '{active_league}'...")
    else:
        # Always re-fetch last 3 hours in case an hour finalized late, plus any missed hours
        start_ts = max(
            latest_completed_ts - (backfill_hours - 1) * 3600,
            min(existing_latest - 2 * 3600, latest_completed_ts - 2 * 3600),
        )
        hours_to_fetch = list(range(start_ts, latest_completed_ts + 1, 3600))
        print(f"[info] Incremental fetch of {len(hours_to_fetch)} hour(s) for '{active_league}'...")

    total_added = 0
    total_inv_ok = 0
    total_inv = 0
    newest_ts_seen = existing_latest
    fetched_ok = 0

    for idx, ts in enumerate(hours_to_fetch):
        url = GGG_ENDPOINT.format(ts=ts)
        payload = http_get_json(url)
        if payload and isinstance(payload.get("markets"), list):
            added, inv_ok, inv_n = merge_hour_into_history(
                pairs_map, payload["markets"], ts, active_league, tracked_ids
            )
            total_added += added
            total_inv_ok += inv_ok
            total_inv += inv_n
            if added > 0:
                fetched_ok += 1
                newest_ts_seen = max(newest_ts_seen, ts)
        if request_delay > 0 and idx < len(hours_to_fetch) - 1:
            time.sleep(request_delay)
        if (idx + 1) % 24 == 0 or idx == len(hours_to_fetch) - 1:
            print(f"  progress: {idx + 1}/{len(hours_to_fetch)} hours fetched (rows merged={total_added})")

    if newest_ts_seen == 0 or not pairs_map:
        raise RuntimeError(
            f"No market data retrieved for league '{active_league}'. "
            "Check network access or league name."
        )

    prune_history(pairs_map, newest_ts_seen, HISTORY_HOURS)

    inv_pct = (total_inv_ok / total_inv * 100.0) if total_inv else 100.0
    print(f"[info] Invariant check (p_min <= vwap <= p_max): {total_inv_ok}/{total_inv} ({inv_pct:.2f}%)")

    has_new_hour = newest_ts_seen > existing_latest
    updated_at = int(time.time()) if has_new_hour else int(state.get("updated_at") or newest_ts_seen)

    history_out = {
        "schema_version": 1,
        "league": active_league,
        "updated_at": updated_at,
        "latest_hour_ts": newest_ts_seen,
        "hours_retained": HISTORY_HOURS,
        "pairs": pairs_map,
    }
    history_path.write_text(json.dumps(history_out, separators=(",", ":")), encoding="utf-8")

    opps = score_all_modes(pairs_map, active_catalog, newest_ts_seen, active_league)
    opps["updated_at"] = updated_at
    opps["data_health"] = {
        "hours_fetched_this_run": fetched_ok,
        "invariant_pass_pct": round(inv_pct, 2),
        "history_pairs": len(pairs_map),
    }
    opps_path.write_text(json.dumps(opps, separators=(",", ":")), encoding="utf-8")

    print(
        f"[done] Wrote {opps_path} "
        f"(short_term={opps['counts']['short_term']}, "
        f"passive={opps['counts']['passive']}, "
        f"overnight={opps['counts']['overnight']}, "
        f"loops={opps['counts']['loops']}, "
        f"has_new_hour={has_new_hour}, "
        f"rates: 1 Div = {opps['rates']['chaos_per_div']}c / {opps['rates']['ex_per_div']}ex)"
    )
    archive = update_archive(
        active_league,
        pairs_map,
        active_catalog,
        output_dir,
        http_get_json,
        GGG_ENDPOINT,
        remote_history_url.rsplit("/", 1)[0] + "/league.json" if remote_history_url else None,
        max_hours=archive_hours,
        delay=request_delay,
    )
    write_best_trades(archive, active_catalog, newest_ts_seen // 3600, output_dir)
    write_github_output("changed", "true" if (has_new_hour or not skip_if_current) else "false")
    return opps


def main() -> None:
    parser = argparse.ArgumentParser(description="Fetch PoE 2 Currency Exchange data and score arbitrage modes.")
    parser.add_argument("--catalog", type=Path, default=ROOT / "data" / "currencies.json")
    parser.add_argument("--out-dir", type=Path, default=ROOT / "docs" / "data")
    parser.add_argument("--league", type=str, default=None)
    parser.add_argument("--hours", type=int, default=HISTORY_HOURS, help="Hours to backfill on fresh run (default 168)")
    parser.add_argument("--remote-history-url", type=str, default=os.environ.get("REMOTE_HISTORY_URL"))
    parser.add_argument("--delay", type=float, default=0.10, help="Seconds between GGG CDN requests")
    parser.add_argument(
        "--skip-if-current",
        action="store_true",
        help="Exit early without rebuilding if remote/local history already contains the latest completed UTC hour.",
    )
    args = parser.parse_args()

    run_pipeline(
        catalog_path=args.catalog,
        output_dir=args.out_dir,
        league=args.league,
        backfill_hours=args.hours,
        remote_history_url=args.remote_history_url or None,
        request_delay=args.delay,
        skip_if_current=args.skip_if_current,
    )


if __name__ == "__main__":
    main()
