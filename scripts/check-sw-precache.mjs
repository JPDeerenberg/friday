#!/usr/bin/env node
/**
 * Verifies the install-time precache list of the built service worker (B2).
 *
 * The worker is executed with a stub `self`/`caches` so the script captures the
 * exact `cache.addAll()` argument. It then checks:
 * - the app shell (every `_app/immutable/*` file preloaded by build/index.html,
 *   plus the manifest and icons) is precached;
 * - every lazily loaded route chunk (+ its transitive imports) is precached, so
 *   all pages keep working offline;
 * - the heavy PDF/DOCX vendor chunks and the pdf.js worker are NOT precached
 *   (they fall through to the network-first cache-on-use path instead).
 *
 * Usage: pnpm build && node scripts/check-sw-precache.mjs [build-dir]
 * (Assumes a root-based build; BASE_PATH is unset, as in the release builds.)
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname, "..");
const buildDir = resolve(process.argv[2] ?? join(root, "build"));
const clientManifestPath = join(
  root,
  ".svelte-kit/output/client/.vite/manifest.json",
);

const handlers = new Map();
let precache = null;

globalThis.location = { pathname: "/" };
globalThis.self = {
  addEventListener(type, handler) {
    handlers.set(type, handler);
  },
  location: { origin: "https://friday.test" },
  registration: { scope: "https://friday.test/" },
  clients: { claim: async () => {} },
};
const cacheStore = new Map();
const cache = {
  async addAll(paths) {
    precache = paths;
    for (const path of paths)
      cacheStore.set(path, new Response(`cached:${path}`));
  },
  async match(request) {
    const url =
      typeof request === "string"
        ? new URL(request, "https://friday.test")
        : new URL(request.url);
    return cacheStore.get(url.pathname);
  },
  async put(request, response) {
    cacheStore.set(new URL(request.url).pathname, response);
  },
};
globalThis.caches = {
  async open() {
    return cache;
  },
  async keys() {
    return ["friday-test"];
  },
  async delete() {
    return true;
  },
};

await import(
  `${pathToFileURL(join(buildDir, "service-worker.js")).href}?verify=${Date.now()}`
);

const install = handlers.get("install");
if (!install) throw new Error("service worker has no install handler");
await new Promise((done, fail) => {
  const event = { waitUntil: (promise) => promise.then(done, fail) };
  install(event);
});
if (!precache) throw new Error("install handler never called cache.addAll()");

const precached = new Set(precache);
const errors = [];

/** @param {string} path */
const fileSize = (path) => {
  const file = join(buildDir, path.replace(/^\/+/, ""));
  return existsSync(file) ? statSync(file).size : 0;
};
const sum = (paths) =>
  [...paths].reduce((total, path) => total + fileSize(path), 0);
const format = (bytes) =>
  `${bytes.toLocaleString("en-US")} B (${(bytes / 1024).toFixed(0)} KiB)`;

// ── Shell: everything index.html preloads, plus the web manifest and icons ──
const indexHtml = await readFile(join(buildDir, "index.html"), "utf8");
const shell = new Set(
  [...indexHtml.matchAll(/(?:href|src)="(\/[^"]+)"/g)]
    .map((match) => match[1])
    .filter((path) => path.startsWith("/_app/immutable/")),
);
for (const path of [
  "/manifest.webmanifest",
  "/favicon.png",
  "/apple-touch-icon.png",
  "/pwa-192.png",
  "/pwa-512.png",
  "/maskable-512.png",
  "/logo.png",
]) {
  shell.add(path);
}
for (const path of shell) {
  if (!precached.has(path)) errors.push(`shell file missing: ${path}`);
}
for (const path of precache) {
  if (!existsSync(join(buildDir, path.replace(/^\/+/, "")))) {
    errors.push(`precache entry has no build file: ${path}`);
  }
}

// ── Route chunks: dynamic entries from the client build manifest, plus
// their transitive JS imports and CSS ──
const clientManifest = JSON.parse(await readFile(clientManifestPath, "utf8"));
const routeChunks = Object.entries(clientManifest).filter(
  ([id, chunk]) => chunk.isDynamicEntry && /^src\/routes\/.*\.svelte$/.test(id),
);
const routeFiles = new Set();
const visit = (key) => {
  const chunk = clientManifest[key];
  if (!chunk?.file || routeFiles.has(chunk.file)) return;
  routeFiles.add(chunk.file);
  for (const css of chunk.css ?? []) routeFiles.add(css);
  for (const imported of chunk.imports ?? []) visit(imported);
};
for (const [id] of routeChunks) visit(id);
for (const file of routeFiles) {
  if (!precached.has(`/${file}`)) errors.push(`route file missing: /${file}`);
}

