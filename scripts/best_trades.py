"""
Best trades: replays simple buy-low / sell-back orders on every pair over the past week and keeps the
ones that would really have worked.

An order only counts as filled when an hour's AVERAGE price reached it and at least 10x the order was
traded that hour. Single cheap or expensive trades are ignored, because you can't count on getting them.
Works on the league archive: {"a|b": [[hour, volume_a, volume_b], ...]}.
"""

from __future__ import annotations

import json
import math
import statistics
import sys
from pathlib import Path
from typing import Any, Iterable

ORDER_DIV = 5.0  # size of the replayed orders
DISCOUNTS = (0.0, 0.02, 0.04, 0.07)  # buy this far below the current average...
TARGETS = (0.04, 0.08, 0.15)  # ...and sell back this far above what you paid
BUY_HOURS = 12  # cancel if it hasn't been bought by then
HOLD_HOURS = 36  # sell at the going price if the target isn't reached by then
FORCED_EXIT_COST = 0.02
TRY_EVERY_HOURS = 6
LOOKBACK_HOURS = 168
MIN_FILLS = 5
MIN_DIV_PER_HOUR = 100.0
FILL_VOLUME = 10  # hourly volume needed, as a multiple of the order


class Market:
    """Hourly average prices in both directions, plus every item's value in Divine."""

    def __init__(self, pairs: dict[str, list[list[int]]], hubs: Iterable[str]):
        self.hubs = list(hubs)  # Divine first
        self.sides: dict[tuple[str, str], dict[int, tuple[int, int]]] = {}
        for key, rows in pairs.items():
            a, b = key.split("|", 1)
            good = [r for r in rows if r[1] > 0 and r[2] > 0]
            self.sides[(a, b)] = {r[0]: (r[1], r[2]) for r in good}
            self.sides[(b, a)] = {r[0]: (r[2], r[1]) for r in good}
        self._values: dict[tuple[str, int], float | None] = {}
        self._tries: dict[tuple, Any] = {}

    def price(self, item: str, other: str, hour: int, hours: int = 1) -> tuple[float, float] | None:
        """(other per 1 item, items traded per hour) over the `hours` ending at `hour`."""
        side = self.sides.get((item, other))
        if not side:
            return None
        rows = [side[h] for h in range(hour - hours + 1, hour + 1) if h in side]
        sold = sum(r[0] for r in rows)
        return (sum(r[1] for r in rows) / sold, sold / hours) if sold else None

    def value(self, item: str, hour: int) -> float | None:
        """Divine per 1 item, through whichever of Divine, Chaos or Exalted it trades most with."""
        if item == self.hubs[0]:
            return 1.0
        if (item, hour) not in self._values:
            best = None
            for hub in self.hubs:
                if hub == item:
                    continue
                direct = self.price(item, hub, hour, 3)
                to_div = (1.0, 0.0) if hub == self.hubs[0] else self.price(hub, self.hubs[0], hour, 3)
                if direct and to_div:
                    value = direct[0] * to_div[0]
                    if best is None or value * direct[1] > best[1]:
                        best = (value, value * direct[1])
            self._values[(item, hour)] = best[0] if best and best[1] >= 5 else None
        return self._values[(item, hour)]


def plan_order(m: Market, item: str, other: str, hour: int, discount: float, target: float, order_div: float = ORDER_DIV):
    """Whole-number order (qty, pay, get_back), or None if whole numbers can't express these prices."""
    now = m.price(item, other, hour, 3)
    other_value = m.value(other, hour)
    if not now or not other_value:
        return None
    qty = max(1, int(min(order_div / (now[0] * other_value), now[1] * 0.05)))
    pay = math.floor(qty * now[0] * (1 - discount) + 1e-9)
    if pay < 1 or not 0.5 <= pay * other_value <= order_div * 1.3:
        return None
    get_back = max(pay + 1, math.ceil(pay * (1 + target) - 1e-9))
    if get_back / pay > (1 + target) * 1.04:
        return None
    return qty, pay, get_back


