"""Core math, normalization, Gold-fee accounting, and scoring for PoE 2 Currency Arbitrage."""

from __future__ import annotations

import math
import statistics
from typing import Any


DIVINE_ID = "Metadata/Items/Currency/CurrencyModValues"
CHAOS_ID = "Metadata/Items/Currency/CurrencyRerollRare"
EXALTED_ID = "Metadata/Items/Currency/CurrencyAddModToRare"

# Compact history row field indices (stored as lists in history.json to stay small):
# [ts, vwap, p_min, p_max, vol_a, vol_b, stock_lo_a, stock_lo_b, stock_hi_a, stock_hi_b]
IDX_TS = 0
IDX_VWAP = 1
IDX_PMIN = 2
IDX_PMAX = 3
IDX_VOL_A = 4
IDX_VOL_B = 5
IDX_STK_LO_A = 6
IDX_STK_LO_B = 7
IDX_STK_HI_A = 8
IDX_STK_HI_B = 9


def canonical_pair_key(id_a: str, id_b: str) -> tuple[str, str, str]:
    """Return deterministically sorted (a, b, 'a|b') so pair keys never flip across hours."""
    if id_a <= id_b:
        return id_a, id_b, f"{id_a}|{id_b}"
    return id_b, id_a, f"{id_b}|{id_a}"


def normalize_market_row(
    market: dict[str, Any], hour_ts: int
) -> tuple[str, list[float | int], bool] | None:
    """
    Convert a raw GGG currency-exchange market dict into a canonical row oriented as:
      a, b = sorted(market_pair)
      price = B per 1 A  (so vwap = vol_b / vol_a)

    Returns (pair_key, compact_row, invariant_ok) or None if volume/ratios are invalid.
    """
    pair = market.get("market_pair")
    if not isinstance(pair, list) or len(pair) != 2:
        return None

    a, b, key = canonical_pair_key(pair[0], pair[1])
    vol = market.get("volume_traded") or {}
    vol_a = int(vol.get(a, 0) or 0)
    vol_b = int(vol.get(b, 0) or 0)
    if vol_a <= 0 or vol_b <= 0:
        return None

    vwap = vol_b / vol_a

    lr = market.get("lowest_ratio") or {}
    hr = market.get("highest_ratio") or {}
    lr_a, lr_b = float(lr.get(a, 0) or 0), float(lr.get(b, 0) or 0)
    hr_a, hr_b = float(hr.get(a, 0) or 0), float(hr.get(b, 0) or 0)

    ratios: list[float] = []
    if lr_a > 0 and lr_b > 0:
        ratios.append(lr_b / lr_a)
    if hr_a > 0 and hr_b > 0:
        ratios.append(hr_b / hr_a)
    if not ratios:
        return None

    p_min = min(ratios)
    p_max = max(ratios)

    # GGG stores integer-rounded ratios (e.g. 1:20), so allow a modest rounding band
    # when checking whether VWAP sits within [p_min, p_max].
    invariant_ok = (p_min * 0.92) <= vwap <= (p_max * 1.08)

    # Ensure p_min <= vwap <= p_max defensively if integer rounding nudged VWAP slightly outside
    p_min_clean = min(p_min, vwap)
    p_max_clean = max(p_max, vwap)

    stk_lo = market.get("lowest_stock") or {}
    stk_hi = market.get("highest_stock") or {}

    row: list[float | int] = [
        int(hour_ts),
        round(vwap, 8),
        round(p_min_clean, 8),
        round(p_max_clean, 8),
        vol_a,
        vol_b,
        int(stk_lo.get(a, 0) or 0),
        int(stk_lo.get(b, 0) or 0),
        int(stk_hi.get(a, 0) or 0),
        int(stk_hi.get(b, 0) or 0),
    ]
    return key, row, invariant_ok


def orient_rows(rows: list[list[float | int]], invert: bool) -> list[list[float | int]]:
    """
    If invert is False, rows remain B per 1 A.
    If invert is True, flip to A per 1 B (swapping vol/stock and inverting prices).
    """
    if not invert:
        return rows
    out: list[list[float | int]] = []
    for r in rows:
        vwap = 1.0 / r[IDX_VWAP] if r[IDX_VWAP] > 0 else 0.0
        p_min = 1.0 / r[IDX_PMAX] if r[IDX_PMAX] > 0 else 0.0
        p_max = 1.0 / r[IDX_PMIN] if r[IDX_PMIN] > 0 else 0.0
        out.append([
            r[IDX_TS],
            round(vwap, 8),
            round(p_min, 8),
            round(p_max, 8),
            r[IDX_VOL_B],
            r[IDX_VOL_A],
            r[IDX_STK_LO_B],
            r[IDX_STK_LO_A],
            r[IDX_STK_HI_B],
            r[IDX_STK_HI_A],
        ])
    return out


# A price block loses half its weight every 48h, so recent hits count most.
# Keep in sync with HALF_LIFE_HOURS in docs/history.js.
HIT_HALF_LIFE_HOURS = 48.0


def summarize_blocks(
    blocks: list[tuple[int, bool, bool]], latest_ts: int, window_hours: int
) -> dict[str, Any]:
    """
    Turn (last_hour_ts, touched, average_reached) per block, oldest first, into hit stats:
      hits        plain count of touched blocks
      strip       one character per block: 2 = hourly average got there, 1 = only a spike, 0 = no,
                  - = no trades in that block (not counted, but keeps the timeline true to time)
      recent_pct  share of touched blocks with recent ones weighing more
      p_lb        conservative version of recent_pct (Wilson bound on the effective sample size)
    """
    weights = [0.5 ** (max(0, latest_ts - ts) / 3600.0 / HIT_HALF_LIFE_HOURS) for ts, _, _ in blocks]
    total_w = sum(weights)
    hits = sum(1 for _, touched, _ in blocks if touched)
    by_age = {
        (latest_ts - ts) // (window_hours * 3600): "2" if avg else "1" if touched else "0"
        for ts, touched, avg in blocks
    }
    strip = "".join(by_age.get(age, "-") for age in range(max(by_age, default=-1), -1, -1))
    if total_w <= 0:
        return {"hits": hits, "strip": strip, "recent_pct": 0.0, "p_lb": 0.0}
    share = sum(w for w, (_, touched, _) in zip(weights, blocks) if touched) / total_w
    n_eff = total_w * total_w / sum(w * w for w in weights)
    return {
        "hits": hits,
        "strip": strip,
        "recent_pct": share * 100.0,
        "p_lb": wilson_lower_bound(share * n_eff, n_eff),
    }


