// This is the "Offline page" service worker

importScripts('https://storage.googleapis.com/workbox-cdn/releases/5.1.2/workbox-sw.js');

const CACHE = "pwabuilder-page";
const offlineFallbackPage = "/offline.html";

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.add(offlineFallbackPage))
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

if (typeof workbox !== "undefined" && workbox.navigationPreload && workbox.navigationPreload.isSupported()) {
  workbox.navigationPreload.enable();
}

self.addEventListener("fetch", (event) => {
  // Only handle GET page navigations; never intercept or cache API or user-specific requests
  if (event.request.method !== "GET" || event.request.mode !== "navigate") {
    return;
  }

  try {
    const requestUrl = new URL(event.request.url);
    if (requestUrl.pathname.startsWith("/api/")) {
      return;
    }
  } catch {
    return;
  }

  event.respondWith(
    (async () => {
      try {
        const preloadResp = await event.preloadResponse;

        if (preloadResp) {
          return preloadResp;
        }

        const networkResp = await fetch(event.request);
        return networkResp;
      } catch (error) {
        const cache = await caches.open(CACHE);
        const cachedResp = await cache.match(offlineFallbackPage);
        return cachedResp;
      }
    })()
  );
});