def replay(m: Market, item: str, other: str, hour: int, order: tuple[int, int, int]) -> tuple[float, float, bool] | None:
    """(return in `other`, return in Divine, sold at target) for an order placed after `hour`; None = never bought."""
    qty, pay, get_back = order
    bought = None
    for h in range(hour + 1, hour + BUY_HOURS + 1):
        p = m.price(item, other, h)
        if p and p[1] >= FILL_VOLUME * qty and p[0] <= pay / qty:
            bought = h
            break
    if bought is None:
        return None
    result = None
    for h in range(bought + 1, bought + HOLD_HOURS + 1):
        p = m.price(item, other, h)
        if not p:
            continue
        if p[1] >= FILL_VOLUME * qty and p[0] >= get_back / qty:
            result = (get_back / pay, h, True)
            break
        result = (p[0] * qty / pay * (1 - FORCED_EXIT_COST), h, False)
    before, after = m.value(other, bought), m.value(other, result[1]) if result else None
    if not result or not before or not after:
        return None
    return result[0] - 1, result[0] * after / before - 1, result[2]


def attempt(m: Market, item: str, other: str, hour: int, discount: float, target: float, order_div: float = ORDER_DIV):
    """Plans and replays one order. Returns "skip" (no sensible order), None (not bought) or the result."""
    key = (item, other, hour, discount, target, order_div)
    if key not in m._tries:
        order = plan_order(m, item, other, hour, discount, target, order_div)
        m._tries[key] = replay(m, item, other, hour, order) if order else "skip"
    return m._tries[key]


def _low_estimate(values: list[float]) -> float:
    return statistics.mean(values) - statistics.pstdev(values) / math.sqrt(len(values))


def rank_trades(m: Market, hour: int, limit: int = 30) -> list[dict[str, Any]]:
    """
    Best trades to place after `hour`, using nothing newer than `hour`.

    Score = a cautious average return of the filled replays. Each return counts at the worse of two
    views, in the item you paid with and in Divine, so a trade can't rank high only because the item
    it is priced in happened to rise.
    """
    last_try = hour - BUY_HOURS - HOLD_HOURS
    starts = range(last_try, hour - LOOKBACK_HOURS, -TRY_EVERY_HOURS)
    found: dict[frozenset, dict[str, Any]] = {}
    for item, other in m.sides:
        day = m.price(item, other, hour, 24)
        value = m.value(item, hour)
        if not day or not value or day[1] * value < MIN_DIV_PER_HOUR:
            continue
        for discount in DISCOUNTS:
            for target in TARGETS:
                order = plan_order(m, item, other, hour, discount, target)
                if not order:
                    continue
                tries = [t for t in (attempt(m, item, other, s, discount, target) for s in starts) if t != "skip"]
                fills = [t for t in tries if t]
                if len(fills) < MIN_FILLS:
                    continue
                score = _low_estimate([min(t[0], t[1]) for t in fills])
                key = frozenset((item, other))
                if score <= 0 or (key in found and found[key]["score"] >= score):
                    continue
                found[key] = {
                    "item": item, "other": other, "score": score, "discount": discount, "target": target,
                    "qty": order[0], "pay": order[1], "get_back": order[2],
                    "tries": len(tries), "fills": len(fills), "at_target": sum(t[2] for t in fills),
                    "lost": sum(t[0] < 0 for t in fills),
                    "avg_return": statistics.mean(t[0] for t in fills), "worst_return": min(t[0] for t in fills),
                    "avg_return_div": statistics.mean(t[1] for t in fills), "div_per_hour": day[1] * value,
                }
    return sorted(found.values(), key=lambda t: -t["score"])[:limit]


def track_record(m: Market, hour: int, days: int = 7, top: int = 5) -> dict[str, Any]:
    """What the top picks of the past days, chosen with only the data of that moment, went on to do."""
    results = []
    for day in range(days):
        then = hour - BUY_HOURS - HOLD_HOURS - 24 * day
        for t in rank_trades(m, then, top):
            results.append(attempt(m, t["item"], t["other"], then, t["discount"], t["target"]))
    fills = [r for r in results if r]
    return {
        "days": days,
        "picks": len(results),
        "bought": len(fills),
        "hit_target": sum(r[2] for r in fills),
        "lost_money_in_div": sum(r[1] < 0 for r in fills),
        "avg_return_div_pct": round(100 * statistics.mean(r[1] for r in fills), 1) if fills else None,
    }


