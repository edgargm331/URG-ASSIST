/* Urg Assist v1.0 — Service Worker 100% Offline (residentassist.app/apps/urg/)
 * Candado LFPDPPP: solo cachea archivos estáticos GET del mismo origen; CERO caché de API o POST.
 * Valida Content-Type HTML en navegaciones para evitar sobrescribir la app por errores del servidor.
 */
const CACHE_NAME = "urg-assist-v1";
const CACHE_PREFIX = "urg-assist-";
const CORE_ASSETS = ["./", "./index.html"];
const OPTIONAL_ASSETS = ["./manifest.json", "./icon.svg"];

function shouldCacheRequest(request) {
  if (!request || request.method !== "GET") return false;
  let url;
  try {
    url = new URL(request.url);
  } catch (err) {
    return false;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  if (url.origin !== self.location.origin) return false;
  const path = url.pathname.toLowerCase();
  if (
    path.includes("/api/") ||
    path.endsWith("/api") ||
    path.includes("/health") ||
    path.includes("/bridge") ||
    path.includes("/gemini") ||
    path.includes("/worker")
  ) {
    return false;
  }
  return true;
}

function isCacheable(urlLike, resp, isPage) {
  if (!resp || resp.status !== 200 || resp.type !== "basic" || resp.redirected) return false;
  let path = "";
  try {
    path = new URL(urlLike, self.location.href).pathname.toLowerCase();
  } catch (err) {
    return false;
  }
  const type = String((resp.headers && resp.headers.get("Content-Type")) || "").toLowerCase();
  if (isPage || path.endsWith("/") || path.endsWith(".html")) {
    return type.includes("text/html");
  }
  if (type.includes("application/json") && !path.endsWith(".json")) {
    return false;
  }
  return true;
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      for (const asset of CORE_ASSETS) {
        try {
          const resp = await fetch(asset, { cache: "no-cache" });
          if (isCacheable(asset, resp, true)) {
            await cache.put(asset, resp);
          }
        } catch (err) {
          /* En despliegue donde ./ redirige a ./index.html o viceversa, continúa con el otro */
        }
      }
      await Promise.allSettled(
        OPTIONAL_ASSETS.map(async (asset) => {
          const resp = await fetch(asset, { cache: "no-cache" });
          if (isCacheable(asset, resp, false)) {
            await cache.put(asset, resp);
          }
        })
      );
      await self.skipWaiting();
    })
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME)
          .map((k) => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || typeof data !== "object") return;
  if (data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
  if (data.type === "CLEAR_CACHE") {
    event.waitUntil(
      caches.keys().then((keys) =>
        Promise.all(keys.filter((k) => k.startsWith(CACHE_PREFIX)).map((k) => caches.delete(k)))
      )
    );
  }
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (!shouldCacheRequest(req)) return;
  const isPage = req.mode === "navigate";

  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      const cached = await cache.match(req, { ignoreSearch: true });
      const networkPromise = fetch(req)
        .then((resp) => {
          if (isCacheable(req.url, resp, isPage)) {
            cache.put(req, resp.clone());
          }
          return resp;
        })
        .catch(() => null);

      if (cached) {
        event.waitUntil(networkPromise);
        return cached;
      }

      const netResp = await networkPromise;
      if (netResp && !(isPage && !isCacheable(req.url, netResp, true))) {
        return netResp;
      }

      if (isPage) {
        return (
          (await cache.match("./index.html")) ||
          (await cache.match("./")) ||
          new Response("Urg Assist sin conexión. Recarga cuando recuperes red.", {
            status: 503,
            headers: { "Content-Type": "text/plain; charset=utf-8" }
          })
        );
      }

      return new Response("Recurso no disponible sin conexión.", {
        status: 503,
        headers: { "Content-Type": "text/plain; charset=utf-8" }
      });
    })
  );
});
