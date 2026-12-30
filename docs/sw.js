// Live and test (/test/) versions share one origin, so each only touches its own caches.
const IS_TEST = self.registration.scope.includes("/test/");
const CACHE_PREFIX = IS_TEST ? "poe2-arb-test-" : "poe2-arb-shell-";
const CACHE_NAME = `${CACHE_PREFIX}v12`;
const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./styles.css",
  "./history.js",
  "./app.js",
  IS_TEST ? "./manifest.test.json" : "./manifest.json",
  IS_TEST ? "./icon.test.svg" : "./icon.svg"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS))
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
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  // Normalize cache key without query string so ?t= refresh never breaks offline cache
  const canonicalKey = url.origin + url.pathname;

  // Network-first for both market JSON and app shell so code updates and hourly data
  // always reach users when online, with seamless offline fallback from cache.
  event.respondWith(
    fetch(event.request)
      .then((resp) => {
        if (resp.ok) {
          const clone = resp.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(canonicalKey, clone));
        }
        return resp;
      })
      .catch(() => caches.match(canonicalKey, { ignoreSearch: true }))
  );
});
