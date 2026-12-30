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
rep = {"hours": len(hours), "pairs": len(pairs)}
ORI = {}
def rows_of(base, quote):
    k = (base, quote)
    if k not in ORI:
        a, b, key = canonical_pair_key(base, quote)
        ORI[k] = {r[0]: r for r in orient_rows(pairs.get(key, []), base != a)}
    return ORI[k]
def sim(rows, T, q, pb, ps, buy_h, hold_h, loose=False):
    """None = never bought. Strict: an hour's AVERAGE must reach the price, with 10x the order traded."""
    for h in range(1, buy_h + 1):
        r = rows.get(T + h * H)
        if r and r[4] >= 10 * q and (r[2] if loose else r[1]) <= pb: break
    else: return None
    end = None
    for k in range(h + 1, h + hold_h + 1):
        r = rows.get(T + k * H)
        if not r: continue
        end = r[1]
        if r[4] >= 10 * q and (r[3] if loose else r[1]) >= ps: return ps / pb - 1, True
    return (end / pb - 1, False) if end else None
def summ(res):
    f = [r for r in res if r]
    if not f: return {"n": len(res), "bought": 0}
    x = sorted(r[0] * 100 for r in f)
    return {"n": len(res), "bought": len(f), "sold_at_target": sum(r[1] for r in f), "avg_pct": round(st.mean(x), 2),
            "median_pct": round(st.median(x), 2), "lost_money": sum(v < 0 for v in x), "worst": round(x[0], 1), "best": round(x[-1], 1)}
# ---- 1. the Scout as it is now ----
scout = defaultdict(list); promised = defaultdict(list); loops = []
for T in range(first + 72 * H, last - 60 * H + 1, 12 * H):
    hist = {k: [r for r in v if T - 168 * H <= r[0] <= T] for k, v in pairs.items()}
    hist = {k: v for k, v in hist.items() if v}
    o = score_all_modes(hist, cat, T, LEAGUE)
    for it in [x for x in o["passive"] if x["buy_qty_quote"] * x["quote"]["div_value"] <= 10][:5]:
        R = rows_of(it["base"]["id"], it["quote"]["id"]); q = it["buy_qty_base"]
        for loose in (False, True):
            scout["passive_" + ("spikes" if loose else "average")].append(sim(R, T, q, it["buy_rate"], it["sell_rate"], 24, 48, loose))
        promised["passive"].append(it["target_spread_pct"])
    for it in [x for x in o["overnight"] if x["direction"] == "buy_dip" and x["order_cost_div"] <= 10][:5]:
        R = rows_of(it["base"]["id"], it["quote"]["id"]); q = it["order_base_qty"]
        for loose in (False, True):
            scout["overnight_" + ("spikes" if loose else "average")].append(sim(R, T, q, it["order_rate"], it["normal_quote_qty"] / q, 10, 48, loose))
        promised["overnight"].append(it["upside_roi_pct"])
    for it in o["short_term"][:5]:
        R = rows_of(it["base"]["id"], it["quote"]["id"]); half = max(.015, it["typical_range_pct"] / 200)
        scout["short_term_average"].append(sim(R, T, 1, it["latest_vwap"] * (1 - half), it["latest_vwap"] * (1 + half), 6, 24))
    for it in o["loops"][:5]:
        ids = [c["id"] for c in it["currencies"]]; amt = 1
        for i in range(3):
            r = rows_of(ids[i], ids[(i + 1) % 3]).get(T + (i + 1) * H)
            amt = amt * r[1] if r and amt else None
        if amt: loops.append((amt - 1, amt > 1)); promised["loops"].append(it["net_edge_pct"])
