/**
 * Notification adapters for desktop (Tauri plugin) and web (Notification API).
 *
 * The shared engine only knows this small interface. Android deliberately has
 * no adapter here: Kotlin `SyncWorker` remains its only notifier. iOS has
 * none either: the Tauri notification plugin is excluded for iOS (see the
 * `cfg(not(target_os = "ios"))` gates in Cargo.toml/lib.rs) and Safari /
 * WKWebView expose no usable `Notification` constructor, so the factory
 * below returns the unsupported adapter there and the engine skips cleanly.
 */

import { isIOSApp, isIOSDevice } from "./backend.ts";
import type { NotifyEvent } from "./notify-diff.ts";

export type NotifyPermission = NotificationPermission | "unsupported";

export interface NotifyTarget {
  page: string;
  type: string;
  id?: string;
}

export interface NotifyShowResult {
  shown: boolean;
  reason?: "permission" | "unsupported" | "error";
  error?: string;
}

export interface NotifyAdapter {
  platform: "desktop" | "web" | "unsupported";
  permission(): Promise<NotifyPermission>;
  /** Must only be called from a user gesture (Settings button). */
  request(): Promise<NotifyPermission>;
  show(event: NotifyEvent): Promise<NotifyShowResult>;
  /** Returns an unlisten/cleanup function. */
  onActivate(handler: (target: NotifyTarget) => void): Promise<() => void>;
}

/** True for the Android app (Tauri webview), never for Chrome on Android. */
export function isAndroidTauri(host: unknown = globalThis): boolean {
  const w = host as { __TAURI__?: unknown; navigator?: { userAgent?: string } };
  const nav =
    w?.navigator ?? (typeof navigator !== "undefined" ? navigator : undefined);
  return !!w?.__TAURI__ && /Android/i.test(nav?.userAgent ?? "");
}

/**
 * True for the iOS app (Tauri webview), never for Safari — mirror of
 * `isAndroidTauri`. The canonical implementation lives in backend.ts
 * (`isIOSApp`), next to the device-wide `isIOSDevice` the factory uses.
 */
export function isIOSTauri(host: unknown = globalThis): boolean {
  return isIOSApp(host);
}

/** True inside a Tauri webview (desktop or Android). */
function isTauri(host: unknown = globalThis): boolean {
  return !!(host as { __TAURI__?: unknown } | undefined)?.__TAURI__;
}

function unsupportedAdapter(): NotifyAdapter {
  return {
    platform: "unsupported",
    async permission() {
      return "unsupported";
    },
    async request() {
      return "unsupported";
    },
    async show() {
      return { shown: false, reason: "unsupported" };
    },
    async onActivate() {
      return () => {};
    },
  };
}

// ─── Web adapter ────────────────────────────────────────────────────────────

interface WebNotificationInstance {
  onclick: ((this: unknown, ev: unknown) => void) | null;
  close?: () => void;
}

interface WebNotificationCtor {
  permission?: string;
  requestPermission?: () => Promise<string>;
  new (
    title: string,
    options?: Record<string, unknown>,
  ): WebNotificationInstance;
}

interface WebRegistration {
  showNotification(
    title: string,
    options?: Record<string, unknown>,
  ): Promise<void>;
}

interface WebServiceWorkerLike {
  ready?: Promise<WebRegistration>;
  addEventListener?: (type: string, listener: (event: any) => void) => void;
  removeEventListener?: (type: string, listener: (event: any) => void) => void;
}

export interface WebAdapterOptions {
  notification?: WebNotificationCtor | null;
  serviceWorker?: WebServiceWorkerLike | null;
  focusWindow?: () => void;
  /** Test hook for `setTimeout`; unused normally. */
  now?: () => number;
}