// ── Heavy lazy libraries: emitted, but deliberately not precached ──
const heavyPattern = /vendor-(?:pdf|docx)|pdf\.worker\.min\./;
const heavyFiles = [...precached, ...allImmutableFiles()]
  .filter((path, index, all) => all.indexOf(path) === index)
  .filter((path) => heavyPattern.test(path));
const heavyPrecached = heavyFiles.filter((path) => precached.has(path));
for (const path of heavyPrecached) {
  errors.push(`heavy lazy file unexpectedly precached: ${path}`);
}

/** @returns {string[]} */
function allImmutableFiles() {
  /** @type {string[]} */
  const found = [];
  const walk = (dir) => {
    for (const entry of readdirSync(join(buildDir, dir), {
      withFileTypes: true,
    })) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(path);
      else found.push(`/${path}`);
    }
  };
  if (existsSync(join(buildDir, "_app/immutable"))) walk("_app/immutable");
  return found;
}

const excludedHeavy = heavyFiles.filter((path) =>
  existsSync(join(buildDir, path)),
);
const totalImmutable = new Set(allImmutableFiles());

// ── Runtime behaviour: run the built fetch handler against the stub cache ──
/** @param {string} path @param {RequestMode} [mode] */
const dispatch = async (path, mode = "same-origin") => {
  /** @type {Promise<Response> | undefined} */
  let result;
  const handler = handlers.get("fetch");
  if (!handler) throw new Error("service worker has no fetch handler");
  handler({
    request: { method: "GET", url: `https://friday.test${path}`, mode },
    /** @param {Promise<Response>} promise */
    respondWith(promise) {
      result = promise;
    },
  });
  return result;
};
/** @param {boolean} ok @param {string} message */
const check = (ok, message) => {
  if (!ok) errors.push(message);
};
const offline = async () => {
  throw new TypeError("offline");
};
/** @param {string} body */
const onlineResponse = (body) => {
  const response = new Response(body, { status: 200 });
  // The worker only caches `response.type === "basic"` responses.
  Object.defineProperty(response, "type", { value: "basic" });
  return response;
};

const shellEntry = precache.find((path) => path.includes("/entry/app."));
if (!shellEntry) throw new Error("no app entry chunk in the precache");
globalThis.fetch = offline;
const shellHit = await dispatch(shellEntry);
check(
  (await shellHit?.text()) === `cached:${shellEntry}`,
  "precached shell was not served from cache while offline",
);

const heavyEntry = excludedHeavy.find((path) =>
  /vendor-(?:pdf|docx)/.test(path),
);
if (heavyEntry) {
  globalThis.fetch = async () => onlineResponse("heavy-code");
  const first = await dispatch(heavyEntry);
  check(
    (await first?.text()) === "heavy-code",
    "excluded heavy chunk did not load online",
  );
  check(
    cacheStore.has(heavyEntry),
    "excluded heavy chunk was not cached on first use",
  );
  globalThis.fetch = offline;
  const second = await dispatch(heavyEntry);
  check(
    (await second?.text()) === "heavy-code",
    "excluded heavy chunk was not served from cache when offline after first use",
  );
}

globalThis.fetch = async () => onlineResponse("shell-html");
await dispatch("/", "navigate");
globalThis.fetch = offline;
const fallback = await dispatch("/grades", "navigate");
check(
  (await fallback?.text()) === "shell-html",
  "offline navigation did not fall back to the cached app shell",
);

console.log(`Service worker: ${join(buildDir, "service-worker.js")}`);
console.log(`Precache: ${precache.length} files, ${format(sum(precache))}`);
console.log(
  `All immutable output: ${totalImmutable.size} files, ${format(sum(totalImmutable))}`,
);
if (excludedHeavy.length > 0) {
  console.log(
    `Not precached: ${excludedHeavy.join(", ")} (${format(sum(excludedHeavy))})`,
  );
} else {
  console.log("No PDF/DOCX vendor chunks in this build (native build).");
}
console.log(`Route files checked (JS + CSS): ${routeFiles.size}`);
console.log(`Shell files checked: ${shell.size}`);
console.log(`Precache entries: ${[...precache].join("\n  ")}`);

if (errors.length > 0) {
  console.error(`\nFAILED (${errors.length}):`);
  for (const error of errors) console.error(`- ${error}`);
  process.exit(1);
}
console.log(
  "\nOK: shell + route chunks precached; heavy PDF/DOCX libs excluded (network-first cache-on-use and offline shell fallback verified).",
);
