(() => {
  "use strict";

  // The test version is served from <site>/test/. It shares the live site's origin, so it
  // needs its own storage keys, and it reads the live site's hourly market data.
  const IS_TEST = location.pathname.includes("/test/");
  const STORAGE_PREFIX = IS_TEST ? "poe2arb_test_" : "poe2arb_";
  const DATA_URL = IS_TEST ? "../data/opportunities.json" : "./data/opportunities.json";
  const HISTORY_URL = IS_TEST ? "../data/history.json" : "./data/history.json";

  const STORAGE_SETTINGS = `${STORAGE_PREFIX}settings_v1`;
  const STORAGE_TRADES = `${STORAGE_PREFIX}trades_v1`;
  const STORAGE_FEES = `${STORAGE_PREFIX}custom_fees_v1`;

  const DEFAULT_SETTINGS = {
    goldBudget: 300000,
    divBudget: 10,
    minLoopProfitChaos: 10,
    displayUnit: "chaos", // chaos | exalted | divine
    fitsBudget: true,
    tradeUpOnly: true,
    hideThin: false,
    loopFloorOnly: true,
    loopSimultaneous: false,
    hideHeavyQueues: false,
    rateStyle: "ratio", // ratio | decimal
    showOvernightGold: false, // the two gold blocks on Overnight cards
  };

  let marketData = null;
  let currenciesById = new Map();
  let pairLookup = new Map();
  let currentMode = "short_term"; // short_term | passive | overnight | loops
  let calcMode = "roundtrip"; // roundtrip | overnight | loop
  let priceHistory = null; // 7 days of hourly prices, loaded when the Overnight calculator opens
  let historyStatus = "idle"; // idle | loading | ready | error
  // Overnight calculator: what you type in the game's Buying and Selling boxes.
  // market = how many of the cheaper item you normally get for 1 of the pricier one.
  let ov = { buyId: "", sellId: "", buyQty: 1, sellQty: 1, market: 0, marketManual: false };
  let loopExec = "sequential"; // sequential | simultaneous

  // Live 3-leg calculator state: each leg i converts c[i] -> c[(i+1)%3]
  let loopLegValues = [
    { give: 40, get: 6 },
    { give: 6, get: 2 },
    { give: 2, get: 42 },
  ];

  let settings = loadJson(STORAGE_SETTINGS, DEFAULT_SETTINGS);
  let trades = sanitizeTrades(loadJson(STORAGE_TRADES, []));
  let customFees = loadJson(STORAGE_FEES, {});

  function sanitizeTrades(raw) {
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (t) =>
        t &&
        typeof t === "object" &&
        !Array.isArray(t) &&
        typeof t.id === "string" &&
        ["active", "filled", "cancelled"].includes(t.status)
    );
  }

  function loadJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return Array.isArray(fallback) ? [...fallback] : { ...fallback };
      const parsed = JSON.parse(raw);
      if (Array.isArray(fallback)) return Array.isArray(parsed) ? parsed : [...fallback];
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? { ...fallback, ...parsed }
        : { ...fallback };
    } catch {
      return Array.isArray(fallback) ? [...fallback] : { ...fallback };
    }
  }

  function saveJson(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // ignore storage quota errors
    }
  }

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function fmtNum(n, decimals = 2) {
    if (n == null || Number.isNaN(Number(n))) return "—";
    const num = Number(n);
    if (Math.abs(num) >= 1000) return num.toLocaleString("en-US", { maximumFractionDigits: 0 });
    if (Math.abs(num) >= 100) return num.toLocaleString("en-US", { maximumFractionDigits: 1 });
    return num.toLocaleString("en-US", { maximumFractionDigits: decimals });
  }

  function fmtInputRate(x) {
    if (!x || !Number.isFinite(x)) return "";
    return Number(x.toPrecision(4));
  }

  function fmtGold(g, verified = true) {
    const s = Math.round(g).toLocaleString("en-US") + "g";
    return verified ? s : s + " ?";
  }

  function fmtProfitInDisplayUnit(profitDiv) {
    if (!marketData) return fmtNum(profitDiv, 3) + " Div";
    const { chaos_per_div, ex_per_div } = marketData.rates;
    if (settings.displayUnit === "divine") return fmtNum(profitDiv, 3) + " Div";
    if (settings.displayUnit === "exalted") return fmtNum(profitDiv * ex_per_div, 1) + " Ex";
    return fmtNum(profitDiv * chaos_per_div, 2) + " Chaos";
  }

  function getEffectiveFee(currId) {
    if (customFees[currId] != null && customFees[currId] > 0) {
      return { fee: Number(customFees[currId]), verified: true, custom: true };
    }
    const c = currenciesById.get(currId);
    if (!c) return { fee: 1000, verified: false, custom: false };
    if (c.gold_fee != null && c.gold_fee > 0) {
      return { fee: Number(c.gold_fee), verified: Boolean(c.gold_fee_verified), custom: false };
    }
    return { fee: 1000, verified: false, custom: false };
  }

  function getAgeInfo(latestHourTs) {
    if (!latestHourTs) return { text: "Unknown", stale: true, level: "stale", mins: 9999, bucketLabel: "" };
    const dataReadyTs = latestHourTs + 3600;
    const diffMin = Math.max(0, Math.round((Date.now() / 1000 - dataReadyTs) / 60));
    const startUtc = new Date(latestHourTs * 1000).toISOString().slice(11, 16);
    const endUtc = new Date(dataReadyTs * 1000).toISOString().slice(11, 16);
    const bucketLabel = `${startUtc}–${endUtc} UTC`;
    if (diffMin < 25) {
      return { text: `Data ${diffMin}m old`, stale: false, level: "fresh", mins: diffMin, bucketLabel };
    }
    if (diffMin < 60) {
      return { text: `Data ${diffMin}m old`, stale: false, level: "aging", mins: diffMin, bucketLabel };
    }
    const hrs = Math.floor(diffMin / 60);
    const mins = diffMin % 60;
    return {
      text: `Data ${hrs}h ${mins}m old`,
      stale: diffMin > 120,
      level: diffMin > 120 ? "stale" : "aging",
      mins: diffMin,
      bucketLabel,
    };
  }

  function getRefRate(fromId, toId) {
    // Returns "units of toId per 1 unit of fromId"
    if (fromId === toId) return 1;
    const direct = pairLookup.get(`${fromId}|${toId}`);
    if (direct && direct.median_24h > 0) return direct.median_24h;
    const inv = pairLookup.get(`${toId}|${fromId}`);
    if (inv && inv.median_24h > 0) return 1 / inv.median_24h;
    const fc = currenciesById.get(fromId);
    const tc = currenciesById.get(toId);
    if (fc && tc && fc.div_value > 0 && tc.div_value > 0) {
      return fc.div_value / tc.div_value;
    }
    return null;
  }

  function renderSparkline(values) {
    if (!Array.isArray(values) || values.length < 2) return "";
    const min = Math.min(...values);
    const max = Math.max(...values);
    const span = max - min || 1;
    const w = 110;
    const h = 24;
    const pts = values
      .map((v, i) => {
        const x = (i / (values.length - 1)) * w;
        const y = h - 2 - ((v - min) / span) * (h - 4);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");
    const color = values[values.length - 1] >= values[0] ? "#3ecf8e" : "#f87171";
    return `<svg class="spark-svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
      <polyline fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" points="${pts}" />
    </svg>`;
  }

  // =========================================================================
  // DATA LOADING
  // =========================================================================
  async function loadMarketData(forceBust = false) {
    const ageEl = document.getElementById("data-age");
    ageEl.textContent = "Loading…";
    try {
      const qs = forceBust ? `?t=${Date.now()}` : "";
      const resp = await fetch(`${DATA_URL}${qs}`);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      marketData = await resp.json();

      currenciesById.clear();
      for (const c of marketData.currencies || []) {
        currenciesById.set(c.id, c);
      }

      pairLookup.clear();
      for (const p of marketData.pair_matrix || []) {
        pairLookup.set(`${p.base_id}|${p.quote_id}`, p);
      }

      updateHeader();
      if (calcMode === "overnight") loadPriceHistory();
      populateCalculatorSelects();
      renderOpportunities();
      recalcLive();
      recalcLoop();
    } catch (err) {
      ageEl.textContent = "Offline / Error";
      ageEl.classList.add("stale");
      document.getElementById("cards-list").innerHTML =
        `<div class="empty-state">Could not load market data (${esc(err.message)}).<br/>You can still use the <strong>Calculator</strong> and <strong>My Trades</strong> offline.</div>`;
    }
  }

  function updateHeader() {
    if (!marketData) return;
    document.getElementById("league-name").textContent = marketData.league || "PoE 2";
    const age = getAgeInfo(marketData.latest_hour_ts);
    const ageEl = document.getElementById("data-age");
    ageEl.textContent = age.text;
    ageEl.classList.toggle("stale", age.stale);

    document.getElementById("tick-c-div").textContent = fmtNum(marketData.rates.chaos_per_div, 2);
    document.getElementById("tick-ex-div").textContent = fmtNum(marketData.rates.ex_per_div, 1);
    document.getElementById("tick-ex-c").textContent = fmtNum(marketData.rates.ex_per_chaos, 2);
  }

  // =========================================================================
  // TAB 1: OPPORTUNITIES RENDERING
  // =========================================================================
  const EXPLAINERS = {
    short_term:
      "<strong>Short-Term Active Shortlist:</strong> Hourly feeds don't include live bid/ask, so no fake profit numbers here. Pick a liquid bouncing pair, then tap <strong>Check Live</strong> to plug Ange's real spread into the Calculator.",
    passive:
      "<strong>Passive Limit Orders (4h windows):</strong> Pairs whose price reliably swung across a target spread in non-overlapping 4-hour blocks. Effective Gold accounts for non-refundable Gold lost on unfilled orders.",
    overnight:
      "<strong>Overnight Long-Shots (8h windows):</strong> Recurring price wicks far from the 24h median. Gold is forfeited if cancelled unfilled in the morning — prioritize realistic recurring wicks &amp; low Gold-at-risk.",
  };

  function getLoopExplainer() {
    const age = getAgeInfo(marketData?.latest_hour_ts);
    const statusLine =
      age.level === "fresh"
        ? `<strong>Fresh digest (${age.bucketLabel}, ${age.mins}m old):</strong>`
        : age.level === "aging"
        ? `<strong>Digest aging (${age.bucketLabel}, ${age.text.replace("Data ", "")}):</strong>`
        : `<strong>⚠ Stale data (${age.text}):</strong>`;
    return `${statusLine} Persistent 3-leg loops (A→B→C→A) filtered for liquid bottlenecks (≥50 Div/h). Most loops lose money if instant-taken across 3 spreads — treat them as <strong>Maker</strong> or <strong>Simultaneous Inventory</strong> loops and verify all 3 legs live in the Loop Calculator.`;
  }

  function computeCardGoldMetrics(item) {
    if (item.mode === "loops") {
      const fees = item.currencies.map((c) => getEffectiveFee(c.id));
      const legGold = [
        item.legs[0].want_qty * fees[1].fee,
        item.legs[1].want_qty * fees[2].fee,
        item.legs[2].want_qty * fees[0].fee,
      ];
      const totalGold = legGold[0] + legGold[1] + legGold[2];
      const verified = fees.every((f) => f.verified);
      const chaosPer1k = totalGold > 0 ? (item.profit_chaos / totalGold) * 1000 : 0;
      return { fees, legGold, totalGold, verified, chaosPer1k, sortGold: totalGold };
    }

    const bFee = getEffectiveFee(item.base.id);
    const qFee = getEffectiveFee(item.quote.id);
    const verified = bFee.verified && qFee.verified;
    const pLb = Math.max((item.wilson_lb_pct || 5) / 100, 0.04);

    if (item.mode === "overnight") {
      const goldRisked = item.is_trade_up ? item.order_base_qty * bFee.fee : item.order_quote_qty * qFee.fee;
      const goldExit = item.is_trade_up ? item.normal_quote_qty * qFee.fee : item.order_base_qty * bFee.fee;
      const effGold = Math.round(goldRisked / pLb + goldExit);
      const riskVer = item.is_trade_up ? bFee.verified : qFee.verified;
      return { bFee, qFee, verified, riskVer, goldRisked, goldExit, effGold, sortGold: goldRisked };
    }
    if (item.mode === "passive") {
      const buyGold = item.buy_qty_base * bFee.fee;
      const sellGold = item.sell_qty_quote * qFee.fee;
      const rtGold = buyGold + sellGold;
      const effGold = Math.round(rtGold / pLb);
      const chaosPer1kEff = effGold > 0 ? (item.profit_chaos / effGold) * 1000 : 0;
      return { bFee, qFee, verified, buyGold, sellGold, rtGold, effGold, chaosPer1kEff, sortGold: effGold };
    }
    const buyGold = item.suggested_base_qty * bFee.fee;
    const sellGold = item.suggested_quote_qty * qFee.fee;
    const rtGold = buyGold + sellGold;
    const orderDiv = Math.max(item.order_cost_div || 1, 1e-6);
    const goldPerDiv = Math.round(rtGold / orderDiv);
    return { bFee, qFee, verified, buyGold, sellGold, rtGold, goldPerDiv, sortGold: goldPerDiv };
  }

  function getFilteredItems() {
    if (!marketData) return [];
    let list = [...(marketData[currentMode] || [])];
    const query = document.getElementById("search-pair").value.trim().toLowerCase();
    const sortBy = document.getElementById("sort-select").value;

    if (query) {
      list = list.filter((x) => {
        if (x.mode === "loops") {
          return x.currencies.some(
            (c) => c.name.toLowerCase().includes(query) || c.short.toLowerCase().includes(query)
          );
        }
        return (
          x.base.name.toLowerCase().includes(query) ||
          x.quote.name.toLowerCase().includes(query) ||
          x.base.short.toLowerCase().includes(query) ||
          x.quote.short.toLowerCase().includes(query)
        );
      });
    }

    if (settings.fitsBudget) {
      list = list.filter((x) => {
        const g = computeCardGoldMetrics(x);
        if (x.mode === "loops") {
          const capDiv = settings.loopSimultaneous ? x.simultaneous_cost_div : x.order_cost_div;
          return capDiv <= settings.divBudget && g.totalGold <= settings.goldBudget;
        }
        const costDiv = x.order_cost_div ?? 0;
        const entryGold = currentMode === "overnight" ? g.goldRisked : g.rtGold;
        return costDiv <= settings.divBudget && entryGold <= settings.goldBudget;
      });
    }

    if (currentMode === "overnight") {
      if (settings.tradeUpOnly) list = list.filter((x) => x.is_trade_up);
      if (settings.hideThin) list = list.filter((x) => !x.thin_book);
    }

    if (currentMode === "loops") {
      if (settings.loopFloorOnly) {
        list = list.filter((x) => x.profit_chaos >= settings.minLoopProfitChaos);
      }
      if (settings.hideHeavyQueues) {
        list = list.filter((x) => !x.has_heavy_queue);
      }
    }

    list.sort((a, b) => {
      if (sortBy === "volume") {
        const va = a.mode === "loops" ? a.bottleneck_vol_div : a.hourly_vol_div;
        const vb = b.mode === "loops" ? b.bottleneck_vol_div : b.hourly_vol_div;
        return vb - va;
      }
      if (sortBy === "gold") {
        return computeCardGoldMetrics(a).sortGold - computeCardGoldMetrics(b).sortGold;
      }
      if (sortBy === "edge") {
        const ea = a.typical_range_pct ?? a.target_spread_pct ?? a.discount_pct ?? a.net_edge_pct ?? 0;
        const eb = b.typical_range_pct ?? b.target_spread_pct ?? b.discount_pct ?? b.net_edge_pct ?? 0;
        return eb - ea;
      }
      return b.score - a.score;
    });

    return list;
  }

  function renderOpportunities() {
    const expEl = document.getElementById("mode-explainer");
    expEl.classList.remove("fresh-banner", "aging", "stale");
    if (currentMode === "loops") {
      expEl.innerHTML = getLoopExplainer();
      const age = getAgeInfo(marketData?.latest_hour_ts);
      expEl.classList.add("fresh-banner");
      if (age.level !== "fresh") expEl.classList.add(age.level);
    } else {
      expEl.innerHTML = EXPLAINERS[currentMode];
    }

    const isOv = currentMode === "overnight";
    const isLoops = currentMode === "loops";
    document.getElementById("wrap-trade-up-only").classList.toggle("hidden", !isOv);
    document.getElementById("wrap-hide-thin").classList.toggle("hidden", !isOv);
    document.getElementById("wrap-loop-floor").classList.toggle("hidden", !isLoops);
    document.getElementById("wrap-loop-sim").classList.toggle("hidden", !isLoops);
    document.getElementById("wrap-loop-queue").classList.toggle("hidden", !isLoops);

    document.getElementById("chk-fits-budget").checked = Boolean(settings.fitsBudget);
    document.getElementById("lbl-fits-budget").textContent = `Fits Budget (≤${fmtNum(settings.divBudget, 1)} Div)`;
    document.getElementById("chk-trade-up-only").checked = Boolean(settings.tradeUpOnly);
    document.getElementById("chk-hide-thin").checked = Boolean(settings.hideThin);
    document.getElementById("chk-loop-floor").checked = Boolean(settings.loopFloorOnly);
    document.getElementById("lbl-loop-floor").textContent = `Profit ≥ ${settings.minLoopProfitChaos}c`;
    document.getElementById("chk-loop-sim").checked = Boolean(settings.loopSimultaneous);
    document.getElementById("chk-loop-queue").checked = Boolean(settings.hideHeavyQueues);

    const listEl = document.getElementById("cards-list");
    const items = getFilteredItems();

    if (!items.length) {
      listEl.innerHTML = `<div class="empty-state">No opportunities match your current filters. Try raising your budget in ⚙ Settings or toggling off a filter chip.</div>`;
      return;
    }

    listEl.innerHTML = items.map((item, idx) => renderCard(item, idx)).join("");

    listEl.querySelectorAll("[data-open-calc]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.getAttribute("data-open-calc"));
        openItemInCalculator(items[idx]);
      });
    });

    listEl.querySelectorAll("[data-quick-log]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.getAttribute("data-quick-log"));
        logItemDirectly(items[idx]);
      });
    });
  }

  function renderLoopCard(item, idx, gm) {
    const [c0, c1, c2] = item.currencies;
    const isSim = Boolean(settings.loopSimultaneous);
    const capDiv = isSim ? item.simultaneous_cost_div : item.order_cost_div;
    const meetsFloor = item.profit_chaos >= settings.minLoopProfitChaos;
    const typeBadge =
      item.loop_type === "taker_candidate"
        ? `<span class="badge badge-green">Rare Taker? Verify</span>`
        : `<span class="badge badge-gold">Maker / Inventory</span>`;

    const legsHtml = item.legs
      .map(
        (leg, i) => `
        <div class="order-line">
          <span><strong>Leg ${i + 1}:</strong> Give ${leg.give_qty} ${esc(leg.from_short)} → Want ${leg.want_qty} ${esc(leg.to_short)}</span>
          <span class="order-gold">${fmtGold(gm.legGold[i], gm.fees[(i + 1) % 3].verified)}</span>
        </div>`
      )
      .join("");

    const simNote = isSim
      ? `<div class="order-line" style="color:var(--muted);font-size:12px;">
           <span>Stash needed (all 3 at once): ${item.legs[0].give_qty} ${esc(c0.short)} + ${item.legs[1].give_qty} ${esc(c1.short)} + ${item.legs[2].give_qty} ${esc(c2.short)}</span>
         </div>`
      : "";

    const depthRowsHtml = item.legs
      .map((leg, i) => {
        const qTag = leg.queue_heavy
          ? `<span class="badge badge-amber">⚠ ${fmtNum(leg.queue_ratio, 1)}× queue</span>`
          : `<span class="badge badge-muted">Balanced (${fmtNum(leg.queue_ratio, 1)}×)</span>`;
        return `
          <div class="leg-depth-row">
            <div class="leg-depth-top">
              <strong>Leg ${i + 1} (${esc(leg.from_short)} → ${esc(leg.to_short)}): ${fmtNum(leg.vol_div, 0)} Div/h</strong>
              ${qTag}
            </div>
            <div class="leg-depth-sub">
              Items: ${fmtNum(leg.vol_give, 0)} ${esc(leg.from_short)}/h traded
            </div>
            <div class="leg-depth-sub">
              Book: ${fmtNum(leg.stock_give, 0)} ${esc(leg.from_short)} (~${fmtNum(leg.stock_give_div, 0)} Div) selling vs ${fmtNum(leg.stock_want, 0)} ${esc(leg.to_short)} (~${fmtNum(leg.stock_want_div, 0)} Div) buying
            </div>
          </div>`;
      })
      .join("");

    const depthSummary = item.has_heavy_queue
      ? "Leg Depth &amp; Volume · ⚠ One-sided queue detected (tap to inspect)"
      : "Leg Depth &amp; Volume (tap to inspect 3 legs)";

    return `
      <article class="card">
        <div class="card-head">
          <div class="pair-title">
            <div class="pair-icons">
              <img src="${esc(c0.icon)}" alt="${esc(c0.short)}" loading="lazy" />
              <img src="${esc(c1.icon)}" alt="${esc(c1.short)}" loading="lazy" />
              <img src="${esc(c2.icon)}" alt="${esc(c2.short)}" loading="lazy" />
            </div>
            <div>
              <div class="pair-name">${esc(c0.short)} → ${esc(c1.short)} → ${esc(c2.short)} → ${esc(c0.short)}</div>
              <div class="pair-rate">Persistent <strong>${item.pos_hours_24h}/${item.active_hours_24h}h</strong> · Bottleneck <strong>${fmtNum(item.bottleneck_vol_div, 0)} Div/h</strong></div>
            </div>
          </div>
          <div class="badges">
            ${typeBadge}
            ${item.has_heavy_queue ? `<span class="badge badge-amber">Queue Heavy</span>` : ""}
            ${gm.verified ? "" : `<span class="badge badge-muted">Gold ?</span>`}
          </div>
        </div>
        <div class="order-box">
          ${legsHtml}
          ${simNote}
        </div>
        <div class="metrics">
          <div class="metric">
            <span class="metric-lbl">Maker / Mid Est.</span>
            <span class="metric-val ${meetsFloor ? "pos" : "warn"}">+${fmtProfitInDisplayUnit(item.profit_div)} (+${item.net_edge_pct}%)</span>
          </div>
          <div class="metric">
            <span class="metric-lbl">Worst-Case Instant Taker</span>
            <span class="metric-val ${item.taker_edge_pct > 0 ? "pos" : "warn"}">${item.taker_edge_pct >= 0 ? "+" : ""}${item.taker_edge_pct}%</span>
          </div>
          <div class="metric">
            <span class="metric-lbl">Total 3-Leg Gold</span>
            <span class="metric-val gold">${fmtGold(gm.totalGold, gm.verified)} (${fmtNum(gm.chaosPer1k, 2)}c/1k)</span>
          </div>
          <div class="metric">
            <span class="metric-lbl">${isSim ? "Simultaneous Stash" : "Sequential Capital"}</span>
            <span class="metric-val">~${fmtNum(capDiv, 1)} Div</span>
          </div>
        </div>
        <details class="leg-depth">
          <summary>${depthSummary}</summary>
          <div class="leg-depth-rows">${depthRowsHtml}</div>
        </details>
        <div class="card-actions">
          <button type="button" class="btn-primary" data-open-calc="${idx}">Verify Live in Loop Calc →</button>
          <button type="button" class="btn-secondary" data-quick-log="${idx}">+ Log</button>
        </div>
      </article>`;
  }

  // Median items traded per hour over the last 24h. Divine is skipped: "Vol" already shows it.
  function renderItemVolume(item) {
    const parts = [
      [item.base, item.hourly_vol_base],
      [item.quote, item.hourly_vol_quote],
    ]
      .filter(([c, n]) => c.slug !== "divine" && n != null)
      .map(([c, n]) => `<strong>${fmtNum(n, 0)} ${esc(c.short)}/h</strong>`);
    return parts.length ? `<div class="item-vol">Items: ${parts.join(" ↔ ")}</div>` : "";
  }

  function renderCard(item, idx) {
    const gm = computeCardGoldMetrics(item);
    if (item.mode === "loops") {
      return renderLoopCard(item, idx, gm);
    }

    const { bFee, qFee, verified: feesVerified } = gm;
    const trendSign = item.trend_24h_pct >= 0 ? "+" : "";
    const trendClass = Math.abs(item.trend_24h_pct) > 8 ? "warn" : "";

    const headerHtml = `
      <div class="card-head">
        <div class="pair-title">
          <div class="pair-icons">
            <img src="${esc(item.base.icon)}" alt="${esc(item.base.short)}" loading="lazy" />
            <img src="${esc(item.quote.icon)}" alt="${esc(item.quote.short)}" loading="lazy" />
          </div>
          <div>
            <div class="pair-name">${esc(item.base.name)} / ${esc(item.quote.name)}</div>
            <div class="pair-rate">1 ${esc(item.base.short)} ≈ <strong>${fmtNum(item.latest_vwap, 2)} ${esc(item.quote.short)}</strong> <span class="${trendClass}">(${trendSign}${item.trend_24h_pct}% 24h)</span></div>
          </div>
        </div>
        <div class="badges">${renderBadges(item, feesVerified, gm)}</div>
      </div>`;

    const sparkHtml = `
      <div class="spark-row">
        <div>
          <div>Vol: <strong>${fmtNum(item.hourly_vol_div, 0)} Div/h</strong> (${item.hours_active_24h}/24h active)</div>
          ${renderItemVolume(item)}
        </div>
        ${renderSparkline(item.sparkline)}
      </div>`;

    if (item.mode === "short_term") {
      return `
        <article class="card">
          ${headerHtml}
          <div class="metrics">
            <div class="metric">
              <span class="metric-lbl">Typical Hourly Range</span>
              <span class="metric-val pos">±${fmtNum(item.typical_range_pct / 2, 1)}% (${fmtNum(item.typical_range_pct, 1)}%)</span>
            </div>
            <div class="metric">
              <span class="metric-lbl">Bounce / Drift Ratio</span>
              <span class="metric-val">${fmtNum(item.bounce_ratio, 1)}× (drift ${fmtNum(item.typical_drift_pct, 1)}%)</span>
            </div>
            <div class="metric">
              <span class="metric-lbl">Buy Leg / Sell Leg Gold</span>
              <span class="metric-val gold">${fmtGold(gm.buyGold, bFee.verified)} / ${fmtGold(gm.sellGold, qFee.verified)}</span>
            </div>
            <div class="metric">
              <span class="metric-lbl">Round-Trip Gold / Div</span>
              <span class="metric-val gold">${fmtGold(gm.goldPerDiv, feesVerified)}</span>
            </div>
          </div>
          ${sparkHtml}
          <div class="card-actions">
            <button type="button" class="btn-primary" data-open-calc="${idx}">Check Live Spread →</button>
          </div>
        </article>`;
    }

    if (item.mode === "passive") {
      return `
        <article class="card">
          ${headerHtml}
          <div class="order-box">
            <div class="order-line">
              <span><strong>Buy:</strong> Want ${item.buy_qty_base} ${esc(item.base.short)} · Have ${item.buy_qty_quote} ${esc(item.quote.short)}</span>
              <span class="order-gold">${fmtGold(gm.buyGold, bFee.verified)}</span>
            </div>
            <div class="order-line">
              <span><strong>Sell:</strong> Want ${item.sell_qty_quote} ${esc(item.quote.short)} · Have ${item.sell_qty_base} ${esc(item.base.short)}</span>
              <span class="order-gold">${fmtGold(gm.sellGold, qFee.verified)}</span>
            </div>
          </div>
          <div class="metrics">
            <div class="metric">
              <span class="metric-lbl">4h Window Hit History</span>
              <span class="metric-val">${item.hits} / ${item.total_windows} windows <small>(LB ${item.wilson_lb_pct}%)</small></span>
            </div>
            <div class="metric">
              <span class="metric-lbl">Gross Profit per Flip</span>
              <span class="metric-val pos">+${fmtProfitInDisplayUnit(item.profit_div)} (${item.target_spread_pct}%)</span>
            </div>
            <div class="metric">
              <span class="metric-lbl">Eff. Gold / Fill (incl. misses)</span>
              <span class="metric-val gold">${fmtGold(gm.effGold, feesVerified)}</span>
            </div>
            <div class="metric">
              <span class="metric-lbl">Chaos / 1k Eff. Gold</span>
              <span class="metric-val pos">${fmtNum(gm.chaosPer1kEff, 2)} c</span>
            </div>
          </div>
          ${sparkHtml}
          <div class="card-actions">
            <button type="button" class="btn-primary" data-open-calc="${idx}">Open in Calculator</button>
            <button type="button" class="btn-secondary" data-quick-log="${idx}">+ Log</button>
          </div>
        </article>`;
    }

    // OVERNIGHT MODE
    const goldBlocks = settings.showOvernightGold
      ? `
          <div class="metric">
            <span class="metric-lbl">Gold Risked If Cancelled</span>
            <span class="metric-val ${gm.goldRisked <= 3000 ? "pos" : "warn"}">${fmtGold(gm.goldRisked, gm.riskVer)}</span>
          </div>
          <div class="metric">
            <span class="metric-lbl">Eff. Gold / Fill (total)</span>
            <span class="metric-val gold">${fmtGold(gm.effGold, feesVerified)}</span>
          </div>
`
      : "";
    const orderStr = item.is_trade_up
      ? `<strong>I Want:</strong> ${item.order_base_qty} ${esc(item.base.short)} · <strong>I Have:</strong> ${item.order_quote_qty} ${esc(item.quote.short)}`
      : `<strong>I Want:</strong> ${item.order_quote_qty} ${esc(item.quote.short)} · <strong>I Have:</strong> ${item.order_base_qty} ${esc(item.base.short)}`;

    return `
      <article class="card">
        ${headerHtml}
        <div class="order-box">
          <div class="order-line">
            <span>${orderStr}</span>
            <span class="order-gold">${fmtGold(gm.goldRisked, gm.riskVer)}</span>
          </div>
          <div class="order-line" style="color: var(--muted); font-size: 12px;">
            <span>Target: ${fmtNum(item.order_rate, 2)} vs 24h med ${fmtNum(item.median_24h, 2)} (${item.is_trade_up ? "-" : "+"}${item.discount_pct}%)</span>
            <span>Exit Gold: ${fmtGold(gm.goldExit, feesVerified)}</span>
          </div>
        </div>
        <div class="metrics">
          <div class="metric">
            <span class="metric-lbl">Price Hits (8h blocks, 7 days)</span>
            <span class="metric-val">${item.hits} / ${item.total_windows} blocks <small>(LB ${item.wilson_lb_pct}%)</small></span>
          </div>
          <div class="metric">
            <span class="metric-lbl">Upside If Filled</span>
            <span class="metric-val pos">+${fmtProfitInDisplayUnit(item.upside_div)}</span>
          </div>
          ${goldBlocks}
        </div>
        ${sparkHtml}
        <div class="card-actions">
          <button type="button" class="btn-primary" data-open-calc="${idx}">Open in Calculator</button>
          <button type="button" class="btn-secondary" data-quick-log="${idx}">+ Log</button>
        </div>
      </article>`;
  }

  function renderBadges(item, feesVerified, gm) {
    const out = [];
    if (item.mode === "short_term") {
      const rCls = item.risk === "Low" ? "badge-green" : item.risk === "Med" ? "badge-amber" : "badge-red";
      out.push(`<span class="badge ${rCls}">${item.risk} Vol</span>`);
      const gLbl = gm.goldPerDiv <= 6000 ? "Great" : gm.goldPerDiv <= 20000 ? "OK" : "Heavy";
      const gCls = gLbl === "Great" ? "badge-green" : gLbl === "OK" ? "badge-gold" : "badge-amber";
      out.push(`<span class="badge ${gCls}">Gold: ${gLbl}</span>`);
    } else if (item.mode === "overnight") {
      out.push(
        item.is_trade_up
          ? `<span class="badge badge-green">Trade-Up · Low Gold</span>`
          : `<span class="badge badge-amber">Break-Down · High Gold</span>`
      );
      if (item.thin_book) out.push(`<span class="badge badge-red">Thin Book</span>`);
    } else if (item.mode === "passive") {
      out.push(`<span class="badge badge-gold">±${fmtNum(item.target_spread_pct / 2, 1)}% Target</span>`);
    }
    if (!feesVerified) out.push(`<span class="badge badge-muted">Gold ?</span>`);
    return out.join("");
  }

  // =========================================================================
  // TAB 2: LIVE CALCULATOR (2-WAY & 3-LEG LOOP + ANGE RATIO INPUT)
  // =========================================================================
  function populateCalculatorSelects() {
    if (!marketData) return;
    const opts = marketData.currencies
      .map((c) => `<option value="${esc(c.id)}">${esc(c.name)} (${esc(c.short)})</option>`)
      .join("");

    const baseSel = document.getElementById("calc-base");
    const quoteSel = document.getElementById("calc-quote");
    const prevBase = baseSel.value;
    const prevQuote = quoteSel.value;
    baseSel.innerHTML = opts;
    quoteSel.innerHTML = opts;
    baseSel.value = prevBase || "Metadata/Items/Currency/CurrencyModValues";
    quoteSel.value = prevQuote || "Metadata/Items/Currency/CurrencyRerollRare";

    const l0 = document.getElementById("loop-c0");
    const l1 = document.getElementById("loop-c1");
    const l2 = document.getElementById("loop-c2");
    const p0 = l0.value, p1 = l1.value, p2 = l2.value;
    l0.innerHTML = opts;
    l1.innerHTML = opts;
    l2.innerHTML = opts;
    const allIds = (marketData.currencies || []).map((c) => c.id);
    const pick = (preferred, fallbackIdx) =>
      currenciesById.has(preferred) ? preferred : (allIds[fallbackIdx] || allIds[0] || "");
    l0.value = pick(p0 || "Metadata/Items/Currency/CurrencyRerollRare", 1);
    l1.value = pick(p1 || "Metadata/Items/Currency/CurrencyAddSkillGemSocket5", 2);
    l2.value = pick(p2 || "Metadata/Items/Currency/CurrencyModValues", 0);
    if (!currenciesById.has(baseSel.value)) baseSel.value = pick("", 0);
    if (!currenciesById.has(quoteSel.value)) quoteSel.value = pick("", 1);

    applyRateStyleUI();
    syncCalculatorRef(false);
    initOvernight();
    if (!p0) resetLoopFromRef();
    else renderLoopLegInputs();
  }

  function applyRateStyleUI() {
    const isRatio = settings.rateStyle === "ratio";
    document.querySelectorAll("[data-rate-style]").forEach((b) => {
      b.classList.toggle("active", b.getAttribute("data-rate-style") === settings.rateStyle);
    });
    document.getElementById("two-way-ratio").classList.toggle("hidden", !isRatio);
    document.getElementById("two-way-decimal").classList.toggle("hidden", isRatio);
    renderLoopLegInputs();
    recalcLive();
    recalcLoop();
  }

  function setTwoWayRates(bidQ, bidB, askQ, askB) {
    document.getElementById("calc-bid-q").value = bidQ;
    document.getElementById("calc-bid-b").value = bidB;
    document.getElementById("calc-ask-q").value = askQ;
    document.getElementById("calc-ask-b").value = askB;
    document.getElementById("calc-bid").value = bidB > 0 ? fmtInputRate(bidQ / bidB) : "";
    document.getElementById("calc-ask").value = askB > 0 ? fmtInputRate(askQ / askB) : "";
  }

  function syncTwoWayRatioToDecimal() {
    const bq = parseFloat(document.getElementById("calc-bid-q").value);
    const bb = parseFloat(document.getElementById("calc-bid-b").value);
    const aq = parseFloat(document.getElementById("calc-ask-q").value);
    const ab = parseFloat(document.getElementById("calc-ask-b").value);
    if (bq > 0 && bb > 0) document.getElementById("calc-bid").value = fmtInputRate(bq / bb);
    if (aq > 0 && ab > 0) document.getElementById("calc-ask").value = fmtInputRate(aq / ab);
    recalcLive();
  }

  function syncTwoWayDecimalToRatio() {
    const bid = parseFloat(document.getElementById("calc-bid").value);
    const ask = parseFloat(document.getElementById("calc-ask").value);
    if (bid > 0) {
      document.getElementById("calc-bid-q").value = fmtInputRate(bid);
      document.getElementById("calc-bid-b").value = 1;
    }
    if (ask > 0) {
      document.getElementById("calc-ask-q").value = fmtInputRate(ask);
      document.getElementById("calc-ask-b").value = 1;
    }
    recalcLive();
  }

  function syncCalculatorRef(overwriteBidAsk = true) {
    const baseId = document.getElementById("calc-base").value;
    const quoteId = document.getElementById("calc-quote").value;
    const baseC = currenciesById.get(baseId);
    const quoteC = currenciesById.get(quoteId);
    if (!baseC || !quoteC) return;

    document.getElementById("lbl-qty-unit").textContent = baseC.short;
    document.getElementById("lbl-fee-base").textContent = `${baseC.short} Gold / unit`;
    document.getElementById("lbl-fee-quote").textContent = `${quoteC.short} Gold / unit`;
    document.getElementById("ru-bid-q").textContent = quoteC.short;
    document.getElementById("ru-bid-b").textContent = baseC.short;
    document.getElementById("ru-ask-q").textContent = quoteC.short;
    document.getElementById("ru-ask-b").textContent = baseC.short;
    document.getElementById("calc-game-hint").innerHTML =
      `In game, set <strong>Buying = ${esc(baseC.name)}</strong> and <strong>Selling = ${esc(quoteC.name)}</strong>. Both ratios are then on that one screen.`;

    const bf = getEffectiveFee(baseId);
    const qf = getEffectiveFee(quoteId);
    document.getElementById("calc-fee-base").value = bf.fee;
    document.getElementById("calc-fee-quote").value = qf.fee;
    document.getElementById("lbl-fee-summary").textContent =
      `${baseC.short}: ${fmtGold(bf.fee, bf.verified)}, ${quoteC.short}: ${fmtGold(qf.fee, qf.verified)}`;

    const refRate = getRefRate(baseId, quoteId);
    const refEl = document.getElementById("calc-ref-bar");
    if (refRate) {
      refEl.innerHTML = `24h Reference: <strong>1 ${esc(baseC.short)} ≈ ${fmtNum(refRate, 4)} ${esc(quoteC.short)}</strong>`;
      if (overwriteBidAsk || !document.getElementById("calc-bid").value) {
        setTwoWayRates(fmtInputRate(refRate * 0.97), 1, fmtInputRate(refRate * 1.03), 1);
      }
    } else {
      refEl.textContent = "No 24h reference rate — enter the live in-game ratios below.";
    }
    recalcLive();
  }

  // Flips the pair but keeps the typed prices: buying one item is selling the other.
  let roundTripBeforeSwap = null;
  function swapRoundTrip() {
    const ids = ["calc-base", "calc-quote", "calc-bid-b", "calc-bid-q", "calc-ask-b", "calc-ask-q", "calc-qty"];
    const read = () => ids.map((id) => document.getElementById(id).value);
    const now = read();
    const [base, quote, bidB, bidQ, askB, askQ, qty] = now;
    const undo = roundTripBeforeSwap && roundTripBeforeSwap.after.join() === now.join();
    const conv = (Number(qty) * Number(bidQ)) / Number(bidB);
    const nextQty = Number.isFinite(conv) && conv > 0 ? Math.max(1, Math.round(conv)) : 1;
    const next = undo
      ? roundTripBeforeSwap.before
      : [quote, base, askQ, askB, bidQ, bidB, nextQty];
    ids.forEach((id, i) => { document.getElementById(id).value = next[i]; });
    setTwoWayRates(next[3], next[2], next[5], next[4]);
    syncCalculatorRef(false);
    roundTripBeforeSwap = { before: now, after: read() };
  }

  function openItemInCalculator(item) {
    switchTab("calculator");
    if (item.mode === "loops") {
      setCalcMode("loop");
      setLoopExec(settings.loopSimultaneous ? "simultaneous" : "sequential");
      document.getElementById("loop-c0").value = item.currencies[0].id;
      document.getElementById("loop-c1").value = item.currencies[1].id;
      document.getElementById("loop-c2").value = item.currencies[2].id;
      document.getElementById("loop-start-qty").value = item.start_qty;
      document.getElementById("loop-mid-b").value = "";
      document.getElementById("loop-unwind-rate").value = "";
      loopLegValues = item.legs.map((l) => ({ give: l.give_qty, get: l.want_qty }));
      renderLoopLegInputs();
      recalcLoop();
      return;
    }

    if (item.mode === "overnight") {
      const [buy, sell] = item.is_trade_up ? [item.base, item.quote] : [item.quote, item.base];
      ov = {
        buyId: buy.id,
        sellId: sell.id,
        buyQty: item.is_trade_up ? item.order_base_qty : item.order_quote_qty,
        sellQty: item.is_trade_up ? item.order_quote_qty : item.order_base_qty,
        market: 0,
        marketManual: false,
      };
      resetOvernightMarket();
      setCalcMode("overnight");
      renderOvernightInputs();
      return;
    }

    document.getElementById("calc-base").value = item.base.id;
    document.getElementById("calc-quote").value = item.quote.id;

    if (item.mode === "passive") {
      setCalcMode("roundtrip");
      document.getElementById("calc-qty").value = item.buy_qty_base;
      setTwoWayRates(item.buy_qty_quote, item.buy_qty_base, item.sell_qty_quote, item.sell_qty_base);
    } else {
      setCalcMode("roundtrip");
      document.getElementById("calc-qty").value = item.suggested_base_qty;
      const half = Math.max(0.015, (item.typical_range_pct || 4) / 200);
      setTwoWayRates(fmtInputRate(item.latest_vwap * (1 - half)), 1, fmtInputRate(item.latest_vwap * (1 + half)), 1);
    }
    syncCalculatorRef(false);
  }

  function setCalcMode(mode) {
    calcMode = mode;
    document.querySelectorAll("[data-calc-mode]").forEach((b) => {
      b.classList.toggle("active", b.getAttribute("data-calc-mode") === mode);
    });
    const isLoop = mode === "loop";
    const isOv = mode === "overnight";
    document.getElementById("calc-two-way").classList.toggle("hidden", isLoop || isOv);
    document.getElementById("calc-overnight").classList.toggle("hidden", !isOv);
    document.getElementById("calc-loop").classList.toggle("hidden", !isLoop);
    document.getElementById("wrap-rate-style").classList.toggle("hidden", isOv);

    if (isOv) {
      loadPriceHistory();
      recalcOvernight();
    } else if (isLoop) recalcLoop();
    else recalcLive();
  }

  async function loadPriceHistory() {
    const wanted = marketData?.latest_hour_ts;
    if (!wanted || historyStatus === "loading") return;
    if (priceHistory && priceHistory.latest_hour_ts >= wanted) return;
    historyStatus = "loading";
    try {
      const resp = await fetch(`${HISTORY_URL}?v=${wanted}`);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      priceHistory = await resp.json();
      historyStatus = "ready";
    } catch {
      historyStatus = priceHistory ? "ready" : "error";
    }
    recalcOvernight();
  }

  // ---------- Overnight calculator ----------
  // [pricier, cheaper] of the two items, so prices read "1 Divine = 20 Chaos".
  // Ties break deterministically by currency ID so swapping never flips which item is "pricier".
  function ovByValue() {
    const buy = currenciesById.get(ov.buyId);
    const sell = currenciesById.get(ov.sellId);
    const bv = buy?.div_value || 0;
    const sv = sell?.div_value || 0;
    if (bv !== sv) return bv > sv ? [buy, sell] : [sell, buy];
    return (buy?.id || "") <= (sell?.id || "") ? [buy, sell] : [sell, buy];
  }

  /** How many of the item you're buying the market normally gives for sellQty. */
  function ovMarketGives(sellQty) {
    const [pricier] = ovByValue();
    return pricier.id === ov.sellId ? sellQty * ov.market : sellQty / ov.market;
  }

  function resetOvernightMarket() {
    const [pricier, cheaper] = ovByValue();
    ov.market = pricier && cheaper ? getRefRate(pricier.id, cheaper.id) || 0 : 0;
    ov.marketManual = false;
  }

  /** Sensible starting amounts for a new pair: about 5% better than the normal price. */
  function suggestOvernightAmounts(keepSellQty) {
    if (!(ov.market > 0)) return;
    const sell = currenciesById.get(ov.sellId);
    if (!keepSellQty) ov.sellQty = Math.max(1, Math.round(1 / (sell.div_value || 1)));
    ov.buyQty = Math.round(ovMarketGives(ov.sellQty) * 1.05);
    if (ov.buyQty < 5 && ovMarketGives(1) < 1) {
      // Buying something pricier: fix the amount bought and work out what to pay.
      ov.buyQty = Math.max(1, Math.round(ovMarketGives(ov.sellQty)));
      ov.sellQty = Math.max(1, Math.round((ov.buyQty / ovMarketGives(1)) * 0.95));
    }
    ov.buyQty = Math.max(1, ov.buyQty);
  }

  function initOvernight() {
    const ids = [...currenciesById.keys()];
    const opts = marketData.currencies
      .map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`)
      .join("");
    document.getElementById("ov-buy-id").innerHTML = opts;
    document.getElementById("ov-sell-id").innerHTML = opts;
    if (!currenciesById.has(ov.buyId) || !currenciesById.has(ov.sellId)) {
      ov.buyId = ids[0];
      ov.sellId = ids[1];
      resetOvernightMarket();
      suggestOvernightAmounts(false);
    } else if (!ov.marketManual) {
      resetOvernightMarket(); // new hour of data; amounts stay as typed
    }
    renderOvernightInputs();
  }

  function renderOvernightInputs() {
    const [pricier, cheaper] = ovByValue();
    const buy = currenciesById.get(ov.buyId);
    document.getElementById("ov-buy-id").value = ov.buyId;
    document.getElementById("ov-sell-id").value = ov.sellId;
    document.getElementById("ov-buy-qty").value = ov.buyQty || "";
    document.getElementById("ov-sell-qty").value = ov.sellQty || "";
    document.getElementById("ov-market").value = ov.marketManual ? ov.market : fmtInputRate(ov.market);
    document.getElementById("ov-market-one").textContent = pricier ? pricier.short : "—";
    document.getElementById("ov-market-unit").textContent = cheaper ? cheaper.short : "—";
    if (buy) {
      const bf = getEffectiveFee(buy.id);
      document.getElementById("lbl-ov-fee-buy").textContent = `${buy.short} Gold / unit`;
      document.getElementById("ov-fee-buy").value = bf.fee;
      document.getElementById("ov-fee-summary").textContent = `${buy.short}: ${fmtGold(bf.fee, bf.verified)}`;
    }
    recalcOvernight();
  }

  function computeOvernight() {
    const buy = currenciesById.get(ov.buyId);
    const sell = currenciesById.get(ov.sellId);
    if (!buy || !sell || !(ov.buyQty >= 1) || !(ov.sellQty >= 1) || !(ov.market > 0)) return null;
    const normal = ovMarketGives(ov.sellQty);
    const gain = ov.buyQty - normal;
    const [pricier] = ovByValue();
    const buyingPricier = pricier.id === buy.id;
    const [baseC, quoteC] = buyingPricier ? [buy, sell] : [sell, buy];
    const baseQty = buyingPricier ? ov.buyQty : ov.sellQty;
    const check =
      priceHistory &&
      Poe2History.checkOrder(priceHistory, {
        baseId: baseC.id,
        quoteId: quoteC.id,
        baseQty,
        quoteQty: buyingPricier ? ov.sellQty : ov.buyQty,
        minVolume: baseQty,
        direction: buyingPricier ? "buy_dip" : "sell_spike",
        currentPrice: ov.marketManual ? ov.market : undefined,
      });
    const feeInput = parseInt(document.getElementById("ov-fee-buy").value, 10);
    const eff = getEffectiveFee(buy.id);
    const feeVal = Number.isFinite(feeInput) && feeInput >= 0 ? feeInput : eff.fee;
    return {
      buy,
      sell,
      normal,
      gain,
      gainPct: (gain / normal) * 100,
      gainDiv: gain * (buy.div_value || 0),
      gold: ov.buyQty * feeVal,
      goldVerified: feeVal === eff.fee ? eff.verified : true,
      check,
    };
  }

  function renderHitHistory(check) {
    if (!check) {
      const msg =
        historyStatus === "loading" || historyStatus === "idle"
          ? "Loading 7 days of price history…"
          : historyStatus === "error"
          ? "Couldn't load price history, so there's no hit rate."
          : "Not enough price history for this pair.";
      return `<div class="hit-box"><div class="hit-note">${msg}</div></div>`;
    }

    const { touched, avgReached, total, dev } = check;
    let cls;
    let verdict;
    if (dev <= 0) {
      cls = "pos";
      verdict = "No better than the usual price, so it should fill easily.";
    } else if (touched === 0) {
      cls = "bad";
      verdict = "Nobody got a price this good all week. Very unlikely to fill.";
    } else if (avgReached === 0) {
      cls = "warn";
      verdict = "Only brief spikes got this good; the hourly average never did. Better offers get filled before yours, so treat it as a long shot.";
    } else if (avgReached / total < 0.25) {
      cls = "warn";
      verdict = "The hourly average got this good a few times. Possible, but don't count on it.";
    } else {
      cls = "pos";
      verdict = "The hourly average got this good regularly. A realistic target.";
    }
    return `
      <div class="hit-box">
        <div class="hit-row"><span>A trade reached your price</span><strong class="${cls}">${touched} / ${total}</strong></div>
        <div class="hit-row"><span>Hourly average reached it</span><strong class="${cls}">${avgReached} / ${total}</strong></div>
        <div class="hit-verdict">${verdict}</div>
        <div class="hit-note">Counted in 8-hour blocks over the last 7 days.</div>
      </div>`;
  }

  function recalcOvernight() {
    if (calcMode !== "overnight" || !marketData) return;
    document.getElementById("ov-market-reset").classList.toggle("hidden", !ov.marketManual);
    document.getElementById("ov-market-note").textContent = ov.marketManual
      ? "Your own number."
      : "The 24h price. Type the game's Market Ratio here for a more exact profit.";
    const resEl = document.getElementById("ov-results");
    const st = computeOvernight();
    document.getElementById("btn-log-from-ov").classList.toggle("hidden", !st);
    if (!st) {
      resEl.innerHTML = `<div class="empty-state">Enter whole amounts for both items, and a normal price.</div>`;
      return;
    }
    const { buy, sell, normal, gain, gainPct, gainDiv, gold, goldVerified, check } = st;
    const good = gain > 0;
    const worse = !good
      ? `<div class="warn-box">⚠ That's worse than the normal price: ${fmtNum(ov.sellQty, 0)} ${esc(sell.short)} should get you about ${fmtNum(normal, 2)} ${esc(buy.short)}. Check that both amounts are right.</div>`
      : "";
    resEl.innerHTML = `
      <div class="metrics">
        <div class="metric">
          <span class="metric-lbl">Profit if it fills</span>
          <span class="metric-val ${good ? "pos" : "warn"}">${good ? "+" : "-"}${fmtProfitInDisplayUnit(Math.abs(gainDiv))} (${good ? "+" : ""}${fmtNum(gainPct, 1)}%)</span>
        </div>
        <div class="metric">
          <span class="metric-lbl">Gold to place it</span>
          <span class="metric-val gold">${fmtGold(gold, goldVerified)}</span>
        </div>
      </div>
      ${worse || renderHitHistory(check)}
      <div class="hit-note">You'd normally get ${fmtNum(normal, 2)} ${esc(buy.short)} for this. The gold is lost if you cancel.</div>`;
  }

  function wireOvernight() {
    const $ = (id) => document.getElementById(id);
    const changePair = (side, id) => {
      const other = side === "buyId" ? "sellId" : "buyId";
      if (id === ov[other]) return swapOvernight();
      ov[side] = id;
      resetOvernightMarket();
      suggestOvernightAmounts(side === "buyId");
      renderOvernightInputs();
    };
    $("ov-buy-id").addEventListener("change", (e) => changePair("buyId", e.target.value));
    $("ov-sell-id").addEventListener("change", (e) => changePair("sellId", e.target.value));
    $("ov-swap").addEventListener("click", swapOvernight);
    $("ov-buy-qty").addEventListener("input", (e) => {
      ov.buyQty = Math.floor(parseFloat(e.target.value) || 0);
      recalcOvernight();
    });
    $("ov-buy-qty").addEventListener("blur", (e) => {
      e.target.value = ov.buyQty >= 1 ? String(ov.buyQty) : "";
    });
    $("ov-sell-qty").addEventListener("input", (e) => {
      ov.sellQty = Math.floor(parseFloat(e.target.value) || 0);
      recalcOvernight();
    });
    $("ov-sell-qty").addEventListener("blur", (e) => {
      e.target.value = ov.sellQty >= 1 ? String(ov.sellQty) : "";
    });
    $("ov-fee-buy").addEventListener("input", recalcOvernight);
    $("btn-save-ov-fee").addEventListener("click", () => {
      const fb = parseInt($("ov-fee-buy").value, 10);
      if (ov.buyId && fb > 0) {
        customFees[ov.buyId] = fb;
        saveJson(STORAGE_FEES, customFees);
        renderOvernightInputs();
        syncCalculatorRef(false);
        renderOpportunities();
        recalcLoop();
      }
    });
    $("ov-market").addEventListener("input", (e) => {
      ov.market = parseFloat(e.target.value) || 0;
      ov.marketManual = true;
      recalcOvernight();
    });
    $("ov-market-reset").addEventListener("click", () => {
      resetOvernightMarket();
      renderOvernightInputs();
    });
    $("btn-log-from-ov").addEventListener("click", () => {
      const st = computeOvernight();
      if (!st) return;
      addTrade({
        mode: "overnight",
        pair: `${st.buy.short}/${st.sell.short}`,
        summary: `Want ${ov.buyQty} ${st.buy.short} for ${ov.sellQty} ${st.sell.short}`,
        expectedProfitDiv: st.gainDiv,
        goldSpent: st.gold,
      });
      switchTab("trades");
    });
  }

  // Only trades places: swapping twice always gives back exactly what you had.
  function swapOvernight() {
    [ov.buyId, ov.sellId] = [ov.sellId, ov.buyId];
    [ov.buyQty, ov.sellQty] = [ov.sellQty, ov.buyQty];
    renderOvernightInputs();
  }

  function computeCalcState() {
    const baseId = document.getElementById("calc-base").value;
    const quoteId = document.getElementById("calc-quote").value;
    const baseC = currenciesById.get(baseId);
    const quoteC = currenciesById.get(quoteId);
    if (!baseC || !quoteC || baseId === quoteId) return null;

    let bidQ = 0, bidB = 1, askQ = 0, askB = 1;
    let bid, ask;
    if (settings.rateStyle === "ratio") {
      bidQ = parseFloat(document.getElementById("calc-bid-q").value);
      bidB = parseFloat(document.getElementById("calc-bid-b").value);
      askQ = parseFloat(document.getElementById("calc-ask-q").value);
      askB = parseFloat(document.getElementById("calc-ask-b").value);
      bid = bidQ > 0 && bidB > 0 ? bidQ / bidB : 0;
      ask = askQ > 0 && askB > 0 ? askQ / askB : 0;
      document.getElementById("sub-ratio-bid").textContent = bid > 0 ? `= ${fmtNum(bid, 3)} ${quoteC.short} / ${baseC.short}` : "—";
      document.getElementById("sub-ratio-ask").textContent = ask > 0 ? `= ${fmtNum(ask, 3)} ${quoteC.short} / ${baseC.short}` : "—";
    } else {
      bid = parseFloat(document.getElementById("calc-bid").value);
      ask = parseFloat(document.getElementById("calc-ask").value);
      bidQ = bid;
      bidB = 1;
      askQ = ask;
      askB = 1;
    }

    const qtyBase = Math.max(1, Math.floor(parseFloat(document.getElementById("calc-qty").value) || 1));
    const feeBase = Math.max(0, parseInt(document.getElementById("calc-fee-base").value, 10) || 0);
    const feeQuote = Math.max(0, parseInt(document.getElementById("calc-fee-quote").value, 10) || 0);
    if (!bid || bid <= 0 || !ask || ask <= 0) return null;

    // Conservative integer rounding (exact integer multiples stay exact via 1e-9 epsilon):
    // Round-trip: pay ceil on buy leg, receive floor on sell leg so profit is never overstated.
    const qBuy = Math.max(1, Math.ceil((qtyBase * bidQ - 1e-9) / bidB));
    const qSell = Math.max(1, Math.floor((qtyBase * askQ + 1e-9) / askB));
    const qDivVal = quoteC.div_value || 0;
    const chaosPerDiv = marketData?.rates?.chaos_per_div || 20;
    return { baseC, quoteC, bid, ask, qtyBase, feeBase, feeQuote, qBuy, qSell, qDivVal, chaosPerDiv };
  }

  function recalcLive() {
    if (calcMode !== "roundtrip") return;
    const resEl = document.getElementById("calc-results");
    const st = computeCalcState();
    if (!st) {
      resEl.innerHTML = `<div class="empty-state">Pick two different currencies and enter both in-game ratios.</div>`;
      return;
    }

    const { baseC, quoteC, bid, ask, qtyBase, feeBase, feeQuote, qBuy, qSell, qDivVal, chaosPerDiv } = st;

    const profitQuote = qSell - qBuy;
    const pct = (profitQuote / qBuy) * 100;
    const profitDiv = profitQuote * qDivVal;
    const profitChaos = profitDiv * chaosPerDiv;

    const goldBuy = qtyBase * feeBase;
    const goldSell = qSell * feeQuote;
    const goldTotal = goldBuy + goldSell;
    const chaosPer1k = goldTotal > 0 ? (profitChaos / goldTotal) * 1000 : 0;
    const pctGoldBudget = (goldTotal / Math.max(1, settings.goldBudget)) * 100;
    const breakevenAsk = (qBuy + 1) / qtyBase;

    const asymWarn =
      goldSell > goldBuy * 5
        ? `<div class="warn-box">⚠ Breaking down into ${esc(quoteC.short)} costs <strong>${fmtNum(goldSell / Math.max(goldBuy, 1), 0)}× more Gold</strong> than trading up (${fmtGold(goldSell)} vs ${fmtGold(goldBuy)}). Consider pairing with Chaos or Divine instead.</div>`
        : "";
    // Competing is always below Available when Buying = base, so the reverse means a mix-up.
    const lossWarn =
      bid > ask
        ? `<div class="warn-box">⚠ These look swapped: Competing should be lower than Available. Check that Buying is set to ${esc(baseC.name)} in game.</div>`
        : profitQuote <= 0
        ? `<div class="warn-box">⚠ At integer quantities (${qBuy} buy vs ${qSell} sell), this spread does not beat rounding. Minimum sell ratio to profit: <strong>1 : ${fmtNum(breakevenAsk, 3)}</strong> (or increase Order Size).</div>`
        : "";

    resEl.innerHTML = `
      <div class="order-box">
        <div class="order-line">
          <span><strong>Leg 1 (Buy):</strong> I Want <strong>${qtyBase} ${esc(baseC.short)}</strong> · I Have <strong>${qBuy} ${esc(quoteC.short)}</strong></span>
          <span class="order-gold">${fmtGold(goldBuy)}</span>
        </div>
        <div class="order-line">
          <span><strong>Leg 2 (Sell):</strong> I Want <strong>${qSell} ${esc(quoteC.short)}</strong> · I Have <strong>${qtyBase} ${esc(baseC.short)}</strong></span>
          <span class="order-gold">${fmtGold(goldSell)}</span>
        </div>
      </div>
      <div class="metrics">
        <div class="metric">
          <span class="metric-lbl">Net Profit</span>
          <span class="metric-val ${profitQuote > 0 ? "pos" : "warn"}">${profitQuote >= 0 ? "+" : ""}${fmtNum(profitQuote, 0)} ${esc(quoteC.short)} (${fmtNum(pct, 2)}%)</span>
        </div>
        <div class="metric">
          <span class="metric-lbl">Profit (${esc(settings.displayUnit)})</span>
          <span class="metric-val ${profitQuote > 0 ? "pos" : "warn"}">${profitDiv >= 0 ? "+" : ""}${fmtProfitInDisplayUnit(profitDiv)}</span>
        </div>
        <div class="metric">
          <span class="metric-lbl">Total Round-Trip Gold</span>
          <span class="metric-val gold">${fmtGold(goldTotal)} (${fmtNum(pctGoldBudget, 1)}% budget)</span>
        </div>
        <div class="metric">
          <span class="metric-lbl">Chaos per 1,000 Gold</span>
          <span class="metric-val ${chaosPer1k > 0 ? "pos" : "warn"}">${fmtNum(chaosPer1k, 2)} c / 1k g</span>
        </div>
      </div>
      ${lossWarn}${asymWarn}`;
  }

  // =========================================================================
  // 3-LEG LIVE LOOP CALCULATOR
  // =========================================================================
  function setLoopExec(mode) {
    loopExec = mode;
    document.querySelectorAll("[data-loop-exec]").forEach((b) => {
      b.classList.toggle("active", b.getAttribute("data-loop-exec") === mode);
    });
    document.getElementById("wrap-mid-loop").classList.toggle("hidden", mode !== "sequential");
    recalcLoop();
  }

  function getLoopCurrencyIds() {
    return [
      document.getElementById("loop-c0").value,
      document.getElementById("loop-c1").value,
      document.getElementById("loop-c2").value,
    ];
  }

  function clearMidLoopInputs() {
    document.getElementById("loop-mid-b").value = "";
    document.getElementById("loop-unwind-rate").value = "";
  }

  function resetLoopFromRef() {
    clearMidLoopInputs();
    const ids = getLoopCurrencyIds();
    const cs = ids.map((id) => currenciesById.get(id));
    if (cs.some((c) => !c)) return;

    const startValDiv = cs[0].div_value || 0.05;
    const q0 = Math.max(1, Math.round(2.0 / startValDiv));
    document.getElementById("loop-start-qty").value = q0;

    let cur = q0;
    loopLegValues = [0, 1, 2].map((i) => {
      const r = getRefRate(ids[i], ids[(i + 1) % 3]) || 1;
      const give = Math.max(1, Math.round(cur));
      const get = Math.max(1, Math.round(give * r));
      cur = get;
      return { give, get };
    });
    renderLoopLegInputs();
    recalcLoop();
  }

  function renderLoopLegInputs() {
    const container = document.getElementById("loop-legs-inputs");
    const ids = getLoopCurrencyIds();
    const cs = ids.map((id) => currenciesById.get(id));
    if (cs.some((c) => !c)) return;

    document.getElementById("lbl-loop-unit").textContent = cs[0].short;
    document.getElementById("lbl-mid-b").textContent = cs[1].short;

    const isRatio = settings.rateStyle === "ratio";

    container.innerHTML = [0, 1, 2]
      .map((i) => {
        const fromC = cs[i];
        const toC = cs[(i + 1) % 3];
        const val = loopLegValues[i] || { give: 1, get: 1 };
        const decRate = val.give > 0 ? val.get / val.give : 0;
        const ref = getRefRate(fromC.id, toC.id);
        const refText = ref ? `24h ref: 1 ${fromC.short} ≈ ${fmtNum(ref, 3)} ${toC.short}` : "No 24h ref";

        if (isRatio) {
          return `
            <div class="ratio-box">
              <div class="ratio-head">
                <span>Leg ${i + 1}: ${esc(fromC.short)} → ${esc(toC.short)}</span>
                <small id="loop-leg-sub-${i}" class="ratio-sub">${esc(refText)}</small>
              </div>
              <div class="ratio-pair">
                <input type="number" data-leg-idx="${i}" data-leg-part="give" step="any" min="0" inputmode="decimal" value="${val.give}" placeholder="Give" />
                <span class="ratio-unit">${esc(fromC.short)}</span>
                <span class="ratio-colon">→</span>
                <input type="number" data-leg-idx="${i}" data-leg-part="get" step="any" min="0" inputmode="decimal" value="${val.get}" placeholder="Want" />
                <span class="ratio-unit">${esc(toC.short)}</span>
              </div>
            </div>`;
        }
        return `
          <div class="ratio-box">
            <div class="ratio-head">
              <span>Leg ${i + 1}: ${esc(toC.short)} received per 1 ${esc(fromC.short)}</span>
              <small id="loop-leg-sub-${i}" class="ratio-sub">${esc(refText)}</small>
            </div>
            <input type="number" data-leg-idx="${i}" data-leg-part="dec" step="any" min="0" inputmode="decimal" value="${fmtInputRate(decRate)}" />
          </div>`;
      })
      .join("");

    container.querySelectorAll("input[data-leg-idx]").forEach((inp) => {
      inp.addEventListener("input", () => {
        const i = Number(inp.getAttribute("data-leg-idx"));
        const part = inp.getAttribute("data-leg-part");
        const num = parseFloat(inp.value);
        if (part === "dec") {
          loopLegValues[i] = { give: 1, get: num > 0 ? num : 0 };
        } else {
          loopLegValues[i][part] = num > 0 ? num : 0;
        }
        recalcLoop();
      });
    });
  }

  function computeLoopState() {
    const ids = getLoopCurrencyIds();
    const cs = ids.map((id) => currenciesById.get(id));
    if (cs.some((c) => !c)) return null;
    if (new Set(ids).size !== 3) return { error: "Pick 3 different currencies for a loop (A, B, and C)." };

    const q0 = Math.max(1, Math.floor(parseFloat(document.getElementById("loop-start-qty").value) || 0));
    const rates = loopLegValues.map((v) => (v.give > 0 && v.get > 0 ? v.get / v.give : 0));
    if (rates.some((r) => r <= 0)) return { error: "Enter valid live ratios for all 3 legs." };

    const fees = ids.map((id) => getEffectiveFee(id));
    const midBInput = parseFloat(document.getElementById("loop-mid-b").value);
    const hasMidB = loopExec === "sequential" && midBInput > 0;

    // Exact integer-first multiplication before division (avoids float loss like 11*(15/11)=14.9999 -> 14)
    const hopFloor = (q, leg) => (q > 0 ? Math.floor((q * leg.get + 1e-9) / leg.give) : 0);
    const q1 = hasMidB ? Math.floor(midBInput) : hopFloor(q0, loopLegValues[0]);
    const q2 = hopFloor(q1, loopLegValues[1]);
    const q3 = hopFloor(q2, loopLegValues[2]);

    const goldLegs = [
      q1 * fees[1].fee, // Leg 1: I Want q1 of B
      q2 * fees[2].fee, // Leg 2: I Want q2 of C
      q3 * fees[0].fee, // Leg 3: I Want q3 of A
    ];
    const goldTotal = goldLegs[0] + goldLegs[1] + goldLegs[2];
    const remainingGold = goldLegs[1] + goldLegs[2];

    const profitA = q3 - q0;
    const pct = (profitA / q0) * 100;
    const valA = cs[0].div_value || 0;
    const chaosPerDiv = marketData?.rates?.chaos_per_div || 20;
    const profitDiv = profitA * valA;
    const profitChaos = profitDiv * chaosPerDiv;
    const chaosPer1k = goldTotal > 0 ? (profitChaos / goldTotal) * 1000 : 0;

    // Break-even ratio for Leg 3 (A per 1 C) to yield at least q0 + 1
    const leg3Breakeven = q2 > 0 ? (q0 + 1) / q2 : null;
    const floorUnitsA = valA > 0 ? Math.ceil(settings.minLoopProfitChaos / (valA * chaosPerDiv)) : 1;
    const leg3ForFloor = q2 > 0 ? (q0 + Math.max(1, floorUnitsA)) / q2 : null;

    // Simultaneous inventory total value in Div
    const simCostDiv =
      q0 * (cs[0].div_value || 0) +
      q1 * (cs[1].div_value || 0) +
      q2 * (cs[2].div_value || 0);

    // Staleness warnings vs 24h digest
    const staleLegs = [];
    for (let i = 0; i < 3; i++) {
      const ref = getRefRate(ids[i], ids[(i + 1) % 3]);
      const subEl = document.getElementById(`loop-leg-sub-${i}`);
      if (ref && ref > 0) {
        const diffPct = Math.abs(rates[i] / ref - 1) * 100;
        if (subEl) {
          subEl.textContent = `= ${fmtNum(rates[i], 3)} ${cs[(i + 1) % 3].short}/${cs[i].short} (24h ref ${fmtNum(ref, 3)})`;
          subEl.classList.toggle("stale-warn", diffPct > 15);
        }
        if (diffPct > 15) {
          staleLegs.push(`Leg ${i + 1} (${cs[i].short}→${cs[(i + 1) % 3].short}) differs ${fmtNum(diffPct, 0)}% from 24h digest`);
        }
      }
    }

    // Optional mid-loop unwind calculation (B -> A directly)
    let unwind = null;
    if (hasMidB) {
      const unwindRateInp = parseFloat(document.getElementById("loop-unwind-rate").value);
      const unwindRate = unwindRateInp > 0 ? unwindRateInp : getRefRate(ids[1], ids[0]);
      if (unwindRate && unwindRate > 0) {
        const backA = Math.floor(q1 * unwindRate);
        const unwindGold = backA * fees[0].fee;
        unwind = {
          backA,
          diffA: backA - q0,
          unwindGold,
          continueBetter: q3 >= backA,
        };
      }
    }

    return {
      cs,
      fees,
      q0,
      q1,
      q2,
      q3,
      goldLegs,
      goldTotal,
      remainingGold,
      profitA,
      pct,
      profitDiv,
      profitChaos,
      chaosPer1k,
      leg3Breakeven,
      leg3ForFloor,
      simCostDiv,
      staleLegs,
      hasMidB,
      unwind,
    };
  }

  function recalcLoop() {
    if (calcMode !== "loop") return;
    const resEl = document.getElementById("loop-results");
    const st = computeLoopState();
    if (!st) {
      resEl.innerHTML = `<div class="empty-state">Pick 3 currencies to calculate a 3-leg loop.</div>`;
      return;
    }
    if (st.error) {
      resEl.innerHTML = `<div class="empty-state">${esc(st.error)}</div>`;
      return;
    }

    const { cs, fees, q0, q1, q2, q3, goldLegs, goldTotal, profitA, pct, profitDiv, profitChaos, chaosPer1k, leg3Breakeven, leg3ForFloor, simCostDiv, staleLegs, hasMidB, unwind } = st;
    const [c0, c1, c2] = cs;
    const allVer = fees.every((f) => f.verified);
    const fitsGold = goldTotal <= settings.goldBudget;
    const isGo = profitA > 0 && profitChaos >= settings.minLoopProfitChaos && fitsGold;

    const goBanner = isGo
      ? `<div class="go-banner go"><span>✓ GO — Clears ${settings.minLoopProfitChaos}c floor</span><span>+${fmtProfitInDisplayUnit(profitDiv)}</span></div>`
      : `<div class="go-banner nogo"><span>✕ NO-GO — ${
          !fitsGold
            ? "Exceeds Gold budget"
            : profitA <= 0
            ? "Loses currency after rounding"
            : `Below ${settings.minLoopProfitChaos}c floor (${fmtNum(profitChaos, 1)}c)`
        }</span><span>${profitA >= 0 ? "+" : ""}${fmtNum(profitA, 0)} ${esc(c0.short)}</span></div>`;

    const simBox =
      loopExec === "simultaneous"
        ? `<div class="order-line" style="color:var(--blue);font-size:12.5px;">
             <span><strong>Simultaneous Stash Needed:</strong> ${q0} ${esc(c0.short)} + ${q1} ${esc(c1.short)} + ${q2} ${esc(c2.short)} (~${fmtNum(simCostDiv, 1)} Div) — post all 3 limit orders at once for zero leg risk.</span>
           </div>`
        : "";

    const midBox =
      hasMidB && unwind
        ? `<div class="warn-box">
             <strong>Mid-Loop Decision (holding ${q1} ${esc(c1.short)}):</strong><br/>
             • Finish Legs 2→3: end with <strong>${q3} ${esc(c0.short)}</strong> (${profitA >= 0 ? "+" : ""}${profitA} ${esc(c0.short)}, ${fmtGold(st.remainingGold)} remaining Gold)<br/>
             • Unwind directly ${esc(c1.short)}→${esc(c0.short)}: get <strong>${unwind.backA} ${esc(c0.short)}</strong> (${unwind.diffA >= 0 ? "+" : ""}${unwind.diffA} ${esc(c0.short)}, ${fmtGold(unwind.unwindGold)} Gold)<br/>
             → <strong>${unwind.continueBetter ? "Finishing the loop beats unwinding." : "Unwinding back to " + esc(c0.short) + " beats finishing."}</strong>
           </div>`
        : "";

    const staleBox = staleLegs.length
      ? `<div class="warn-box">⚠ Rate check: ${esc(staleLegs.join(" · "))}. Double-check Ange's order book depth.</div>`
      : "";

    const leg3Line = leg3Breakeven
      ? `≥ ${fmtNum(leg3Breakeven, 3)} ${esc(c0.short)}/${esc(c2.short)} (≥ ${fmtNum(leg3ForFloor, 3)} for +${settings.minLoopProfitChaos}c)`
      : "—";

    resEl.innerHTML = `
      ${goBanner}
      <div class="order-box">
        <div class="order-line">
          <span><strong>Leg 1${hasMidB ? " (Filled)" : ""}:</strong> I Want <strong>${q1} ${esc(c1.short)}</strong> · I Have <strong>${q0} ${esc(c0.short)}</strong></span>
          <span class="order-gold">${fmtGold(goldLegs[0], fees[1].verified)}</span>
        </div>
        <div class="order-line">
          <span><strong>Leg 2:</strong> I Want <strong>${q2} ${esc(c2.short)}</strong> · I Have <strong>${q1} ${esc(c1.short)}</strong></span>
          <span class="order-gold">${fmtGold(goldLegs[1], fees[2].verified)}</span>
        </div>
        <div class="order-line">
          <span><strong>Leg 3:</strong> I Want <strong>${q3} ${esc(c0.short)}</strong> · I Have <strong>${q2} ${esc(c2.short)}</strong></span>
          <span class="order-gold">${fmtGold(goldLegs[2], fees[0].verified)}</span>
        </div>
        ${simBox}
      </div>
      <div class="metrics">
        <div class="metric">
          <span class="metric-lbl">Final vs Start (${esc(c0.short)})</span>
          <span class="metric-val ${profitA > 0 ? "pos" : "warn"}">${q0} → ${q3} (${profitA >= 0 ? "+" : ""}${profitA} · ${fmtNum(pct, 1)}%)</span>
        </div>
        <div class="metric">
          <span class="metric-lbl">Total 3-Leg Gold</span>
          <span class="metric-val gold">${fmtGold(goldTotal, allVer)} (${fmtNum((goldTotal / Math.max(1, settings.goldBudget)) * 100, 1)}% budget)</span>
        </div>
        <div class="metric">
          <span class="metric-lbl">Chaos per 1,000 Gold</span>
          <span class="metric-val ${chaosPer1k > 0 ? "pos" : "warn"}">${fmtNum(chaosPer1k, 2)} c / 1k g</span>
        </div>
        <div class="metric">
          <span class="metric-lbl">Leg 3 Break-Even</span>
          <span class="metric-val">${leg3Line}</span>
        </div>
      </div>
      ${midBox}${staleBox}`;
  }

  // =========================================================================
  // TAB 3: MY TRADES LOG
  // =========================================================================
  function addTrade(entry) {
    trades.unshift({
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      createdAt: Date.now(),
      status: "active",
      ...entry,
    });
    saveJson(STORAGE_TRADES, trades);
    renderTrades();
  }

  function logItemDirectly(item) {
    if (item.mode === "loops") {
      const gm = computeCardGoldMetrics(item);
      const [c0, c1, c2] = item.currencies;
      addTrade({
        mode: settings.loopSimultaneous ? "loop-simultaneous" : "loop-sequential",
        pair: `${c0.short}→${c1.short}→${c2.short}→${c0.short}`,
        summary: `Start ${item.start_qty} ${c0.short} → ${item.legs[0].want_qty} ${c1.short} → ${item.legs[1].want_qty} ${c2.short} → ${item.end_qty} ${c0.short}`,
        expectedProfitDiv: item.profit_div,
        goldSpent: gm.totalGold,
      });
      switchTab("trades");
      return;
    }
    const bFee = getEffectiveFee(item.base.id).fee;
    const qFee = getEffectiveFee(item.quote.id).fee;
    if (item.mode === "overnight") {
      const goldRisked = item.is_trade_up ? item.order_base_qty * bFee : item.order_quote_qty * qFee;
      addTrade({
        mode: "overnight",
        pair: `${item.base.short}/${item.quote.short}`,
        summary: item.is_trade_up
          ? `Want ${item.order_base_qty} ${item.base.short} for ${item.order_quote_qty} ${item.quote.short}`
          : `Want ${item.order_quote_qty} ${item.quote.short} for ${item.order_base_qty} ${item.base.short}`,
        expectedProfitDiv: item.upside_div,
        goldSpent: goldRisked,
      });
    } else if (item.mode === "passive") {
      addTrade({
        mode: "passive",
        pair: `${item.base.short}/${item.quote.short}`,
        summary: `Buy ${item.buy_qty_base} @ ${item.buy_qty_quote}, Sell @ ${item.sell_qty_quote}`,
        expectedProfitDiv: item.profit_div,
        goldSpent: item.buy_qty_base * bFee + item.sell_qty_quote * qFee,
      });
    }
    switchTab("trades");
  }

  function logFromCalculator() {
    const st = computeCalcState();
    if (!st) return;
    const { baseC, quoteC, qtyBase, feeBase, feeQuote, qBuy, qSell, qDivVal } = st;
    addTrade({
      mode: "roundtrip",
      pair: `${baseC.short}/${quoteC.short}`,
      summary: `Flip ${qtyBase} ${baseC.short}: Buy ${qBuy} → Sell ${qSell} ${quoteC.short}`,
      expectedProfitDiv: (qSell - qBuy) * qDivVal,
      goldSpent: qtyBase * feeBase + qSell * feeQuote,
    });
    switchTab("trades");
  }

  function logFromLoopCalculator() {
    const st = computeLoopState();
    if (!st || st.error) return;
    const [c0, c1, c2] = st.cs;
    addTrade({
      mode: loopExec === "simultaneous" ? "loop-simultaneous" : "loop-sequential",
      pair: `${c0.short}→${c1.short}→${c2.short}→${c0.short}`,
      summary: `${st.q0} ${c0.short} → ${st.q1} ${c1.short} → ${st.q2} ${c2.short} → ${st.q3} ${c0.short}`,
      expectedProfitDiv: st.profitDiv,
      goldSpent: st.goldTotal,
    });
    switchTab("trades");
  }

  function renderTrades() {
    const activeCount = trades.filter((t) => t.status === "active").length;
    const filled = trades.filter((t) => t.status === "filled");
    const closed = trades.filter((t) => t.status !== "active");
    const totalProfitDiv = filled.reduce((s, t) => s + (Number(t.expectedProfitDiv) || 0), 0);
    const totalGold = trades.reduce((s, t) => s + (Number(t.goldSpent) || 0), 0);
    const fillRate = closed.length ? (filled.length / closed.length) * 100 : null;

    const badge = document.getElementById("badge-active-trades");
    badge.textContent = String(activeCount);
    badge.classList.toggle("hidden", activeCount === 0);

    document.getElementById("trade-stats").innerHTML = `
      <div class="metric">
        <span class="metric-lbl">Active Slots Used</span>
        <span class="metric-val ${activeCount > 10 ? "warn" : ""}">${activeCount} / 10 slots</span>
      </div>
      <div class="metric">
        <span class="metric-lbl">Realized Fill Rate</span>
        <span class="metric-val">${fillRate == null ? "—" : fmtNum(fillRate, 0) + "%"} (${filled.length}/${closed.length})</span>
      </div>
      <div class="metric">
        <span class="metric-lbl">Realized Profit</span>
        <span class="metric-val pos">+${fmtProfitInDisplayUnit(totalProfitDiv)}</span>
      </div>
      <div class="metric">
        <span class="metric-lbl">Total Gold Spent</span>
        <span class="metric-val gold">${fmtGold(totalGold)}</span>
      </div>`;

    const listEl = document.getElementById("trades-list");
    if (!trades.length) {
      listEl.innerHTML = `<div class="empty-state">No trades logged yet.<br/>Log orders from <strong>Scout</strong> or <strong>Calculator</strong> to measure your real fill rate and Gold ROI.</div>`;
      return;
    }

    listEl.innerHTML = trades
      .map((t) => {
        const stBadge =
          t.status === "filled"
            ? `<span class="badge badge-green">Filled</span>`
            : t.status === "cancelled"
            ? `<span class="badge badge-red">Cancelled</span>`
            : `<span class="badge badge-gold">Active</span>`;
        const dateStr = new Date(t.createdAt).toLocaleString([], {
          month: "short",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        });
        return `
          <article class="card">
            <div class="card-head">
              <div>
                <div class="pair-name">${esc(t.pair)} · <small style="color:var(--muted)">${esc(t.mode)}</small></div>
                <div class="pair-rate">${esc(t.summary)}</div>
                <div class="pair-rate">${dateStr} · Gold: <strong style="color:var(--gold)">${fmtGold(t.goldSpent)}</strong> · Profit: <strong style="color:var(--green)">+${fmtProfitInDisplayUnit(t.expectedProfitDiv || 0)}</strong></div>
              </div>
              ${stBadge}
            </div>
            <div class="card-actions">
              ${
                t.status === "active"
                  ? `<button type="button" class="btn-primary btn-sm" data-trade-status="filled" data-tid="${esc(t.id)}">✓ Filled</button>
                     <button type="button" class="btn-secondary btn-sm" data-trade-status="cancelled" data-tid="${esc(t.id)}">✕ Cancelled</button>`
                  : ""
              }
              <button type="button" class="btn-danger btn-sm" data-trade-del="${esc(t.id)}">Delete</button>
            </div>
          </article>`;
      })
      .join("");

    listEl.querySelectorAll("[data-trade-status]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const tid = btn.getAttribute("data-tid");
        const st = btn.getAttribute("data-trade-status");
        const found = trades.find((x) => x.id === tid);
        if (found) {
          found.status = st;
          saveJson(STORAGE_TRADES, trades);
          renderTrades();
        }
      });
    });

    listEl.querySelectorAll("[data-trade-del]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const tid = btn.getAttribute("data-trade-del");
        trades = trades.filter((x) => x.id !== tid);
        saveJson(STORAGE_TRADES, trades);
        renderTrades();
      });
    });
  }

  // =========================================================================
  // NAVIGATION & SETTINGS
  // =========================================================================
  function switchTab(tabName) {
    document.querySelectorAll(".tab-panel").forEach((p) => {
      p.classList.toggle("active", p.id === `tab-${tabName}`);
    });
    document.querySelectorAll(".nav-btn").forEach((b) => {
      b.classList.toggle("active", b.getAttribute("data-tab") === tabName);
    });
    window.scrollTo({ top: 0, behavior: "instant" });
  }

  function openSettings() {
    document.getElementById("set-gold-budget").value = settings.goldBudget;
    document.getElementById("set-div-budget").value = settings.divBudget;
    document.getElementById("set-loop-floor").value = settings.minLoopProfitChaos;
    document.getElementById("set-display-unit").value = settings.displayUnit;
    document.getElementById("set-overnight-gold").checked = Boolean(settings.showOvernightGold);
    document.getElementById("settings-modal").classList.remove("hidden");
  }

  function closeSettings() {
    document.getElementById("settings-modal").classList.add("hidden");
  }

  function wireEvents() {
    document.querySelectorAll(".nav-btn").forEach((b) => {
      b.addEventListener("click", () => switchTab(b.getAttribute("data-tab")));
    });

    document.querySelectorAll(".mode-pill").forEach((b) => {
      b.addEventListener("click", () => {
        currentMode = b.getAttribute("data-mode");
        document.querySelectorAll(".mode-pill").forEach((x) => x.classList.toggle("active", x === b));
        renderOpportunities();
      });
    });

    document.getElementById("search-pair").addEventListener("input", renderOpportunities);
    document.getElementById("sort-select").addEventListener("change", renderOpportunities);
    document.getElementById("chk-fits-budget").addEventListener("change", (e) => {
      settings.fitsBudget = e.target.checked;
      saveJson(STORAGE_SETTINGS, settings);
      renderOpportunities();
    });
    document.getElementById("chk-trade-up-only").addEventListener("change", (e) => {
      settings.tradeUpOnly = e.target.checked;
      saveJson(STORAGE_SETTINGS, settings);
      renderOpportunities();
    });
    document.getElementById("chk-hide-thin").addEventListener("change", (e) => {
      settings.hideThin = e.target.checked;
      saveJson(STORAGE_SETTINGS, settings);
      renderOpportunities();
    });
    document.getElementById("chk-loop-floor").addEventListener("change", (e) => {
      settings.loopFloorOnly = e.target.checked;
      saveJson(STORAGE_SETTINGS, settings);
      renderOpportunities();
    });
    document.getElementById("chk-loop-sim").addEventListener("change", (e) => {
      settings.loopSimultaneous = e.target.checked;
      saveJson(STORAGE_SETTINGS, settings);
      renderOpportunities();
    });
    document.getElementById("chk-loop-queue").addEventListener("change", (e) => {
      settings.hideHeavyQueues = e.target.checked;
      saveJson(STORAGE_SETTINGS, settings);
      renderOpportunities();
    });

    document.getElementById("btn-refresh").addEventListener("click", () => loadMarketData(true));
    document.getElementById("btn-settings").addEventListener("click", openSettings);
    document.getElementById("btn-close-settings").addEventListener("click", closeSettings);
    document.getElementById("modal-backdrop").addEventListener("click", closeSettings);
    document.getElementById("btn-save-settings").addEventListener("click", () => {
      settings.goldBudget = Math.max(1000, parseInt(document.getElementById("set-gold-budget").value, 10) || 300000);
      settings.divBudget = Math.max(0.1, parseFloat(document.getElementById("set-div-budget").value) || 10);
      settings.minLoopProfitChaos = Math.max(0, parseFloat(document.getElementById("set-loop-floor").value) || 0);
      settings.displayUnit = document.getElementById("set-display-unit").value;
      settings.showOvernightGold = document.getElementById("set-overnight-gold").checked;
      saveJson(STORAGE_SETTINGS, settings);
      closeSettings();
      renderOpportunities();
      recalcLive();
      recalcOvernight();
      recalcLoop();
      renderTrades();
    });

    // Calculator mode & rate style toggles
    document.querySelectorAll("[data-calc-mode]").forEach((b) => {
      b.addEventListener("click", () => setCalcMode(b.getAttribute("data-calc-mode")));
    });
    document.querySelectorAll("[data-rate-style]").forEach((b) => {
      b.addEventListener("click", () => {
        settings.rateStyle = b.getAttribute("data-rate-style");
        saveJson(STORAGE_SETTINGS, settings);
        applyRateStyleUI();
      });
    });

    // 2-way calculator events
    document.getElementById("calc-base").addEventListener("change", () => syncCalculatorRef(true));
    document.getElementById("calc-quote").addEventListener("change", () => syncCalculatorRef(true));
    document.getElementById("btn-swap-pair").addEventListener("click", swapRoundTrip);

    ["calc-bid-q", "calc-bid-b", "calc-ask-q", "calc-ask-b"].forEach((id) => {
      document.getElementById(id).addEventListener("input", syncTwoWayRatioToDecimal);
    });
    ["calc-bid", "calc-ask"].forEach((id) => {
      document.getElementById(id).addEventListener("input", syncTwoWayDecimalToRatio);
    });
    ["calc-qty", "calc-fee-base", "calc-fee-quote"].forEach((id) => {
      document.getElementById(id).addEventListener("input", recalcLive);
    });
    wireOvernight();

    document.querySelectorAll("[data-qty]").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.getElementById("calc-qty").value = btn.getAttribute("data-qty");
        recalcLive();
      });
    });

    document.getElementById("btn-qty-budget").addEventListener("click", () => {
      const baseC = currenciesById.get(document.getElementById("calc-base").value);
      if (baseC && baseC.div_value > 0) {
        const maxQty = Math.max(1, Math.floor(settings.divBudget / baseC.div_value));
        document.getElementById("calc-qty").value = maxQty;
        recalcLive();
      }
    });

    document.getElementById("btn-save-fees").addEventListener("click", () => {
      const baseId = document.getElementById("calc-base").value;
      const quoteId = document.getElementById("calc-quote").value;
      const fb = parseInt(document.getElementById("calc-fee-base").value, 10);
      const fq = parseInt(document.getElementById("calc-fee-quote").value, 10);
      if (fb > 0) customFees[baseId] = fb;
      if (fq > 0) customFees[quoteId] = fq;
      saveJson(STORAGE_FEES, customFees);
      syncCalculatorRef(false);
      renderOvernightInputs();
      renderOpportunities();
      recalcLoop();
    });

    document.getElementById("btn-log-from-calc").addEventListener("click", logFromCalculator);

    // 3-Leg Loop calculator events
    document.querySelectorAll("[data-loop-exec]").forEach((b) => {
      b.addEventListener("click", () => setLoopExec(b.getAttribute("data-loop-exec")));
    });
    ["loop-c0", "loop-c1", "loop-c2"].forEach((id) => {
      document.getElementById(id).addEventListener("change", resetLoopFromRef);
    });
    ["loop-start-qty", "loop-mid-b", "loop-unwind-rate"].forEach((id) => {
      document.getElementById(id).addEventListener("input", recalcLoop);
    });
    document.getElementById("btn-loop-rotate").addEventListener("click", () => {
      clearMidLoopInputs();
      const [a, b, c] = getLoopCurrencyIds();
      document.getElementById("loop-c0").value = b;
      document.getElementById("loop-c1").value = c;
      document.getElementById("loop-c2").value = a;
      loopLegValues = [loopLegValues[1], loopLegValues[2], loopLegValues[0]];
      const cNew = currenciesById.get(b);
      if (cNew && cNew.div_value > 0) {
        document.getElementById("loop-start-qty").value = Math.max(1, Math.round(2.0 / cNew.div_value));
      }
      renderLoopLegInputs();
      recalcLoop();
    });
    document.getElementById("btn-loop-reverse").addEventListener("click", () => {
      const [a, b, c] = getLoopCurrencyIds();
      document.getElementById("loop-c0").value = a;
      document.getElementById("loop-c1").value = c;
      document.getElementById("loop-c2").value = b;
      resetLoopFromRef();
    });
    document.getElementById("btn-loop-fill-ref").addEventListener("click", resetLoopFromRef);
    document.getElementById("btn-log-from-loop").addEventListener("click", logFromLoopCalculator);

    // Export / Import trades
    document.getElementById("btn-export-trades").addEventListener("click", () => {
      const blob = new Blob([JSON.stringify(trades, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `poe2-arb-trades-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });

    document.getElementById("inp-import-trades").addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const parsed = JSON.parse(await file.text());
        const valid = sanitizeTrades(parsed);
        if (!Array.isArray(parsed) || (parsed.length > 0 && valid.length === 0)) {
          alert("Invalid trade backup JSON file.");
        } else {
          trades = valid;
          saveJson(STORAGE_TRADES, trades);
          renderTrades();
        }
      } catch {
        alert("Invalid trade backup JSON file.");
      }
      e.target.value = "";
    });
  }

  const otherVersion = document.getElementById("link-other-version");
  otherVersion.href = IS_TEST ? "../" : "test/";
  otherVersion.textContent = IS_TEST ? "Open live version →" : "Open test version →";

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }

  wireEvents();
  renderTrades();
  loadMarketData(false);
})();
