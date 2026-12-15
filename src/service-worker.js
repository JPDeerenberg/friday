/// <reference no-default-lib="true"/>
/// <reference lib="esnext" />
/// <reference lib="webworker" />
/// <reference types="@sveltejs/kit" />

// Friday PWA service worker (SvelteKit built-in — auto-registered).
//
// Caching contract:
// - App shell + every page route chunk (`immutable` + `assets`): precached on
//   install, served cache-first. Route chunks are needed for offline use of
//   all pages; they are small compared to the libraries below.
// - Heavy, rarely used libraries (AI PDF/DOCX text extraction): never
//   precached. `vendor-pdf-*` (pdfjs-dist), `vendor-docx-*` (mammoth/jszip)
//   and the pdf.js worker (`pdf.worker.min.*`, ~1.2 MB) are named in
//   `vite.config.js` so they can be filtered out here. They fall through to
//   the network-first path below and are cached only after first use.
// - Navigations: network-first, cache fallback (fresh HTML when online).
// - `/api/*` (web-api + Magister data): NEVER cached here. API freshness is
//   owned by IndexedDB (`cache.ts` TTL + stale-while-revalidate); a second,
//   unversioned HTTP cache would only serve stale grades as "fresh".
// - Everything else (fonts, images): network-first, cache fallback.

import { self } from "$app/service-worker";
import { version } from "$app/env";
import { assets, immutable } from "$app/manifest";
import { resolve } from "$app/paths";

const CACHE = `friday-${version}`;
// Manifest paths are relative to the base path; resolve them so they match
// `url.pathname` in the fetch handler (works at any deployment subpath).
// Manifest paths are static asset paths, not typed app routes, so widen
// `resolve` to accept plain strings while keeping its base-path handling.
const resolvePath = /** @type {(path: string) => string} */ (resolve);
/** @type {Set<string>} */
const ASSETS = new Set([
  ...immutable.map((asset) => resolvePath(asset.path)),
  ...assets.map((asset) => resolvePath(asset.path)),
]);
// Keep the first visit small: these are only needed when the AI reads a PDF
// or DOCX attachment. Everything else (shell, CSS, fonts, route chunks) stays
// in the install-time precache so every page still works offline.
const HEAVY_LAZY = /(?:^|\/)vendor-(?:pdf|docx)|(?:^|\/)pdf\.worker\.min\./;
/** @type {string[]} */
const PRECACHE = [...ASSETS].filter((path) => !HEAVY_LAZY.test(path));
// App scope root (base-aware: '/' locally, '/friday/' on Pages). Shared by the
// fetch fallback and the notification-click deep link below.
const scopeRoot = new URL(self.registration.scope).pathname;

self.addEventListener("install", (event) => {
  // Activate the new version immediately instead of waiting for every old
  // tab to close. Without this, the old worker keeps serving its version's
  // shell/chunks after a deploy prunes those hashed files on Pages —
  // mixed-version loads fail with "kit.init is not a function" (white page).
  // `activate` below deletes the old caches and claims clients.
  void self.skipWaiting();
  async function addFilesToCache() {
    const cache = await caches.open(CACHE);
    await cache.addAll(PRECACHE);
  }
  event.waitUntil(addFilesToCache());
});

self.addEventListener("activate", (event) => {
  async function deleteOldCaches() {
    for (const key of await caches.keys()) {
      if (key !== CACHE) await caches.delete(key);
    }
    await self.clients.claim();
  }
  event.waitUntil(deleteOldCaches());
});

// UpdateDialog asks a waiting worker to activate immediately. The install
// handler already calls skipWaiting(), so this mainly covers browsers that
// hold a waiting worker while the dialog is open.
self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    void self.skipWaiting();
  }
});

// Web notifications are foreground-only (the app polls Magister while open),
// but the OS notification can outlive the tab. This fallback opens/focuses the
// app on the right page. There is no push: no VAPID, no server-held tokens.
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const page = typeof data.page === "string" ? data.page : "";
  const target = `${scopeRoot}${page ? `?page=${encodeURIComponent(page)}` : ""}`;
  event.waitUntil(
    (async () => {
      const clients = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
      for (const client of clients) {
        if ("focus" in client) {
          try {
            await client.focus();
          } catch {
            // Focus can fail for an about-to-close tab; postMessage may still work.
          }
        }
        try {
          client.postMessage({
            type: "friday-notification-click",
            page,
            notificationType:
              typeof data.type === "string" ? data.type : "calendar",
            id: typeof data.id === "string" ? data.id : undefined,
          });
        } catch {
          // The page may have navigated away between matchAll and postMessage.
        }
        return;
      }
      await self.clients.openWindow(target);
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  // Only handle same-origin traffic. Cross-origin fetches (Magister file
  // hosts, AI providers, blob: object URLs are same-origin already) must
  // never enter this versioned cache — authentication or freshness can't be
  // judged here, and large files would evict the app shell.
  if (url.origin !== self.location.origin) return;
  // Never serve cross-cutting infrastructure from (or write it to) this
  // cache. Segment match (not prefix) so it holds at any base path:
  // same-origin /api on Caddy, /friday/fdroid on Pages, absolute backend
  // URLs never even reach this worker's origin scope.
  const segments = url.pathname.split("/");
  // API traffic is never cached here. API freshness is owned by IndexedDB
  // (`cache.ts` TTL + stale-while-revalidate); a second, unversioned HTTP
  // cache would only serve stale grades as "fresh".
  if (segments.includes("api")) return;
  // The gh-pages branch also serves the F-Droid repo (/fdroid/*, multi-MB
  // APKs) — never cache those either.
  if (segments.includes("fdroid")) return;
  // App scope root (base-aware: '/' locally, '/friday/' on Pages).

  async function respond() {
    const cache = await caches.open(CACHE);

    // Versioned build output + static files: immutable, cache-first.
    if (ASSETS.has(url.pathname)) {
      const hit = await cache.match(req);
      if (hit) return hit;
    }

    try {
      const response = await fetch(req);
      // Never pin navigation HTML in the runtime cache: index.html is the
      // version-sensitive document (it names the hashed chunks for this
      // build). Caching it here lets a stale shell survive into a later
      // deploy whose chunks no longer exist. Offline navigation falls back
      // to the precached shell via cache.match(scopeRoot) below instead.
      if (
        req.mode !== "navigate" &&
        response instanceof Response &&
        response.status === 200 &&
        response.type === "basic" &&
        !response.headers.get("cache-control")?.includes("no-store")
      ) {
        cache.put(req, response.clone());
      }
      return response;
    } catch (err) {
      const hit = await cache.match(req);
      if (hit) return hit;
      // Offline navigation with nothing cached: fall back to the app shell
      // (scope root, so this works at any base path).
      if (req.mode === "navigate") {
        const shell = await cache.match(scopeRoot);
        if (shell) return shell;
      }
      throw err;
    }
  }

  event.respondWith(respond());
});
