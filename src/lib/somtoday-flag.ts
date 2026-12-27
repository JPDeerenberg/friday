/**
 * Build-time opt-in for the Somtoday integration (plan v5 §1/§7).
 *
 * Off by default: `VITE_SOMTODAY=1` at build time (and the `somtoday` cargo
 * feature on desktop) enables the login UI. No runtime config is read.
 */

/** Pure env check so Node tests can exercise it without Vite's `import.meta.env`. */
export function somtodayEnabledFromEnv(env: unknown): boolean {
  if (!env || typeof env !== "object") return false;
  return (env as Record<string, unknown>).VITE_SOMTODAY === "1";
}

/** True only when the build opted in with `VITE_SOMTODAY=1`. */
export function isSomtodayEnabled(): boolean {
  // Direct `import.meta.env.VITE_SOMTODAY` access is required: Vite replaces
  // that exact expression in dev and build. Reading `import.meta` through a
  // local variable is NOT replaced in Vite dev (the flag stayed false).
  const value = import.meta.env?.VITE_SOMTODAY;
  return value === "1" || value === true;
}

/**
 * True inside the desktop Tauri runtime (not web/PWA, not Android/iOS).
 * The embedded Somtoday login window is desktop-only (Stage 2).
 */
export function isSomtodayDesktopHost(host: unknown = globalThis): boolean {
  const candidate = host as
    { __TAURI__?: unknown; navigator?: { userAgent?: string } } | undefined;
  if (!candidate?.__TAURI__) return false;
  const nav =
    candidate.navigator ??
    (typeof navigator !== "undefined" ? navigator : undefined);
  const ua = nav?.userAgent ?? "";
  return !/Android|iPhone|iPad|iPod/i.test(ua);
}
