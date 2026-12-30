/**
 * Works out the History screen's numbers from one pair's league file (see scripts/league_archive.py).
 * Rows are [hour, volume_a, volume_b]; prices are "quote per 1 base", from volumes, so always averages.
 */
const Poe2League = (() => {
  "use strict";

  const HOUR = 3600;
  const DAY = 24 * HOUR;
  const BLOCK_HOURS = 4;

  function median(values) {
    const s = [...values].sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  /** Averages per `size` hours, counted back from the newest hour. t = end of the block (unix seconds). */
  function toBlocks(rows, baseIsA, size) {
    const last = rows[rows.length - 1][0];
    const blocks = new Map();
    for (const [hour, va, vb] of rows) {
      const age = Math.floor((last - hour) / size);
      const b = blocks.get(age) || { base: 0, quote: 0 };
      b.base += baseIsA ? va : vb;
      b.quote += baseIsA ? vb : va;
      blocks.set(age, b);
    }
    const out = [...blocks]
      .sort((x, y) => y[0] - x[0])
      .map(([age, b]) => ({ t: (last + 1 - age * size) * HOUR, price: b.quote / b.base, vol: b.base }));
    // Hours with next to no trades are one or two people's prices, so they can't set a record.
    return out.filter((b, i) => {
      const near = out.slice(Math.max(0, i - 12), i + 13).map((o) => o.vol);
      return b.vol >= 0.15 * median(near);
    });
  }

  /** Highest, lowest, where `now` sits, and the biggest 24h moves among `blocks`. */
  function summarize(blocks, now) {
    let high = blocks[0];
    let low = blocks[0];
    let rise = null;
    let drop = null;
    let j = 0;
    blocks.forEach((b) => {
      if (b.price > high.price) high = b;
      if (b.price < low.price) low = b;
      while (blocks[j].t < b.t - DAY) j++;
      if (blocks[j].t !== b.t - DAY) return; // no block exactly a day earlier
      const pct = (b.price / blocks[j].price - 1) * 100;
      if (pct > 0 && (!rise || pct > rise.pct)) rise = { pct, t: b.t };
      if (pct < 0 && (!drop || pct < drop.pct)) drop = { pct, t: b.t };
    });
    const above = blocks.filter((b) => b.price > now).length;
    return { high, low, rise, drop, cheaperThanPct: Math.round((above / blocks.length) * 100) };
  }

  /** Average of the 7 days before each block (null until there are 3 days of data). */
  function rollingWeek(blocks) {
    let from = 0;
    let sum = 0;
    return blocks.map((b, i) => {
      sum += b.price;
      while (blocks[from].t <= b.t - 7 * DAY) sum -= blocks[from++].price;
      return b.t - blocks[0].t >= 3 * DAY ? { t: b.t, price: sum / (i - from + 1) } : null;
    });
  }

  /**
   * Prices where the market turned around at least twice in the last 14 days.
   * A turn only counts once the price has moved away by more than its usual wobble.
   */
  function turningLevels(blocks, now) {
    const recent = blocks.filter((b) => b.t > blocks[blocks.length - 1].t - 14 * DAY);
    if (recent.length < 12) return { floor: null, ceiling: null };
    const steps = recent.slice(1).map((b, i) => Math.abs(b.price / recent[i].price - 1));
    const minTurn = Math.max(0.03, 2 * median(steps));
    const lows = [];
    const highs = [];
    let lo = recent[0];
    let hi = recent[0];
    let dir = 0;
    for (const b of recent) {
      if (b.price < lo.price) lo = b;
      if (b.price > hi.price) hi = b;
      if (dir >= 0 && b.price <= hi.price * (1 - minTurn)) {
        if (dir > 0) highs.push(hi.price);
        dir = -1;
        lo = b;
      } else if (dir <= 0 && b.price >= lo.price * (1 + minTurn)) {
        if (dir < 0) lows.push(lo.price);
        dir = 1;
        hi = b;
      }
    }
    const level = (turns, isFloor) => {
      const groups = [];
      for (const p of [...turns].sort((a, b) => a - b)) {
        const g = groups[groups.length - 1];
        if (g && p <= g[0] * (1 + minTurn)) g.push(p);
        else groups.push([p]);
      }
      const found = groups
        .filter((g) => g.length >= 2)
        .map((g) => ({ price: g.reduce((a, p) => a + p, 0) / g.length, times: g.length }))
        .filter((l) => (isFloor ? l.price <= now : l.price >= now));
      return (isFloor ? found[found.length - 1] : found[0]) || null;
    };
    return { floor: level(lows, true), ceiling: level(highs, false) };
  }

  /** Everything the History screen shows for "1 base = ? quote", or null with less than a day of data. */
  function analyze(file, baseId) {
    const rows = (file?.rows || []).filter((r) => r[1] > 0 && r[2] > 0);
    if (rows.length < 12) return null;
    const baseIsA = file.a === baseId;
    const hourly = toBlocks(rows, baseIsA, 1);
    const blocks = toBlocks(rows, baseIsA, BLOCK_HOURS);
    if (blocks.length < 6 || !hourly.length) return null;
    const now = hourly[hourly.length - 1];
    const week = blocks.filter((b) => b.t > blocks[blocks.length - 1].t - 7 * DAY);
    const avgWeek = rollingWeek(blocks);
    const avgNow = avgWeek[avgWeek.length - 1];
    const avgBefore = avgNow && avgWeek.filter((a) => a && a.t <= avgNow.t - DAY).pop();
    return {
      now,
      hourly: hourly.filter((b) => b.t > now.t - DAY),
      blocks,
      week,
      avgWeek,
      league: summarize(blocks, now.price),
      last7d: summarize(week, now.price),
      average: avgNow && {
        price: avgNow.price,
        nowPct: (now.price / avgNow.price - 1) * 100,
        changePct: avgBefore ? (avgNow.price / avgBefore.price - 1) * 100 : 0,
      },
      levels: turningLevels(blocks, now.price),
      complete: Boolean(file.complete),
    };
  }

  return { analyze };
})();

if (typeof module !== "undefined") module.exports = Poe2League;
