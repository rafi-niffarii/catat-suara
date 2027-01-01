// Catat Suara Service Worker
// 1. Cross-Origin Isolation (COOP/COEP) untuk multi-threaded WebAssembly di GitHub Pages
// 2. Offline App Shell + Model Caching (tetap berjalan saat Mode Pesawat)
// 3. Android Web Share Target (menerima voice note langsung dari WhatsApp / Telegram)

const APP_CACHE = "catat-suara-app-v6";
const MODEL_CACHE = "catat-suara-models-v1";
const SHARE_CACHE = "catat-suara-shared-v1";

const APP_SHELL = [
  "./",
  "./index.html",
  "./styles.css",
  "./app.js",
  "./manifest.webmanifest",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./wasm/tinyasr.wasm",
  "./wasm/tinyasr-relaxed.wasm",
  "./wasm/tinyasr-mt.wasm",
  "./wasm/tinyasr-mt-relaxed.wasm"
];

function withIsolationHeaders(res) {
  if (!res || res.status === 0 || res.type === "opaqueredirect") return res;
  const h = new Headers(res.headers);
  h.set("Cross-Origin-Opener-Policy", "same-origin");
  h.set("Cross-Origin-Embedder-Policy", "require-corp");
  h.set("Cross-Origin-Resource-Policy", "cross-origin");
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers: h
  });
}

self.addEventListener("install", ev => {
  ev.waitUntil(
    caches.open(APP_CACHE).then(async cache => {
      // Cache core shell files; ignore individual failures so install never blocks
      await Promise.allSettled(
        APP_SHELL.map(url =>
          fetch(url, { cache: "no-cache" }).then(res => {
            if (res.ok) return cache.put(url, res);
          })
        )
      );
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", ev => {
  ev.waitUntil(
    caches.keys().then(keys =>
      Promise.all(
        keys
          .filter(k => k.startsWith("catat-suara-app-") && k !== APP_CACHE)
          .map(k => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", ev => {
  const req = ev.request;
  const url = new URL(req.url);

  // 1. Handle Android Share Target POST
  if (req.method === "POST" && url.pathname.endsWith("/share-target")) {
    ev.respondWith((async () => {
      try {
        const formData = await req.formData();
        const file = formData.get("audio") || [...formData.values()].find(v => v instanceof File);
        if (file && file instanceof File) {
          const cache = await caches.open(SHARE_CACHE);
          const headers = new Headers({
            "Content-Type": file.type || "application/octet-stream",
            "X-Shared-Filename": encodeURIComponent(file.name || "voice-note.ogg")
          });
          await cache.put("./shared-audio-payload", new Response(file, { headers }));
          return Response.redirect("./?shared=1", 303);
        }
      } catch (err) {
        console.error("Share target error:", err);
      }
      return Response.redirect("./", 303);
    })());
    return;
  }

  if (req.method !== "GET") return;
  if (req.cache === "only-if-cached" && req.mode !== "same-origin") return;

  // Only intercept same-origin requests
  if (url.origin !== self.location.origin) return;

  // 2. Model files: Cache-first from MODEL_CACHE
  if (url.pathname.includes("/models/")) {
    ev.respondWith((async () => {
      const cache = await caches.open(MODEL_CACHE);
      const cached = await cache.match(req);
      if (cached) return withIsolationHeaders(cached);
      const net = await fetch(req);
      return withIsolationHeaders(net);
    })());
    return;
  }

  // 3. Navigation requests: Network-first with offline fallback to cached index.html
  if (req.mode === "navigate") {
    ev.respondWith((async () => {
      try {
        const net = await fetch(req);
        if (net.ok) {
          const cache = await caches.open(APP_CACHE);
          cache.put("./index.html", net.clone());
        }
        return withIsolationHeaders(net);
      } catch {
        const cache = await caches.open(APP_CACHE);
        const cached = (await cache.match("./index.html")) || (await cache.match("./"));
        if (cached) return withIsolationHeaders(cached);
        return new Response("Offline — silakan buka sekali saat tersambung internet.", {
          status: 503,
          headers: { "Content-Type": "text/plain; charset=utf-8" }
        });
      }
    })());
    return;
  }

  // 4. Static assets & WASM: Stale-while-revalidate for app code, cache-first for WASM
  ev.respondWith((async () => {
    const cache = await caches.open(APP_CACHE);
    const cached = await cache.match(req, { ignoreSearch: true });
    const isCodeAsset = /\.(css|js|webmanifest)$/i.test(url.pathname);
    if (cached) {
      if (isCodeAsset) {
        ev.waitUntil(
          fetch(req, { cache: "no-cache" })
            .then(net => { if (net && net.ok) return cache.put(req, net.clone()); })
            .catch(() => {})
        );
      }
      return withIsolationHeaders(cached);
    }
    try {
      const net = await fetch(req);
      if (net.ok) cache.put(req, net.clone());
      return withIsolationHeaders(net);
    } catch {
      return new Response("", { status: 504 });
    }
  })());
});
