// Tauri doesn't have a Node.js server to do proper SSR
// so we use adapter-static with a fallback to index.html to put the site in SPA mode
// See: https://svelte.dev/docs/kit/single-page-apps
// See: https://v2.tauri.app/start/frontend/sveltekit/ for more info
import adapter from "@sveltejs/adapter-static";

import { vitePreprocess } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vite";
import { sveltekit } from "@sveltejs/kit/vite";
import tailwindcss from "@tailwindcss/vite";
import process from "node:process";

const host = process.env.TAURI_DEV_HOST;
// Web dev: forward same-origin /api to the local web-api (default :3000).
// Harmless for Tauri dev — the desktop app never calls /api.
const webApiTarget = process.env.WEB_API_TARGET || "http://localhost:3000";

// Rolldown code-splitting groups for the heavy, lazily loaded web-only
// attachment libraries (AI PDF/DOCX text extraction). The group name becomes
// the chunk name, so the service worker can recognize these chunks and leave
// them out of the install-time precache (see `src/service-worker.js`). The
// pdf.js worker itself is emitted as `assets/pdf.worker.min.<hash>.mjs` — that
// name is already recognizable and does not need a group.
const VENDOR_GROUPS = [
  { name: "vendor-pdf", test: /node_modules[\\/]pdfjs-dist[\\/]/ },
  { name: "vendor-docx", test: /node_modules[\\/](?:mammoth|jszip)[\\/]/ },
];

/**
 * Keep Rolldown's codeSplitting group names in the client chunk filenames.
 *
 * SvelteKit's own Vite config hardcodes `chunks/[hash].js` for the client
 * build, which would hide the group names again. This plugin runs after it
 * (`configEnvironment` hooks run after every `config` hook) and only changes
 * the names of our vendor chunks; all other chunks keep the existing
 * hash-only filenames.
 */
function vendorChunkNames() {
  return {
    name: "friday-vendor-chunk-names",
    /**
     * @param {string} name
     * @param {import("vite").EnvironmentOptions} environment
     */
    configEnvironment(name, environment) {
      if (name !== "client") return;
      const output = environment.build?.rolldownOptions?.output;
      const chunkFileNames = Array.isArray(output)
        ? output[0]?.chunkFileNames
        : output?.chunkFileNames;
      const previous =
        /** @type {((chunk: { name: string }) => string) | undefined} */ (
          chunkFileNames
        );
      return {
        build: {
          rolldownOptions: {
            output: {
              /** @param {{ name: string }} chunk */
              chunkFileNames: (chunk) =>
                chunk.name.startsWith("vendor-")
                  ? `_app/immutable/chunks/${chunk.name}-[hash].js`
                  : (previous?.(chunk) ?? `_app/immutable/chunks/[hash].js`),
            },
          },
        },
      };
    },
  };
}

// https://vite.dev/config/
export default defineConfig(async () => ({
  // Compile-time flag: true for Tauri (desktop/Android) builds. The Tauri CLI
  // exports TAURI_ENV_PLATFORM to beforeBuildCommand. Used to drop web-only
  // chunks (pdfjs-dist, mammoth/jszip) from native builds.
  define: {
    __NATIVE_BUILD__: JSON.stringify(!!process.env.TAURI_ENV_PLATFORM),
  },

  plugins: [
    tailwindcss(),
    sveltekit({
      preprocess: vitePreprocess(),
      adapter: adapter({ fallback: "index.html" }),
      // SvelteKit auto-registers src/service-worker.js when
      // `serviceWorker.register` is true (the default). Native Tauri builds
      // run on a custom-protocol origin (tauri.localhost) where SW
      // registration is unverified noise, so disable registration only for
      // Tauri CLI builds (TAURI_ENV_PLATFORM is unset for plain web builds).
      // Web builds keep `register: true` exactly as before.
      serviceWorker: {
        register: process.env.TAURI_ENV_PLATFORM ? false : true,
      },
      // Subpath hosting is optional: set BASE_PATH when the static build is
      // served from a subdirectory (e.g. self-hosted Caddy under a path).
      // Default empty (root-based): Tauri, dev, and the GitHub Pages custom
      // domain fridayapp.nl all serve from root.
      paths: {
        base: process.env.BASE_PATH
          ? /** @type {`/${string}`} */ (process.env.BASE_PATH)
          : "",
      },
    }),
    vendorChunkNames(),
  ],

  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: VENDOR_GROUPS,
        },
      },
    },
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    // Listen on all interfaces so phones/tablets on the same Wi-Fi can
    // open the dev app (e.g. http://192.168.2.161:1420). Tauri dev is
    // unaffected — it connects via localhost anyway.
    host: "0.0.0.0",
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
    proxy: {
      "/api": {
        target: webApiTarget,
        changeOrigin: true,
      },
    },
  },
}));
