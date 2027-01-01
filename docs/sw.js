// Live and test (/test/) versions share one origin, so each only touches its own caches.
const IS_TEST = self.registration.scope.includes("/test/");
const CACHE_PREFIX = IS_TEST ? "poe2-arb-test-" : "poe2-arb-shell-";
const CACHE_NAME = `${CACHE_PREFIX}v25`;
const NETWORK_TIMEOUT_MS = 5000;
const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./styles.css",
  "./history.js",
  "./league.js",
  "./app.js",
  IS_TEST ? "./manifest.test.json" : "./manifest.json",
  IS_TEST ? "./icon.test.svg" : "./icon.svg"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.all(
        SHELL_ASSETS.map((asset) => {
          const absUrl = new URL(asset, self.location.href).href;
          return fetch(new Request(absUrl, { cache: "no-cache", credentials: "same-origin" })).then((resp) => {
            if (resp.status !== 200 || resp.redirected) {
              throw new Error(`Failed to precache ${asset}: HTTP ${resp.status}`);
            }
            return cache.put(absUrl, resp);
          });
        })
      )
    )
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  if (event.request.cache === "only-if-cached" && event.request.mode !== "same-origin") return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  // Normalize cache key without query string so ?t= or ?v= never breaks offline cache
  const canonicalKey = url.origin + url.pathname;
  const isNav = event.request.mode === "navigate";

  // Bypass stale HTTP cache (GitHub Pages sends max-age=600) so HTML and JS never get out of sync.
  let fetchReq;
  try {
    fetchReq = isNav
      ? new Request(event.request.url, { cache: "no-cache", credentials: "same-origin" })
      : new Request(event.request, { cache: "no-cache" });
  } catch {
    fetchReq = event.request;
  }

  // Start network request immediately so cache lookup adds zero latency.
  const netPromise = fetch(fetchReq).then((resp) => {
    if (resp.status === 200 && !resp.redirected) {
      const clone = resp.clone();
      const putPromise = caches
        .open(CACHE_NAME)
        .then((cache) => cache.put(canonicalKey, clone))
        .catch(() => {});
      event.waitUntil(putPromise);
    }
    return resp;
  });

  event.respondWith(
    (async () => {
      const cached = await caches.match(canonicalKey, { ignoreSearch: true });
      const handleResp = (resp) => {
        if (resp.redirected && isNav) return Response.redirect(resp.url, 302);
        if (!resp.ok && cached) return cached;
        return resp;
      };

      if (!cached) {
        return netPromise.then(handleResp);
      }

      let timer;
      try {
        const resp = await Promise.race([
          netPromise,
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("timeout")), NETWORK_TIMEOUT_MS);
          }),
        ]);
        clearTimeout(timer);
        return handleResp(resp);
      } catch {
        clearTimeout(timer);
        netPromise.catch(() => {});
        return cached;
      }
    })()
  );
});
