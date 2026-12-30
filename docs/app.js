(() => {
  "use strict";

  // The test version is served from <site>/test/. It shares the live site's origin, so it
  // needs its own storage keys, and it reads the live site's hourly market data.
  const IS_TEST = location.pathname.includes("/test/");
  const STORAGE_PREFIX = IS_TEST ? "poe2arb_test_" : "poe2arb_";

  // Self-heal before any DOM access if stale HTTP-cached HTML is ever paired with this newer app.js.
  if (
    !document.getElementById("search-combo") ||
    !document.getElementById("rt-buy-id") ||
    !document.getElementById("calc-picker-menu")
  ) {
    const reloadKey = `${STORAGE_PREFIX}html_sync_v18`;
    try {
      if (!sessionStorage.getItem(reloadKey)) {
        sessionStorage.setItem(reloadKey, "1");
        location.reload();
        return;
      }
    } catch {
      // ignore storage errors
    }
  }
  const DATA_URL = IS_TEST ? "../data/opportunities.json" : "./data/opportunities.json";
  const HISTORY_URL = IS_TEST ? "../data/history.json" : "./data/history.json";

  const BEST_URL = IS_TEST ? "../data/best.json" : "./data/best.json";
  const LEAGUE_URL = IS_TEST ? "../data/league/" : "./data/league/";

  const STORAGE_SETTINGS = `${STORAGE_PREFIX}settings_v1`;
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
    showCardGold: false, // the two gold blocks on Short-Term, Passive, and Overnight cards
  };

  let marketData = null;
  let marketLoading = false;
  let marketLoadSeq = 0;
  let activeMarketAbort = null;
  let currenciesById = new Map();
  let pairLookup = new Map();
  let bestStatus = "loading"; // loading | ready | error
  let currentMode = "best"; // best | short_term | passive | overnight | loops
  let calcMode = "roundtrip"; // roundtrip | overnight | loop
  let searchCurrencyId = null; // exact currency ID picked from Scout search suggestions
  let searchSuggestionIds = [];
  let searchActiveIdx = -1;
  let priceHistory = null; // 7 days of hourly prices, shared by all 3 calculators
  let historyStatus = "idle"; // idle | loading | ready | error
  let hubTrends = null; // 4h trend snapshot for header badges & ticker pills

  const HUB_IDS = {
    divine: "Metadata/Items/Currency/CurrencyModValues",
    chaos: "Metadata/Items/Currency/CurrencyRerollRare",
    exalted: "Metadata/Items/Currency/CurrencyAddModToRare",
  };
  const HUB_META = {
    divine: { name: "Divine Orb", short: "Div", icon: "icons/currencymodvalues.webp" },
    chaos: { name: "Chaos Orb", short: "Chaos", icon: "icons/currencyrerollrare.webp" },
    exalted: { name: "Exalted Orb", short: "Ex", icon: "icons/currencyaddmodtorare.webp" },
  };
  const PAIR_META = {
    div_chaos: { from: "divine", to: "chaos", decimals: 2, label: "Chaos per 1 Divine" },
    div_ex: { from: "divine", to: "exalted", decimals: 1, label: "Exalted per 1 Divine" },
    chaos_ex: { from: "chaos", to: "exalted", decimals: 2, label: "Exalted per 1 Chaos" },
  };
  const trendPopState = { anchorEl: null, key: null, pinned: false, hideTimer: null };

  // Single source of truth for the active currency pair across all 3 calculator modes:
  // buyId = "Buying" (left green box), sellId = "Selling" (right amber box).
  let activePair = { buyId: "", sellId: "" };

  // Round-Trip calculator: 2 chained trades (Buy low -> Sell back).
  let rt = { buyId: "", sellId: "", buyQty: 1, payQty: 20, recvQty: 22 };

  // Overnight calculator: 1 trade (Buying / Selling boxes like the game).
  // market = how many of the cheaper item you normally get for 1 of the pricier one.
  let ov = { buyId: "", sellId: "", buyQty: 1, sellQty: 1, market: 0, marketManual: false };
  // Prices are "how many you give (or get back) per 1 you buy". They stay exact while the amounts are
  // whole numbers: ov.price for the one order, rt.payPrice / rt.recvPrice for the two steps.
  // Locked: changing one amount moves the others along. Unlocked: changing an amount changes the price.
  let ratioLocked = true;
  let loopExec = "sequential"; // sequential | simultaneous

  // 3-Leg Loop calculator state: A -> B -> C -> A with 4 whole amounts [startA, buyB, buyC, endA].
  // Step 1 is Buying ids[1] / Selling ids[0].
  let loopState = {
    ids: ["", "", ""],
    q: [40, 6, 2, 42],
  };

  let settings = loadJson(STORAGE_SETTINGS, DEFAULT_SETTINGS);
  if (settings.showOvernightGold && !settings.showCardGold) {
    settings.showCardGold = true;
  }
  let customFees = loadJson(STORAGE_FEES, {});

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
    if (activeMarketAbort) activeMarketAbort.abort();
    const seq = ++marketLoadSeq;
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    activeMarketAbort = ctrl;
    marketLoading = true;

    const ageEl = document.getElementById("data-age");
    ageEl.textContent = "Loading…";
    let timer = null;
    try {
      const qs = forceBust ? `?t=${Date.now()}` : "";
      if (ctrl) timer = setTimeout(() => ctrl.abort(), 12000);
      const resp = await fetch(`${DATA_URL}${qs}`, ctrl ? { signal: ctrl.signal } : undefined);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      if (seq !== marketLoadSeq) return;
      marketData = data;

      currenciesById.clear();
      for (const c of marketData.currencies || []) {
        currenciesById.set(c.id, c);
      }
      if (searchCurrencyId && !currenciesById.has(searchCurrencyId)) {
        searchCurrencyId = null;
      }

      pairLookup.clear();
      for (const p of marketData.pair_matrix || []) {
        pairLookup.set(`${p.base_id}|${p.quote_id}`, p);
      }

      updateHeader();
      loadPriceHistory();
      loadBestTrades();
      populateCalculatorSelects();
      renderOpportunities();
      recalcRoundTrip();
      recalcOvernight();
      recalcLoop();
    } catch (err) {
      if (seq !== marketLoadSeq) return;
      const msg = err && err.name === "AbortError" ? "Request timed out — tap ↻ to retry" : err.message;
      ageEl.textContent = "Offline / Error";
      ageEl.classList.add("stale");
      document.getElementById("cards-list").innerHTML =
        `<div class="empty-state">Could not load market data (${esc(msg)}).<br/>You can still use the <strong>Calculator</strong> offline.</div>`;
    } finally {
      clearTimeout(timer);
      if (seq === marketLoadSeq) {
        marketLoading = false;
        activeMarketAbort = null;
      }
    }
  }

  /** The Best trades tab: orders replayed over the past week by scripts/best_trades.py. */
  async function loadBestTrades() {
    const data = marketData;
    bestStatus = "loading";
    try {
      const resp = await fetch(`${BEST_URL}?t=${data.updated_at || data.latest_hour_ts}`);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const best = await resp.json();
      if (data !== marketData) return;
      marketData.bestTrack = best.track_record;
      marketData.best = best.trades
        .filter((t) => currenciesById.has(t.base_id) && currenciesById.has(t.quote_id))
        .map((t) => ({
          mode: "best",
          base: currenciesById.get(t.base_id),
          quote: currenciesById.get(t.quote_id),
          buy_qty_base: t.qty,
          buy_qty_quote: t.pay,
          sell_qty_base: t.qty,
          sell_qty_quote: t.get_back,
          order_cost_div: t.cost_div,
          target_spread_pct: t.profit_pct,
          profit_div: t.profit_chaos / best.chaos_per_div,
          past: t.past_week,
          score: t.score,
          latest_vwap: t.price_now,
          trend_24h_pct: t.change_24h_pct ?? 0,
          hourly_vol_base: t.item_sold_per_hour,
          hourly_vol_quote: t.other_sold_per_hour,
          hourly_vol_div: t.div_per_hour,
          hours_active_24h: t.hours_active_24h,
          sparkline: t.prices_24h,
        }));
      bestStatus = "ready";
    } catch {
      if (data !== marketData) return;
      bestStatus = "error";
    }
    if (currentMode === "best") renderOpportunities();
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
    renderHubTrends();
  }

  function fmtSignedPct(pct) {
    if (pct == null || !Number.isFinite(pct)) return { text: "—", cls: "flat" };
    if (Math.abs(pct) < 0.05) return { text: "0.0%", cls: "flat" };
    const sign = pct > 0 ? "+" : "";
    const cls = pct >= 1.5 ? "up" : pct <= -1.5 ? "down" : "flat";
    return { text: `${sign}${pct.toFixed(1)}%`, cls };
  }

  function trendVerdict(trend) {
    if (!trend || trend.dir === "none") return { text: "No data", cls: "" };
    if (trend.dir === "flat") return { text: "– Steady", cls: "" };
    if (trend.dir === "up") return { text: trend.level === 2 ? "▲▲ Surging" : "▲ Up", cls: "up" };
    return { text: trend.level === 2 ? "▼▼ Dropping" : "▼ Down", cls: "down" };
  }

  function applyTrendArrows(el, trend) {
    if (!el) return;
    if (!trend || trend.dir === "none" || trend.dir === "flat") {
      el.textContent = "";
      el.className = "trend-arrows flat";
      return;
    }
    el.textContent = trend.arrows;
    el.className = `trend-arrows ${trend.dir}`;
  }

  function renderHubTrends() {
    hubTrends =
      priceHistory && typeof Poe2History !== "undefined" && Poe2History.computeHubTrends
        ? Poe2History.computeHubTrends(priceHistory, {
            divineId: HUB_IDS.divine,
            chaosId: HUB_IDS.chaos,
            exaltedId: HUB_IDS.exalted,
            windowHours: 4,
          })
        : null;

    const pillMap = [
      ["div_chaos", "tick-trend-c-div"],
      ["div_ex", "tick-trend-ex-div"],
      ["chaos_ex", "tick-trend-ex-c"],
    ];
    for (const [key, id] of pillMap) {
      const span = document.getElementById(id);
      const t = hubTrends?.pairs?.[key]?.trend || null;
      applyTrendArrows(span, t);
    }

    if (trendPopState.key && trendPopState.anchorEl) {
      renderTrendPopoverContent(trendPopState.key);
      positionTrendPopover();
    }
  }

  function buildTrendStatsHtml(pct1h, pct4h, pct24h) {
    const s1 = fmtSignedPct(pct1h);
    const s4 = fmtSignedPct(pct4h);
    const s24 = fmtSignedPct(pct24h);
    return `<div class="tp-stats">
      <div class="tp-stat"><span class="tp-stat-lbl">1h</span><span class="tp-stat-val ${s1.cls}">${s1.text}</span></div>
      <div class="tp-stat primary"><span class="tp-stat-lbl">4h</span><span class="tp-stat-val ${s4.cls}">${s4.text}</span></div>
      <div class="tp-stat"><span class="tp-stat-lbl">24h</span><span class="tp-stat-val ${s24.cls}">${s24.text}</span></div>
    </div>`;
  }

  function renderTrendPopoverContent(popKey) {
    const pop = document.getElementById("trend-popover");
    if (!pop) return;
    if (!hubTrends) {
      const msg = historyStatus === "error" ? "Hourly history unavailable offline." : "Loading 4h history…";
      pop.innerHTML = `<div class="tp-sub" style="margin:0">${msg}</div>`;
      return;
    }

    const [kind, subKey] = popKey.split(":");
    if (kind !== "pair") {
      closeTrendPopover();
      return;
    }
    const pm = PAIR_META[subKey];
    const data = hubTrends.pairs[subKey];
    if (!pm || !data) {
      closeTrendPopover();
      return;
    }
    const fromMeta = HUB_META[pm.from];
    const toMeta = HUB_META[pm.to];
    const v = trendVerdict(data.trend);
    const prevStr = data.prevMain != null ? fmtNum(data.prevMain, pm.decimals) : "—";
    const nowStr = data.latest != null ? fmtNum(data.latest, pm.decimals) : "—";
    const spark = data.spark24h?.length >= 2 ? renderSparkline(data.spark24h) : "";
    const cFrom = fmtSignedPct(hubTrends.currencies[pm.from]?.pctMain);
    const cTo = fmtSignedPct(hubTrends.currencies[pm.to]?.pctMain);

    pop.innerHTML = `
      <div class="tp-head">
        <span class="tp-title"><img src="${fromMeta.icon}" alt="" />1 ${esc(fromMeta.short)} → ${esc(toMeta.short)}<img src="${toMeta.icon}" alt="" /></span>
        <span class="tp-verdict ${v.cls}">${v.text}</span>
      </div>
      <div class="tp-rate-row">
        <span>4h ago: <strong>${prevStr}</strong> → Latest hr: <strong>${nowStr}</strong></span>
        ${spark}
      </div>
      ${buildTrendStatsHtml(data.pct1h, data.pctMain, data.pct24h)}
      <div class="tp-pairs">
        <span>4h market: ${esc(fromMeta.short)} <strong class="${cFrom.cls}">${cFrom.text}</strong></span>
        <span>${esc(toMeta.short)} <strong class="${cTo.cls}">${cTo.text}</strong></span>
      </div>
      <div class="tp-foot">4h arrows: ±1.5% = 1 · ±4.5% = 2 (pair rate)</div>
    `;
  }

  function positionTrendPopover() {
    const pop = document.getElementById("trend-popover");
    const anchor = trendPopState.anchorEl;
    if (!pop || !anchor || pop.classList.contains("hidden")) return;
    const rect = anchor.getBoundingClientRect();
    const popW = pop.offsetWidth || 296;
    const margin = 10;
    const left = Math.max(margin, Math.min(window.innerWidth - popW - margin, rect.left + rect.width / 2 - popW / 2));
    const top = Math.min(window.innerHeight - (pop.offsetHeight || 160) - margin, rect.bottom + 8);
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(Math.max(margin, top))}px`;
  }

  function openTrendPopover(anchorEl, popKey, pinned) {
    clearTimeout(trendPopState.hideTimer);
    if (trendPopState.anchorEl && trendPopState.anchorEl !== anchorEl) {
      trendPopState.anchorEl.classList.remove("pop-open");
      trendPopState.anchorEl.setAttribute("aria-expanded", "false");
    }
    trendPopState.anchorEl = anchorEl;
    trendPopState.key = popKey;
    trendPopState.pinned = pinned;
    anchorEl.classList.add("pop-open");
    anchorEl.setAttribute("aria-expanded", "true");
    renderTrendPopoverContent(popKey);
    const pop = document.getElementById("trend-popover");
    pop.classList.remove("hidden");
    positionTrendPopover();
  }

  function closeTrendPopover() {
    clearTimeout(trendPopState.hideTimer);
    if (trendPopState.anchorEl) {
      trendPopState.anchorEl.classList.remove("pop-open");
      trendPopState.anchorEl.setAttribute("aria-expanded", "false");
    }
    trendPopState.anchorEl = null;
    trendPopState.key = null;
    trendPopState.pinned = false;
    document.getElementById("trend-popover")?.classList.add("hidden");
  }

  function wireHubTrendPopovers() {
    const pop = document.getElementById("trend-popover");
    if (!pop) return;
    const scheduleClose = () => {
      clearTimeout(trendPopState.hideTimer);
      trendPopState.hideTimer = setTimeout(() => {
        if (!trendPopState.pinned) closeTrendPopover();
      }, 140);
    };

    document.querySelectorAll("[data-trend-pop]").forEach((btn) => {
      const popKey = btn.getAttribute("data-trend-pop");
      btn.addEventListener("pointerenter", (e) => {
        if (e.pointerType !== "mouse") return;
        clearTimeout(trendPopState.hideTimer);
        if (!trendPopState.pinned) openTrendPopover(btn, popKey, false);
      });
      btn.addEventListener("pointerleave", (e) => {
        if (e.pointerType !== "mouse") return;
        if (!trendPopState.pinned) scheduleClose();
      });
      btn.addEventListener("click", () => {
        if (trendPopState.anchorEl === btn && trendPopState.pinned) {
          closeTrendPopover();
        } else {
          openTrendPopover(btn, popKey, true);
        }
      });
    });

    pop.addEventListener("pointerenter", (e) => {
      if (e.pointerType === "mouse") clearTimeout(trendPopState.hideTimer);
    });
    pop.addEventListener("pointerleave", (e) => {
      if (e.pointerType === "mouse" && !trendPopState.pinned) scheduleClose();
    });
    document.addEventListener("pointerdown", (e) => {
      if (!trendPopState.anchorEl) return;
      if (pop.contains(e.target) || e.target.closest("[data-trend-pop]")) return;
      closeTrendPopover();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && trendPopState.anchorEl) {
        const anchor = trendPopState.anchorEl;
        closeTrendPopover();
        anchor.focus();
      }
    });
    window.addEventListener("resize", positionTrendPopover);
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

  function getBestExplainer() {
    const t = marketData?.bestTrack;
    const record =
      t && t.bought
        ? ` The top 5 of each of the past ${t.days} days: ${t.bought} of ${t.picks} were bought, average result <strong>${t.avg_return_div_pct > 0 ? "+" : ""}${t.avg_return_div_pct}%</strong> in Divines, ${t.lost_money_in_div} lost money.`
        : "";
    return `<strong>Best trades:</strong> every pair, tested by placing the same two orders again and again over the past week.${record}`;
  }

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
    if (item.mode === "passive" || item.mode === "best") {
      const buyGold = item.buy_qty_base * bFee.fee;
      const sellGold = item.sell_qty_quote * qFee.fee;
      const rtGold = buyGold + sellGold;
      const effGold = Math.round(rtGold / pLb);
      const chaosPer1kEff = effGold > 0 ? (item.profit_chaos / effGold) * 1000 : 0;
      return { bFee, qFee, verified, buyGold, sellGold, rtGold, effGold, chaosPer1kEff, sortGold: item.mode === "best" ? rtGold : effGold };
    }
    const buyGold = item.suggested_base_qty * bFee.fee;
    const sellGold = item.suggested_quote_qty * qFee.fee;
    const rtGold = buyGold + sellGold;
    const orderDiv = Math.max(item.order_cost_div || 1, 1e-6);
    const goldPerDiv = Math.round(rtGold / orderDiv);
    return { bFee, qFee, verified, buyGold, sellGold, rtGold, goldPerDiv, sortGold: goldPerDiv };
  }

  function getFilteredItems(ignoreSearch = false) {
    if (!marketData) return [];
    let list = [...(marketData[currentMode] || [])];
    const query = document.getElementById("search-pair").value.trim().toLowerCase();
    const sortBy = document.getElementById("sort-select").value;

    if (!ignoreSearch) {
      if (searchCurrencyId) {
        list = list.filter((x) => {
          if (x.mode === "loops") {
            return x.currencies.some((c) => c.id === searchCurrencyId);
          }
          return x.base.id === searchCurrencyId || x.quote.id === searchCurrencyId;
        });
      } else if (query) {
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

  function getModeCurrencyCounts() {
    const counts = new Map();
    for (const item of getFilteredItems(true)) {
      const seen = new Set();
      if (item.mode === "loops") {
        for (const c of item.currencies || []) seen.add(c.id);
      } else {
        if (item.base?.id) seen.add(item.base.id);
        if (item.quote?.id) seen.add(item.quote.id);
      }
      for (const cid of seen) counts.set(cid, (counts.get(cid) || 0) + 1);
    }
    return counts;
  }

  function rankCurrenciesByQuery(rawQuery, { counts = null, limit = 10 } = {}) {
    const all = marketData?.currencies || [];
    const q = rawQuery.trim().toLowerCase();
    if (!q) {
      if (!counts) return limit ? all.slice(0, limit) : [...all];
      const hubPriority = new Map([
        [HUB_IDS.divine, 0],
        [HUB_IDS.chaos, 1],
        [HUB_IDS.exalted, 2],
      ]);
      const sorted = [...all].sort((a, b) => {
        const ca = counts.get(a.id) || 0;
        const cb = counts.get(b.id) || 0;
        const ha = hubPriority.has(a.id) ? hubPriority.get(a.id) : 99;
        const hb = hubPriority.has(b.id) ? hubPriority.get(b.id) : 99;
        if ((ca > 0) !== (cb > 0)) return cb - ca;
        if (ha !== hb) return ha - hb;
        if (cb !== ca) return cb - ca;
        return a.name.localeCompare(b.name);
      });
      return limit ? sorted.slice(0, limit) : sorted;
    }

    const scored = [];
    for (const c of all) {
      const nameL = c.name.toLowerCase();
      const shortL = (c.short || "").toLowerCase();
      const words = nameL.split(/[\s'.,-]+/);
      let tier = 99;
      if (nameL === q || shortL === q) tier = 0;
      else if (nameL.startsWith(q) || shortL.startsWith(q)) tier = 1;
      else if (words.some((w) => w.startsWith(q))) tier = 2;
      else if (nameL.includes(q) || shortL.includes(q)) tier = 3;
      if (tier < 99) scored.push({ c, tier, count: counts ? counts.get(c.id) || 0 : 0 });
    }
    scored.sort((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier;
      if (counts && (a.count > 0) !== (b.count > 0)) return b.count - a.count;
      if (a.c.name.length !== b.c.name.length) return a.c.name.length - b.c.name.length;
      return a.c.name.localeCompare(b.c.name);
    });
    const list = scored.map((x) => x.c);
    return limit ? list.slice(0, limit) : list;
  }

  function rankSearchCurrencies(rawQuery, counts) {
    return rankCurrenciesByQuery(rawQuery, { counts, limit: rawQuery.trim() ? 10 : 8 });
  }

  function updateSearchClearUI() {
    const input = document.getElementById("search-pair");
    const combo = document.getElementById("search-combo");
    const iconEl = document.getElementById("search-picked-icon");
    const clearBtn = document.getElementById("btn-search-clear");
    if (!input || !combo || !iconEl || !clearBtn) return;
    const picked = searchCurrencyId ? currenciesById.get(searchCurrencyId) : null;

    combo.classList.toggle("is-picked", Boolean(picked));
    if (picked && picked.icon) {
      iconEl.src = picked.icon;
      iconEl.classList.remove("hidden");
    } else {
      iconEl.removeAttribute("src");
      iconEl.classList.add("hidden");
    }
    clearBtn.classList.toggle("hidden", !picked && !input.value.trim());
  }

  function closeSearchSuggestions() {
    const box = document.getElementById("search-suggestions");
    const input = document.getElementById("search-pair");
    if (!box || !input) return;
    box.classList.add("hidden");
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
    searchActiveIdx = -1;
  }

  function scrollOptionIntoView(container, el) {
    if (!container || !el) return;
    const top = el.offsetTop;
    const bottom = top + el.offsetHeight;
    if (top < container.scrollTop) container.scrollTop = top;
    else if (bottom > container.scrollTop + container.clientHeight) {
      container.scrollTop = bottom - container.clientHeight;
    }
  }

  function renderSearchSuggestions(open = true, overrideQuery = null) {
    const box = document.getElementById("search-suggestions");
    const input = document.getElementById("search-pair");
    if (!box || !input || !marketData) return;

    const raw = overrideQuery !== null ? overrideQuery : input.value;
    const counts = getModeCurrencyCounts();
    const matches = rankSearchCurrencies(raw, counts);
    searchSuggestionIds = matches.map((c) => c.id);
    if (searchActiveIdx >= matches.length) searchActiveIdx = matches.length - 1;

    if (!matches.length) {
      box.innerHTML = `<div class="search-opt-hint">No matching currency found.</div>`;
    } else {
      const hint = !raw.trim()
        ? `<div class="search-opt-hint">Pick an exact currency</div>`
        : "";
      const rows = matches
        .map((c, idx) => {
          const n = counts.get(c.id) || 0;
          const activeCls = idx === searchActiveIdx ? " active" : "";
          const emptyCls = n === 0 ? " is-empty" : "";
          const countCls = n > 0 ? " has-hits" : "";
          const iconHtml = c.icon ? `<img src="${esc(c.icon)}" alt="" />` : "";
          return `<button type="button" id="search-opt-${idx}" class="search-opt${activeCls}${emptyCls}" role="option" aria-selected="${idx === searchActiveIdx}" data-pick-cid="${esc(c.id)}">
            ${iconHtml}
            <span class="search-opt-name">${esc(c.name)}<span class="search-opt-short">${esc(c.short)}</span></span>
            <span class="search-opt-count${countCls}">${n}</span>
          </button>`;
        })
        .join("");
      box.innerHTML = hint + rows;
    }

    if (searchActiveIdx >= 0 && searchActiveIdx < matches.length) {
      input.setAttribute("aria-activedescendant", `search-opt-${searchActiveIdx}`);
      scrollOptionIntoView(box, box.querySelector(`#search-opt-${searchActiveIdx}`));
    } else {
      input.removeAttribute("aria-activedescendant");
    }

    if (open) {
      box.classList.remove("hidden");
      input.setAttribute("aria-expanded", "true");
    }
  }

  function pickSearchCurrency(cid, blurInput = false) {
    const c = currenciesById.get(cid);
    if (!c) return;
    const input = document.getElementById("search-pair");
    searchCurrencyId = c.id;
    input.value = c.name;
    updateSearchClearUI();
    closeSearchSuggestions();
    if (blurInput) input.blur();
    renderOpportunities();
  }

  function clearSearchFilter(focusInput = false) {
    const input = document.getElementById("search-pair");
    searchCurrencyId = null;
    input.value = "";
    updateSearchClearUI();
    closeSearchSuggestions();
    renderOpportunities();
    if (focusInput) input.focus();
  }

  function wireSearchAutocomplete() {
    const input = document.getElementById("search-pair");
    const box = document.getElementById("search-suggestions");
    const clearBtn = document.getElementById("btn-search-clear");
    const combo = document.getElementById("search-combo");
    if (!input || !box || !clearBtn || !combo) return;

    input.addEventListener("focus", () => {
      if (!marketData) return;
      if (searchCurrencyId) {
        input.select();
        renderSearchSuggestions(true, "");
      } else {
        renderSearchSuggestions(true);
      }
    });

    input.addEventListener("input", () => {
      if (searchCurrencyId) searchCurrencyId = null;
      searchActiveIdx = -1;
      box.classList.remove("hidden");
      input.setAttribute("aria-expanded", "true");
      renderOpportunities();
    });

    input.addEventListener("keydown", (e) => {
      const isOpen = !box.classList.contains("hidden");
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        if (!isOpen) {
          renderSearchSuggestions(true, searchCurrencyId ? "" : null);
        }
        if (searchSuggestionIds.length) {
          searchActiveIdx =
            e.key === "ArrowDown"
              ? (searchActiveIdx + 1) % searchSuggestionIds.length
              : searchActiveIdx <= 0
              ? searchSuggestionIds.length - 1
              : searchActiveIdx - 1;
          renderSearchSuggestions(true, searchCurrencyId ? "" : null);
        }
      } else if (e.key === "Enter") {
        if (isOpen && searchSuggestionIds.length) {
          e.preventDefault();
          const idx = searchActiveIdx >= 0 ? searchActiveIdx : 0;
          pickSearchCurrency(searchSuggestionIds[idx], true);
        }
      } else if (e.key === "Escape") {
        if (isOpen) {
          e.preventDefault();
          closeSearchSuggestions();
        } else if (searchCurrencyId || input.value) {
          e.preventDefault();
          clearSearchFilter(false);
        }
      }
    });

    let searchMenuTouch = false;
    box.addEventListener("pointerdown", () => {
      searchMenuTouch = true;
      setTimeout(() => { searchMenuTouch = false; }, 300);
    });

    combo.addEventListener("focusout", (e) => {
      if (e.relatedTarget) {
        if (!combo.contains(e.relatedTarget)) closeSearchSuggestions();
      } else {
        setTimeout(() => {
          if (!searchMenuTouch && !combo.contains(document.activeElement)) closeSearchSuggestions();
        }, 180);
      }
    });

    // Prevent mouse blur before click without interfering with touch scrolling
    box.addEventListener("mousedown", (e) => {
      if (e.target.closest("[data-pick-cid]")) e.preventDefault();
    });

    box.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-pick-cid]");
      if (!btn) return;
      pickSearchCurrency(btn.getAttribute("data-pick-cid"), true);
    });

    clearBtn.addEventListener("click", () => clearSearchFilter(false));

    document.addEventListener("pointerdown", (e) => {
      if (box.classList.contains("hidden")) return;
      if (combo.contains(e.target)) return;
      closeSearchSuggestions();
    });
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
      expEl.innerHTML = currentMode === "best" ? getBestExplainer() : EXPLAINERS[currentMode];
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
    updateSearchClearUI();
    const sugBox = document.getElementById("search-suggestions");
    if (sugBox && !sugBox.classList.contains("hidden")) renderSearchSuggestions(true);

    const listEl = document.getElementById("cards-list");
    const items = getFilteredItems();

    if (currentMode === "best" && bestStatus !== "ready") {
      listEl.innerHTML = `<div class="empty-state">${bestStatus === "loading" ? "Loading the best trades…" : "Couldn't load the best trades. Tap ↻ to try again."}</div>`;
      return;
    }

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
    listEl.querySelectorAll("[data-open-history]").forEach((btn) => {
      btn.addEventListener("click", () => openHistory(items[Number(btn.getAttribute("data-open-history"))]));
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
          <button type="button" class="btn-secondary" data-open-history="${idx}">History</button>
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
      const goldBlocks = settings.showCardGold
        ? `
            <div class="metric">
              <span class="metric-lbl">Buy Leg / Sell Leg Gold</span>
              <span class="metric-val gold">${fmtGold(gm.buyGold, bFee.verified)} / ${fmtGold(gm.sellGold, qFee.verified)}</span>
            </div>
            <div class="metric">
              <span class="metric-lbl">Round-Trip Gold / Div</span>
              <span class="metric-val gold">${fmtGold(gm.goldPerDiv, feesVerified)}</span>
            </div>`
        : "";
      return `
        <article class="card">
          ${headerHtml}
          <div class="metrics">
            <div class="metric">
              <span class="metric-lbl">Average Price Swing (4h)</span>
              <span class="metric-val pos">${fmtNum(item.typical_range_pct, 1)}%</span>
            </div>
            <div class="metric">
              <span class="metric-lbl">Bounce / Drift Ratio</span>
              <span class="metric-val">${fmtNum(item.bounce_ratio, 1)}× (drift ${fmtNum(item.typical_drift_pct, 1)}%)</span>
            </div>
            ${goldBlocks}
          </div>
          ${sparkHtml}
          <div class="card-actions">
            <button type="button" class="btn-primary" data-open-calc="${idx}">Check Live Spread →</button>
            <button type="button" class="btn-secondary" data-open-history="${idx}">History</button>
          </div>
        </article>`;
    }

    if (item.mode === "best") {
      const p = item.past;
      const pct = (x) => `${x > 0 ? "+" : ""}${fmtNum(x, 1)}%`;
      return `
        <article class="card">
          ${headerHtml}
          <div class="order-box">
            <div class="order-line">
              <span><strong>1. Buy:</strong> Want ${item.buy_qty_base} ${esc(item.base.short)} · Have ${item.buy_qty_quote} ${esc(item.quote.short)}</span>
              <span class="order-gold">${fmtGold(gm.buyGold, bFee.verified)}</span>
            </div>
            <div class="order-line">
              <span><strong>2. Sell:</strong> Want ${item.sell_qty_quote} ${esc(item.quote.short)} · Have ${item.sell_qty_base} ${esc(item.base.short)}</span>
              <span class="order-gold">${fmtGold(gm.sellGold, qFee.verified)}</span>
            </div>
          </div>
          <div class="metrics">
            <div class="metric metric-wide metric-row">
              <span class="metric-lbl">Profit if both fill</span>
              <span class="metric-val pos">+${fmtProfitInDisplayUnit(item.profit_div)} (${item.target_spread_pct}%)</span>
            </div>
            <div class="metric metric-wide">
              <span class="metric-lbl">Same orders over the past week</span>
              <div class="hit-head">
                <span class="metric-val">Bought ${p.times_bought} of ${p.times_tried} times</span>
                <span>average ${pct(p.avg_return_pct)} · worst ${pct(p.worst_return_pct)}</span>
              </div>
              <div class="hit-head"><span>Of those ${p.times_bought}: ${p.hit_target} hit the target, ${p.lost_money} lost money</span></div>
            </div>
          </div>
          ${sparkHtml}
          <div class="card-actions">
            <button type="button" class="btn-primary" data-open-calc="${idx}">Open in Calculator</button>
            <button type="button" class="btn-secondary" data-open-history="${idx}">History</button>
          </div>
        </article>`;
    }

    if (item.mode === "passive") {
      const goldBlocks = settings.showCardGold
        ? `
            <div class="metric">
              <span class="metric-lbl">Eff. Gold / Fill (incl. misses)</span>
              <span class="metric-val gold">${fmtGold(gm.effGold, feesVerified)}</span>
            </div>
            <div class="metric">
              <span class="metric-lbl">Chaos / 1k Eff. Gold</span>
              <span class="metric-val pos">${fmtNum(gm.chaosPer1kEff, 2)} c</span>
            </div>`
        : "";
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
            <div class="metric metric-wide metric-row">
              <span class="metric-lbl">Gross Profit per Flip</span>
              <span class="metric-val pos">+${fmtProfitInDisplayUnit(item.profit_div)} (${item.target_spread_pct}%)</span>
            </div>
            <div class="metric metric-wide">
              <span class="metric-lbl">Both Prices Hit (4h blocks)</span>
              ${renderHitStrip(item.hit_strip, item.recent_hit_pct, 4, marketData.latest_hour_ts, `${item.hits} / ${item.total_windows} blocks`)}
            </div>
            ${goldBlocks}
          </div>
          ${sparkHtml}
          <div class="card-actions">
            <button type="button" class="btn-primary" data-open-calc="${idx}">Open in Calculator</button>
            <button type="button" class="btn-secondary" data-open-history="${idx}">History</button>
          </div>
        </article>`;
    }

    // OVERNIGHT MODE
    const goldBlocks = settings.showCardGold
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
          <div class="metric metric-wide metric-row">
            <span class="metric-lbl">Upside If Filled</span>
            <span class="metric-val pos">+${fmtProfitInDisplayUnit(item.upside_div)}</span>
          </div>
          <div class="metric metric-wide">
            <span class="metric-lbl">Price Hits (8h blocks)</span>
            ${renderHitStrip(item.hit_strip, item.recent_hit_pct, 8, marketData.latest_hour_ts, `${item.hits} / ${item.total_windows} blocks`)}
          </div>
          ${goldBlocks}
        </div>
        ${sparkHtml}
        <div class="card-actions">
          <button type="button" class="btn-primary" data-open-calc="${idx}">Open in Calculator</button>
          <button type="button" class="btn-secondary" data-open-history="${idx}">History</button>
        </div>
      </article>`;
  }

  function renderBadges(item, feesVerified, gm) {
    const out = [];
    if (item.mode === "short_term") {
      const rCls = item.risk === "Low" ? "badge-green" : item.risk === "Med" ? "badge-amber" : "badge-red";
      out.push(`<span class="badge ${rCls}">${item.risk} Volatility</span>`);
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
  // TAB 2: UNIFIED CALCULATOR (Round-Trip, Overnight, 3-Leg Loop)
  // =========================================================================
  function pickThirdCurrency(excludeA, excludeB, preferred = "") {
    if (preferred && preferred !== excludeA && preferred !== excludeB && currenciesById.has(preferred)) {
      return preferred;
    }
    const hubOrder = [
      "Metadata/Items/Currency/CurrencyModValues",
      "Metadata/Items/Currency/CurrencyRerollRare",
      "Metadata/Items/Currency/CurrencyAddModToRare",
      "Metadata/Items/Currency/CurrencyRemoveMod",
      "Metadata/Items/Currency/CurrencyAddSkillGemSocket5",
    ];
    for (const h of hubOrder) {
      if (h !== excludeA && h !== excludeB && currenciesById.has(h)) return h;
    }
    for (const id of currenciesById.keys()) {
      if (id !== excludeA && id !== excludeB) return id;
    }
    return "";
  }

  function setActivePair(buyId, sellId) {
    if (!buyId || !sellId || buyId === sellId) return;
    activePair = { buyId, sellId };
  }

  function syncModeToActivePair(mode) {
    if (!activePair.buyId || !activePair.sellId) return;
    const { buyId, sellId } = activePair;

    if (mode === "roundtrip") {
      if (rt.buyId === buyId && rt.sellId === sellId) {
        renderRoundTripInputs();
      } else if (rt.buyId === sellId && rt.sellId === buyId) {
        swapRoundTrip(false);
      } else {
        rt.buyId = buyId;
        rt.sellId = sellId;
        suggestRoundTripAmounts();
        renderRoundTripInputs();
      }
      return;
    }

    if (mode === "overnight") {
      if (ov.buyId === buyId && ov.sellId === sellId) {
        renderOvernightInputs();
      } else if (ov.buyId === sellId && ov.sellId === buyId) {
        swapOvernight(false);
      } else {
        ov.buyId = buyId;
        ov.sellId = sellId;
        resetOvernightMarket();
        suggestOvernightAmounts(false);
        renderOvernightInputs();
      }
      return;
    }

    if (mode === "loop") {
      // Loop Step 1 is Buying = ids[1], Selling = ids[0]
      if (loopState.ids[1] === buyId && loopState.ids[0] === sellId) {
        renderLoopInputs();
      } else if (loopState.ids[1] === sellId && loopState.ids[0] === buyId) {
        swapLoopStep1(false);
      } else {
        const third = pickThirdCurrency(sellId, buyId, loopState.ids[2]);
        loopState.ids = [sellId, buyId, third];
        resetLoopFromRef();
      }
    }
  }

  const CALC_PICKER_IDS = ["rt-buy-id", "rt-sell-id", "ov-buy-id", "ov-sell-id", "loop-c0", "loop-c1", "loop-c2"];
  const calcPickers = new Map();
  const calcPickerState = { active: null, ids: [], activeIdx: -1, lastQuery: "" };

  function syncCalcPickerDisplay(selectId) {
    const p = calcPickers.get(selectId);
    if (!p) return;
    const c = currenciesById.get(p.sel.value);
    p.input.value = c ? c.name : "";
    if (c && c.icon) {
      p.iconEl.src = c.icon;
      p.iconEl.classList.remove("hidden");
      p.input.classList.remove("no-icon");
    } else {
      p.iconEl.removeAttribute("src");
      p.iconEl.classList.add("hidden");
      p.input.classList.add("no-icon");
    }
  }

  function setCalcSelectValue(selectId, cid) {
    const sel = document.getElementById(selectId);
    if (sel) sel.value = cid;
    syncCalcPickerDisplay(selectId);
  }

  function positionCalcPickerMenu() {
    const menu = document.getElementById("calc-picker-menu");
    const p = calcPickerState.active;
    if (!menu || !p || menu.classList.contains("hidden")) return;
    const rect = p.wrap.getBoundingClientRect();
    const vv = window.visualViewport;
    const vvTop = vv ? vv.offsetTop : 0;
    const vvLeft = vv ? vv.offsetLeft : 0;
    const vvW = vv ? vv.width : window.innerWidth;
    const vvH = vv ? vv.height : window.innerHeight;
    const vvBottom = vvTop + vvH;
    const vvRight = vvLeft + vvW;
    if (rect.bottom < vvTop || rect.top > vvBottom) {
      closeCalcPickerMenu(true);
      return;
    }
    const margin = 10;
    const spaceBelow = Math.max(0, vvBottom - rect.bottom - margin - 6);
    const spaceAbove = Math.max(0, rect.top - vvTop - margin - 6);
    const openBelow = spaceBelow >= 150 || spaceBelow >= spaceAbove;
    const maxH = Math.max(96, Math.min(260, Math.floor(openBelow ? spaceBelow : spaceAbove)));
    menu.style.maxHeight = `${maxH}px`;

    const popW = menu.offsetWidth || Math.min(296, vvW - margin * 2);
    const popH = Math.min(menu.scrollHeight || maxH, maxH);
    const left = Math.max(vvLeft + margin, Math.min(vvRight - popW - margin, rect.left));
    const top = openBelow
      ? rect.bottom + 6
      : Math.max(vvTop + margin, rect.top - popH - 6);
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
  }

  function closeCalcPickerMenu(revertInput = true) {
    const menu = document.getElementById("calc-picker-menu");
    const p = calcPickerState.active;
    if (p) {
      p.wrap.classList.remove("is-open");
      p.input.setAttribute("aria-expanded", "false");
      p.input.removeAttribute("aria-activedescendant");
      if (revertInput) syncCalcPickerDisplay(p.selectId);
    }
    calcPickerState.active = null;
    calcPickerState.ids = [];
    calcPickerState.activeIdx = -1;
    calcPickerState.lastQuery = "";
    menu?.classList.add("hidden");
  }

  function renderCalcPickerMenu(query) {
    const menu = document.getElementById("calc-picker-menu");
    const p = calcPickerState.active;
    if (!menu || !p || !marketData) return;

    calcPickerState.lastQuery = query;
    const matches = rankCurrenciesByQuery(query, { counts: null, limit: query.trim() ? 12 : 0 });
    calcPickerState.ids = matches.map((c) => c.id);
    if (calcPickerState.activeIdx >= matches.length) calcPickerState.activeIdx = matches.length - 1;

    const currentId = p.sel.value;
    if (!matches.length) {
      menu.innerHTML = `<div class="search-opt-hint">No matching currency found.</div>`;
    } else {
      const hint = !query.trim() ? `<div class="search-opt-hint">Type to filter or pick a currency</div>` : "";
      const rows = matches
        .map((c, idx) => {
          const activeCls = idx === calcPickerState.activeIdx ? " active" : "";
          const curCls = c.id === currentId ? " is-current" : "";
          const iconHtml = c.icon ? `<img src="${esc(c.icon)}" alt="" />` : "";
          const checkHtml = c.id === currentId ? `<span class="calc-picker-check">✓</span>` : "";
          return `<button type="button" id="calc-pick-opt-${idx}" class="search-opt${activeCls}${curCls}" role="option" aria-selected="${idx === calcPickerState.activeIdx}" data-calc-pick="${esc(c.id)}">
            ${iconHtml}
            <span class="search-opt-name">${esc(c.name)}<span class="search-opt-short">${esc(c.short)}</span></span>
            ${checkHtml}
          </button>`;
        })
        .join("");
      menu.innerHTML = hint + rows;
    }

    if (calcPickerState.activeIdx >= 0 && calcPickerState.activeIdx < matches.length) {
      p.input.setAttribute("aria-activedescendant", `calc-pick-opt-${calcPickerState.activeIdx}`);
      scrollOptionIntoView(menu, menu.querySelector(`#calc-pick-opt-${calcPickerState.activeIdx}`));
    } else {
      p.input.removeAttribute("aria-activedescendant");
    }

    menu.classList.remove("hidden");
    p.wrap.classList.add("is-open");
    p.input.setAttribute("aria-expanded", "true");
    positionCalcPickerMenu();
  }

  function openCalcPickerMenu(p, query) {
    if (calcPickerState.active && calcPickerState.active !== p) {
      closeCalcPickerMenu(true);
    }
    calcPickerState.active = p;
    calcPickerState.activeIdx = -1;
    renderCalcPickerMenu(query);
  }

  function selectCalcPickerCurrency(cid, blurInput = true) {
    const p = calcPickerState.active;
    if (!p || !currenciesById.has(cid)) return;
    const changed = p.sel.value !== cid;
    p.sel.value = cid;
    syncCalcPickerDisplay(p.selectId);
    closeCalcPickerMenu(false);
    if (blurInput) p.input.blur();
    if (changed) {
      p.sel.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }

  function wireCalcCurrencyPickers() {
    const menu = document.getElementById("calc-picker-menu");
    if (!menu) return;

    let menuPointerActive = false;
    menu.addEventListener("pointerdown", () => {
      menuPointerActive = true;
      setTimeout(() => { menuPointerActive = false; }, 300);
    });

    const reopenQueryFor = (p) => {
      const cur = currenciesById.get(p.sel.value);
      return cur && p.input.value === cur.name ? "" : p.input.value;
    };

    for (const selectId of CALC_PICKER_IDS) {
      const sel = document.getElementById(selectId);
      if (!sel || calcPickers.has(selectId)) continue;

      sel.classList.add("hidden");
      sel.tabIndex = -1;
      sel.setAttribute("aria-hidden", "true");

      const wrap = document.createElement("div");
      wrap.className = "curr-pick-wrap";

      const iconEl = document.createElement("img");
      iconEl.className = "curr-pick-icon hidden";
      iconEl.alt = "";

      const input = document.createElement("input");
      input.type = "search";
      input.id = `${selectId}-pick`;
      input.className = "curr-pick-input no-icon";
      input.autocomplete = "off";
      input.placeholder = "Search currency…";
      input.setAttribute("role", "combobox");
      input.setAttribute("aria-autocomplete", "list");
      input.setAttribute("aria-expanded", "false");
      input.setAttribute("aria-controls", "calc-picker-menu");

      const caret = document.createElement("span");
      caret.className = "curr-pick-caret";
      caret.setAttribute("aria-hidden", "true");
      caret.textContent = "▾";

      wrap.append(iconEl, input, caret);
      sel.insertAdjacentElement("afterend", wrap);

      const lbl = document.querySelector(`label[for="${selectId}"]`);
      if (lbl) lbl.setAttribute("for", input.id);

      const picker = { selectId, sel, wrap, iconEl, input };
      calcPickers.set(selectId, picker);

      input.addEventListener("focus", () => {
        if (!marketData) return;
        input.select();
        openCalcPickerMenu(picker, "");
      });

      input.addEventListener("click", () => {
        if (!marketData) return;
        if (calcPickerState.active !== picker || menu.classList.contains("hidden")) {
          openCalcPickerMenu(picker, reopenQueryFor(picker));
        }
      });

      input.addEventListener("input", () => {
        if (!marketData) return;
        iconEl.classList.add("hidden");
        input.classList.add("no-icon");
        if (calcPickerState.active !== picker) {
          openCalcPickerMenu(picker, input.value);
        } else {
          calcPickerState.activeIdx = -1;
          renderCalcPickerMenu(input.value);
        }
      });

      input.addEventListener("keydown", (e) => {
        const isOpen = calcPickerState.active === picker && !menu.classList.contains("hidden");
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          if (!isOpen) openCalcPickerMenu(picker, reopenQueryFor(picker));
          if (calcPickerState.ids.length) {
            calcPickerState.activeIdx =
              e.key === "ArrowDown"
                ? (calcPickerState.activeIdx + 1) % calcPickerState.ids.length
                : calcPickerState.activeIdx <= 0
                ? calcPickerState.ids.length - 1
                : calcPickerState.activeIdx - 1;
            renderCalcPickerMenu(calcPickerState.lastQuery);
          }
        } else if (e.key === "Enter") {
          if (isOpen) {
            e.preventDefault();
            if (calcPickerState.activeIdx >= 0 && calcPickerState.ids[calcPickerState.activeIdx]) {
              selectCalcPickerCurrency(calcPickerState.ids[calcPickerState.activeIdx], true);
            } else if (calcPickerState.lastQuery.trim() && calcPickerState.ids.length) {
              selectCalcPickerCurrency(calcPickerState.ids[0], true);
            } else {
              closeCalcPickerMenu(true);
              input.blur();
            }
          }
        } else if (e.key === "Escape") {
          if (isOpen) {
            e.preventDefault();
            closeCalcPickerMenu(true);
            input.blur();
          }
        }
      });

      wrap.addEventListener("focusout", (e) => {
        if (calcPickerState.active !== picker) return;
        if (e.relatedTarget) {
          if (!wrap.contains(e.relatedTarget) && !menu.contains(e.relatedTarget)) {
            closeCalcPickerMenu(true);
          }
        } else {
          setTimeout(() => {
            if (calcPickerState.active === picker && !menuPointerActive && document.activeElement !== input) {
              closeCalcPickerMenu(true);
            }
          }, 180);
        }
      });
    }

    // Prevent mouse blur before click without blocking touch scroll inside the menu
    menu.addEventListener("mousedown", (e) => {
      if (e.target.closest("[data-calc-pick]")) e.preventDefault();
    });

    menu.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-calc-pick]");
      if (!btn) return;
      menuPointerActive = false;
      selectCalcPickerCurrency(btn.getAttribute("data-calc-pick"), true);
    });

    document.addEventListener("pointerdown", (e) => {
      const p = calcPickerState.active;
      if (!p || menu.classList.contains("hidden")) return;
      if (menu.contains(e.target) || p.wrap.contains(e.target)) return;
      closeCalcPickerMenu(true);
    });

    window.addEventListener("resize", positionCalcPickerMenu);
    window.addEventListener("scroll", positionCalcPickerMenu, { passive: true });
    if (window.visualViewport) {
      window.visualViewport.addEventListener("resize", positionCalcPickerMenu);
      window.visualViewport.addEventListener("scroll", positionCalcPickerMenu);
    }
  }

  function populateCalculatorSelects() {
    if (!marketData) return;
    const optsName = marketData.currencies
      .map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`)
      .join("");

    CALC_PICKER_IDS.forEach((id) => {
      document.getElementById(id).innerHTML = optsName;
    });

    const allIds = (marketData.currencies || []).map((c) => c.id);
    const pick = (preferred, fallbackIdx) =>
      currenciesById.has(preferred) ? preferred : (allIds[fallbackIdx] || allIds[0] || "");

    if (!currenciesById.has(activePair.buyId) || !currenciesById.has(activePair.sellId) || activePair.buyId === activePair.sellId) {
      const defBuy = pick("Metadata/Items/Currency/CurrencyModValues", 0);
      const defSell = pick("Metadata/Items/Currency/CurrencyRerollRare", 1);
      activePair = { buyId: defBuy, sellId: defSell === defBuy ? (allIds.find((x) => x !== defBuy) || defBuy) : defSell };
    }

    // Initialize each mode cleanly on first load (or refresh 24h reference without wiping typed values)
    if (!currenciesById.has(rt.buyId) || !currenciesById.has(rt.sellId)) {
      rt.buyId = activePair.buyId;
      rt.sellId = activePair.sellId;
      suggestRoundTripAmounts();
    }
    if (!currenciesById.has(ov.buyId) || !currenciesById.has(ov.sellId)) {
      ov.buyId = activePair.buyId;
      ov.sellId = activePair.sellId;
      resetOvernightMarket();
      suggestOvernightAmounts(false);
    } else if (!ov.marketManual) {
      resetOvernightMarket();
    }
    if (loopState.ids.some((id) => !currenciesById.has(id)) || new Set(loopState.ids).size !== 3) {
      const third = pickThirdCurrency(activePair.sellId, activePair.buyId, "Metadata/Items/Currency/CurrencyAddSkillGemSocket5");
      loopState.ids = [activePair.sellId, activePair.buyId, third];
      resetLoopFromRef();
    } else {
      renderLoopInputs();
    }

    renderRoundTripInputs();
    renderOvernightInputs();
  }

  function openItemInCalculator(item) {
    switchTab("calculator");
    ratioLocked = true;
    renderRatioLocks();
    if (item.mode === "loops") {
      loopState.ids = item.currencies.map((c) => c.id);
      loopState.q = [
        item.start_qty,
        item.legs[0].want_qty,
        item.legs[1].want_qty,
        item.legs[2].want_qty,
      ];
      setActivePair(loopState.ids[1], loopState.ids[0]);
      clearMidLoopInputs();
      setLoopExec(settings.loopSimultaneous ? "simultaneous" : "sequential");
      setCalcMode("loop");
      renderLoopInputs();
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
      ov.card = { buyQty: ov.buyQty, sellQty: ov.sellQty };
      readOvernightPrice();
      setActivePair(buy.id, sell.id);
      resetOvernightMarket();
      setCalcMode("overnight");
      renderOvernightInputs();
      return;
    }

    // Best, Short-Term or Passive -> Round-Trip
    setActivePair(item.base.id, item.quote.id);
    if (item.mode === "passive" || item.mode === "best") {
      rt = {
        buyId: item.base.id,
        sellId: item.quote.id,
        buyQty: item.buy_qty_base,
        payQty: item.buy_qty_quote,
        recvQty: item.sell_qty_quote,
      };
    } else {
      const half = Math.max(0.015, (item.typical_range_pct || 0) / 200);
      rt = {
        buyId: item.base.id,
        sellId: item.quote.id,
        ...fitRoundTrip(item.base.id, item.latest_vwap, half, Math.floor(item.hourly_vol_base * 0.05)),
      };
    }
    readRoundTripPrices();
    setCalcMode("roundtrip");
    renderRoundTripInputs();
  }

  function setCalcMode(mode) {
    closeCalcPickerMenu(true);
    calcMode = mode;
    document.querySelectorAll("[data-calc-mode]").forEach((b) => {
      b.classList.toggle("active", b.getAttribute("data-calc-mode") === mode);
    });
    const isLoop = mode === "loop";
    const isOv = mode === "overnight";
    const isRt = mode === "roundtrip";
    document.getElementById("calc-roundtrip").classList.toggle("hidden", !isRt);
    document.getElementById("calc-overnight").classList.toggle("hidden", !isOv);
    document.getElementById("calc-loop").classList.toggle("hidden", !isLoop);

    loadPriceHistory();
    syncModeToActivePair(mode);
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
    renderHubTrends();
    recalcRoundTrip();
    recalcOvernight();
    recalcLoop();
  }

  function refreshAllFeeInputs() {
    renderRoundTripFeeInputs();
    renderOvernightFeeInputs();
    renderLoopFeeInputs();
  }

  // ---------- Ratio rows (Round-Trip and Overnight) ----------
  /**
   * How many of the other item go with `amount`, when 1 other item is worth `per` of this one.
   * If the other item is the big one, takes the most that fit, so you never need more than you typed.
   */
  function matchAmount(amount, per) {
    const n = per <= 1 ? Math.round(amount / per) : Math.floor((amount + 0.5 - 1e-6) / per + 1e-9);
    return Math.max(1, n);
  }

  /** Whole amount of the item given for `buyQty`, at `price` each. */
  function atPrice(buyQty, price) {
    return Math.max(1, Math.round(buyQty * price));
  }

  // [pricier, cheaper] of two items, so prices read "1 Divine = 20 Chaos".
  // Ties break deterministically by currency ID so swapping never flips which item is "pricier".
  function byValue(idA, idB) {
    const a = currenciesById.get(idA);
    const b = currenciesById.get(idB);
    const av = a?.div_value || 0;
    const bv = b?.div_value || 0;
    if (av !== bv) return av > bv ? [a, b] : [b, a];
    return (a?.id || "") <= (b?.id || "") ? [a, b] : [b, a];
  }

  /** Turns a price per 1 bought into "1 pricier = X cheaper", and back. */
  function flipPrice(price, buyId, otherId) {
    return byValue(buyId, otherId)[0]?.id === buyId ? price : 1 / price;
  }

  /** Fills one ratio row. The note appears when whole numbers can't hit the ratio or the typed amount. */
  function renderRatioRow(key, buyId, otherId, buyQty, otherQty, price) {
    const [pricier, cheaper] = byValue(buyId, otherId);
    if (!pricier || !cheaper) return;
    const input = document.getElementById(`${key}-ratio`);
    document.getElementById(`${key}-ratio-one`).textContent = pricier.short;
    document.getElementById(`${key}-ratio-unit`).textContent = cheaper.short;
    if (document.activeElement !== input) input.value = price > 0 ? fmtInputRate(flipPrice(price, buyId, otherId)) : "";

    const actual = otherQty / buyQty;
    const typed = document.activeElement?.dataset.amount === key ? parseFloat(document.activeElement.value) : NaN;
    const typedOff = typed >= 1 && typed !== buyQty && typed !== otherQty;
    const ratioOff = price > 0 && Math.abs(actual / price - 1) > 0.005;
    const note = document.getElementById(`${key}-ratio-note`);
    note.textContent =
      buyQty >= 1 && otherQty >= 1 && (typedOff || ratioOff)
        ? `Whole items only, so this uses ${fmtNum(otherQty, 0)} ${currenciesById.get(otherId).short} for ${fmtNum(buyQty, 0)} ${currenciesById.get(buyId).short}` +
          (ratioOff ? ` (1 ${pricier.short} = ${fmtNum(flipPrice(actual, buyId, otherId), 2)} ${cheaper.short}).` : ".")
        : "";
  }

  function renderRatioLocks() {
    document.querySelectorAll("[data-ratio-lock]").forEach((b) => {
      b.textContent = ratioLocked ? "🔒 Locked" : "🔓 Unlocked";
      b.setAttribute("aria-pressed", String(ratioLocked));
      b.classList.toggle("active", ratioLocked);
    });
  }

  function wireRatioLocks() {
    document.querySelectorAll("[data-ratio-lock]").forEach((b) => {
      b.addEventListener("click", () => {
        ratioLocked = !ratioLocked;
        renderRatioLocks();
      });
    });
    renderRatioLocks();
  }

  /** While typing, the field keeps what was typed; leaving it (or pressing Enter) shows the amount used. */
  function wireAmount(id, onInput, currentQty) {
    const el = document.getElementById(id);
    el.addEventListener("input", () => onInput(Math.floor(parseFloat(el.value) || 0)));
    const settle = () => {
      const q = currentQty();
      el.value = q >= 1 ? String(q) : "";
    };
    el.addEventListener("change", settle);
    el.addEventListener("blur", () => {
      settle();
      recalcRoundTrip();
      recalcOvernight();
    });
  }

  function setInputUnlessTyping(id, value) {
    const el = document.getElementById(id);
    if (document.activeElement !== el) el.value = value >= 1 ? value : "";
  }

  // ---------- Round-Trip calculator (2 chained Buying / Selling cards) ----------
  /**
   * Whole amounts for buying at `half` below `price` and selling back at `half` above it.
   * Starts at about 1 Div. Whole items can make a small order's profit look far too big (4 -> 5 Div is
   * +25%), so it grows the order, within the budget, until the spread is close to the one asked for.
   */
  function fitRoundTrip(buyId, price, half, maxQty = Infinity) {
    const div = currenciesById.get(buyId)?.div_value || 1;
    const first = Math.max(1, Math.round(1 / div));
    const last = Math.min(Math.max(first, Math.min(Math.floor(settings.divBudget / div), maxQty)), first + 5000);
    const wanted = (2 * half) / (1 - half);
    let best = null;
    for (let buyQty = first; buyQty <= last; buyQty++) {
      const payQty = Math.max(1, Math.floor(buyQty * price * (1 - half) + 1e-9));
      const recvQty = Math.max(payQty + 1, Math.ceil(buyQty * price * (1 + half) - 1e-9));
      const spread = recvQty / payQty - 1;
      if (!best || spread < best.spread - 1e-9) best = { buyQty, payQty, recvQty, spread };
      if (spread <= wanted * 1.5) break;
    }
    return { buyQty: best.buyQty, payQty: best.payQty, recvQty: best.recvQty, guess: true };
  }

  /** Takes the prices from the amounts. */
  function readRoundTripPrices() {
    if (rt.buyQty >= 1 && rt.payQty >= 1) rt.payPrice = rt.payQty / rt.buyQty;
    if (rt.buyQty >= 1 && rt.recvQty >= 1) rt.recvPrice = rt.recvQty / rt.buyQty;
  }

  /** Changes one amount ("buyQty", "payQty" or "recvQty") and moves the other two along at the same prices. */
  function resizeRoundTrip(field, amount) {
    if (!(amount >= 1) || !(rt.payPrice > 0) || !(rt.recvPrice > 0)) {
      rt[field] = amount;
      return;
    }
    if (field === "buyQty") {
      // Buying the cheap item: fit whole numbers of the pricier one you pay with.
      rt.buyQty = rt.payPrice < 1 ? Math.max(1, Math.round(matchAmount(amount, 1 / rt.payPrice) / rt.payPrice)) : amount;
    } else {
      rt.buyQty = matchAmount(amount, field === "payQty" ? rt.payPrice : rt.recvPrice);
    }
    rt.payQty = atPrice(rt.buyQty, rt.payPrice);
    rt.recvQty = atPrice(rt.buyQty, rt.recvPrice);
  }

  function suggestRoundTripAmounts() {
    const buyC = currenciesById.get(rt.buyId);
    const sellC = currenciesById.get(rt.sellId);
    if (!buyC || !sellC) return;
    const rate = getRefRate(rt.buyId, rt.sellId) || 1;
    Object.assign(rt, fitRoundTrip(rt.buyId, rate, 0.03));
    readRoundTripPrices();
  }

  function renderRoundTripFeeInputs() {
    const buyC = currenciesById.get(rt.buyId);
    const sellC = currenciesById.get(rt.sellId);
    if (!buyC || !sellC) return;
    const bf = getEffectiveFee(buyC.id);
    const sf = getEffectiveFee(sellC.id);
    document.getElementById("lbl-rt-fee-buy").textContent = `${buyC.short} Gold / unit`;
    document.getElementById("lbl-rt-fee-sell").textContent = `${sellC.short} Gold / unit`;
    document.getElementById("rt-fee-buy").value = bf.fee;
    document.getElementById("rt-fee-sell").value = sf.fee;
    document.getElementById("rt-fee-summary").textContent =
      `${buyC.short}: ${fmtGold(bf.fee, bf.verified)}, ${sellC.short}: ${fmtGold(sf.fee, sf.verified)}`;
  }

  function renderRoundTripInputs() {
    const buyC = currenciesById.get(rt.buyId);
    const sellC = currenciesById.get(rt.sellId);
    if (!buyC || !sellC) return;
    setCalcSelectValue("rt-buy-id", rt.buyId);
    setCalcSelectValue("rt-sell-id", rt.sellId);
    ["buy", "pay", "recv"].forEach((k) => {
      document.getElementById(`rt-${k}-qty`).value = rt[`${k}Qty`] >= 1 ? rt[`${k}Qty`] : "";
    });
    document.getElementById("rt-b2-name").textContent = sellC.name;
    document.getElementById("rt-s2-name").textContent = buyC.name;
    renderRoundTripFeeInputs();
    recalcRoundTrip();
  }

  let rtSwapSnap = null;

  function swapRoundTrip(updateShared = true) {
    const swapKey = () => [rt.buyId, rt.sellId, rt.buyQty, rt.payQty, rt.recvQty, rt.payPrice, rt.recvPrice].join("|");
    const keyNow = swapKey();
    if (rtSwapSnap && rtSwapSnap.afterKey === keyNow) {
      rt = { ...rtSwapSnap.before };
      rtSwapSnap = null;
    } else {
      const before = { ...rt };
      const oldBuy = rt.buyQty;
      const oldPay = rt.payQty;
      const oldRecv = rt.recvQty;
      [rt.buyId, rt.sellId] = [rt.sellId, rt.buyId];
      rt.buyQty = Math.max(1, oldPay || 1);
      rt.payQty = Math.max(1, oldBuy || 1);
      const spreadRatio = oldPay > 0 && oldRecv > 0 ? oldRecv / oldPay : 1.04;
      rt.recvQty = Math.max(1, Math.round(rt.payQty * spreadRatio));
      readRoundTripPrices();
      rtSwapSnap = { before, afterKey: swapKey() };
    }
    if (updateShared) setActivePair(rt.buyId, rt.sellId);
    renderRoundTripInputs();
  }

  function renderRoundTripProbBox(rtCheck, buyC, sellC) {
    if (!rtCheck) {
      const msg =
        historyStatus === "loading" || historyStatus === "idle"
          ? "Loading 7 days of price history…"
          : historyStatus === "error"
          ? "Couldn't load price history, so there's no fill estimate."
          : "Not enough 7-day price history for this pair.";
      return `<div class="hit-box"><div class="hit-note">${msg}</div></div>`;
    }
    const b = rtCheck.both;
    const bCls = probClass(b);
    let verdict;
    if (b.touched === 0) {
      verdict = "Both prices never lined up in the same 8h block this week. Spread may be too wide.";
    } else if (b.avgReached === 0) {
      verdict = "Only filled when spikes reached both sides; hourly averages never did. Expect patience.";
    } else if (b.avgPct < 25) {
      verdict = "Both sides reached average prices a few times this week. Realistic with passive waiting.";
    } else {
      verdict = "Both sides reached average prices regularly across 8-hour blocks this week.";
    }
    const countsStr =
      b.avgReached === b.touched
        ? `${b.avgReached} / ${b.total} blocks`
        : `${b.avgReached} avg · ${b.touched} spike / ${b.total} blocks`;
    const sampleNote = rtCheck.lowSample ? ` · Low sample (${b.total} blocks)` : "";
    return `
      <div class="hit-box">
        <div class="hit-row">
          <span>Both orders fill (8h block)</span>
          <strong class="${bCls}">${fmtProbRange(b)}</strong>
        </div>
        <div class="hit-note">${countsStr}${sampleNote} (8h blocks, 7 days)</div>
        ${renderHitStrip(b.strip, b.touchPct, 8, priceHistory.latest_hour_ts)}
        <div class="hit-note">Range runs from average prices to spikes. Recent blocks count more.</div>
        <div class="rt-prob-legs">
          <div class="loop-prob-leg">
            <span>Step 1 (Buy ${esc(buyC.short)})</span>
            <strong class="${probClass(rtCheck.buy)}">${fmtProbRange(rtCheck.buy)}</strong>
            <span>${rtCheck.buy.avgReached}/${rtCheck.buy.touched} of ${rtCheck.buy.total}</span>
          </div>
          <div class="loop-prob-leg">
            <span>Step 2 (Sell ${esc(buyC.short)})</span>
            <strong class="${probClass(rtCheck.sell)}">${fmtProbRange(rtCheck.sell)}</strong>
            <span>${rtCheck.sell.avgReached}/${rtCheck.sell.touched} of ${rtCheck.sell.total}</span>
          </div>
        </div>
        <div class="hit-verdict">${verdict}</div>
      </div>`;
  }

  function recalcRoundTrip() {
    if (calcMode !== "roundtrip" || !marketData) return;
    const resEl = document.getElementById("rt-results");
    const buyC = currenciesById.get(rt.buyId);
    const sellC = currenciesById.get(rt.sellId);
    document.getElementById("rt-s2-qty").textContent = rt.buyQty >= 1 ? fmtNum(rt.buyQty, 0) : "—";
    document.getElementById("rt-half").disabled = rt.buyQty < 2 || rt.payQty < 2 || rt.recvQty < 2;

    if (!buyC || !sellC || rt.buyId === rt.sellId) {
      resEl.innerHTML = `<div class="empty-state">Pick two different currencies.</div>`;
      return;
    }

    const effBuy = getEffectiveFee(buyC.id);
    const effSell = getEffectiveFee(sellC.id);
    const feeBuyInp = parseInt(document.getElementById("rt-fee-buy").value, 10);
    const feeSellInp = parseInt(document.getElementById("rt-fee-sell").value, 10);
    const feeBuy = Number.isFinite(feeBuyInp) && feeBuyInp >= 0 ? feeBuyInp : effBuy.fee;
    const feeSell = Number.isFinite(feeSellInp) && feeSellInp >= 0 ? feeSellInp : effSell.fee;
    const buyVer = feeBuy === effBuy.fee ? effBuy.verified : true;
    const sellVer = feeSell === effSell.fee ? effSell.verified : true;

    const gold1 = Math.max(0, rt.buyQty) * feeBuy;
    const gold2 = Math.max(0, rt.recvQty) * feeSell;
    const [pricier, cheaper] = byValue(rt.buyId, rt.sellId);
    const refRate = getRefRate(pricier.id, cheaper.id);

    const setMeta = (idx, gold, ver) => {
      const el = document.getElementById(`rt-meta-${idx}`);
      if (!el) return;
      el.textContent = [refRate ? `24h ≈ ${fmtNum(refRate, 2)}` : "", fmtGold(gold, ver)].filter(Boolean).join(" · ");
    };
    setMeta(0, gold1, buyVer);
    setMeta(1, gold2, sellVer);
    renderRatioRow("rt1", rt.buyId, rt.sellId, rt.buyQty, rt.payQty, rt.payPrice);
    renderRatioRow("rt2", rt.buyId, rt.sellId, rt.buyQty, rt.recvQty, rt.recvPrice);

    if (!(rt.buyQty >= 1 && rt.payQty >= 1 && rt.recvQty >= 1)) {
      [0, 1].forEach((i) => document.getElementById(`rt-prob-${i}`)?.classList.add("hidden"));
      resEl.innerHTML = `<div class="empty-state">Enter whole amounts for both steps.</div>`;
      return;
    }

    const rtCheck =
      priceHistory &&
      Poe2History.checkRoundTrip(priceHistory, {
        buyId: rt.buyId,
        sellId: rt.sellId,
        buyQty: rt.buyQty,
        payQty: rt.payQty,
        receiveQty: rt.recvQty,
      });

    [rtCheck?.buy, rtCheck?.sell].forEach((stat, i) => {
      const pill = document.getElementById(`rt-prob-${i}`);
      if (!pill) return;
      if (stat) {
        pill.textContent = fmtProbRange(stat);
        pill.className = `loop-prob-pill ${probClass(stat)}`;
      } else {
        pill.className = "loop-prob-pill hidden";
      }
    });

    const profitSellUnit = rt.recvQty - rt.payQty;
    const pct = (profitSellUnit / rt.payQty) * 100;
    const profitDiv = profitSellUnit * (sellC.div_value || 0);
    const chaosPerDiv = marketData.rates.chaos_per_div || 20;
    const profitChaos = profitDiv * chaosPerDiv;
    const goldTotal = gold1 + gold2;
    const chaosPer1k = goldTotal > 0 ? (profitChaos / goldTotal) * 1000 : 0;
    const good = profitSellUnit > 0;

    const warns = [];
    if (profitSellUnit <= 0) {
      warns.push(
        `<div class="warn-box">⚠ Buying back ${fmtNum(rt.recvQty, 0)} ${esc(sellC.short)} doesn't beat the ${fmtNum(rt.payQty, 0)} you spent. Step 2 needs at least <strong>${fmtNum(rt.payQty + 1, 0)} ${esc(sellC.short)}</strong> to profit.</div>`
      );
    }
    if (gold2 > gold1 * 5) {
      warns.push(
        `<div class="warn-box">⚠ Step 2 costs <strong>${fmtNum(gold2 / Math.max(gold1, 1), 0)}× more Gold</strong> than Step 1 (${fmtGold(gold2, sellVer)} vs ${fmtGold(gold1, buyVer)}).</div>`
      );
    }
    if (goldTotal > settings.goldBudget) {
      warns.push(
        `<div class="warn-box">⚠ Total Gold (${fmtGold(goldTotal, buyVer && sellVer)}) exceeds your ${fmtGold(settings.goldBudget)} budget.</div>`
      );
    }

    const profitSign = profitSellUnit > 0 ? "+" : profitSellUnit < 0 ? "-" : "";
    const pctSign = profitSellUnit > 0 ? "+" : "";
    const guessNote = rt.guess
      ? `<div class="hit-note rt-guess">These prices are a starting guess from hourly averages, in whole items. Type the game's current prices into the two ratio boxes before you trust the profit.</div>`
      : "";
    resEl.innerHTML = `
      ${guessNote}
      <div class="metrics">
        <div class="metric">
          <span class="metric-lbl">Profit (${fmtNum(rt.payQty, 0)} → ${fmtNum(rt.recvQty, 0)} ${esc(sellC.short)})</span>
          <span class="metric-val ${good ? "pos" : "warn"}">${profitSign}${fmtProfitInDisplayUnit(Math.abs(profitDiv))} (${pctSign}${fmtNum(pct, 1)}%)</span>
        </div>
        <div class="metric">
          <span class="metric-lbl">Gold (2 orders)</span>
          <span class="metric-val gold">${fmtGold(goldTotal, buyVer && sellVer)} (${fmtNum(chaosPer1k, 2)}c/1k)</span>
        </div>
      </div>
      ${renderRoundTripProbBox(rtCheck, buyC, sellC)}
      ${warns.join("")}`;
  }

  function wireRoundTrip() {
    const $ = (id) => document.getElementById(id);
    const changePair = (side, id) => {
      const other = side === "buyId" ? "sellId" : "buyId";
      if (id === rt[other]) return swapRoundTrip(true);
      rt[side] = id;
      setActivePair(rt.buyId, rt.sellId);
      suggestRoundTripAmounts();
      renderRoundTripInputs();
    };
    $("rt-buy-id").addEventListener("change", (e) => changePair("buyId", e.target.value));
    $("rt-sell-id").addEventListener("change", (e) => changePair("sellId", e.target.value));
    $("rt-swap").addEventListener("click", () => swapRoundTrip(true));

    for (const k of ["buy", "pay", "recv"]) {
      const field = `${k}Qty`;
      wireAmount(
        `rt-${k}-qty`,
        (amount) => {
          if (!ratioLocked) rt.guess = false;
          if (ratioLocked) {
            resizeRoundTrip(field, amount);
          } else {
            rt[field] = amount;
            readRoundTripPrices();
          }
          ["buy", "pay", "recv"].forEach((o) => setInputUnlessTyping(`rt-${o}-qty`, rt[`${o}Qty`]));
          recalcRoundTrip();
        },
        () => rt[field]
      );
    }

    const wireRatio = (key, priceField, qtyField) => {
      $(`${key}-ratio`).addEventListener("input", (e) => {
        const v = parseFloat(e.target.value);
        if (!(v > 0)) return;
        rt[priceField] = flipPrice(v, rt.buyId, rt.sellId);
        rt.guess = false;
        if (priceField === "payPrice" && rt.payPrice < 1 && rt.payQty >= 1) {
          // Buying the cheap item: keep what you pay and change how many you get for it.
          rt.buyQty = Math.max(1, Math.round(rt.payQty / rt.payPrice));
          rt.recvQty = atPrice(rt.buyQty, rt.recvPrice);
        } else {
          rt[qtyField] = atPrice(Math.max(1, rt.buyQty), rt[priceField]);
        }
        ["buy", "pay", "recv"].forEach((o) => setInputUnlessTyping(`rt-${o}-qty`, rt[`${o}Qty`]));
        recalcRoundTrip();
      });
      $(`${key}-ratio`).addEventListener("blur", recalcRoundTrip);
    };
    wireRatio("rt1", "payPrice", "payQty");
    wireRatio("rt2", "recvPrice", "recvQty");

    const scaleRt = (factor) => {
      resizeRoundTrip("buyQty", Math.max(1, Math.round((rt.buyQty || 1) * factor)));
      renderRoundTripInputs();
    };
    $("rt-half").addEventListener("click", () => scaleRt(0.5));
    $("rt-double").addEventListener("click", () => scaleRt(2));
    $("rt-max").addEventListener("click", () => {
      const buyC = currenciesById.get(rt.buyId);
      if (buyC && buyC.div_value > 0 && rt.buyQty >= 1) {
        const targetBuy = Math.max(1, Math.floor(settings.divBudget / buyC.div_value));
        scaleRt(targetBuy / rt.buyQty);
      }
    });
    $("rt-reset").addEventListener("click", () => {
      suggestRoundTripAmounts();
      renderRoundTripInputs();
    });

    ["rt-fee-buy", "rt-fee-sell"].forEach((id) => $(id).addEventListener("input", recalcRoundTrip));
    $("btn-save-rt-fees").addEventListener("click", () => {
      const fb = parseInt($("rt-fee-buy").value, 10);
      const fs = parseInt($("rt-fee-sell").value, 10);
      if (rt.buyId && fb > 0) customFees[rt.buyId] = fb;
      if (rt.sellId && fs > 0) customFees[rt.sellId] = fs;
      saveJson(STORAGE_FEES, customFees);
      refreshAllFeeInputs();
      renderOpportunities();
      recalcRoundTrip();
      recalcOvernight();
      recalcLoop();
    });
  }

  // ---------- Overnight calculator ----------
  const ovByValue = () => byValue(ov.buyId, ov.sellId);

  /** Takes the price from the amounts. */
  function readOvernightPrice() {
    if (ov.buyQty >= 1 && ov.sellQty >= 1) ov.price = ov.sellQty / ov.buyQty;
  }

  /** Changes one amount ("buyQty" or "sellQty") and moves the other along at the same price. */
  function resizeOvernight(field, amount) {
    if (!(amount >= 1) || !(ov.price > 0)) {
      ov[field] = amount;
      return;
    }
    if (field === "sellQty") {
      ov.buyQty = matchAmount(amount, ov.price);
      ov.sellQty = atPrice(ov.buyQty, ov.price);
    } else {
      ov.sellQty = matchAmount(amount, 1 / ov.price);
      ov.buyQty = Math.max(1, Math.round(ov.sellQty / ov.price));
    }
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
    ov.card = null;
    readOvernightPrice();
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
    readOvernightPrice();
  }

  function renderOvernightFeeInputs() {
    const buy = currenciesById.get(ov.buyId);
    if (!buy) return;
    const bf = getEffectiveFee(buy.id);
    document.getElementById("lbl-ov-fee-buy").textContent = `${buy.short} Gold / unit`;
    document.getElementById("ov-fee-buy").value = bf.fee;
    document.getElementById("ov-fee-summary").textContent = `${buy.short}: ${fmtGold(bf.fee, bf.verified)}`;
  }

  function renderOvernightInputs() {
    const [pricier, cheaper] = ovByValue();
    setCalcSelectValue("ov-buy-id", ov.buyId);
    setCalcSelectValue("ov-sell-id", ov.sellId);
    document.getElementById("ov-buy-qty").value = ov.buyQty || "";
    document.getElementById("ov-sell-qty").value = ov.sellQty || "";
    document.getElementById("ov-market").value = ov.marketManual ? ov.market : fmtInputRate(ov.market);
    document.getElementById("ov-market-one").textContent = pricier ? pricier.short : "—";
    document.getElementById("ov-market-unit").textContent = cheaper ? cheaper.short : "—";
    renderOvernightFeeInputs();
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
    // Same price as the Scout card, just a different size: judge the price from the card's own amounts,
    // so its rounding doesn't change the odds.
    const samePrice = ov.card && Math.abs(ov.sellQty / ov.buyQty / (ov.card.sellQty / ov.card.buyQty) - 1) < 1e-9;
    const priced = samePrice ? ov.card : ov;
    const check =
      priceHistory &&
      Poe2History.checkOrder(priceHistory, {
        baseId: baseC.id,
        quoteId: quoteC.id,
        baseQty: buyingPricier ? priced.buyQty : priced.sellQty,
        quoteQty: buyingPricier ? priced.sellQty : priced.buyQty,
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

  /**
   * One square per block, oldest on the left. Green: the hourly average got there.
   * Orange: only a spike did. The note says when old hits are carrying the count.
   */
  /**
   * Timeline of blocks, oldest to newest, with a line at every local midnight.
   * strip: 2 = hourly average got there, 1 = only a spike, 0 = no, - = no trades.
   */
  function renderHitStrip(strip, recentPct, blockHours, latestTs, countText = "Past week") {
    if (!strip) return "";
    const cells = [...strip].map((v) => `<i class="hs-${v === "-" ? "none" : v}"></i>`).join("");
    const known = [...strip].filter((v) => v !== "-");
    const plainPct = (known.filter((v) => v !== "0").length / known.length) * 100;
    const diff = recentPct - plainPct;
    const note = diff <= -12 ? " · fading" : diff >= 12 ? " · picking up" : "";
    const cls = diff <= -12 ? "down" : diff >= 12 ? "up" : "";
    return `
      <div class="hit-head"><span class="metric-val">${countText}</span><span class="${cls}">${Math.round(recentPct)}% lately${note}</span></div>
      <div class="hit-timeline">
        <div class="hit-strip" role="img" aria-label="Hits per block, oldest to newest: ${Math.round(recentPct)}% when recent blocks count more${note}">${cells}</div>
        ${renderDayMarkers(strip.length * blockHours * 3600, (latestTs + 3600) * 1000)}
      </div>`;
  }

  /** Weekday names under the timeline, each starting at that day's local midnight. */
  function renderDayMarkers(spanSec, endMs) {
    if (!Number.isFinite(endMs)) return "";
    const startMs = endMs - spanSec * 1000;
    const pct = (ms) => ((ms - startMs) / (endMs - startMs)) * 100;
    const day = new Date(startMs);
    day.setHours(0, 0, 0, 0);
    let html = "";
    while (day.getTime() < endMs) {
      const from = Math.max(startMs, day.getTime());
      const isMidnight = day.getTime() > startMs;
      const name = day.toLocaleDateString("en-GB", { weekday: "short" });
      day.setDate(day.getDate() + 1);
      const to = Math.min(endMs, day.getTime());
      const label = to - from >= 10 * 3600 * 1000 ? name : ""; // too narrow for a name otherwise
      html += `<span class="hit-day${isMidnight ? " tick" : ""}" style="left:${pct(from).toFixed(2)}%;width:${(pct(to) - pct(from)).toFixed(2)}%">${label}</span>`;
    }
    return `<div class="hit-days" aria-hidden="true">${html}</div>`;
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

    const { touched, avgReached, total, dev, avgPct, touchPct, strip } = check;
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
    } else if (avgPct < 25) {
      cls = "warn";
      verdict = "The hourly average only got this good now and then. Possible, but don't count on it.";
    } else {
      cls = "pos";
      verdict = "The hourly average has been getting this good regularly. A realistic target.";
    }
    return `
      <div class="hit-box">
        <div class="hit-row"><span>A trade reached your price</span><strong class="${cls}">${touched} / ${total}</strong></div>
        <div class="hit-row"><span>Hourly average reached it</span><strong class="${cls}">${avgReached} / ${total}</strong></div>
        ${renderHitStrip(strip, touchPct, 8, priceHistory.latest_hour_ts)}
        <div class="hit-verdict">${verdict}</div>
        <div class="hit-note">One square per 8 hours. Green: the average got there. Orange: only a spike did. Recent blocks count more.</div>
      </div>`;
  }

  function recalcOvernight() {
    if (calcMode !== "overnight" || !marketData) return;
    document.getElementById("ov-market-reset").classList.toggle("hidden", !ov.marketManual);
    document.getElementById("ov-market-note").textContent = ov.marketManual
      ? "Your own number."
      : "The 24h price. Type the game's Market Ratio here for a more exact profit.";
    const resEl = document.getElementById("ov-results");
    document.getElementById("ov-half").disabled = ov.buyQty < 2 || ov.sellQty < 2;
    renderRatioRow("ov", ov.buyId, ov.sellId, ov.buyQty, ov.sellQty, ov.price);
    const st = computeOvernight();
    if (!st) {
      resEl.innerHTML = `<div class="empty-state">Enter whole amounts for both items, and a normal price.</div>`;
      return;
    }
    const { buy, sell, normal, gain, gainPct, gainDiv, gold, goldVerified, check } = st;
    const good = gain > 0;
    const gainSign = gain > 0 ? "+" : gain < 0 ? "-" : "";
    const pctSign = gain > 0 ? "+" : "";
    const worse = !good
      ? `<div class="warn-box">⚠ That's worse than the normal price: ${fmtNum(ov.sellQty, 0)} ${esc(sell.short)} should get you about ${fmtNum(normal, 2)} ${esc(buy.short)}. Check that both amounts are right.</div>`
      : "";
    resEl.innerHTML = `
      <div class="metrics">
        <div class="metric">
          <span class="metric-lbl">Profit (if it fills)</span>
          <span class="metric-val ${good ? "pos" : "warn"}">${gainSign}${fmtProfitInDisplayUnit(Math.abs(gainDiv))} (${pctSign}${fmtNum(gainPct, 1)}%)</span>
        </div>
        <div class="metric">
          <span class="metric-lbl">Gold (1 order)</span>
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
      if (id === ov[other]) return swapOvernight(true);
      ov[side] = id;
      setActivePair(ov.buyId, ov.sellId);
      resetOvernightMarket();
      suggestOvernightAmounts(side === "buyId");
      renderOvernightInputs();
    };
    $("ov-buy-id").addEventListener("change", (e) => changePair("buyId", e.target.value));
    $("ov-sell-id").addEventListener("change", (e) => changePair("sellId", e.target.value));
    $("ov-swap").addEventListener("click", () => swapOvernight(true));
    for (const k of ["buy", "sell"]) {
      const field = `${k}Qty`;
      wireAmount(
        `ov-${k}-qty`,
        (amount) => {
          if (ratioLocked) {
            resizeOvernight(field, amount);
          } else {
            ov[field] = amount;
            readOvernightPrice();
          }
          ["buy", "sell"].forEach((o) => setInputUnlessTyping(`ov-${o}-qty`, ov[`${o}Qty`]));
          recalcOvernight();
        },
        () => ov[field]
      );
    }
    $("ov-ratio").addEventListener("input", (e) => {
      const v = parseFloat(e.target.value);
      if (!(v > 0)) return;
      // Keep the amount of the pricier item and change how many of the cheaper one it's traded for.
      ov.price = flipPrice(v, ov.buyId, ov.sellId);
      if (ovByValue()[0].id === ov.buyId) ov.sellQty = atPrice(Math.max(1, ov.buyQty), ov.price);
      else ov.buyQty = Math.max(1, Math.round(Math.max(1, ov.sellQty) / ov.price));
      ["buy", "sell"].forEach((o) => setInputUnlessTyping(`ov-${o}-qty`, ov[`${o}Qty`]));
      recalcOvernight();
    });
    $("ov-ratio").addEventListener("blur", recalcOvernight);
    // Scale the pricier item: it has the fewest whole numbers to choose from.
    const scaleOv = (factor) => {
      const field = ovByValue()[0].id === ov.buyId ? "buyQty" : "sellQty";
      resizeOvernight(field, Math.max(1, Math.floor((ov[field] || 1) * factor)));
      renderOvernightInputs();
    };
    $("ov-half").addEventListener("click", () => scaleOv(0.5));
    $("ov-double").addEventListener("click", () => scaleOv(2));
    $("ov-reset-all").addEventListener("click", () => {
      resetOvernightMarket();
      suggestOvernightAmounts(false);
      renderOvernightInputs();
    });
    $("ov-fee-buy").addEventListener("input", recalcOvernight);
    $("btn-save-ov-fee").addEventListener("click", () => {
      const fb = parseInt($("ov-fee-buy").value, 10);
      if (ov.buyId && fb > 0) {
        customFees[ov.buyId] = fb;
        saveJson(STORAGE_FEES, customFees);
        refreshAllFeeInputs();
        renderOpportunities();
        recalcRoundTrip();
        recalcOvernight();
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
  }

  // Only trades places: swapping twice always gives back exactly what you had.
  function swapOvernight(updateShared = true) {
    [ov.buyId, ov.sellId] = [ov.sellId, ov.buyId];
    [ov.buyQty, ov.sellQty] = [ov.sellQty, ov.buyQty];
    ov.price = 1 / ov.price;
    if (ov.card) ov.card = { buyQty: ov.card.sellQty, sellQty: ov.card.buyQty };
    if (updateShared) setActivePair(ov.buyId, ov.sellId);
    renderOvernightInputs();
  }

  // =========================================================================
  // 3-LEG LIVE LOOP CALCULATOR (chained Buying / Selling cards matching Ange)
  // =========================================================================
  function setLoopExec(mode) {
    loopExec = mode;
    document.querySelectorAll("[data-loop-exec]").forEach((b) => {
      b.classList.toggle("active", b.getAttribute("data-loop-exec") === mode);
    });
    document.getElementById("wrap-mid-loop").classList.toggle("hidden", mode !== "sequential");
    document.getElementById("loop-mid-result").classList.toggle("hidden", mode !== "sequential");
    recalcLoop();
  }

  function clearMidLoopInputs() {
    document.getElementById("loop-mid-b").value = "";
    document.getElementById("loop-unwind-rate").value = "";
  }

  function resetLoopFromRef() {
    clearMidLoopInputs();
    const cs = loopState.ids.map((id) => currenciesById.get(id));
    if (cs.some((c) => !c)) return;

    const startValDiv = cs[0].div_value || 0.05;
    const q0 = Math.max(1, Math.round(2.0 / startValDiv));
    const r0 = getRefRate(cs[0].id, cs[1].id) || 1;
    const q1 = Math.max(1, Math.round(q0 * r0));
    const r1 = getRefRate(cs[1].id, cs[2].id) || 1;
    const q2 = Math.max(1, Math.round(q1 * r1));
    const r2 = getRefRate(cs[2].id, cs[0].id) || 1;
    const q3 = Math.max(1, Math.round(q2 * r2));

    loopState.q = [q0, q1, q2, q3];
    renderLoopInputs();
  }

  function renderLoopFeeInputs() {
    const cs = loopState.ids.map((id) => currenciesById.get(id));
    if (cs.some((c) => !c)) return;
    const parts = cs.map((c, i) => {
      const f = getEffectiveFee(c.id);
      document.getElementById(`lbl-loop-fee-${i}`).textContent = `${c.short} Gold`;
      document.getElementById(`loop-fee-${i}`).value = f.fee;
      return `${c.short}: ${fmtGold(f.fee, f.verified)}`;
    });
    document.getElementById("loop-fee-summary").textContent = parts.join(", ");
  }

  function renderLoopInputs() {
    const cs = loopState.ids.map((id) => currenciesById.get(id));
    if (cs.some((c) => !c)) return;
    const [c0, c1, c2] = cs;

    setCalcSelectValue("loop-c0", c0.id);
    setCalcSelectValue("loop-c1", c1.id);
    setCalcSelectValue("loop-c2", c2.id);
    for (let i = 0; i < 4; i++) {
      document.getElementById(`loop-q${i}`).value = loopState.q[i] >= 1 ? loopState.q[i] : "";
    }
    document.getElementById("loop-s1-name").textContent = c1.name;
    document.getElementById("loop-s2-name").textContent = c2.name;
    document.getElementById("loop-b3-name").textContent = c0.name;
    document.getElementById("lbl-mid-b").textContent = c1.short;
    document.getElementById("lbl-mid-b2").textContent = c1.short;
    document.getElementById("lbl-mid-a").textContent = c0.short;
    renderLoopFeeInputs();
    recalcLoop();
  }

  let loopSwapSnap = null;

  function swapLoopStep1(updateShared = true) {
    clearMidLoopInputs();
    const keyNow = `${loopState.ids.join("|")}:${loopState.q.join(",")}`;
    if (loopSwapSnap && loopSwapSnap.afterKey === keyNow) {
      loopState = { ids: [...loopSwapSnap.before.ids], q: [...loopSwapSnap.before.q] };
      loopSwapSnap = null;
    } else {
      const before = { ids: [...loopState.ids], q: [...loopState.q] };
      [loopState.ids[0], loopState.ids[1]] = [loopState.ids[1], loopState.ids[0]];
      [loopState.q[0], loopState.q[1]] = [loopState.q[1], loopState.q[0]];
      const r1 = getRefRate(loopState.ids[1], loopState.ids[2]) || 1;
      loopState.q[2] = Math.max(1, Math.round((loopState.q[1] || 1) * r1));
      const r2 = getRefRate(loopState.ids[2], loopState.ids[0]) || 1;
      loopState.q[3] = Math.max(1, Math.round(loopState.q[2] * r2));
      loopSwapSnap = {
        before,
        afterKey: `${loopState.ids.join("|")}:${loopState.q.join(",")}`,
      };
    }
    if (updateShared) setActivePair(loopState.ids[1], loopState.ids[0]);
    renderLoopInputs();
  }

  function computeLoopState() {
    const ids = loopState.ids;
    const cs = ids.map((id) => currenciesById.get(id));
    if (cs.some((c) => !c)) return null;
    if (new Set(ids).size !== 3) return { error: "Pick 3 different currencies for a loop." };

    const [q0, q1Typed, q2Typed, q3Typed] = loopState.q;
    const midBInput = Math.floor(parseFloat(document.getElementById("loop-mid-b").value) || 0);
    const hasMidB = loopExec === "sequential" && midBInput >= 1;
    const q1 = hasMidB ? midBInput : q1Typed;
    // When Step 1 filled at a different actual B amount, scale Steps 2 & 3 proportionally (floored)
    const q2 = hasMidB
      ? (q1Typed >= 1 && q2Typed >= 1 ? Math.floor((q1 * q2Typed + 1e-9) / q1Typed) : 0)
      : q2Typed;
    const q3 = hasMidB
      ? (q2Typed >= 1 && q3Typed >= 1 ? Math.floor((q2 * q3Typed + 1e-9) / q2Typed) : 0)
      : q3Typed;

    // Update chained "carried" quantities live on Steps 2 and 3
    document.getElementById("loop-s1-qty").textContent =
      q1 >= 1 ? (hasMidB ? `${fmtNum(q1, 0)} (actual)` : fmtNum(q1, 0)) : "—";
    document.getElementById("loop-s2-qty").textContent = q2 >= 1 ? fmtNum(q2, 0) : "—";
    document.getElementById("btn-loop-half").disabled = loopState.q.some((v) => v < 2);

    const fees = ids.map((id, i) => {
      const eff = getEffectiveFee(id);
      const inp = parseInt(document.getElementById(`loop-fee-${i}`)?.value, 10);
      const fee = Number.isFinite(inp) && inp >= 0 ? inp : eff.fee;
      return { fee, verified: fee === eff.fee ? eff.verified : true };
    });
    const pairs = [
      [0, 1, q0, q1],
      [1, 2, q1, q2],
      [2, 0, q2, q3],
    ];
    const goldLegs = [
      Math.max(0, q1) * fees[1].fee,
      Math.max(0, q2) * fees[2].fee,
      Math.max(0, q3) * fees[0].fee,
    ];

    // Update each step's compact 24h comparison + Gold subtitle
    const staleLegs = [];
    pairs.forEach(([fi, ti, give, want], i) => {
      const metaEl = document.getElementById(`loop-step-meta-${i}`);
      const ref = getRefRate(ids[fi], ids[ti]);
      const goldStr = fmtGold(goldLegs[i], fees[ti].verified);
      let stale = false;
      let refPart = "No 24h ref";
      if (ref && ref > 0 && give >= 1) {
        const expected = give * ref;
        refPart = `24h ≈ ${fmtNum(expected, expected < 10 ? 1 : 0)} ${cs[ti].short}`;
        if (want >= 1) {
          const diffPct = Math.abs(want / expected - 1) * 100;
          if (diffPct > 15) {
            stale = true;
            staleLegs.push(`Step ${i + 1} (${cs[fi].short}→${cs[ti].short}) is ${fmtNum(diffPct, 0)}% off 24h avg`);
          }
        }
      }
      if (metaEl) {
        metaEl.textContent = `${refPart} · ${goldStr}`;
        metaEl.classList.toggle("stale-warn", stale);
      }
    });

    if (!(q0 >= 1 && q1 >= 1 && q2 >= 1 && q3 >= 1)) {
      [0, 1, 2].forEach((i) => {
        const el = document.getElementById(`loop-step-prob-${i}`);
        if (el) el.classList.add("hidden");
      });
      return { error: "Enter whole amounts for all 3 steps." };
    }

    const loopCheck =
      priceHistory &&
      Poe2History.checkLoop(priceHistory, {
        legs: [
          { fromId: ids[0], toId: ids[1], giveQty: q0, wantQty: q1 },
          { fromId: ids[1], toId: ids[2], giveQty: q1, wantQty: q2 },
          { fromId: ids[2], toId: ids[0], giveQty: q2, wantQty: q3 },
        ],
        sequential: loopExec === "sequential",
      });

    const goldTotal = goldLegs[0] + goldLegs[1] + goldLegs[2];
    const remainingGold = goldLegs[1] + goldLegs[2];
    const profitA = q3 - q0;
    const pct = (profitA / q0) * 100;
    const valA = cs[0].div_value || 0;
    const chaosPerDiv = marketData?.rates?.chaos_per_div || 20;
    const profitDiv = profitA * valA;
    const profitChaos = profitDiv * chaosPerDiv;
    const chaosPer1k = goldTotal > 0 ? (profitChaos / goldTotal) * 1000 : 0;

    const floorUnitsA = valA > 0 ? Math.ceil(settings.minLoopProfitChaos / (valA * chaosPerDiv)) : 1;
    const breakEvenA = q0 + 1;
    const floorTargetA = q0 + Math.max(1, floorUnitsA);

    const simCostDiv =
      q0 * (cs[0].div_value || 0) +
      q1 * (cs[1].div_value || 0) +
      q2 * (cs[2].div_value || 0);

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
      breakEvenA,
      floorTargetA,
      simCostDiv,
      staleLegs,
      hasMidB,
      unwind,
      loopCheck,
    };
  }

  function fmtProbRange(stat) {
    if (!stat) return "—";
    return stat.avgPct === stat.touchPct
      ? `${stat.avgPct}%`
      : `${stat.avgPct}–${stat.touchPct}%`;
  }

  function probClass(stat) {
    if (!stat) return "warn";
    if (stat.avgPct >= 40) return "pos";
    if (stat.touchPct >= 25) return "warn";
    return "bad";
  }

  function renderLoopProbBox(loopCheck, cs) {
    if (!loopCheck) {
      const msg =
        historyStatus === "loading" || historyStatus === "idle"
          ? "Loading 7 days of price history for loop probability…"
          : historyStatus === "error"
          ? "Couldn't load price history, so loop probability isn't available."
          : "Not enough shared 7-day history across all 3 pairs to estimate loop probability.";
      return `<div class="hit-box"><div class="hit-note">${msg}</div></div>`;
    }

    const t = loopCheck.total;
    const tCls = probClass(t);
    const modeLbl = loopCheck.sequential ? "Whole loop (1 → 2 → 3)" : "Whole loop (All 3 at once)";
    let verdict;
    if (t.touched === 0) {
      verdict = "All 3 steps never lined up together this week. Very unlikely to complete.";
    } else if (t.avgReached === 0) {
      verdict = "Only completed when brief price spikes lined up — hourly averages never did. Treat as a long shot.";
    } else if (t.avgPct < 25) {
      verdict = "Completed on average prices a few times this week. Possible with patience, not guaranteed.";
    } else {
      verdict = "Completed regularly on average prices across 8-hour blocks this week.";
    }

    const countsStr =
      t.avgReached === t.touched
        ? `${t.avgReached} / ${t.total} blocks`
        : `${t.avgReached} avg · ${t.touched} spike / ${t.total} blocks`;
    const sampleNote = loopCheck.lowSample ? ` · Low sample (${t.total} blocks)` : "";

    const legCells = loopCheck.legs
      .map((lg, i) => {
        const cls = probClass(lg);
        return `<div class="loop-prob-leg">
          <span>Step ${i + 1} (${esc(cs[i].short)}→${esc(cs[(i + 1) % 3].short)})</span>
          <strong class="${cls}">${fmtProbRange(lg)}</strong>
          <span>${lg.avgReached}/${lg.touched} of ${lg.total}</span>
        </div>`;
      })
      .join("");

    return `
      <div class="hit-box">
        <div class="hit-row">
          <span>${modeLbl}</span>
          <strong class="${tCls}">${fmtProbRange(t)}</strong>
        </div>
        <div class="hit-note">${countsStr}${sampleNote} (8h blocks, 7 days)</div>
        ${renderHitStrip(t.strip, t.touchPct, 8, priceHistory.latest_hour_ts)}
        <div class="hit-note">Range runs from average prices to spikes. Recent blocks count more.</div>
        <div class="loop-prob-legs">${legCells}</div>
        <div class="hit-verdict">${verdict}</div>
      </div>`;
  }

  function recalcLoop() {
    if (calcMode !== "loop" || !marketData) return;
    const resEl = document.getElementById("loop-results");
    const beEl = document.getElementById("loop-breakeven");
    const midEl = document.getElementById("loop-mid-result");
    const st = computeLoopState();
    if (!st) {
      [0, 1, 2].forEach((i) => document.getElementById(`loop-step-prob-${i}`)?.classList.add("hidden"));
      resEl.innerHTML = `<div class="empty-state">Pick 3 currencies to calculate a 3-leg loop.</div>`;
      beEl.textContent = "";
      midEl.innerHTML = "";
      return;
    }
    if (st.error) {
      [0, 1, 2].forEach((i) => document.getElementById(`loop-step-prob-${i}`)?.classList.add("hidden"));
      resEl.innerHTML = `<div class="empty-state">${esc(st.error)}</div>`;
      beEl.textContent = "";
      midEl.innerHTML = "";
      return;
    }

    const { cs, fees, q0, q1, q2, q3, goldTotal, profitA, pct, profitDiv, profitChaos, chaosPer1k, breakEvenA, floorTargetA, simCostDiv, staleLegs, hasMidB, unwind, loopCheck } = st;
    const [c0, c1, c2] = cs;
    [0, 1, 2].forEach((i) => {
      const pill = document.getElementById(`loop-step-prob-${i}`);
      if (!pill) return;
      if (loopCheck && loopCheck.legs[i]) {
        const lg = loopCheck.legs[i];
        pill.textContent = fmtProbRange(lg);
        pill.className = `loop-prob-pill ${probClass(lg)}`;
      } else {
        pill.className = "loop-prob-pill hidden";
      }
    });
    const allVer = fees.every((f) => f.verified);
    const fitsGold = goldTotal <= settings.goldBudget;
    const good = profitA > 0;
    const clearsFloor = good && profitChaos >= settings.minLoopProfitChaos && fitsGold;
    const floorPill = clearsFloor
      ? `<span class="floor-pill pos">✓ ≥${settings.minLoopProfitChaos}c</span>`
      : `<span class="floor-pill bad">${!fitsGold ? "Over Gold" : !good ? "Loss" : `< ${settings.minLoopProfitChaos}c`}</span>`;

    const simNote =
      loopExec === "simultaneous"
        ? `<div class="hit-note"><strong>Stash needed (all 3 at once):</strong> ${fmtNum(q0, 0)} ${esc(c0.short)} + ${fmtNum(q1, 0)} ${esc(c1.short)} + ${fmtNum(q2, 0)} ${esc(c2.short)} (~${fmtNum(simCostDiv, 1)} Div)</div>`
        : "";

    const warns = [];
    if (!good) {
      warns.push(
        `<div class="warn-box">⚠ Step 3 needs at least <strong>${fmtNum(breakEvenA, 0)} ${esc(c0.short)}</strong> to profit (${fmtNum(floorTargetA, 0)} to clear +${settings.minLoopProfitChaos}c).</div>`
      );
    }
    if (!fitsGold) {
      warns.push(
        `<div class="warn-box">⚠ Total Gold (${fmtGold(goldTotal, allVer)}) exceeds your ${fmtGold(settings.goldBudget)} budget.</div>`
      );
    }
    if (staleLegs.length) {
      warns.push(
        `<div class="warn-box">⚠ ${esc(staleLegs.join(" · "))}. Double-check Ange's live book.</div>`
      );
    }

    const pSign = profitA > 0 ? "+" : profitA < 0 ? "-" : "";
    const pctSign = profitA > 0 ? "+" : "";
    resEl.innerHTML = `
      <div class="metrics">
        <div class="metric">
          <div class="metric-head">
            <span class="metric-lbl">Profit (${fmtNum(q0, 0)} → ${fmtNum(q3, 0)} ${esc(c0.short)})</span>
            ${floorPill}
          </div>
          <span class="metric-val ${good ? "pos" : "warn"}">${pSign}${fmtProfitInDisplayUnit(Math.abs(profitDiv))} (${pctSign}${fmtNum(pct, 1)}%)</span>
        </div>
        <div class="metric">
          <span class="metric-lbl">Gold (3 orders)</span>
          <span class="metric-val gold">${fmtGold(goldTotal, allVer)} (${fmtNum(chaosPer1k, 2)}c/1k)</span>
        </div>
      </div>
      ${renderLoopProbBox(loopCheck, cs)}
      ${simNote}${warns.join("")}`;

    beEl.textContent = `Step 3 needs at least ${fmtNum(breakEvenA, 0)} ${c0.short} to profit (${fmtNum(floorTargetA, 0)} ${c0.short} to clear +${settings.minLoopProfitChaos}c).`;
    midEl.innerHTML =
      hasMidB && unwind
        ? `<div class="warn-box">
             <strong>Holding ${fmtNum(q1, 0)} ${esc(c1.short)} (scaled Steps 2–3):</strong>
             Finish → <strong>${fmtNum(q3, 0)} ${esc(c0.short)}</strong> (${fmtGold(st.remainingGold)} Gold) vs
             Unwind ${esc(c1.short)}→${esc(c0.short)} → <strong>${fmtNum(unwind.backA, 0)} ${esc(c0.short)}</strong> (${fmtGold(unwind.unwindGold)} Gold).
             <strong>${unwind.continueBetter ? "Finishing wins." : "Unwinding wins."}</strong>
           </div>`
        : hasMidB
        ? `<div class="hit-note">No 24h ${esc(c1.short)}→${esc(c0.short)} rate found — enter a direct unwind rate above to compare.</div>`
        : "";
  }

  function wireLoop() {
    const $ = (id) => document.getElementById(id);
    document.querySelectorAll("[data-loop-exec]").forEach((b) => {
      b.addEventListener("click", () => setLoopExec(b.getAttribute("data-loop-exec")));
    });

    const changeLoopCurrency = (slot, newId) => {
      loopSwapSnap = null;
      const existing = loopState.ids.indexOf(newId);
      if (existing !== -1 && existing !== slot) {
        [loopState.ids[slot], loopState.ids[existing]] = [loopState.ids[existing], loopState.ids[slot]];
      } else {
        loopState.ids[slot] = newId;
      }
      setActivePair(loopState.ids[1], loopState.ids[0]);
      resetLoopFromRef();
    };
    [0, 1, 2].forEach((slot) => {
      $(`loop-c${slot}`).addEventListener("change", (e) => changeLoopCurrency(slot, e.target.value));
    });
    $("loop-swap-1").addEventListener("click", () => swapLoopStep1(true));

    [0, 1, 2, 3].forEach((i) => {
      const inp = $(`loop-q${i}`);
      inp.addEventListener("input", (e) => {
        loopState.q[i] = Math.floor(parseFloat(e.target.value) || 0);
        recalcLoop();
      });
      inp.addEventListener("blur", (e) => {
        e.target.value = loopState.q[i] >= 1 ? String(loopState.q[i]) : "";
      });
    });

    ["loop-mid-b", "loop-unwind-rate", "loop-fee-0", "loop-fee-1", "loop-fee-2"].forEach((id) => {
      $(id).addEventListener("input", recalcLoop);
    });
    $("btn-save-loop-fees").addEventListener("click", () => {
      [0, 1, 2].forEach((i) => {
        const f = parseInt($(`loop-fee-${i}`).value, 10);
        if (loopState.ids[i] && f > 0) customFees[loopState.ids[i]] = f;
      });
      saveJson(STORAGE_FEES, customFees);
      refreshAllFeeInputs();
      renderOpportunities();
      recalcRoundTrip();
      recalcOvernight();
      recalcLoop();
    });

    $("btn-loop-rotate").addEventListener("click", () => {
      loopSwapSnap = null;
      loopState.ids = [loopState.ids[1], loopState.ids[2], loopState.ids[0]];
      setActivePair(loopState.ids[1], loopState.ids[0]);
      resetLoopFromRef();
    });
    $("btn-loop-reverse").addEventListener("click", () => {
      loopSwapSnap = null;
      loopState.ids = [loopState.ids[0], loopState.ids[2], loopState.ids[1]];
      setActivePair(loopState.ids[1], loopState.ids[0]);
      resetLoopFromRef();
    });
    const scaleLoop = (factor) => {
      clearMidLoopInputs();
      // Conservative rounding when scaling: ceil what you pay (q0), floor what you receive (q1..q3)
      loopState.q = loopState.q.map((v, idx) => {
        const scaled = (v || 1) * factor;
        return Math.max(1, idx === 0 ? Math.ceil(scaled - 1e-9) : Math.floor(scaled + 1e-9));
      });
      renderLoopInputs();
    };
    $("btn-loop-half").addEventListener("click", () => scaleLoop(0.5));
    $("btn-loop-double").addEventListener("click", () => scaleLoop(2));
    $("btn-loop-fill-ref").addEventListener("click", resetLoopFromRef);
  }

  // =========================================================================
  // NAVIGATION & SETTINGS
  // =========================================================================
  function switchTab(tabName) {
    closeCalcPickerMenu(true);
    document.querySelectorAll(".tab-panel").forEach((p) => {
      p.classList.toggle("active", p.id === `tab-${tabName}`);
    });
    document.querySelectorAll(".nav-btn").forEach((b) => {
      b.classList.toggle("active", b.getAttribute("data-tab") === tabName);
    });
    window.scrollTo({ top: 0, behavior: "instant" });
  }

  // =========================================================================
  // HISTORY SCREEN: opened from a trade card, one pair at a time
  // =========================================================================
  const hist = { pairs: [], idx: 0, range: "league", data: null, status: "idle", seq: 0 };
  const HIST_RANGES = { day: "24 hours", week: "7 days", league: "League" };

  function openHistory(item) {
    if (item.mode === "loops") {
      const cs = item.currencies.map((c) => c.id);
      hist.pairs = cs.map((id, i) => byValue(id, cs[(i + 1) % cs.length]));
    } else {
      hist.pairs = [[currenciesById.get(item.base.id) || item.base, currenciesById.get(item.quote.id) || item.quote]];
    }
    hist.idx = 0;
    document.getElementById("history-modal").classList.remove("hidden");
    document.body.classList.add("modal-open");
    loadHistoryPair();
  }

  function closeHistory() {
    hist.seq++;
    document.getElementById("history-modal").classList.add("hidden");
    document.body.classList.remove("modal-open");
  }

  async function loadHistoryPair() {
    const seq = ++hist.seq;
    const [base, quote] = hist.pairs[hist.idx];
    const [a, b] = base.id <= quote.id ? [base, quote] : [quote, base];
    hist.status = "loading";
    hist.data = null;
    renderHistory();
    try {
      const resp = await fetch(`${LEAGUE_URL}${a.slug}_${b.slug}.json?t=${marketData.latest_hour_ts}`);
      if (!resp.ok && resp.status !== 404) throw new Error(`HTTP ${resp.status}`);
      const data = resp.ok ? Poe2League.analyze(await resp.json(), base.id) : null;
      if (seq !== hist.seq) return;
      hist.data = data;
      hist.status = "ready";
    } catch {
      if (seq !== hist.seq) return;
      hist.status = "error";
    }
    renderHistory();
  }

  const histDate = (t, withTime) =>
    new Date(t * 1000).toLocaleString("en-GB", {
      weekday: withTime ? "short" : undefined,
      day: "numeric",
      month: "short",
      ...(withTime ? { hour: "2-digit", minute: "2-digit" } : {}),
    });
  const signedPct = (x) => `${x > 0 ? "+" : x < 0 ? "−" : ""}${fmtNum(Math.abs(x), 1)}%`;

  function renderHistory() {
    const [base, quote] = hist.pairs[hist.idx];
    document.getElementById("history-title").textContent = `${base.name} / ${quote.name}`;
    const body = document.getElementById("history-body");
    const legs =
      hist.pairs.length > 1
        ? `<div class="mini-pills hist-legs">${hist.pairs
            .map(([b, q], i) => `<button type="button" class="mini-pill ${i === hist.idx ? "active" : ""}" data-hist-leg="${i}">${esc(b.short)} / ${esc(q.short)}</button>`)
            .join("")}</div>`
        : "";
    const d = hist.data;
    if (!d) {
      const msg =
        hist.status === "loading"
          ? "Loading price history…"
          : hist.status === "error"
          ? "Couldn't load the price history. Check your connection and try again."
          : "Not enough trades of this pair yet to show a history.";
      body.innerHTML = `${legs}<div class="empty-state">${msg}</div>`;
    } else {
      body.innerHTML = `${legs}${renderHistoryBody(d, base, quote)}`;
      drawHistoryChart();
    }
  }

  function renderHistoryBody(d, base, quote) {
    const price = (p) => `${fmtNum(p, 2)} ${esc(quote.short)}`;
    const rank = (s) => (s.cheaperThanPct >= 50 ? `Cheaper than ${s.cheaperThanPct}%` : `Pricier than ${100 - s.cheaperThanPct}%`);
    const point = (p, away) =>
      `<strong>${fmtNum(p.price, 2)}</strong><small>${histDate(p.t)}${away ? ` · now ${signedPct((d.now.price / p.price - 1) * 100)}` : ""}</small>`;
    const move = (m) => (m ? `<strong>${signedPct(m.pct)}</strong><small>${histDate(m.t)}</small>` : "—");
    const row = (label, f) => `<tr><th scope="row">${label}</th><td>${f(d.last7d)}</td><td>${f(d.league)}</td></tr>`;

    const lines = [];
    if (d.average) {
      const dir = d.average.changePct > 1 ? "rising" : d.average.changePct < -1 ? "falling" : "flat";
      lines.push(["7-day average", `${price(d.average.price)}, ${dir}`, `now ${signedPct(d.average.nowPct)}`]);
    }
    const level = (l) => (l ? [price(l.price), `turned around here ${l.times}×`] : ["None found", "last 14 days"]);
    lines.push(["Floor", ...level(d.levels.floor)], ["Ceiling", ...level(d.levels.ceiling)]);

    return `
      <div class="hist-now">
        <span>1 ${esc(base.short)} = <strong>${price(d.now.price)}</strong></span>
        <span>${rank(d.league)} of the league</span>
      </div>
      <div class="mini-pills hist-ranges">
        ${Object.entries(HIST_RANGES)
          .map(([k, label]) => `<button type="button" class="mini-pill ${k === hist.range ? "active" : ""}" data-hist-range="${k}">${label}</button>`)
          .join("")}
      </div>
      <div class="hist-readout" id="hist-readout" aria-live="off"></div>
      <div class="hist-chart" id="hist-chart"></div>
      <table class="hist-table">
        <thead><tr><td></td><th scope="col">7 days</th><th scope="col">League</th></tr></thead>
        <tbody>
          ${row("High", (s) => point(s.high, true))}
          ${row("Low", (s) => point(s.low, true))}
          ${row("Price now", (s) => `<strong>${rank(s)}</strong><small>of the time</small>`)}
          ${row("Biggest rise in 24h", (s) => move(s.rise))}
          ${row("Biggest drop in 24h", (s) => move(s.drop))}
        </tbody>
      </table>
      <dl class="hist-lines">${lines.map(([k, v, note]) => `<div><dt>${k}</dt><dd><strong>${v}</strong> <small>${note}</small></dd></div>`).join("")}</dl>
      <div class="hit-note">Highs and lows are 4-hour averages, so one silly trade can't set a record. Old prices can stay gone: a league low is no promise that it goes back up.${
        d.complete ? "" : ` The older days are still being collected: this goes back to ${histDate(d.blocks[0].t)}.`
      }</div>`;
  }

  /** Price line with the 7-day average, record markers and floor/ceiling; volume bars share the time axis. */
  function drawHistoryChart() {
    const box = document.getElementById("hist-chart");
    const d = hist.data;
    if (!box || !d) return;
    const [base, quote] = hist.pairs[hist.idx];
    const isDay = hist.range === "day";
    const pts = isDay ? d.hourly : hist.range === "week" ? d.week : d.blocks;
    const readout = document.getElementById("hist-readout");
    if (pts.length < 2) {
      box.innerHTML = `<div class="empty-state">Too few trades in this period.</div>`;
      readout.textContent = "";
      return;
    }
    const avg = isDay ? [] : d.avgWeek.filter((a) => a && a.t >= pts[0].t);
    const levels = isDay ? [] : [["Floor", d.levels.floor], ["Ceiling", d.levels.ceiling]].filter(([, l]) => l);
    const summary = isDay ? null : hist.range === "week" ? d.last7d : d.league;

    const W = Math.max(260, box.clientWidth);
    const L = 44;
    const R = W - 8;
    const TOP = 18;
    const BOTTOM = 172;
    const VTOP = 196;
    const VBOTTOM = 232;
    const all = [...pts, ...avg].map((p) => p.price);
    let lo = Math.min(...all);
    let hi = Math.max(...all);
    const shown = levels.filter(([, l]) => l.price >= lo * 0.97 && l.price <= hi * 1.03);
    const pad = (hi - lo || hi * 0.02) * 0.08;
    lo -= pad * 2.5; // room for the "Low" label above the dates
    hi += pad;
    const t0 = pts[0].t;
    const t1 = pts[pts.length - 1].t;
    const x = (t) => L + ((t - t0) / (t1 - t0)) * (R - L);
    const y = (p) => BOTTOM - ((p - lo) / (hi - lo)) * (BOTTOM - TOP);
    const path = (ps) => ps.map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)},${y(p.price).toFixed(1)}`).join("");

    // Round price steps
    const raw = (hi - lo) / 3;
    const mag = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((m) => m >= raw);
    let grid = "";
    for (let p = Math.ceil(lo / step) * step; p <= hi; p += step) {
      grid += `<line class="hc-grid" x1="${L}" x2="${R}" y1="${y(p)}" y2="${y(p)}"/><text x="${L - 6}" y="${y(p) + 4}" text-anchor="end">${fmtNum(p, step < 0.1 ? 3 : step < 1 ? 2 : 1)}</text>`;
    }
    // Dates: local midnights, or every 6 hours for the last day
    const tick = new Date(t0 * 1000);
    tick.setMinutes(0, 0, 0);
    if (!isDay) tick.setHours(0);
    const everyDays = Math.max(1, Math.ceil((t1 - t0) / 86400 / 6));
    let ticks = "";
    for (let guard = 0; tick.getTime() / 1000 <= t1 && guard < 400; guard++) {
      const t = tick.getTime() / 1000;
      const px = x(t);
      if (t >= t0 && px > L + 14 && px < R - 14 && (!isDay || tick.getHours() % 6 === 0)) {
        const label = isDay
          ? tick.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })
          : hist.range === "week"
          ? tick.toLocaleDateString("en-GB", { weekday: "short" })
          : histDate(t);
        ticks += `<line class="hc-grid" x1="${px}" x2="${px}" y1="${BOTTOM}" y2="${BOTTOM + 4}"/><text x="${px}" y="${BOTTOM + 16}" text-anchor="middle">${label}</text>`;
      }
      if (isDay) tick.setHours(tick.getHours() + 1);
      else tick.setDate(tick.getDate() + (hist.range === "week" ? 1 : everyDays));
    }
    const maxVol = Math.max(...pts.map((p) => p.vol));
    const barW = Math.max(1, Math.min(10, (R - L) / pts.length - 1));
    const bars = pts
      .map((p) => {
        const h = Math.max(1, (p.vol / maxVol) * (VBOTTOM - VTOP));
        return `<rect x="${(x(p.t) - barW / 2).toFixed(1)}" y="${(VBOTTOM - h).toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}"/>`;
      })
      .join("");
    const mark = (p, name, up) => {
      const px = x(p.t);
      const anchor = px < L + 50 ? "start" : px > R - 50 ? "end" : "middle";
      return `<circle class="hc-mark" cx="${px}" cy="${y(p.price)}" r="4.5"/><text class="hc-label" x="${px}" y="${y(p.price) + (up ? -9 : 17)}" text-anchor="${anchor}">${name} ${fmtNum(p.price, 2)}</text>`;
    };

    box.innerHTML = `
      <svg width="${W}" height="236" viewBox="0 0 ${W} 236" role="img" aria-label="Price of 1 ${esc(base.name)} in ${esc(quote.name)}, ${HIST_RANGES[hist.range]}">
        ${grid}${ticks}
        ${shown.map(([name, l]) => `<line class="hc-level" x1="${L}" x2="${R}" y1="${y(l.price)}" y2="${y(l.price)}"/><text x="${L + 4}" y="${y(l.price) - 4}">${name}</text>`).join("")}
        ${avg.length > 1 ? `<path class="hc-avg" d="${path(avg)}"/>` : ""}
        <path class="hc-price" d="${path(pts)}"/>
        ${summary ? mark(summary.high, "High", true) + mark(summary.low, "Low", false) : ""}
        <text x="${L - 12}" y="${VBOTTOM}" text-anchor="end">Sold</text>
        <g class="hc-vol">${bars}</g>
        <g id="hc-cursor" class="hidden"><line class="hc-cross" y1="${TOP - 8}" y2="${VBOTTOM}"/><circle class="hc-mark" r="4.5"/></g>
      </svg>
      ${avg.length > 1 ? `<div class="hist-legend"><span><i class="lg-price"></i>Price</span><span><i class="lg-avg"></i>7-day average</span></div>` : ""}`;

    const idle = "Touch the graph to see a moment";
    readout.textContent = idle;
    const svg = box.querySelector("svg");
    const cursor = box.querySelector("#hc-cursor");
    const show = (e) => {
      const px = ((e.clientX - svg.getBoundingClientRect().left) / svg.clientWidth) * W;
      const p = pts.reduce((best, q) => (Math.abs(x(q.t) - px) < Math.abs(x(best.t) - px) ? q : best));
      cursor.classList.remove("hidden");
      cursor.querySelector("line").setAttribute("x1", x(p.t));
      cursor.querySelector("line").setAttribute("x2", x(p.t));
      cursor.querySelector("circle").setAttribute("cx", x(p.t));
      cursor.querySelector("circle").setAttribute("cy", y(p.price));
      readout.innerHTML = `${histDate(p.t, true)} · <strong>${fmtNum(p.price, 2)} ${esc(quote.short)}</strong> · ${fmtNum(p.vol, 0)} ${esc(base.short)} sold`;
    };
    svg.addEventListener("pointerdown", show);
    svg.addEventListener("pointermove", show);
    svg.addEventListener("pointerleave", (e) => {
      if (e.pointerType !== "mouse") return;
      cursor.classList.add("hidden");
      readout.textContent = idle;
    });
  }

  function wireHistory() {
    document.getElementById("btn-close-history").addEventListener("click", closeHistory);
    document.getElementById("history-backdrop").addEventListener("click", closeHistory);
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") closeHistory();
    });
    window.addEventListener("resize", drawHistoryChart);
    document.getElementById("history-body").addEventListener("click", (e) => {
      const leg = e.target.closest("[data-hist-leg]");
      const range = e.target.closest("[data-hist-range]");
      if (leg) {
        hist.idx = Number(leg.dataset.histLeg);
        loadHistoryPair();
      } else if (range) {
        hist.range = range.dataset.histRange;
        document.querySelectorAll("[data-hist-range]").forEach((b) => b.classList.toggle("active", b === range));
        drawHistoryChart();
      }
    });
  }

  function openSettings() {
    document.getElementById("set-gold-budget").value = settings.goldBudget;
    document.getElementById("set-div-budget").value = settings.divBudget;
    document.getElementById("set-loop-floor").value = settings.minLoopProfitChaos;
    document.getElementById("set-display-unit").value = settings.displayUnit;
    document.getElementById("set-card-gold").checked = Boolean(settings.showCardGold);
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

    wireSearchAutocomplete();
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
    wireHistory();
    document.getElementById("btn-close-settings").addEventListener("click", closeSettings);
    document.getElementById("modal-backdrop").addEventListener("click", closeSettings);
    document.getElementById("btn-save-settings").addEventListener("click", () => {
      settings.goldBudget = Math.max(1000, parseInt(document.getElementById("set-gold-budget").value, 10) || 300000);
      settings.divBudget = Math.max(0.1, parseFloat(document.getElementById("set-div-budget").value) || 10);
      settings.minLoopProfitChaos = Math.max(0, parseFloat(document.getElementById("set-loop-floor").value) || 0);
      settings.displayUnit = document.getElementById("set-display-unit").value;
      settings.showCardGold = document.getElementById("set-card-gold").checked;
      delete settings.showOvernightGold;
      saveJson(STORAGE_SETTINGS, settings);
      closeSettings();
      renderOpportunities();
      recalcRoundTrip();
      recalcOvernight();
      recalcLoop();
    });

    // Calculator mode tabs
    document.querySelectorAll("[data-calc-mode]").forEach((b) => {
      b.addEventListener("click", () => setCalcMode(b.getAttribute("data-calc-mode")));
    });

    wireHubTrendPopovers();
    wireCalcCurrencyPickers();
    wireRoundTrip();
    wireOvernight();
    wireRatioLocks();
    wireLoop();
  }

  const otherVersion = document.getElementById("link-other-version");
  otherVersion.href = IS_TEST ? "../" : "test/";
  otherVersion.textContent = IS_TEST ? "Open live version →" : "Open test version →";

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }

  // Recover if Android/iOS Back button restores a half-loaded page from bfcache,
  // and keep the "Data Xm old" badge fresh when returning to the tab.
  const handleResume = (forceRetry) => {
    if (!marketData && (forceRetry || !marketLoading)) {
      loadMarketData(false);
    } else if (marketData) {
      updateHeader();
    }
  };
  window.addEventListener("pageshow", (e) => {
    if (e.persisted) handleResume(true);
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") handleResume(false);
  });

  wireEvents();
  loadMarketData(false);
})();