def write_best_trades(archive: dict[str, Any] | None, catalog: dict[str, Any], hour: int, output_dir: Path) -> None:
    """Writes best.json. Never raises: a problem here must not stop the hourly prices from being published."""
    try:
        if not archive:
            return
        meta = {c["id"]: c for c in catalog["currencies"]}
        hubs = [next(c["id"] for c in catalog["currencies"] if c["slug"] == s) for s in ("divine", "chaos", "exalted")]
        m = Market({k: v for k, v in archive["pairs"].items() if all(i in meta for i in k.split("|"))}, hubs)
        chaos = m.value(hubs[1], hour) or 1.0
        unknown_fee = int(catalog.get("default_unverified_gold_fee", 1000))
        fee = lambda i: int(meta[i]["gold_fee"] or unknown_fee)  # noqa: E731
        trades = []
        for t in rank_trades(m, hour):
            item, other = t["item"], t["other"]
            a, b = meta[item]["name"], meta[other]["name"]
            side = m.sides[(item, other)]
            week = [side[h][1] / side[h][0] for h in range(hour - 167, hour + 1) if h in side]
            league = [q / n for n, q in side.values()]
            day = [side[h] for h in range(hour - 23, hour + 1) if h in side]
            now = m.price(item, other, hour, 3)[0]
            before = m.price(item, other, hour - 24, 3)
            worth = m.value(other, hour)
            trades.append({
                "buy": f"{t['qty']} {a} for {t['pay']} {b}",
                "sell_back": f"{t['qty']} {a} for {t['get_back']} {b}",
                "base_id": item, "quote_id": other,
                "qty": t["qty"], "pay": t["pay"], "get_back": t["get_back"],
                "cost_div": round(t["pay"] * worth, 3),
                "profit_pct": round(100 * (t["get_back"] / t["pay"] - 1), 1),
                "profit_chaos": round((t["get_back"] - t["pay"]) * worth / chaos, 2),
                "gold_total": t["qty"] * fee(item) + t["get_back"] * fee(other),
                "gold_exact": bool(meta[item]["gold_fee_verified"] and meta[other]["gold_fee_verified"]),
                "past_week": {
                    "times_tried": t["tries"], "times_bought": t["fills"], "hit_target": t["at_target"],
                    "lost_money": t["lost"], "avg_return_pct": round(100 * t["avg_return"], 1),
                    "worst_return_pct": round(100 * t["worst_return"], 1),
                    "avg_return_div_pct": round(100 * t["avg_return_div"], 1),
                },
                "score": round(100 * t["score"], 2),
                "price_now": float(f"{now:.5g}"),
                "change_24h_pct": round(100 * (now / before[0] - 1), 1) if before else None,
                "vs_7d_average_pct": round(100 * (now / statistics.mean(week) - 1), 1),
                "cheaper_than_pct_of_league": round(100 * sum(p > now for p in league) / len(league)),
                "item_sold_per_hour": round(statistics.median(n for n, _ in day), 1),
                "other_sold_per_hour": round(statistics.median(q for _, q in day), 1),
                "div_per_hour": round(t["div_per_hour"]),
                "hours_active_24h": len(day),
                "prices_24h": [float(f"{q / n:.5g}") for n, q in day],
            })
        out = {
            "schema_version": 1,
            "about": (
                "Buy an item with a limit order, then sell it back with a second one. Ranked by replaying the same "
                f"order every {TRY_EVERY_HOURS} hours over the past week: cancel if not bought within {BUY_HOURS}h, sell at the "
                f"going price if the target isn't reached {HOLD_HOURS}h after buying. Filled only if an hour's average price got there. "
                "Prices are per 1 of the item bought. Past results are no guarantee."
            ),
            "league": archive["league"],
            "latest_hour_ts": hour * 3600,
            "chaos_per_div": round(1 / chaos, 2),
            "track_record": track_record(m, hour),
            "trades": trades,
        }
        (output_dir / "best.json").write_text(json.dumps(out, indent=1), encoding="utf-8")
        print(f"[info] Best trades: {len(trades)}, past picks {out['track_record']}")
    except Exception as e:  # noqa: BLE001
        print(f"[warn] Best trades not updated: {e!r}", file=sys.stderr)