rep["scout"] = {k: summ(v) for k, v in scout.items()}; rep["scout"]["loops"] = summ(loops)
rep["promised_median_pct"] = {k: st.median(v) for k, v in promised.items()}
# ---- 2. history rules on every liquid pair whose price moves in fine enough steps ----
divid = next(c for c in C if C[c]["short"] == "Div"); cur = score_all_modes({k: [r for r in v if r[0] >= last - 168 * H] for k, v in pairs.items()}, cat, last, LEAGUE)
DV = {c["id"]: c["div_value"] for c in cur["currencies"]}
def feats(R, T):
    v = [(t, R[t][1]) for t in range(T - 168 * H, T + 1, H) if t in R]
    d = [p for t, p in v if t > T - 24 * H]
    if len(d) < 20 or len(v) < 60: return None
    rec = [R[t] for t in (T, T - H, T - 2 * H) if t in R]
    if not rec: return None
    now = sum(r[5] for r in rec) / sum(r[4] for r in rec); a7 = st.mean(p for _, p in v)
    old = [p for t, p in v if T - 26 * H <= t <= T - 22 * H]
    r24 = [R[t] for t in range(T - 23 * H, T + 1, H) if t in R]
    hrs = [p for _, p in v][-48:]; wob = st.median(abs(b / a - 1) for a, b in zip(hrs, hrs[1:]))
    return dict(now=now, a7=a7, dev7=now / a7 - 1, mom=now / st.mean(old) - 1 if old else 0, vol=st.median(r[4] for r in r24), wob=wob,
                rank=sum(p > now for _, p in v) / len(v), hi=max(p for _, p in v), lo=min(p for _, p in v), m24=st.median(d))
uni = []
for k in pairs:
    a, b = k.split("|")
    for x, y in ((a, b), (b, a)):
        if DV.get(x) and DV.get(y) and DV[y] / 5 <= .02: uni.append((x, y))
Ts = list(range(first + 96 * H, last - 60 * H + 1, 6 * H)); mid = Ts[len(Ts) // 2]
bk = lambda v, cuts: sum(v > c for c in cuts); obs = []
for x, y in uni:
    R = rows_of(x, y)
    for T in Ts:
        f = feats(R, T)
        if f and f["vol"] * DV[x] >= 100: obs.append((x, y, T, f))
rep["rule_observations"] = len(obs); rep["rule_pairs"] = len({o[:2] for o in obs})
grid = {}
for h in (0.0, .02, .04, .07, .10):
    for g in (.03, .05, .08, .12, .20):
        cells = defaultdict(list)
        for x, y, T, f in obs:
            q = max(1, round(3 / DV[x])); pb = f["now"] * (1 - h)
            res = sim(R := rows_of(x, y), T, q, pb, pb * (1 + g), 12, 48)
            half = "A" if T < mid else "B"
            for key in (("all",), ("dev7", bk(f["dev7"], (-.15, -.05, .05, .15))), ("mom", bk(f["mom"], (-.10, -.04, .04, .10))), ("wob", bk(f["wob"], (.01, .02, .04))),
                        ("dev_mom", bk(f["dev7"], (-.10, .10)), bk(f["mom"], (-.04, .04)))):
                cells[key + (half,)].append(res)
        grid[f"buy-{h:.0%} sell+{g:.0%}"] = {"/".join(map(str, k)): (lambda s: [s["n"], s["bought"], s.get("avg_pct"), s.get("median_pct"), s.get("lost_money")])(summ(v)) for k, v in sorted(cells.items(), key=str)}
rep["grid"] = grid
# per pair, holding the same simple rule
pp = defaultdict(list)
for x, y, T, f in obs:
    pp[(x, y)].append((T, sim(rows_of(x, y), T, max(1, round(3 / DV[x])), f["now"] * .98, f["now"] * .98 * 1.05, 12, 48)))
rep["per_pair_buy-2_sell+5"] = {f"{C[x]['short']}/{C[y]['short']}": [(lambda s: [s["n"], s["bought"], s.get("avg_pct"), s.get("lost_money")])(summ([r for T, r in v if (T < mid) == e])) for e in (True, False)] for (x, y), v in pp.items()}
# ---- 3. where every liquid pair stands now ----
nowt = []
for x, y in uni + [(a, divid) for a in C if a != divid and DV.get(a, 0) > .2]:
    R = rows_of(x, y); f = feats(R, last)
    if f and f["vol"] * DV[x] >= 50:
        L = [r[1] for r in R.values()]
        nowt.append([C[x]["short"], C[y]["short"]] + [float(f"{f[k]:.4g}") for k in ("now", "m24", "a7", "hi", "lo")] + [round(100 * f[k], 1) for k in ("dev7", "mom", "wob", "rank")] + [round(f["vol"] * DV[x]), float(f"{DV[x]:.4g}")])
rep["now_cols"] = "base quote now m24 avg7 hi7 lo7 dev7% mom24% wobble% cheaper_than% divperhour base_div"; rep["now"] = nowt; rep["last"] = last; rep["rates"] = cur["rates"]
(ROOT / "analysis/report.json").write_text(json.dumps(rep, separators=(",", ":")))