export function createWebAdapter(opts: WebAdapterOptions = {}): NotifyAdapter {
  const NotificationCtor =
    opts.notification === undefined
      ? ((globalThis as { Notification?: WebNotificationCtor }).Notification ??
        null)
      : opts.notification;
  const serviceWorker =
    opts.serviceWorker === undefined
      ? ((
          globalThis as { navigator?: { serviceWorker?: WebServiceWorkerLike } }
        ).navigator?.serviceWorker ?? null)
      : opts.serviceWorker;
  const focusWindow =
    opts.focusWindow ??
    (() => {
      try {
        (globalThis as { window?: { focus?: () => void } }).window?.focus?.();
      } catch {
        // focus is best effort
      }
    });

  let handler: ((target: NotifyTarget) => void) | null = null;
  let swListener: ((event: any) => void) | null = null;

  /** Dev browsers can have `serviceWorker` but no active registration. */
  function waitForRegistration(
    ready: Promise<WebRegistration>,
    ms = 800,
  ): Promise<WebRegistration | null> {
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve(null);
      }, ms);
      ready.then(
        (registration) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(registration);
        },
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(null);
        },
      );
    });
  }

  async function permission(): Promise<NotifyPermission> {
    const p = NotificationCtor?.permission;
    if (p === "granted" || p === "denied" || p === "default") return p;
    return "unsupported";
  }

  function activate(target: NotifyTarget) {
    handler?.(target);
  }

  return {
    platform: "web",
    permission,
    async request() {
      if (!NotificationCtor?.requestPermission) return "unsupported";
      try {
        const p = await NotificationCtor.requestPermission();
        if (p === "granted" || p === "denied" || p === "default") return p;
        return "default";
      } catch {
        return "denied";
      }
    },
    async show(event) {
      if ((await permission()) !== "granted" || !NotificationCtor) {
        return { shown: false, reason: "permission" };
      }
      const target: NotifyTarget = {
        page: event.page,
        type: event.type,
        id: event.id,
      };
      const data = {
        page: event.page,
        type: event.type,
        id: event.id,
      };
      // Prefer the service worker: its notification survives the page and its
      // click is handled by the `notificationclick` fallback in service-worker.js.
      if (serviceWorker?.ready) {
        try {
          const registration = await waitForRegistration(serviceWorker.ready);
          if (!registration) throw new Error("geen actieve service worker");
          await registration.showNotification(event.title, {
            body: event.body,
            tag: `friday-${event.type}`,
            data,
            renotify: false,
          });
          return { shown: true };
        } catch {
          // No active SW (dev) or showNotification unsupported: fall through.
        }
      }
      try {
        const notification = new NotificationCtor(event.title, {
          body: event.body,
          tag: `friday-${event.type}`,
        });
        notification.onclick = () => {
          focusWindow();
          activate(target);
          notification.close?.();
        };
        return { shown: true };
      } catch (e) {
        return { shown: false, reason: "error", error: String(e) };
      }
    },
    async onActivate(next) {
      handler = next;
      if (serviceWorker?.addEventListener && !swListener) {
        swListener = (event: any) => {
          const data = event?.data;
          if (data?.type !== "friday-notification-click") return;
          if (typeof data.page !== "string" || !data.page) return;
          activate({
            page: data.page,
            type:
              typeof data.notificationType === "string"
                ? data.notificationType
                : "calendar",
            id: typeof data.id === "string" ? data.id : undefined,
          });
        };
        serviceWorker.addEventListener("message", swListener);
      }
      return () => {
        handler = null;
        if (serviceWorker?.removeEventListener && swListener) {
          serviceWorker.removeEventListener("message", swListener);
          swListener = null;
        }
      };
    },
  };
}

// ─── Desktop adapter (Tauri) ────────────────────────────────────────────────

interface DesktopNotificationEvent {
  actionId: string;
  notification?: { extra?: Record<string, unknown> } | null;
}

export interface DesktopPluginApi {
  isPermissionGranted(): Promise<boolean>;
  requestPermission(): Promise<string>;
  sendNotification(options: Record<string, unknown>): void;
  onAction?(
    cb: (event: DesktopNotificationEvent) => void,
  ): Promise<DesktopCleanup>;
}

interface DesktopPluginListener {
  unregister(): Promise<void>;
}

type DesktopCleanup = (() => void) | DesktopPluginListener;

function asCleanup(value: DesktopCleanup): () => void {
  if (typeof value === "function") return value;
  return () => {
    void value.unregister().catch(() => {});
  };
}

export interface DesktopWindowApi {
  show(): Promise<void>;
  unminimize(): Promise<void>;
  setFocus(): Promise<void>;
  onFocusChanged?(
    cb: (event: { payload: boolean }) => void,
  ): Promise<DesktopCleanup>;
}

export interface DesktopAdapterOptions {
  plugin?: DesktopPluginApi;
  window?: DesktopWindowApi;
  now?: () => number;
}

function targetFromExtra(
  extra: Record<string, unknown> | null | undefined,
  fallback?: NotifyTarget | null,
): NotifyTarget | null {
  if (!extra) return fallback ?? null;
  const page = typeof extra.page === "string" ? extra.page : "";
  if (!page) return fallback ?? null;
  const type = typeof extra.type === "string" ? extra.type : "notification";
  const id =
    typeof extra.id === "string"
      ? extra.id
      : typeof extra.id === "number"
        ? String(extra.id)
        : undefined;
  return { page, type, id };
}