def wilson_lower_bound(hits: float, n: float, z: float = 1.2816) -> float:
    """
    Wilson score lower confidence bound (default z=1.2816 -> 80% one-sided / 90% conservative).
    Prevents small-sample flukes (e.g. 1/2) from beating solid evidence (e.g. 10/21).
    """
    if n <= 0 or hits <= 0:
        return 0.0
    phat = hits / n
    z2 = z * z
    denom = 1.0 + z2 / n
    center = phat + z2 / (2.0 * n)
    margin = z * math.sqrt((phat * (1.0 - phat) + z2 / (4.0 * n)) / n)
    return max(0.0, (center - margin) / denom)


def snap_integer_order(target_rate: float, base_qty: int) -> tuple[int, int, float]:
    """
    Given target_rate (quote per 1 base) and integer base_qty, return
    (base_qty, quote_qty, effective_rate) with integer quote_qty >= 1.
    """
    base_qty = max(1, int(base_qty))
    quote_qty = max(1, int(round(base_qty * target_rate)))
    return base_qty, quote_qty, quote_qty / base_qty


def gold_fee_for(
    currency_id: str, catalog_by_id: dict[str, dict[str, Any]], fallback_fee: int = 1000
) -> tuple[int, bool]:
    """Return (gold_fee_per_unit, is_verified). Never silently returns 0 for unknown fees."""
    item = catalog_by_id.get(currency_id)
    if not item:
        return fallback_fee, False
    fee = item.get("gold_fee")
    verified = bool(item.get("gold_fee_verified"))
    if fee is None or fee <= 0:
        return fallback_fee, False
    return int(fee), verified


