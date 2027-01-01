/**
 * Price-history checks for the calculators.
 * The Overnight check mirrors the overnight mode in scripts/scoring.py (8h blocks, rolling 24h median) so any
 * price typed into the calculator is judged the same way as the Overnight cards.
 */
const Poe2History = (() => {
  "use strict";

  // Row layout in history.json: [ts, vwap, p_min, p_max, vol_a, vol_b, ...]
  const HOUR = 3600;
  // Block length per calculator, same as the Scout cards: Passive counts 4h blocks, Overnight 8h.
  const OVERNIGHT_BLOCK_HOURS = 8;
  const ROUND_TRIP_BLOCK_HOURS = 4;
  const LOOP_BLOCK_HOURS = 8;
  // A price block loses half its weight every 48h, so recent hits count most.
  // Keep in sync with HIT_HALF_LIFE_HOURS in scripts/scoring.py.
  const HALF_LIFE_HOURS = 48;
  const SCORER_DEVS = [0.06, 0.1, 0.15, 0.22, 0.3];

  function median(values) {
    const s = [...values].sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  function wilsonLowerBound(hits, n, z = 1.2816) {
    if (n <= 0 || hits <= 0) return 0;
    const p = hits / n;
    const z2 = z * z;
    const center = p + z2 / (2 * n);
    const margin = z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n);
    return Math.max(0, (center - margin) / (1 + z2 / n));
  }

  /**
   * Collects one result per block (oldest first) and sums them up:
   *   touched / avgReached / total  plain counts
   *   touchPct / avgPct             shares with recent blocks weighing more
   *   strip                         per block: 2 = hourly average got there, 1 = only a spike, 0 = no
   *   lowerBound / avgLowerBound    conservative versions, on the effective sample size
   */
  function createTally(latestTs, blockHours) {
    const blocks = [];
    return {
      add(lastTs, touched, avg) {
        blocks.push({ age: Math.floor((latestTs - lastTs) / (blockHours * HOUR)), w: 0.5 ** (Math.max(0, latestTs - lastTs) / HOUR / HALF_LIFE_HOURS), touched, avg });
      },
      result() {
        const sum = (f) => blocks.reduce((acc, b) => acc + f(b), 0);
        const totalW = sum((b) => b.w);
        const share = (key) => (totalW > 0 ? sum((b) => (b[key] ? b.w : 0)) / totalW : 0);
        const nEff = totalW > 0 ? (totalW * totalW) / sum((b) => b.w * b.w) : 0;
        const touchShare = share("touched");
        const avgShare = share("avg");
        // One character per block back to now; "-" marks a block without trades, so position = time.
        const byAge = new Map(blocks.map((b) => [b.age, b.avg ? "2" : b.touched ? "1" : "0"]));
        let strip = "";
        for (let age = Math.max(-1, ...byAge.keys()); age >= 0; age--) strip += byAge.get(age) || "-";
        return {
          touched: blocks.filter((b) => b.touched).length,
          avgReached: blocks.filter((b) => b.avg).length,
          total: blocks.length,
          touchPct: Math.round(touchShare * 100),
          avgPct: Math.round(avgShare * 100),
          strip,
          lowerBound: wilsonLowerBound(touchShare * nEff, nEff),
          avgLowerBound: wilsonLowerBound(avgShare * nEff, nEff),
        };
      },
    };
  }

  /** Hourly rows for a pair as { ts, avg, min, max, vol }, priced in quote per 1 base. */
  function getRows(pairs, baseId, quoteId) {
    const inverted = baseId > quoteId;
    const raw = pairs[inverted ? `${quoteId}|${baseId}` : `${baseId}|${quoteId}`];
    if (!raw) return [];
    return raw
      .map((r) =>
        inverted
          ? { ts: r[0], avg: 1 / r[1], min: 1 / r[3], max: 1 / r[2], vol: r[5] }
          : { ts: r[0], avg: r[1], min: r[2], max: r[3], vol: r[4] }
      )
      .sort((a, b) => a.ts - b.ts);
  }

  function priorMedian(rows, idx) {
    const end = rows[idx].ts;
    let prior = rows.slice(0, idx).filter((r) => r.ts >= end - 24 * HOUR);
    if (prior.length < 3) prior = rows.slice(Math.max(0, idx - 24), idx);
    return prior.length ? median(prior.map((r) => r.avg)) : null;
  }

  /** Row indexes per block, oldest first. Counted back from latestTs so the newest block is complete. */
  function getBlocks(rows, latestTs, blockHours) {
    const start = rows[0].ts + Math.min(12, Math.max(3, Math.floor(rows.length / 6))) * HOUR;
    const blocks = new Map();
    rows.forEach((r, idx) => {
      if (r.ts < start) return;
      const id = Math.floor((latestTs - r.ts) / (blockHours * HOUR));
      if (!blocks.has(id)) blocks.set(id, []);
      blocks.get(id).push(idx);
    });
    return [...blocks.keys()].sort((a, b) => b - a).map((id) => blocks.get(id));
  }

  /** Start and end of each block between firstTs and lastTs, oldest first, counted back from lastTs. */
  function blockSpans(firstTs, lastTs, blockHours) {
    const spans = [];
    for (let end = lastTs + HOUR; end > firstTs; end -= blockHours * HOUR) {
      spans.unshift({ bStart: Math.max(firstTs, end - blockHours * HOUR), bEnd: end });
    }
    return spans;
  }

  /**
   * How often the market reached an order of quoteQty per baseQty.
   *   touched:    blocks where at least one trade happened at that price or better
   *   avgReached: blocks where an hour's AVERAGE price got there (much stronger evidence)
   * Compares by distance from the 24h median, so an old price level doesn't distort it.
   * Recent blocks weigh more in the percentages (see createTally).
   * Returns null when there isn't enough history.
   */
  function checkOrder(history, { baseId, quoteId, baseQty, quoteQty, minVolume, direction, currentPrice }) {
    const rows = getRows(history.pairs || {}, baseId, quoteId);
    if (rows.length < 6) return null;
    const recent = rows.filter((r) => r.ts > history.latest_hour_ts - 24 * HOUR);
    if (recent.length < 4) return null;

    const isBuy = direction === "buy_dip";
    const med = median(recent.map((r) => r.avg));
    const hasCustom = Number.isFinite(currentPrice) && currentPrice > 0;
    const refPrice = hasCustom ? currentPrice : med;
    const sign = isBuy ? -1 : 1;
    let dev = sign * (quoteQty / baseQty / refPrice - 1);
    if (!hasCustom) {
      // Card orders are rounded to whole items: use the exact step they came from.
      // Orders that round to less than one item never came from a card, so they don't count.
      const round = isBuy ? Math.floor : Math.ceil;
      // Like the scorer, skip steps too small to matter at this order size.
      const minStep = 1.5 / Math.max(1, Math.round(baseQty * med));
      const step = SCORER_DEVS.find((d) => d > minStep && round(baseQty * med * (1 + sign * d)) === quoteQty);
      if (step) dev = step;
    }

    const tally = createTally(history.latest_hour_ts, OVERNIGHT_BLOCK_HOURS);
    for (const block of getBlocks(rows, history.latest_hour_ts, OVERNIGHT_BLOCK_HOURS)) {
      const anchor = priorMedian(rows, block[0]);
      if (!anchor) continue;
      const target = anchor * (1 + sign * dev);
      const eps = target * 1e-7;
      const reaches = (price) => (isBuy ? price <= target + eps : price >= target - eps);
      const hours = block.map((i) => rows[i]).filter((r) => r.vol >= minVolume);
      tally.add(
        rows[block[block.length - 1]].ts,
        hours.some((r) => reaches(isBuy ? r.min : r.max)),
        hours.some((r) => reaches(r.avg))
      );
    }
    const stats = tally.result();
    if (stats.total < 4) return null;
    return { ...stats, dev, median: med };
  }

  /**
   * Hourly rows oriented strictly as fromId -> toId:
   *   avg:      hourly VWAP of toId received per 1 fromId given
   *   best:     best rate traded in that hour (most toId per 1 fromId)
   *   volFrom:  hourly volume of fromId traded
   */
  function getDirectedRows(pairs, fromId, toId) {
    const inverted = fromId > toId;
    const raw = pairs[inverted ? `${toId}|${fromId}` : `${fromId}|${toId}`];
    if (!raw) return [];
    return raw
      .map((r) =>
        inverted
          ? { ts: r[0], avg: 1 / r[1], best: 1 / r[2], volFrom: r[5] }
          : { ts: r[0], avg: r[1], best: r[3], volFrom: r[4] }
      )
      .sort((a, b) => a.ts - b.ts);
  }

  function priorMedianBefore(rows, cutoffTs) {
    const before = rows.filter((r) => r.ts < cutoffTs);
    if (!before.length) return null;
    let prior = before.filter((r) => r.ts >= cutoffTs - 24 * HOUR);
    if (prior.length < 3) prior = before.slice(-24);
    return prior.length ? median(prior.map((r) => r.avg)) : null;
  }

  /**
   * Evaluate fill probability for each leg and jointly for the whole 3-leg loop
   * across aligned 8-hour blocks over the 7-day history.
   *   legs: [{ fromId, toId, giveQty, wantQty }, ...] (length 3)
   *   sequential: true => requires ordered hits t1 <= t2 <= t3 inside the 8h block
   *               false => requires all 3 legs to hit within the same 8h block
   */
  function checkLoop(history, { legs, sequential = true }) {
    if (!history || !Array.isArray(legs) || legs.length !== 3) return null;
    const pairs = history.pairs || {};
    const legData = legs.map((leg) => {
      const rows = getDirectedRows(pairs, leg.fromId, leg.toId);
      if (rows.length < 6 || !(leg.giveQty >= 1) || !(leg.wantQty >= 1)) return null;
      const recent = rows.filter((r) => r.ts > history.latest_hour_ts - 24 * HOUR);
      if (recent.length < 4) return null;
      const todayMed = median(recent.map((r) => r.avg));
      if (!(todayMed > 0)) return null;
      const factor = (leg.wantQty / leg.giveQty) / todayMed;
      const byTs = new Map(rows.map((r) => [r.ts, r]));
      return { leg, rows, byTs, todayMed, factor };
    });

    if (legData.some((d) => !d)) return null;

    // Build shared 8-hour block boundaries spanning the common timeline (after 12h anchor warm-up)
    const minTs = Math.max(...legData.map((d) => d.rows[0].ts));
    const maxTs = Math.min(...legData.map((d) => d.rows[d.rows.length - 1].ts));
    const totalSpanHrs = Math.floor((maxTs - minTs) / HOUR) + 1;
    if (totalSpanHrs < 16) return null;

    const warmupHrs = Math.min(12, Math.max(3, Math.floor(totalSpanHrs / 6)));
    const startTs = minTs + warmupHrs * HOUR;

    const latestTs = history.latest_hour_ts;
    const legTallies = [0, 1, 2].map(() => createTally(latestTs, LOOP_BLOCK_HOURS));
    const loopTally = createTally(latestTs, LOOP_BLOCK_HOURS);

    for (const { bStart, bEnd } of blockSpans(startTs, maxTs, LOOP_BLOCK_HOURS)) {

      // Freeze all 3 anchors strictly before the block starts (no look-ahead)
      const anchors = legData.map((d) => priorMedianBefore(d.rows, bStart));
      if (anchors.some((a) => !a || !(a > 0))) continue;

      const blockHours = [];
      for (let t = bStart; t < bEnd; t += HOUR) blockHours.push(t);

      // Collect per-leg qualifying hit timestamps inside this 8h block
      const avgHits = [[], [], []];
      const touchHits = [[], [], []];
      let allHaveData = true;

      for (let i = 0; i < 3; i++) {
        const d = legData[i];
        const target = anchors[i] * d.factor;
        const eps = target * 1e-7;
        let seenHour = false;
        for (const t of blockHours) {
          const row = d.byTs.get(t);
          if (!row) continue;
          seenHour = true;
          if (row.volFrom < d.leg.giveQty) continue;
          if (row.best >= target - eps) touchHits[i].push(t);
          if (row.avg >= target - eps) avgHits[i].push(t);
        }
        if (seenHour) {
          legTallies[i].add(bEnd - HOUR, touchHits[i].length > 0, avgHits[i].length > 0);
        } else {
          allHaveData = false;
        }
      }

      if (!allHaveData) continue;

      const hitsJointly = (arrs) => {
        if (!sequential) {
          return arrs[0].length > 0 && arrs[1].length > 0 && arrs[2].length > 0;
        }
        // Greedy ordered scan: earliest t1, then earliest t2 >= t1, then earliest t3 >= t2
        if (!arrs[0].length) return false;
        const t1 = arrs[0][0];
        const t2 = arrs[1].find((t) => t >= t1);
        if (t2 === undefined) return false;
        return arrs[2].some((t) => t >= t2);
      };

      loopTally.add(bEnd - HOUR, hitsJointly(touchHits), hitsJointly(avgHits));
    }

    const loop = loopTally.result();
    if (loop.total < 4) return null;
    return {
      sequential,
      lowSample: loop.total < 10,
      legs: legTallies.map((t, i) => ({ ...t.result(), factor: legData[i].factor })),
      total: { ...loop, lowerBoundPct: Math.round(loop.avgLowerBound * 100) },
    };
  }

  /**
   * Evaluate fill probability for a 2-leg Round-Trip flip across aligned 4h blocks:
   *   Leg 1 (buy low):  give payQty of sellId -> want buyQty of buyId
   *   Leg 2 (sell back): give buyQty of buyId -> want receiveQty of sellId
   * Counts blocks where Leg 1 hit, Leg 2 hit, and BOTH hit in the same 4h block.
   */
  function checkRoundTrip(history, { buyId, sellId, buyQty, payQty, receiveQty }) {
    if (!history || !buyId || !sellId || buyId === sellId) return null;
    if (!(buyQty >= 1 && payQty >= 1 && receiveQty >= 1)) return null;
    const pairs = history.pairs || {};
    const leg1Rows = getDirectedRows(pairs, sellId, buyId);
    const leg2Rows = getDirectedRows(pairs, buyId, sellId);
    if (leg1Rows.length < 6 || leg2Rows.length < 6) return null;

    const r1Recent = leg1Rows.filter((r) => r.ts > history.latest_hour_ts - 24 * HOUR);
    const r2Recent = leg2Rows.filter((r) => r.ts > history.latest_hour_ts - 24 * HOUR);
    if (r1Recent.length < 4 || r2Recent.length < 4) return null;

    const med1 = median(r1Recent.map((r) => r.avg));
    const med2 = median(r2Recent.map((r) => r.avg));
    if (!(med1 > 0 && med2 > 0)) return null;

    const factor1 = (buyQty / payQty) / med1;
    const factor2 = (receiveQty / buyQty) / med2;
    const byTs1 = new Map(leg1Rows.map((r) => [r.ts, r]));
    const byTs2 = new Map(leg2Rows.map((r) => [r.ts, r]));

    const minTs = Math.max(leg1Rows[0].ts, leg2Rows[0].ts);
    const maxTs = Math.min(leg1Rows[leg1Rows.length - 1].ts, leg2Rows[leg2Rows.length - 1].ts);
    const totalSpanHrs = Math.floor((maxTs - minTs) / HOUR) + 1;
    if (totalSpanHrs < 16) return null;

    const warmupHrs = Math.min(12, Math.max(3, Math.floor(totalSpanHrs / 6)));
    const startTs = minTs + warmupHrs * HOUR;

    const [buyTally, sellTally, bothTally] = [0, 1, 2].map(() => createTally(history.latest_hour_ts, ROUND_TRIP_BLOCK_HOURS));

    for (const { bStart, bEnd } of blockSpans(startTs, maxTs, ROUND_TRIP_BLOCK_HOURS)) {
      const a1 = priorMedianBefore(leg1Rows, bStart);
      const a2 = priorMedianBefore(leg2Rows, bStart);
      if (!(a1 > 0 && a2 > 0)) continue;

      const t1 = a1 * factor1;
      const t2 = a2 * factor2;
      const eps1 = t1 * 1e-7;
      const eps2 = t2 * 1e-7;

      let seen = false;
      let first1A = Infinity, first1T = Infinity;
      let hit2A = false, hit2T = false;
      let seqBothA = false, seqBothT = false;
      for (let t = bStart; t < bEnd; t += HOUR) {
        const row1 = byTs1.get(t);
        const row2 = byTs2.get(t);
        if (!row1 || !row2) continue;
        seen = true;
        if (row1.volFrom >= payQty) {
          if (row1.best >= t1 - eps1 && first1T === Infinity) first1T = t;
          if (row1.avg >= t1 - eps1 && first1A === Infinity) first1A = t;
        }
        if (row2.volFrom >= buyQty) {
          if (row2.best >= t2 - eps2) {
            hit2T = true;
            if (t >= first1T) seqBothT = true;
          }
          if (row2.avg >= t2 - eps2) {
            hit2A = true;
            if (t >= first1A) seqBothA = true;
          }
        }
      }
      if (!seen) continue;
      const last = bEnd - HOUR;
      buyTally.add(last, first1T < Infinity, first1A < Infinity);
      sellTally.add(last, hit2T, hit2A);
      bothTally.add(last, seqBothT, seqBothA);
    }

    const both = bothTally.result();
    if (both.total < 4) return null;
    return { lowSample: both.total < 10, buy: buyTally.result(), sell: sellTally.result(), both };
  }

  function findRowAtOffset(rows, latestTs, offsetHours) {
    if (!rows.length) return null;
    const target = latestTs - offsetHours * HOUR;
    const tol = offsetHours >= 4 ? HOUR : 0;
    let best = null;
    let bestDist = Infinity;
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i];
      if (r.ts >= latestTs) continue;
      const dist = Math.abs(r.ts - target);
      if (dist <= tol && dist < bestDist) {
        best = r;
        bestDist = dist;
      }
      if (r.ts < target - tol) break;
    }
    return best;
  }

  function pctChange(rows, latestTs, offsetHours) {
    if (!rows.length) return null;
    const latest = rows[rows.length - 1];
    if (!latest || latest.ts < latestTs - 2 * HOUR || !Number.isFinite(latest.avg) || !(latest.avg > 0)) {
      return null;
    }
    const prev = findRowAtOffset(rows, latest.ts, offsetHours);
    if (!prev || !Number.isFinite(prev.avg) || !(prev.avg > 0)) return null;
    return {
      pct: (latest.avg / prev.avg - 1) * 100,
      latest: latest.avg,
      prev: prev.avg,
    };
  }

  function trendLevel(pct, strongThreshold, flatThreshold = 1.5) {
    if (pct == null || !Number.isFinite(pct)) return { dir: "none", arrows: "", level: 0 };
    const abs = Math.abs(pct);
    if (abs < flatThreshold) return { dir: "flat", arrows: "–", level: 0 };
    const strong = abs >= strongThreshold;
    if (pct > 0) return { dir: "up", arrows: strong ? "▲▲" : "▲", level: strong ? 2 : 1 };
    return { dir: "down", arrows: strong ? "▼▼" : "▼", level: strong ? 2 : 1 };
  }

  /**
   * Computes short-term trends for the 3 hub currencies (Divine, Chaos, Exalted):
   * - currencies[key]: median % change across all tracked pairs (market-basket strength)
   *   so a single crashing currency does not make the other two look falsely green.
   * - pairs[key]: direct pair % changes (1h, windowHours, 24h) + 24h sparkline.
   */
  function computeHubTrends(history, { divineId, chaosId, exaltedId, windowHours = 4 } = {}) {
    if (!history || !history.pairs || !divineId || !chaosId || !exaltedId) return null;
    const pairs = history.pairs;
    const latestTs = history.latest_hour_ts;
    if (!latestTs) return null;

    const hubs = [
      { key: "divine", id: divineId },
      { key: "chaos", id: chaosId },
      { key: "exalted", id: exaltedId },
    ];
    const windows = [1, windowHours, 24];

    const currencies = {};
    for (const hub of hubs) {
      const buckets = { 1: [], [windowHours]: [], 24: [] };
      let upCount = 0;
      let downCount = 0;
      let flatCount = 0;

      for (const pairKey of Object.keys(pairs)) {
        const sep = pairKey.indexOf("|");
        if (sep < 0) continue;
        const idA = pairKey.slice(0, sep);
        const idB = pairKey.slice(sep + 1);
        if (idA !== hub.id && idB !== hub.id) continue;
        const otherId = idA === hub.id ? idB : idA;
        const rows = getDirectedRows(pairs, hub.id, otherId);
        if (rows.length < 2) continue;

        let mainCh = null;
        for (const w of windows) {
          const ch = pctChange(rows, latestTs, w);
          if (ch) buckets[w].push(ch.pct);
          if (w === windowHours) mainCh = ch;
        }
        if (mainCh) {
          if (mainCh.pct >= 0.5) upCount += 1;
          else if (mainCh.pct <= -0.5) downCount += 1;
          else flatCount += 1;
        }
      }

      const medOf = (arr) => (arr.length >= 3 ? median(arr) : null);
      const pct1h = medOf(buckets[1]);
      const pctMain = medOf(buckets[windowHours]);
      const pct24h = medOf(buckets[24]);

      // Direct % changes against the other 2 hub currencies over windowHours
      const vsHubs = {};
      for (const other of hubs) {
        if (other.key === hub.key) continue;
        const rows = getDirectedRows(pairs, hub.id, other.id);
        const ch = pctChange(rows, latestTs, windowHours);
        vsHubs[other.key] = ch ? ch.pct : null;
      }

      currencies[hub.key] = {
        id: hub.id,
        pct1h,
        pctMain,
        pct24h,
        pairCount: buckets[windowHours].length,
        upCount,
        downCount,
        flatCount,
        vsHubs,
        trend: trendLevel(pctMain, 4.0, 1.5),
      };
    }

    const pairDefs = [
      { key: "div_chaos", fromId: divineId, toId: chaosId },
      { key: "div_ex", fromId: divineId, toId: exaltedId },
      { key: "chaos_ex", fromId: chaosId, toId: exaltedId },
    ];
    const pairTrends = {};
    for (const def of pairDefs) {
      const rows = getDirectedRows(pairs, def.fromId, def.toId);
      const ch1 = pctChange(rows, latestTs, 1);
      const chMain = pctChange(rows, latestTs, windowHours);
      const ch24 = pctChange(rows, latestTs, 24);
      const latestRow = rows.length ? rows[rows.length - 1] : null;
      const freshLatest =
        latestRow && latestRow.ts >= latestTs - 2 * HOUR && Number.isFinite(latestRow.avg) && latestRow.avg > 0
          ? latestRow.avg
          : null;
      const spark24h = rows
        .filter((r) => r.ts > latestTs - 24 * HOUR && Number.isFinite(r.avg) && r.avg > 0)
        .map((r) => r.avg);

      pairTrends[def.key] = {
        fromId: def.fromId,
        toId: def.toId,
        latest: freshLatest,
        prevMain: chMain ? chMain.prev : null,
        pct1h: ch1 ? ch1.pct : null,
        pctMain: chMain ? chMain.pct : null,
        pct24h: ch24 ? ch24.pct : null,
        spark24h,
        trend: trendLevel(chMain ? chMain.pct : null, 4.5, 1.5),
      };
    }

    return { windowHours, currencies, pairs: pairTrends };
  }

  return { checkOrder, checkRoundTrip, checkLoop, computeHubTrends };
})();

if (typeof module !== "undefined") module.exports = Poe2History;