export function createDesktopAdapter(
  opts: DesktopAdapterOptions = {},
): NotifyAdapter {
  const now = opts.now ?? Date.now;
  let pluginPromise: Promise<DesktopPluginApi | null> | null = null;
  let windowPromise: Promise<DesktopWindowApi | null> | null = null;
  let lastTarget: NotifyTarget | null = null;
  let lastShownAt = 0;
  let actionHandledAt = 0;

  function plugin(): Promise<DesktopPluginApi | null> {
    if (opts.plugin) return Promise.resolve(opts.plugin);
    if (!pluginPromise) {
      pluginPromise = import("@tauri-apps/plugin-notification")
        .then((mod) => mod as unknown as DesktopPluginApi)
        .catch((e) => {
          console.warn("[Notify] desktop notification plugin unavailable", e);
          return null;
        });
    }
    return pluginPromise;
  }

  function windowApi(): Promise<DesktopWindowApi | null> {
    if (opts.window) return Promise.resolve(opts.window);
    if (!windowPromise) {
      windowPromise = import("@tauri-apps/api/window")
        .then((mod) => {
          const win = mod.getCurrentWindow();
          return {
            show: () => win.show(),
            unminimize: () => win.unminimize(),
            setFocus: () => win.setFocus(),
            onFocusChanged: (cb) => win.onFocusChanged(cb),
          } satisfies DesktopWindowApi;
        })
        .catch((e) => {
          console.warn("[Notify] desktop window API unavailable", e);
          return null;
        });
    }
    return windowPromise;
  }

  async function focusWindow(): Promise<void> {
    try {
      const win = await windowApi();
      if (!win) return;
      await win.show();
      await win.unminimize();
      await win.setFocus();
    } catch (e) {
      console.warn("[Notify] could not focus window", e);
    }
  }

  async function permission(): Promise<NotifyPermission> {
    const api = await plugin();
    if (!api) return "unsupported";
    try {
      if (await api.isPermissionGranted()) return "granted";
    } catch {
      return "unsupported";
    }
    const webPermission = (
      globalThis as { Notification?: { permission?: string } }
    ).Notification?.permission;
    return webPermission === "denied" ? "denied" : "default";
  }

  return {
    platform: "desktop",
    permission,
    async request() {
      const api = await plugin();
      if (!api) return "unsupported";
      try {
        const p = await api.requestPermission();
        if (p === "granted" || p === "denied" || p === "default") return p;
        return "default";
      } catch {
        return "denied";
      }
    },
    async show(event) {
      if ((await permission()) !== "granted") {
        return { shown: false, reason: "permission" };
      }
      const api = await plugin();
      if (!api) return { shown: false, reason: "unsupported" };
      const target: NotifyTarget = {
        page: event.page,
        type: event.type,
        id: event.id,
      };
      lastTarget = target;
      lastShownAt = now();
      try {
        api.sendNotification({
          title: event.title,
          body: event.body,
          autoCancel: true,
          group: `friday-${event.type}`,
          extra: {
            page: event.page,
            type: event.type,
            id: event.id,
          },
        });
        return { shown: true };
      } catch (e) {
        return { shown: false, reason: "error", error: String(e) };
      }
    },
    async onActivate(handler) {
      const api = await plugin();
      const cleanups: Array<() => void> = [];
      if (api?.onAction) {
        try {
          cleanups.push(
            asCleanup(
              await api.onAction((event) => {
                if (event.actionId !== "tap") return;
                const target =
                  targetFromExtra(event.notification?.extra, lastTarget) ??
                  null;
                if (!target) return;
                actionHandledAt = now();
                lastTarget = null;
                void focusWindow();
                handler(target);
              }),
            ),
          );
        } catch (e) {
          console.warn("[Notify] could not listen for notification actions", e);
        }
      }

      // Windows toasts moved to the Action Center may focus the app without
      // delivering onAction. Focus is the fallback: open the last page once,
      // shortly after a notification was shown.
      const win = await windowApi();
      if (win?.onFocusChanged) {
        try {
          cleanups.push(
            asCleanup(
              await win.onFocusChanged((event) => {
                if (!event.payload) return;
                if (!lastTarget) return;
                const age = now() - lastShownAt;
                const actionJustHandled = now() - actionHandledAt < 1000;
                if (age > 30_000 || actionJustHandled) return;
                const target = lastTarget;
                lastTarget = null;
                handler(target);
              }),
            ),
          );
        } catch (e) {
          console.warn("[Notify] could not listen for window focus", e);
        }
      }

      return () => {
        for (const cleanup of cleanups) {
          try {
            cleanup();
          } catch {
            // listeners may already be gone after a reload
          }
        }
      };
    },
  };
}

// ─── Factory used by the app and the API test buttons ───────────────────────

export function createDefaultNotifyAdapter(
  host: unknown = globalThis,
): NotifyAdapter {
  if (typeof window === "undefined") return unsupportedAdapter();
  if (isAndroidTauri(host)) return unsupportedAdapter();
  // iOS (app or Safari): no notification plugin and no Notification
  // constructor to fall back on, so the desktop/web adapters could never
  // show anything. Return the unsupported adapter like Android — every
  // caller already handles it (engine skips on non-granted permission,
  // Settings/test buttons report "unsupported" instead of pretending).
  if (isIOSDevice(host)) return unsupportedAdapter();
  if (isTauri(host)) return createDesktopAdapter();
  return createWebAdapter();
}

let defaultAdapter: NotifyAdapter | null = null;

/** Shared adapter instance so desktop focus/listener state is not duplicated. */
export function getDefaultNotifyAdapter(): NotifyAdapter {
  if (!defaultAdapter) defaultAdapter = createDefaultNotifyAdapter();
  return defaultAdapter;
}