def compute_reference_values(
    history: dict[str, list[list[float | int]]],
    latest_ts: int,
    catalog_by_id: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    """
    Compute Divine-equivalent values for every currency using recent 24h median VWAPs
    across all hub pairs (Divine, Chaos, Exalted) to reduce thin-pair noise.
    """
    cutoff = latest_ts - 24 * 3600
    fallback_cutoff = latest_ts - 72 * 3600

    def recent_median_rate(id_base: str, id_quote: str) -> tuple[float | None, float]:
        a, b, key = canonical_pair_key(id_base, id_quote)
        rows = [r for r in history.get(key, []) if r[IDX_TS] > cutoff]
        if not rows:
            rows = [r for r in history.get(key, []) if r[IDX_TS] > fallback_cutoff][-6:]
        if not rows:
            return None, 0.0
        invert = (a != id_base)
        oriented = orient_rows(rows, invert)
        med = statistics.median(r[IDX_VWAP] for r in oriented)
        vol = sum(r[IDX_VOL_A] for r in oriented)
        return med, float(vol)

    chaos_per_div, _ = recent_median_rate(DIVINE_ID, CHAOS_ID)
    ex_per_div, _ = recent_median_rate(DIVINE_ID, EXALTED_ID)
    ex_per_chaos, _ = recent_median_rate(CHAOS_ID, EXALTED_ID)

    # Cross-fill if one hub pair is somehow missing
    if chaos_per_div is None and ex_per_div and ex_per_chaos:
        chaos_per_div = ex_per_div / ex_per_chaos
    if ex_per_div is None and chaos_per_div and ex_per_chaos:
        ex_per_div = chaos_per_div * ex_per_chaos
    if ex_per_chaos is None and ex_per_div and chaos_per_div:
        ex_per_chaos = ex_per_div / chaos_per_div

    chaos_per_div = chaos_per_div or 20.0
    ex_per_div = ex_per_div or 300.0
    ex_per_chaos = ex_per_chaos or (ex_per_div / chaos_per_div)

    div_values: dict[str, float] = {
        DIVINE_ID: 1.0,
        CHAOS_ID: 1.0 / chaos_per_div,
        EXALTED_ID: 1.0 / ex_per_div,
    }

    hubs = [DIVINE_ID, CHAOS_ID, EXALTED_ID]
    for cid in catalog_by_id:
        if cid in div_values:
            continue
        estimates: list[tuple[float, float]] = []
        for hub in hubs:
            rate, vol_c = recent_median_rate(cid, hub)
            if rate is not None and rate > 0 and vol_c > 0:
                est_div = rate * div_values[hub]
                vol_div = vol_c * est_div
                estimates.append((est_div, max(vol_div, 0.01)))
        if estimates:
            # Volume-weighted median across available hubs
            estimates.sort(key=lambda x: x[0])
            total_w = sum(w for _, w in estimates)
            acc = 0.0
            chosen = estimates[0][0]
            for val, w in estimates:
                acc += w
                if acc >= total_w / 2.0:
                    chosen = val
                    break
            div_values[cid] = chosen

    return {
        "div_values": div_values,
        "chaos_per_div": round(chaos_per_div, 4),
        "ex_per_div": round(ex_per_div, 4),
        "ex_per_chaos": round(ex_per_chaos, 4),
    }


def _choose_display_orientation(
    id_a: str,
    id_b: str,
    rows: list[list[float | int]],
    div_values: dict[str, float],
) -> tuple[str, str, list[list[float | int]]]:
    """
    Orient (base_id, quote_id) so that Base is the more valuable currency
    (so quote_per_base >= 1.0). Tie-break by Divine > Chaos > Exalted > alphabetical.
    """
    val_a = div_values.get(id_a)
    val_b = div_values.get(id_b)
    if val_a is not None and val_b is not None and abs(val_a - val_b) > 1e-12:
        if val_a >= val_b:
            return id_a, id_b, rows
        return id_b, id_a, orient_rows(rows, True)

    med_raw = statistics.median(r[IDX_VWAP] for r in rows[-24:])
    if med_raw >= 1.0:
        return id_a, id_b, rows
    return id_b, id_a, orient_rows(rows, True)


def _rolling_prior_median(rows: list[list[float | int]], end_idx: int, lookback_hours: int = 24) -> float | None:
    """Compute median VWAP strictly BEFORE rows[end_idx] (no look-ahead bias)."""
    start_ts = rows[end_idx][IDX_TS] - lookback_hours * 3600
    target_ts = rows[end_idx][IDX_TS]
    prior = [r[IDX_VWAP] for r in rows[:end_idx] if start_ts <= r[IDX_TS] < target_ts]
    if len(prior) < 3:
        prior = [r[IDX_VWAP] for r in rows[max(0, end_idx - lookback_hours):end_idx]]
    if not prior:
        return None
    return statistics.median(prior)


def average_price_swing(rows: list[list[float | int]], window: int = 4) -> tuple[float, float]:
    """
    (swing, drift) of the hourly AVERAGE price over rolling windows of a few hours, as log ratios:
      swing  typical distance between the lowest and highest hourly average
      drift  typical one-way move from the first hour to the last
    Uses averages on purpose: the feed's lowest/highest prices are single trades, often one player
    swapping one item at a silly price, so the gap between them is not a spread anyone can trade.
    """
    logs = [math.log(r[IDX_VWAP]) for r in rows if r[IDX_VWAP] > 0]
    spans = [logs[i:i + window] for i in range(len(logs) - window + 1)]
    if not spans:
        return 0.0, 0.0
    return (
        statistics.median(max(w) - min(w) for w in spans),
        statistics.median(abs(w[-1] - w[0]) for w in spans),
    )


def _partition_windows(
    rows: list[list[float | int]], window_hours: int, latest_ts: int
) -> list[list[list[float | int]]]:
    """
    Partition sorted hourly rows into non-overlapping W-hour time buckets
    (skipping the first 12h so each bucket has a prior rolling anchor).
    Buckets are counted back from latest_ts, so the newest one is always complete.
    """
    if len(rows) < 6:
        return []
    first_ts = rows[0][IDX_TS]
    anchor_start = first_ts + min(12, max(3, len(rows) // 6)) * 3600
    buckets: dict[int, list[list[float | int]]] = {}
    for r in rows:
        if r[IDX_TS] < anchor_start:
            continue
        b_id = (latest_ts - r[IDX_TS]) // (window_hours * 3600)
        buckets.setdefault(int(b_id), []).append(r)
    return [buckets[k] for k in sorted(buckets.keys(), reverse=True) if buckets[k]]


def _suggest_base_qty(
    median_price: float,
    div_val_base: float,
    median_hourly_vol_base: float,
    target_order_div: float = 1.0,
) -> int:
    """
    Pick a practical integer base quantity:
    - Roughly ~target_order_div in value (default ~1 Div equivalent)
    - Capped at 5% of median hourly volume so orders can realistically fill
    - At least 1 unit; scaled slightly if price is small so integer ticks aren't too coarse.
    """
    if div_val_base > 0:
        ideal = max(1, int(round(target_order_div / div_val_base)))
    else:
        ideal = 1
    # If price is near 1..5, holding e.g. 5-10 units lets integer ratios express finer steps
    if median_price < 5.0 and div_val_base < 0.25:
        ideal = max(ideal, 5)
    vol_cap = max(1, int(math.floor(median_hourly_vol_base * 0.05)))
    return max(1, min(ideal, vol_cap))


def score_all_modes(
    history: dict[str, list[list[float | int]]],
    catalog: dict[str, Any],
    latest_ts: int,
    league: str,
) -> dict[str, Any]:
    """
    Score all tracked currency pairs across all three modes:
      1. short_term (active liquid bounce-to-drift shortlist — no fake profit claims)
      2. passive    (non-overlapping 4h limit-order spread swings + effective Gold)
      3. overnight  (non-overlapping 8h wick catchers, both Buy-Dip and Sell-Spike)

    Also emits a compact pair_matrix ready for v2 multi-hop loop scanning.
    """
    catalog_by_id = {c["id"]: c for c in catalog["currencies"]}
    fallback_fee = int(catalog.get("default_unverified_gold_fee", 1000))
    ref = compute_reference_values(history, latest_ts, catalog_by_id)
    div_values = ref["div_values"]
    chaos_per_div = ref["chaos_per_div"]

    short_term: list[dict[str, Any]] = []
    passive: list[dict[str, Any]] = []
    overnight: list[dict[str, Any]] = []
    pair_matrix: list[dict[str, Any]] = []

    cutoff_24h = latest_ts - 24 * 3600

    for pair_key, raw_rows in history.items():
        if "|" not in pair_key or not raw_rows:
            continue
        id_a, id_b = pair_key.split("|", 1)
        if id_a not in catalog_by_id or id_b not in catalog_by_id:
            continue

        # Sort chronologically and dedupe by timestamp
        rows_sorted = sorted(raw_rows, key=lambda r: r[IDX_TS])
        base_id, quote_id, rows = _choose_display_orientation(
            id_a, id_b, rows_sorted, div_values
        )
        base_meta = catalog_by_id[base_id]
        quote_meta = catalog_by_id[quote_id]

        rows_24h = [r for r in rows if r[IDX_TS] > cutoff_24h]
        if len(rows_24h) < 4:
            continue

        med_vwap_24h = statistics.median(r[IDX_VWAP] for r in rows_24h)
        latest_row = rows[-1]
        latest_vwap = latest_row[IDX_VWAP]
        med_vol_base = statistics.median(r[IDX_VOL_A] for r in rows_24h)
        med_vol_quote = statistics.median(r[IDX_VOL_B] for r in rows_24h)
        med_stk_base = statistics.median(r[IDX_STK_LO_A] for r in rows_24h)
        med_stk_quote = statistics.median(r[IDX_STK_LO_B] for r in rows_24h)

        div_val_base = div_values.get(base_id, 0.0)
        div_val_quote = div_values.get(quote_id, 0.0)
        hourly_vol_div = med_vol_base * div_val_base if div_val_base > 0 else (med_vol_quote * div_val_quote)

        # Swing, drift, volatility, and 24h trend, all from hourly averages
        log_returns = [
            math.log(rows_24h[i][IDX_VWAP] / rows_24h[i - 1][IDX_VWAP])
            for i in range(1, len(rows_24h))
            if rows_24h[i][IDX_VWAP] > 0 and rows_24h[i - 1][IDX_VWAP] > 0
        ]
        log_swing, log_drift = average_price_swing(rows_24h)
        vol_std = statistics.pstdev(log_returns) if len(log_returns) >= 2 else 0.0
        trend_24h_pct = (
            ((rows_24h[-1][IDX_VWAP] / rows_24h[0][IDX_VWAP]) - 1.0) * 100.0
            if rows_24h[0][IDX_VWAP] > 0
            else 0.0
        )

        # Gold fees (both legs explicit)
        fee_base, ver_base = gold_fee_for(base_id, catalog_by_id, fallback_fee)
        fee_quote, ver_quote = gold_fee_for(quote_id, catalog_by_id, fallback_fee)
        both_verified = ver_base and ver_quote

        sample_base_qty = _suggest_base_qty(med_vwap_24h, div_val_base, med_vol_base, target_order_div=1.0)
        _, sample_quote_qty, _ = snap_integer_order(med_vwap_24h, sample_base_qty)
        gold_buy_base = sample_base_qty * fee_base       # Trading UP: I Want Base
        gold_sell_base = sample_quote_qty * fee_quote    # Breaking DOWN: I Want Quote
        gold_roundtrip = gold_buy_base + gold_sell_base
        order_val_div = (
            sample_base_qty * div_val_base
            if div_val_base > 0
            else sample_quote_qty * div_val_quote
        )
        if order_val_div <= 0:
            continue
        roundtrip_gold_per_div = gold_roundtrip / order_val_div

        # Minimum integer tick % at 1 Base unit vs suggested stack size
        tick_pct_single = (1.0 / max(1.0, med_vwap_24h)) * 100.0
        tick_pct_stack = (1.0 / max(1.0, sample_quote_qty)) * 100.0

        # Sparkline (last 24 hourly VWAPs)
        sparkline = [round(r[IDX_VWAP], 4) for r in rows_24h[-24:]]

        # Save pair matrix entry (clean v2 hook for multi-hop graph loops)
        pair_matrix.append({
            "pair_id": f"{base_meta['slug']}_{quote_meta['slug']}",
            "base_id": base_id,
            "quote_id": quote_id,
            "base_slug": base_meta["slug"],
            "quote_slug": quote_meta["slug"],
            "vwap": round(latest_vwap, 6),
            "median_24h": round(med_vwap_24h, 6),
            "hourly_vol_div": round(hourly_vol_div, 2),
            "hours_24h": len(rows_24h),
            "gold_buy_unit": fee_base,
            "gold_sell_unit": fee_quote,
        })

        common_card = {
            "pair_id": f"{base_meta['slug']}_{quote_meta['slug']}",
            "base": {
                "id": base_id,
                "slug": base_meta["slug"],
                "name": base_meta["name"],
                "short": base_meta["short"],
                "icon": base_meta["icon"],
                "gold_fee": fee_base,
                "gold_verified": ver_base,
                "div_value": round(div_val_base, 6),
            },
            "quote": {
                "id": quote_id,
                "slug": quote_meta["slug"],
                "name": quote_meta["name"],
                "short": quote_meta["short"],
                "icon": quote_meta["icon"],
                "gold_fee": fee_quote,
                "gold_verified": ver_quote,
                "div_value": round(div_val_quote, 6),
            },
            "latest_vwap": round(latest_vwap, 4),
            "median_24h": round(med_vwap_24h, 4),
            "hourly_vol_base": round(med_vol_base, 1),
            "hourly_vol_quote": round(med_vol_quote, 1),
            "hourly_vol_div": round(hourly_vol_div, 2),
            "hours_active_24h": len(rows_24h),
            "hours_total": len(rows),
            "trend_24h_pct": round(trend_24h_pct, 2),
            "volatility_pct": round(vol_std * 100.0, 2),
            "median_stock_base": int(med_stk_base),
            "median_stock_quote": int(med_stk_quote),
            "tick_pct_single": round(tick_pct_single, 2),
            "tick_pct_stack": round(tick_pct_stack, 2),
            "suggested_base_qty": sample_base_qty,
            "suggested_quote_qty": sample_quote_qty,
            "order_cost_div": round(order_val_div, 4),
            "gold_buy_leg": gold_buy_base,
            "gold_sell_leg": gold_sell_base,
            "gold_roundtrip": gold_roundtrip,
            "gold_per_div": round(roundtrip_gold_per_div, 0),
            "gold_verified": both_verified,
            "sparkline": sparkline,
        }

        # =====================================================================
        # MODE 1: SHORT-TERM ACTIVE SHORTLIST
        # No fake expected profit — rank by liquidity, bounce-to-drift, stability, Gold efficiency
        # =====================================================================
        if len(rows_24h) >= 16 and hourly_vol_div >= 15.0:
            bounce_ratio = log_swing / max(log_drift, 0.004)
            range_pct = (math.exp(log_swing) - 1.0) * 100.0
            drift_pct = (math.exp(log_drift) - 1.0) * 100.0
            # Orders are whole items. If one step of the price is bigger than the whole swing even in a
            # 10 Div order (e.g. 4 vs 5 Div each), there is no realistic flip, so push the pair down.
            step_pct = 100.0 * div_val_quote / 10.0 if div_val_quote > 0 else tick_pct_stack
            step_factor = min(1.0, range_pct / step_pct) if step_pct > 0 else 1.0
            # Penalize huge Gold-per-Div breakdown costs gently, reward liquidity + bounce
            gold_factor = 1.0 / (1.0 + roundtrip_gold_per_div / 15000.0)
            stability_factor = 1.0 / (1.0 + vol_std * 10.0)
            liq_factor = math.log1p(hourly_vol_div)
            st_score = liq_factor * min(bounce_ratio, 12.0) * gold_factor * stability_factor * step_factor * (len(rows_24h) / 24.0)

            risk_label = "Low" if vol_std < 0.025 else ("Med" if vol_std < 0.06 else "High")
            short_term.append({
                **common_card,
                "mode": "short_term",
                "score": round(st_score, 3),
                "typical_range_pct": round(range_pct, 2),
                "typical_drift_pct": round(drift_pct, 2),
                "bounce_ratio": round(bounce_ratio, 2),
                "risk": risk_label,
                "gold_efficiency_label": (
                    "Great" if roundtrip_gold_per_div <= 6000
                    else ("OK" if roundtrip_gold_per_div <= 20000 else "Heavy")
                ),
            })

        # Build index lookup for rolling prior medians (strictly prior to each window)
        ts_to_idx = {r[IDX_TS]: i for i, r in enumerate(rows)}

        # =====================================================================
        # MODE 2: PASSIVE LIMIT ORDERS (Non-overlapping 4h windows)
        # =====================================================================
        windows_4h = _partition_windows(rows, 4, latest_ts)
        if len(windows_4h) >= 6 and hourly_vol_div >= 5.0:
            best_passive: dict[str, Any] | None = None
            min_fill_base = max(1, sample_base_qty)

            for half_spread in (0.02, 0.035, 0.05, 0.075, 0.10):
                # Must beat integer tick width at suggested stack size
                if (2.0 * half_spread * 100.0) <= (tick_pct_stack * 1.5):
                    continue
                blocks: list[tuple[int, bool, bool]] = []
                buy_hits = 0
                sell_hits = 0
                valid_w = 0
                for w in windows_4h:
                    first_idx = ts_to_idx[w[0][IDX_TS]]
                    anchor = _rolling_prior_median(rows, first_idx, 24)
                    if not anchor or anchor <= 0:
                        continue
                    valid_w += 1
                    tgt_buy = anchor * (1.0 - half_spread)
                    tgt_sell = anchor * (1.0 + half_spread)

                    hit_b = any(r[IDX_PMIN] <= tgt_buy and r[IDX_VOL_A] >= min_fill_base for r in w)
                    hit_s = any(r[IDX_PMAX] >= tgt_sell and r[IDX_VOL_A] >= min_fill_base for r in w)
                    if hit_b:
                        buy_hits += 1
                    if hit_s:
                        sell_hits += 1
                    avg_b = any(r[IDX_VWAP] <= tgt_buy and r[IDX_VOL_A] >= min_fill_base for r in w)
                    avg_s = any(r[IDX_VWAP] >= tgt_sell and r[IDX_VOL_A] >= min_fill_base for r in w)
                    blocks.append((w[-1][IDX_TS], hit_b and hit_s, avg_b and avg_s))

                stats = summarize_blocks(blocks, latest_ts, 4)
                both_hits = stats["hits"]
                if valid_w < 6 or both_hits < 2:
                    continue

                p_lb = stats["p_lb"]
                if p_lb <= 0.05:
                    continue

                # Compute exact integer order at current 24h median anchor
                b_qty = sample_base_qty
                q_buy = max(1, int(math.floor(b_qty * med_vwap_24h * (1.0 - half_spread))))
                q_sell = max(1, int(math.ceil(b_qty * med_vwap_24h * (1.0 + half_spread))))
                if q_sell <= q_buy:
                    continue

                profit_quote = q_sell - q_buy
                net_edge_pct = (profit_quote / q_buy) * 100.0
                profit_div = profit_quote * div_val_quote
                profit_chaos = profit_div * chaos_per_div

                gold_buy = b_qty * fee_base
                gold_sell = q_sell * fee_quote
                gold_rt = gold_buy + gold_sell
                # Account for non-refundable Gold on missed windows
                eff_gold_per_fill = gold_rt / p_lb
                profit_chaos_per_1k_eff_gold = (profit_chaos / max(eff_gold_per_fill, 1.0)) * 1000.0

                # Penalize strong directional drift (dangerous for passive inventory)
                drift_penalty = 1.0 / (1.0 + abs(trend_24h_pct) / 10.0)
                score = profit_chaos_per_1k_eff_gold * p_lb * math.log1p(hourly_vol_div) * drift_penalty

                cand = {
                    **common_card,
                    "mode": "passive",
                    "score": round(score, 3),
                    "window_hours": 4,
                    "target_spread_pct": round(net_edge_pct, 2),
                    "buy_qty_base": b_qty,
                    "buy_qty_quote": q_buy,
                    "buy_rate": round(q_buy / b_qty, 4),
                    "sell_qty_base": b_qty,
                    "sell_qty_quote": q_sell,
                    "sell_rate": round(q_sell / b_qty, 4),
                    "hits": both_hits,
                    "buy_hits": buy_hits,
                    "sell_hits": sell_hits,
                    "total_windows": valid_w,
                    "hit_strip": stats["strip"],
                    "recent_hit_pct": round(stats["recent_pct"], 1),
                    "wilson_lb_pct": round(p_lb * 100.0, 1),
                    "profit_quote": profit_quote,
                    "profit_chaos": round(profit_chaos, 2),
                    "profit_div": round(profit_div, 4),
                    "gold_buy_leg": gold_buy,
                    "gold_sell_leg": gold_sell,
                    "gold_roundtrip": gold_rt,
                    "effective_gold_per_fill": int(round(eff_gold_per_fill)),
                    "chaos_per_1k_eff_gold": round(profit_chaos_per_1k_eff_gold, 2),
                }
                if best_passive is None or cand["score"] > best_passive["score"]:
                    best_passive = cand

            if best_passive is not None:
                passive.append(best_passive)

        # =====================================================================
        # MODE 3: OVERNIGHT LONG-SHOT / WICK CATCHER (Non-overlapping 8h windows)
        # Evaluates BOTH directions:
        #   - "buy_dip"    (Trading UP: I Want Base -> LOW Gold risked on cancel!)
        #   - "sell_spike" (Breaking DOWN: I Want Quote -> Higher Gold risked)
        # =====================================================================
        windows_8h = _partition_windows(rows, 8, latest_ts)
        if len(windows_8h) >= 4 and hourly_vol_div >= 3.0:
            min_fill_base = max(1, sample_base_qty)

            for direction in ("buy_dip", "sell_spike"):
                best_ov: dict[str, Any] | None = None
                for dev in (0.06, 0.10, 0.15, 0.22, 0.30):
                    if (dev * 100.0) <= (tick_pct_stack * 1.5):
                        continue
                    blocks = []
                    valid_w = 0
                    for w in windows_8h:
                        first_idx = ts_to_idx[w[0][IDX_TS]]
                        anchor = _rolling_prior_median(rows, first_idx, 24)
                        if not anchor or anchor <= 0:
                            continue
                        valid_w += 1
                        if direction == "buy_dip":
                            tgt = anchor * (1.0 - dev)
                            hit = any(r[IDX_PMIN] <= tgt and r[IDX_VOL_A] >= min_fill_base for r in w)
                            avg = any(r[IDX_VWAP] <= tgt and r[IDX_VOL_A] >= min_fill_base for r in w)
                        else:
                            tgt = anchor * (1.0 + dev)
                            hit = any(r[IDX_PMAX] >= tgt and r[IDX_VOL_A] >= min_fill_base for r in w)
                            avg = any(r[IDX_VWAP] >= tgt and r[IDX_VOL_A] >= min_fill_base for r in w)
                        blocks.append((w[-1][IDX_TS], hit, avg))

                    stats = summarize_blocks(blocks, latest_ts, 8)
                    hits = stats["hits"]
                    if valid_w < 4 or hits < 2:
                        continue

                    p_lb = stats["p_lb"]
                    if p_lb <= 0.04:
                        continue

                    b_qty = sample_base_qty
                    normal_q = max(1, int(round(b_qty * med_vwap_24h)))
                    if direction == "buy_dip":
                        # I Want: b_qty of Base (Trading UP = low Gold!)
                        # I Have: q_order of Quote (discounted)
                        q_order = max(1, int(math.floor(b_qty * med_vwap_24h * (1.0 - dev))))
                        if q_order >= normal_q:
                            continue
                        upside_quote = normal_q - q_order
                        discount_pct = (upside_quote / normal_q) * 100.0
                        upside_roi_pct = (upside_quote / q_order) * 100.0
                        gold_risked = b_qty * fee_base
                        gold_exit = normal_q * fee_quote
                        is_trade_up = True
                        order_rate = q_order / b_qty
                        order_cost_div = q_order * div_val_quote
                    else:
                        # I Want: q_order of Quote (Breaking DOWN = high Gold!)
                        # I Have: b_qty of Base
                        q_order = max(1, int(math.ceil(b_qty * med_vwap_24h * (1.0 + dev))))
                        if q_order <= normal_q:
                            continue
                        upside_quote = q_order - normal_q
                        discount_pct = (upside_quote / normal_q) * 100.0
                        upside_roi_pct = discount_pct
                        gold_risked = q_order * fee_quote
                        gold_exit = b_qty * fee_base
                        is_trade_up = False
                        order_rate = q_order / b_qty
                        order_cost_div = b_qty * div_val_base

                    upside_div = upside_quote * div_val_quote
                    upside_chaos = upside_div * chaos_per_div

                    # Expected Gold burned per completed fill (entry paid every attempt; exit only when filled)
                    eff_gold_entry = gold_risked / p_lb
                    eff_gold_total = eff_gold_entry + gold_exit
                    chaos_per_1k_risk_gold = (upside_chaos * p_lb / max(gold_risked, 1.0)) * 1000.0
                    chaos_per_1k_total_gold = (upside_chaos / max(eff_gold_total, 1.0)) * 1000.0

                    # Thin book warning (thin books wick more often, but may not fill large orders)
                    thin_book = (med_stk_base < b_qty * 3) or (med_stk_quote < normal_q * 3)
                    score = chaos_per_1k_total_gold * math.log1p(hourly_vol_div) * (0.75 if thin_book else 1.0)

                    cand = {
                        **common_card,
                        "mode": "overnight",
                        "direction": direction,
                        "is_trade_up": is_trade_up,
                        "score": round(score, 3),
                        "window_hours": 8,
                        "discount_pct": round(discount_pct, 1),
                        "upside_roi_pct": round(upside_roi_pct, 1),
                        "order_cost_div": round(order_cost_div, 4),
                        "order_base_qty": b_qty,
                        "order_quote_qty": q_order,
                        "normal_quote_qty": normal_q,
                        "order_rate": round(order_rate, 4),
                        "hits": hits,
                        "total_windows": valid_w,
                        "hit_strip": stats["strip"],
                        "recent_hit_pct": round(stats["recent_pct"], 1),
                        "wilson_lb_pct": round(p_lb * 100.0, 1),
                        "upside_quote": upside_quote,
                        "upside_chaos": round(upside_chaos, 2),
                        "upside_div": round(upside_div, 4),
                        "gold_risked_per_night": gold_risked,
                        "gold_exit_leg": gold_exit,
                        "effective_gold_per_fill": int(round(eff_gold_total)),
                        "chaos_per_1k_risk_gold": round(chaos_per_1k_risk_gold, 2),
                        "chaos_per_1k_total_gold": round(chaos_per_1k_total_gold, 2),
                        "thin_book": thin_book,
                    }
                    if best_ov is None or cand["score"] > best_ov["score"]:
                        best_ov = cand

                if best_ov is not None:
                    overnight.append(best_ov)

    short_term.sort(key=lambda x: x["score"], reverse=True)
    passive.sort(key=lambda x: x["score"], reverse=True)
    overnight.sort(key=lambda x: x["score"], reverse=True)
    loops = _score_three_hop_loops(
        history=history,
        catalog_by_id=catalog_by_id,
        div_values=div_values,
        chaos_per_div=chaos_per_div,
        latest_ts=latest_ts,
        fallback_fee=fallback_fee,
    )

    return {
        "schema_version": 1,
        "league": league,
        "patch": catalog.get("patch", ""),
        "latest_hour_ts": latest_ts,
        "rates": {
            "chaos_per_div": ref["chaos_per_div"],
            "ex_per_div": ref["ex_per_div"],
            "ex_per_chaos": ref["ex_per_chaos"],
        },
        "currencies": [
            {
                "id": c["id"],
                "slug": c["slug"],
                "name": c["name"],
                "short": c["short"],
                "category": c["category"],
                "hub": c["hub"],
                "icon": c["icon"],
                "gold_fee": c["gold_fee"],
                "gold_fee_verified": c["gold_fee_verified"],
                "div_value": round(div_values.get(c["id"], 0.0), 6),
            }
            for c in catalog["currencies"]
        ],
        "counts": {
            "short_term": len(short_term),
            "passive": len(passive),
            "overnight": len(overnight),
            "loops": len(loops),
            "pairs_tracked": len(pair_matrix),
        },
        "short_term": short_term[:40],
        "passive": passive[:40],
        "overnight": overnight[:60],
        "loops": loops[:40],
        "pair_matrix": pair_matrix,
    }


def _hub_start_priority(cid: str) -> tuple[int, str]:
    """
    Prefer starting loops in Chaos > Divine > Exalted > other currencies.
    Chaos has ~23x finer whole-orb granularity than Divine (so a 1-2 Div loop yields
    whole-Chaos profit without needing 10+ Div to clear +1 whole Divine), while avoiding
    Exalted's heavy Gold-per-unit breakdown tax.
    """
    if cid == CHAOS_ID:
        return (0, cid)
    if cid == DIVINE_ID:
        return (1, cid)
    if cid == EXALTED_ID:
        return (2, cid)
    return (3, cid)


def _score_three_hop_loops(
    history: dict[str, list[list[float | int]]],
    catalog_by_id: dict[str, dict[str, Any]],
    div_values: dict[str, float],
    chaos_per_div: float,
    latest_ts: int,
    fallback_fee: int,
    min_bottleneck_vol_div: float = 50.0,
    min_pos_hours: int = 6,
) -> list[dict[str, Any]]:
    """
    Find persistent, liquid 3-hop loops (A -> B -> C -> A) over the last 24 hours.
    Anti-illusion safeguards:
      - Bottleneck hourly volume >= min_bottleneck_vol_div on ALL 3 legs
      - Persistence: positive mid-market edge (>1%) in >= min_pos_hours of last 24h
      - Reports BOTH Maker/Mid estimate (24h median VWAP) and Worst-Case Taker estimate
        (unfavorable hourly bound on all 3 legs) so 3x spread-crossing traps are explicit
      - Exact integer quantity simulation leg-by-leg + full 3-leg Gold cost
      - Deduplicates rotational duplicates (A->B->C, B->C->A, C->A->B)
    """
    cutoff_24h = latest_ts - 24 * 3600

    # Directed edge stats: edge_stats[(u, v)] = {...}
    # For u -> v, rate is "units of v received per 1 unit of u given".
    edge_stats: dict[tuple[str, str], dict[str, Any]] = {}
    adj: dict[str, list[str]] = {}

    for pair_key, raw_rows in history.items():
        if "|" not in pair_key or not raw_rows:
            continue
        id_a, id_b = pair_key.split("|", 1)
        if id_a not in catalog_by_id or id_b not in catalog_by_id:
            continue
        rows_24h = [r for r in raw_rows if r[IDX_TS] > cutoff_24h]
        if len(rows_24h) < 8:
            continue

        val_a = div_values.get(id_a, 0.0)
        val_b = div_values.get(id_b, 0.0)
        if val_a <= 0 and val_b <= 0:
            continue

        med_vol_div = (
            statistics.median(r[IDX_VOL_A] for r in rows_24h) * val_a
            if val_a > 0
            else statistics.median(r[IDX_VOL_B] for r in rows_24h) * val_b
        )
        if med_vol_div < min_bottleneck_vol_div:
            continue

        # Direction A -> B (receive B per 1 A): rate = vwap, unfavorable = p_min
        by_ts_ab = {r[IDX_TS]: r[IDX_VWAP] for r in rows_24h if r[IDX_VWAP] > 0}
        worst_ab = statistics.median(r[IDX_PMIN] for r in rows_24h if r[IDX_PMIN] > 0)
        med_ab = statistics.median(by_ts_ab.values())
        latest_ab = rows_24h[-1][IDX_VWAP]
        med_vol_a = statistics.median(r[IDX_VOL_A] for r in rows_24h)
        med_stk_a = statistics.median(r[IDX_STK_LO_A] for r in rows_24h)

        # Direction B -> A (receive A per 1 B): rate = 1/vwap, unfavorable = 1/p_max
        by_ts_ba = {r[IDX_TS]: 1.0 / r[IDX_VWAP] for r in rows_24h if r[IDX_VWAP] > 0}
        worst_ba = statistics.median(1.0 / r[IDX_PMAX] for r in rows_24h if r[IDX_PMAX] > 0)
        med_ba = statistics.median(by_ts_ba.values())
        latest_ba = 1.0 / rows_24h[-1][IDX_VWAP] if rows_24h[-1][IDX_VWAP] > 0 else med_ba
        med_vol_b = statistics.median(r[IDX_VOL_B] for r in rows_24h)
        med_stk_b = statistics.median(r[IDX_STK_LO_B] for r in rows_24h)

        edge_stats[(id_a, id_b)] = {
            "by_ts": by_ts_ab,
            "med": med_ab,
            "latest": latest_ab,
            "worst": worst_ab,
            "vol_div": med_vol_div,
            "vol_u": med_vol_a,
            "stock_give": int(med_stk_a),
            "stock_want": int(med_stk_b),
        }
        edge_stats[(id_b, id_a)] = {
            "by_ts": by_ts_ba,
            "med": med_ba,
            "latest": latest_ba,
            "worst": worst_ba,
            "vol_div": med_vol_div,
            "vol_u": med_vol_b,
            "stock_give": int(med_stk_b),
            "stock_want": int(med_stk_a),
        }
        adj.setdefault(id_a, []).append(id_b)
        adj.setdefault(id_b, []).append(id_a)

    seen_cycles: set[tuple[str, str, str]] = set()
    loops: list[dict[str, Any]] = []

    nodes = sorted(adj.keys())
    for a in nodes:
        for b in adj[a]:
            if b == a:
                continue
            for c in adj[b]:
                if c == a or c == b:
                    continue
                if (c, a) not in edge_stats:
                    continue

                # Canonicalize rotation to start at best hub vertex while preserving direction
                rotations = [(a, b, c), (b, c, a), (c, a, b)]
                best_rot = min(rotations, key=lambda rot: _hub_start_priority(rot[0]))
                if best_rot in seen_cycles:
                    continue
                seen_cycles.add(best_rot)

                u, v, w = best_rot
                e1 = edge_stats[(u, v)]
                e2 = edge_stats[(v, w)]
                e3 = edge_stats[(w, u)]

                # Persistence over common active hours in last 24h (simultaneous hours only!)
                common_ts = sorted(set(e1["by_ts"]) & set(e2["by_ts"]) & set(e3["by_ts"]))
                if len(common_ts) < 8:
                    continue
                hour_mults = [
                    e1["by_ts"][t] * e2["by_ts"][t] * e3["by_ts"][t]
                    for t in common_ts
                ]
                pos_hours = sum(1 for m in hour_mults if m > 1.01)
                persistence = pos_hours / len(common_ts)
                if pos_hours < min_pos_hours or persistence < 0.5:
                    continue

                # Compute simultaneous median multiplier and restrict leg medians to common_ts
                mid_mult = statistics.median(hour_mults)
                med_r1 = statistics.median(e1["by_ts"][t] for t in common_ts)
                med_r2 = statistics.median(e2["by_ts"][t] for t in common_ts)
                med_r3 = statistics.median(e3["by_ts"][t] for t in common_ts)
                latest_t = common_ts[-1]
                latest_mult = e1["by_ts"][latest_t] * e2["by_ts"][latest_t] * e3["by_ts"][latest_t]
                taker_mult = e1["worst"] * e2["worst"] * e3["worst"]
                mid_edge_pct = (mid_mult - 1.0) * 100.0
                latest_edge_pct = (latest_mult - 1.0) * 100.0
                taker_edge_pct = (taker_mult - 1.0) * 100.0

                if mid_edge_pct <= 1.0:
                    continue

                bottleneck_vol_div = min(e1["vol_div"], e2["vol_div"], e3["vol_div"])
                val_u = div_values.get(u, 0.0)
                val_v = div_values.get(v, 0.0)
                val_w = div_values.get(w, 0.0)
                if val_u <= 0:
                    continue

                # Try a practical grid of capital sizes (1..15 Div, capped at 5% bottleneck vol)
                # and pick the smallest stack that clears whole-orb profit cleanly.
                max_div_cap = min(15.0, max(1.0, bottleneck_vol_div * 0.05))
                cand_divs = [d for d in (1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 8.0, 10.0, 12.0, 15.0) if d <= max_div_cap + 1e-6]
                if not cand_divs:
                    cand_divs = [max_div_cap]

                chosen_sim = None
                for d_size in cand_divs:
                    cand_q0 = max(1, int(round(d_size / val_u)))
                    c_q1 = int(math.floor(cand_q0 * med_r1 + 1e-9))
                    if c_q1 <= 0:
                        continue
                    c_q2 = int(math.floor(c_q1 * med_r2 + 1e-9))
                    if c_q2 <= 0:
                        continue
                    c_q3 = int(math.floor(c_q2 * med_r3 + 1e-9))
                    if c_q3 - cand_q0 > 0:
                        chosen_sim = (cand_q0, c_q1, c_q2, c_q3)
                        break

                if chosen_sim is None:
                    continue
                q0, q1, q2, q3 = chosen_sim
                profit_u = q3 - q0

                net_edge_pct = (profit_u / q0) * 100.0
                profit_div = profit_u * val_u
                profit_chaos = profit_div * chaos_per_div

                fee_u, ver_u = gold_fee_for(u, catalog_by_id, fallback_fee)
                fee_v, ver_v = gold_fee_for(v, catalog_by_id, fallback_fee)
                fee_w, ver_w = gold_fee_for(w, catalog_by_id, fallback_fee)
                gold_leg1 = q1 * fee_v
                gold_leg2 = q2 * fee_w
                gold_leg3 = q3 * fee_u
                gold_total = gold_leg1 + gold_leg2 + gold_leg3
                chaos_per_1k_gold = (profit_chaos / max(gold_total, 1.0)) * 1000.0

                order_cost_div = q0 * val_u
                simultaneous_cost_div = (q0 * val_u) + (q1 * val_v) + (q2 * val_w)
                score = chaos_per_1k_gold * persistence * math.log1p(bottleneck_vol_div)

                meta_u = catalog_by_id[u]
                meta_v = catalog_by_id[v]
                meta_w = catalog_by_id[w]

                def _pack(m: dict[str, Any], fee: int, ver: bool, dv: float) -> dict[str, Any]:
                    return {
                        "id": m["id"],
                        "slug": m["slug"],
                        "name": m["name"],
                        "short": m["short"],
                        "icon": m["icon"],
                        "gold_fee": fee,
                        "gold_verified": ver,
                        "div_value": round(dv, 6),
                    }

                def _pack_leg(
                    f_meta: dict[str, Any],
                    t_meta: dict[str, Any],
                    give_q: int,
                    want_q: int,
                    edge: dict[str, Any],
                    leg_med: float,
                    gold_cost: int,
                    val_from: float,
                    val_to: float,
                ) -> dict[str, Any]:
                    stk_give = edge["stock_give"]
                    stk_want = edge["stock_want"]
                    give_div = stk_give * val_from
                    want_div = stk_want * val_to
                    q_ratio = (give_div / want_div) if want_div > 0.01 else (99.0 if give_div > 1.0 else 1.0)
                    return {
                        "from_short": f_meta["short"],
                        "to_short": t_meta["short"],
                        "give_qty": give_q,
                        "want_qty": want_q,
                        "rate_med": round(leg_med, 6),
                        "rate_latest": round(edge["latest"], 6),
                        "rate_worst": round(edge["worst"], 6),
                        "vol_div": round(edge["vol_div"], 1),
                        "vol_give": int(round(edge["vol_u"])),
                        "stock_give": stk_give,
                        "stock_want": stk_want,
                        "stock_give_div": round(give_div, 1),
                        "stock_want_div": round(want_div, 1),
                        "queue_ratio": round(min(q_ratio, 99.9), 1),
                        "queue_heavy": q_ratio >= 4.0,
                        "gold": gold_cost,
                    }

                packed_legs = [
                    _pack_leg(meta_u, meta_v, q0, q1, e1, med_r1, gold_leg1, val_u, val_v),
                    _pack_leg(meta_v, meta_w, q1, q2, e2, med_r2, gold_leg2, val_v, val_w),
                    _pack_leg(meta_w, meta_u, q2, q3, e3, med_r3, gold_leg3, val_w, val_u),
                ]
                has_heavy_queue = any(l["queue_heavy"] for l in packed_legs)

                loops.append({
                    "mode": "loops",
                    "loop_id": f"{meta_u['slug']}_{meta_v['slug']}_{meta_w['slug']}",
                    "score": round(score, 3),
                    "loop_type": "taker_candidate" if taker_edge_pct > 0.5 else "maker_loop",
                    "has_heavy_queue": has_heavy_queue,
                    "currencies": [
                        _pack(meta_u, fee_u, ver_u, val_u),
                        _pack(meta_v, fee_v, ver_v, val_v),
                        _pack(meta_w, fee_w, ver_w, val_w),
                    ],
                    "legs": packed_legs,
                    "start_qty": q0,
                    "end_qty": q3,
                    "profit_start_unit": profit_u,
                    "profit_div": round(profit_div, 4),
                    "profit_chaos": round(profit_chaos, 2),
                    "net_edge_pct": round(net_edge_pct, 2),
                    "mid_edge_pct": round(mid_edge_pct, 2),
                    "latest_edge_pct": round(latest_edge_pct, 2),
                    "taker_edge_pct": round(taker_edge_pct, 2),
                    "pos_hours_24h": pos_hours,
                    "active_hours_24h": len(common_ts),
                    "bottleneck_vol_div": round(bottleneck_vol_div, 1),
                    "gold_total": gold_total,
                    "chaos_per_1k_gold": round(chaos_per_1k_gold, 2),
                    "gold_verified": ver_u and ver_v and ver_w,
                    "order_cost_div": round(order_cost_div, 4),
                    "simultaneous_cost_div": round(simultaneous_cost_div, 4),
                })

    loops.sort(key=lambda x: x["score"], reverse=True)
    return loops

