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

import math
rep = {"hours": len(hours), "pairs": len(pairs)}
S = {C[c]["short"]: c for c in C}; DIV, CHA, EXA = S["Div"], S["Chaos"], S["Ex"]
FEE = {c: C[c]["gold_fee"] or 1000 for c in C}; KNOWN = {c: bool(C[c]["gold_fee_verified"]) for c in C}
P = {}
for key, rows in pairs.items():
    a, b = key.split("|")
    P[(a, b)] = {r[0]: (r[4], r[5]) for r in rows}; P[(b, a)] = {r[0]: (r[5], r[4]) for r in rows}
def px(x, y, t, n=1):
    """average amount of y per 1 x over the n hours ending at t, and x traded per hour"""
    d = P.get((x, y)); 
    if not d: return None
    v = [d[t - k * H] for k in range(n) if t - k * H in d]
    sx = sum(a for a, _ in v); return (sum(b for _, b in v) / sx, sx / n) if sx else None
def dv(c, t):
    if c == DIV: return 1.0
    best = None
    for hub in (DIV, CHA, EXA):
        if hub == c: continue
        r = px(c, hub, t, 3); h = (1, 0) if hub == DIV else px(hub, DIV, t, 3)
        if r and h:
            v = r[0] * h[0]; w = v * r[1]
            if best is None or w > best[1]: best = (v, w)
    return best[0] if best and best[1] >= 5 else None
def summ(x):
    if not x: return None
    x = sorted(x); return {"n": len(x), "avg": round(st.mean(x), 3), "median": round(st.median(x), 3), "won": round(sum(v > 0 for v in x) / len(x), 2), "worst": round(x[0], 2), "best": round(x[-1], 2)}
def halves(v, mid): return [summ([x for t, x in v if t < mid]), summ([x for t, x in v if t >= mid])]
# ---- A. loops, whole items, real budget ----
def run_loop(path, n, t_of_leg, slip):
    amt = n; gold = 0
    for i in range(3):
        x, y = path[i], path[(i + 1) % 3]; t, k = t_of_leg(i); r = px(x, y, t, k)
        if not r or r[1] * .05 < amt: return None
        amt = math.floor(amt * r[0] * (1 - slip) + 1e-9)
        if amt < 1: return None
        gold += amt * FEE[y]
    return amt, gold
