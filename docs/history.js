/**
 * Price-history checks for the Overnight calculator.
 * Mirrors the overnight mode in scripts/scoring.py (8h blocks, rolling 24h median) so any
 * price typed into the calculator is judged the same way as the Overnight cards.
 */
const Poe2History = (() => {
  "use strict";

  // Row layout in history.json: [ts, vwap, p_min, p_max, vol_a, vol_b, ...]
  const HOUR = 3600;
  const WINDOW_HOURS = 8;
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

  function getBlocks(rows) {
    const start = rows[0].ts + Math.min(12, Math.max(3, Math.floor(rows.length / 6))) * HOUR;
    const blocks = new Map();
    rows.forEach((r, idx) => {
      if (r.ts < start) return;
      const id = Math.floor((r.ts - start) / (WINDOW_HOURS * HOUR));
      if (!blocks.has(id)) blocks.set(id, []);
      blocks.get(id).push(idx);
    });
    return [...blocks.values()];
  }

  /**
   * How often the market reached an order of quoteQty per baseQty.
   *   touched:    blocks where at least one trade happened at that price or better
   *   avgReached: blocks where an hour's AVERAGE price got there (much stronger evidence)
   * Compares by distance from the 24h median, so an old price level doesn't distort it.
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

    let touched = 0;
    let avgReached = 0;
    let total = 0;
    for (const block of getBlocks(rows)) {
      const anchor = priorMedian(rows, block[0]);
      if (!anchor) continue;
      total += 1;
      const target = anchor * (1 + sign * dev);
      const eps = target * 1e-7;
      const reaches = (price) => (isBuy ? price <= target + eps : price >= target - eps);
      const hours = block.map((i) => rows[i]).filter((r) => r.vol >= minVolume);
      if (hours.some((r) => reaches(isBuy ? r.min : r.max))) touched += 1;
      if (hours.some((r) => reaches(r.avg))) avgReached += 1;
    }
    if (total < 4) return null;
    return { touched, avgReached, total, dev, median: med, lowerBound: wilsonLowerBound(touched, total) };
  }

  return { checkOrder };
})();

if (typeof module !== "undefined") module.exports = Poe2History;
