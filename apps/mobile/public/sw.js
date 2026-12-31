// Bump the version with any shell change. Keep the old worker until its tabs close.
const CACHE = "savalet-mobile-shell-18";
const ASSETS = ["/", "/index.html", "/app.css", "/app.js", "/library.js", "/i18n.js",
  "/profile.js", "/profile.css", "/transfer.js", "/transfer.css", "/pdf.js", "/pdf.css", "/agent.js", "/agent.css", "/capture.js", "/signals.js", "/insights.js", "/insights.css",
  "/knowledge.js", "/offline.js", "/offline.css", "/link.js", "/markdown.js", "/markdown-parser.js", "/markdown.css",
  "/manifest.webmanifest", "/icon-192.png", "/icon-512.png"];

self.addEventListener("install", event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(ASSETS)));
});
self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name.startsWith("savalet-mobile-shell-") && name !== CACHE) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});
self.addEventListener("fetch", event => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin
    || url.search || !ASSETS.includes(url.pathname)) return;
  event.respondWith(caches.open(CACHE).then(async cache => (await cache.match(request)) ?? fetch(request)));
});
