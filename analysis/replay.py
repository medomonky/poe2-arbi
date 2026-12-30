"""One-off replay of the league: would the Scout's picks, or simple history rules, have made a profit?"""
import json, statistics as st, sys, time
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from scripts.fetch_and_score import GGG_ENDPOINT, http_get_json, merge_hour_into_history
from scripts.scoring import canonical_pair_key, orient_rows, score_all_modes
H = 3600
cat = json.loads((ROOT / "data/currencies.json").read_text())
cat = {**cat, "currencies": [c for c in cat["currencies"] if c["category"] == "Currency"]}
C = {c["id"]: c for c in cat["currencies"]}; LEAGUE = cat["default_league"]
last = (int(time.time()) // H - 1) * H
first = 1797015600  # 11 Dec 2026 19:00 UTC
hours = list(range(first, last + 1, H)); pairs = {}
with ThreadPoolExecutor(4) as ex:
    for ts, d in zip(hours, ex.map(lambda t: http_get_json(GGG_ENDPOINT.format(ts=t)), hours)):
        if d and isinstance(d.get("markets"), list):
            merge_hour_into_history(pairs, d["markets"], ts, LEAGUE, set(C))
for r in pairs.values(): r.sort()

import random
from scripts import best_trades as B
rep = {"hours": len(hours)}; S = {C[c]["short"]: c for c in C}; hubs = [S["Div"], S["Chaos"], S["Ex"]]
FEE = {c: C[c]["gold_fee"] or 1000 for c in C}; n = lambda c: C[c]["short"]
m = B.Market({k: [[r[0] // H, r[4], r[5]] for r in v] for k, v in pairs.items()}, hubs)
f0, l0 = first // H, last // H
Ts = list(range(f0 + 168, l0 - 48, 6)); mid = Ts[len(Ts) // 2]
def summ(v):
    fills = [x for _, x in v if x]
    if not fills: return {"tries": len(v), "fills": 0}
    o = {"tries": len(v), "fills": len(fills), "target": sum(x[2] for x in fills)}
    for i, nm in ((0, "other"), (1, "div")):
        z = sorted(100 * x[i] for x in fills); o[nm] = [round(st.mean(z), 2), round(st.median(z), 2), round(sum(a > 0 for a in z) / len(z), 2), round(z[0], 1), round(z[-1], 1)]
    return o
halves = lambda v: [summ([x for x in v if x[0] < mid]), summ([x for x in v if x[0] >= mid])]
res = {}
for basis in ("other", "div", "worse"):
    for vol in (100, 300, 1000):
        for by_fill in (True, False):
            v = []
            for T in Ts:
                for t in B.rank_trades(m, T, 5, basis, vol, by_fill):
                    v.append((T, B.attempt(m, t["item"], t["other"], T, t["discount"], t["target"])))
            res[f"{basis}/{vol}/{'x_fill' if by_fill else 'plain'}"] = halves(v)
random.seed(1); v = []
for T in Ts:
    pool = [(a, b) for a, b in m.sides if (m.price(a, b, T, 24) or (0, 0))[1] * (m.value(a, T) or 0) >= 100]
    for _ in range(5):
        for _ in range(30):
            a, b = random.choice(pool); d, g = random.choice(B.DISCOUNTS), random.choice(B.TARGETS); r = B.attempt(m, a, b, T, d, g)
            if r != "skip": v.append((T, r)); break
res["random"] = halves(v)
sp, ss = [], []
for T in Ts:
    hist = {k: [r for r in w if (T - 168) * H <= r[0] <= T * H] for k, w in pairs.items()}; o = score_all_modes({k: w for k, w in hist.items() if w}, cat, T * H, LEAGUE)
    for it in [x for x in o["passive"] if x["buy_qty_quote"] * x["quote"]["div_value"] <= 10][:5]:
        sp.append((T, B.replay(m, it["base"]["id"], it["quote"]["id"], T, (it["buy_qty_base"], it["buy_qty_quote"], it["sell_qty_quote"]))))
    for it in o["short_term"][:5]:
        r = B.attempt(m, it["base"]["id"], it["quote"]["id"], T, .02, .04)
        if r != "skip": ss.append((T, r))
res["scout_passive"] = halves(sp); res["scout_short_term"] = halves(ss); rep["res"] = res
rep["picks_seen"] = sorted(((k, c) for k, c in __import__("collections").Counter(f"{n(t['item'])}/{n(t['other'])}" for T in Ts for t in B.rank_trades(m, T, 5)).items()), key=lambda z: -z[1])
def show(t):
    g = t["qty"] * FEE[t["item"]] + t["get_back"] * FEE[t["other"]]
    return [f"{t['qty']} {n(t['item'])} for {t['pay']} {n(t['other'])}, sell {t['get_back']}", t["discount"], t["target"], f"{t['fills']}/{t['tries']} filled", t["at_target"], t["lost"], round(100 * t["avg_return"], 1), round(100 * t["avg_return_div"], 1), round(100 * t["worst_return"], 1), round(100 * t["score"], 1), g, round(t["div_per_hour"]), round(t["pay"] * m.value(t["other"], l0), 2), round((t["get_back"] - t["pay"]) * m.value(t["other"], l0) / m.value(hubs[1], l0), 1)]
rep["now"] = {k: [show(t) for t in B.rank_trades(m, l0, 20, *a)] for k, a in {"worse100": ("worse", 100), "worse1000": ("worse", 1000)}.items()}
rep["last"] = last
(ROOT / "analysis/report.json").write_text(json.dumps(rep, separators=(",", ":")))
