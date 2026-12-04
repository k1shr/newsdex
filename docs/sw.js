// Service worker: makes newsdex installable + work offline, and shows push notifications.
// Bump VERSION whenever you change index.html / style.css / app.js so phones update.
const VERSION = "newsdex-v20";
const SHELL = [
  "./", "index.html", "style.css", "app.js", "manifest.webmanifest",
  "icons/icon-192.png", "icons/icon-512.png", "icons/badge-96.png",
  "fonts/inter-var.woff2", "fonts/instrument-serif-400.woff2", "fonts/instrument-serif-400-italic.woff2",
  "fonts/jetbrains-mono-400.woff2", "fonts/jetbrains-mono-600.woff2",
];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)));
  self.skipWaiting();
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;

  // Data (news.json, custom_feeds.json): network first (fresh), last copy when offline
  const data = url.pathname.match(/\/data\/([\w-]+\.json)$/);
  if (data) {
    const key = "data/" + data[1];
    e.respondWith(
      fetch(e.request)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(VERSION).then((c) => c.put(key, copy));
          }
          return res;
        })
        .catch(() => caches.match(key))
    );
    return;
  }

  // App shell: serve from cache instantly, refresh the cache in the background
  e.respondWith(
    caches.match(e.request, { ignoreSearch: true }).then((cached) => {
      const network = fetch(e.request)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone(); // clone now, before the page reads the body
            caches.open(VERSION).then((c) => c.put(e.request, copy));
          }
          return res;
        })
        .catch(() => cached);
      return cached || network;
    })
  );
});

// ---- Push: the GitHub Action sends {title, body, url, tag, score} ----
self.addEventListener("push", (e) => {
  let data = {};
  try { data = e.data.json(); } catch { data = { title: "newsdex", body: e.data?.text() || "" }; }
  e.waitUntil(
    self.registration.showNotification(data.title || "newsdex", {
      body: data.body || "",
      icon: "icons/icon-192.png",
      badge: "icons/badge-96.png",
      tag: data.tag,                 // same story twice -> replaces, doesn't stack
      data: { url: data.url || "./" },
      requireInteraction: (data.score || 0) >= 9,
    })
  );
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil(self.clients.openWindow(e.notification.data?.url || "./"));
});