def scan(T, budget=10, max_gold=300000, slip=.015):
    out = []; ids = list(C); dvs = {c: dv(c, T) for c in (DIV, CHA)}
    for s0 in (DIV, CHA):
        if not dvs[s0]: continue
        top = int(budget / dvs[s0]); sizes = range(1, top + 1) if s0 == DIV else sorted({max(1, top * k // 20) for k in range(1, 21)})
        for a in ids:
            if (s0, a) not in P or a == s0: continue
            for b in ids:
                if b in (s0, a) or (a, b) not in P or (b, s0) not in P: continue
                q = [px(s0, a, T, 3), px(a, b, T, 3), px(b, s0, T, 3)]
                if not all(q) or q[0][0] * q[1][0] * q[2][0] < 1.03: continue
                best = None
                for n in sizes:
                    r = run_loop((s0, a, b), n, lambda i: (T, 3), slip)
                    if not r or r[1] > max_gold: continue
                    prof = (r[0] - n) * dvs[s0]
                    if prof >= .15 and (best is None or prof > best["div"]): best = {"path": (s0, a, b), "n": n, "back": r[0], "div": prof, "gold": r[1], "edge": q[0][0] * q[1][0] * q[2][0] - 1, "vol": min(q[i][1] * (dv((s0, a, b)[i], T) or 0) for i in range(3))}
                if best: out.append(best)
    return out
Ts = list(range(first + 48 * H, last - 5 * H, 3 * H)); mid = Ts[len(Ts) // 2]; lp = defaultdict(list); used = defaultdict(int); keep = {}
RANK = {"most_profit": lambda c: c["div"], "profit_per_gold": lambda c: c["div"] / c["gold"], "busy_only": lambda c: c["div"] if c["vol"] >= 300 else -1}
for T in Ts:
    cands = scan(T); keep[T] = len(cands)
    for rk, f in RANK.items():
        for known in (True, False):
            pool = [c for c in cands if (not known or all(KNOWN[i] for i in c["path"])) and f(c) > 0]
            for c in sorted(pool, key=f, reverse=True)[:3]:
                for lag, name in ((1, "1h_per_step"), (3, "3h_per_step")):
                    r = run_loop(c["path"], c["n"], lambda i: (T + (i + 1) * lag * H, 1), .015)
                    if not r: lp[(rk, known, name, "stuck")].append((T, 0)); continue
                    d = (r[0] - c["n"]) * dv(c["path"][0], T)
                    lp[(rk, known, name, "div")].append((T, d)); lp[(rk, known, name, "gold")].append((T, r[1] / 1000)); lp[(rk, known, name, "expected")].append((T, c["div"]))
                if known: used[rk + " " + ">".join(C[i]["short"] for i in c["path"])] += 1
rep["loops"] = {"/".join(map(str, k)): halves(v, mid) for k, v in lp.items()}; rep["loop_paths"] = sorted(used.items(), key=lambda kv: -kv[1])[:40]
rep["loops_available"] = summ(list(keep.values()))
show = lambda c: [">".join(C[i]["short"] for i in c["path"]), c["n"], c["back"], round(c["div"], 2), c["gold"], round(100 * c["edge"], 1), round(c["vol"]), all(KNOWN[i] for i in c["path"])]
nowc = scan(last); rep["loops_now"] = {rk: [show(c) for c in sorted([c for c in nowc if f(c) > 0], key=f, reverse=True)[:12]] for rk, f in RANK.items()}
# ---- B. holding: does an item that is cheap (or rising) against Div keep going? ----
Ts = list(range(first + 96 * H, last - 48 * H, 6 * H)); mid = Ts[len(Ts) // 2]; items = [c for c in C if c != DIV]
val = {(c, t): dv(c, t) for c in items for t in range(first, last + 1, H)}
hold = defaultdict(list); base = defaultdict(list)
for T in Ts:
    fs = []
    for c in items:
        v = [val[(c, t)] for t in range(max(first + 24 * H, T - 168 * H), T + 1, H) if val.get((c, t))]
        n, n24, n72, f24, f48 = (val.get((c, T + k * H)) for k in (0, -24, -72, 24, 48))
        if not (len(v) > 60 and n and n24 and n72 and f24 and f48): continue
        fs.append((c, n / n24 - 1, n / n72 - 1, n / st.mean(v) - 1, f24 / n - 1, f48 / n - 1))
        base["24h"].append((T, 100 * (f24 / n - 1))); base["48h"].append((T, 100 * (f48 / n - 1)))
    for name, col in (("day_move", 1), ("3day_move", 2), ("vs_week_avg", 3)):
        o = sorted(fs, key=lambda f: f[col])
        for lab, grp in (("lowest4", o[:4]), ("highest4", o[-4:])):
            for f in grp:
                hold[f"{name} {lab} 24h"].append((T, 100 * f[4])); hold[f"{name} {lab} 48h"].append((T, 100 * f[5]))
rep["hold_vs_div_pct"] = {k: halves(v, mid) for k, v in hold.items()}; rep["hold_everything"] = {k: halves(v, mid) for k, v in base.items()}
rep["chaos_in_div_daily"] = [round(val.get((CHA, t)) or 0, 4) for t in range(first + 24 * H, last + 1, 24 * H)]
rep["ex_in_div_daily"] = [round(val.get((EXA, t)) or 0, 5) for t in range(first + 24 * H, last + 1, 24 * H)]
# ---- C. flips: pick what worked in the past days, then see the next days (all in Div) ----
def flip(x, y, T, h, g, buy_h=12, hold_h=36, budget=10):
    r = px(x, y, T, 3); vy = dv(y, T)
    if not r or not vy: return "skip"
    q = max(1, int(min(budget / 2 / (r[0] * vy), r[1] * .05)))
    pay = math.floor(q * r[0] * (1 - h) + 1e-9); get = max(pay + 1, math.ceil(pay * (1 + g) - 1e-9))
    if pay < 1 or pay * vy > budget or get / pay > (1 + g) * 1.04 or q * r[0] * vy < .5: return "skip"
    for i in range(1, buy_h + 1):
        a = px(x, y, T + i * H)
        if a and a[1] * .1 >= q and a[0] <= pay / q: break
    else: return None
    end = None
    for k in range(i + 1, i + hold_h + 1):
        a = px(x, y, T + k * H)
        if a:
            end = a[0]
            if a[1] * .1 >= q and a[0] >= get / q: end = get / q; break
    ve = dv(y, T + k * H); return 100 * (end * q * ve / (pay * vy) - 1) if end and ve else None
rules = [(h, g) for h in (0, .02, .04, .07) for g in (.04, .08, .15)]
Tall = list(range(first + 48 * H, last - 48 * H, 6 * H)); F = {}
liquid = [k for k in P if (px(*k, last, 24) or (0, 0))[1] * (dv(k[0], last) or 0) >= 100]
for k in liquid:
    for T in Tall:
        for ru in rules: F[(k, ru, T)] = flip(*k, T, *ru)
Tt = [T for T in Tall if T >= first + 192 * H]; mid = Tt[len(Tt) // 2]; fl = defaultdict(list); picks = 0
def past(k, ru, T):
    v = [F.get((k, ru, t)) for t in Tall if T - 168 * H <= t <= T - 48 * H]; tr = [x for x in v if isinstance(x, float)]
    if len(tr) < 5: return None
    m = st.mean(tr); return m - st.pstdev(tr) / math.sqrt(len(tr)), m, len(tr), len([x for x in v if x != "skip"])
for T in Tt:
    sc = sorted(((past(k, ru, T) or (-99,))[0], k, ru) for k in liquid for ru in rules if F[(k, ru, T)] != "skip")[::-1]
    seen = set(); n = 0
    for s_, k, ru in sc:
        if frozenset(k) in seen or s_ <= 0: continue
        seen.add(frozenset(k)); n += 1
        fl["picked_attempts"].append((T, 1 if isinstance(F[(k, ru, T)], float) else 0))
        if isinstance(F[(k, ru, T)], float): fl["picked_result_pct"].append((T, F[(k, ru, T)]))
        if n == 5: break
for ru in rules: fl[f"everything buy-{ru[0]} sell+{ru[1]}"] = [(T, F[(k, ru, T)]) for k in liquid for T in Tt if isinstance(F[(k, ru, T)], float)]
rep["flips"] = {k: halves(v, mid) for k, v in fl.items()}
sc = sorted((((past(k, ru, last + 48 * H) or past(k, ru, last) or (-99, 0, 0, 0)), k, ru) for k in liquid for ru in rules), key=lambda z: -z[0][0])[:25]
rep["flips_now"] = [[C[k[0]]["short"], C[k[1]]["short"], *ru, round(s_[0], 1), round(s_[1], 1), s_[2], s_[3], float(f"{px(*k, last, 3)[0]:.4g}")] for s_, k, ru in sc]
rep["last"] = last
(ROOT / "analysis/report.json").write_text(json.dumps(rep, separators=(",", ":")))
