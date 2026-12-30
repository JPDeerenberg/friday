/**
 * Adapter contract tests with fake Web Notifications and a fake Tauri plugin.
 * No network, no real OS notifications.
 *
 * Run: node --import ./src/lib/test-hooks-register.ts src/lib/notify-adapters.test.ts
 */
import test from "node:test";
import assert from "node:assert";

import {
  createDesktopAdapter,
  createIosAdapter,
  createWebAdapter,
  type DesktopPluginApi,
  type DesktopWindowApi,
  type NotifyTarget,
} from "./notify-adapters.ts";
import type { NotifyEvent } from "./notify-diff.ts";

const EVENT: NotifyEvent = {
  type: "message",
  title: "Nieuw bericht",
  body: "Mentor: rooster",
  page: "messages",
  id: "42",
};

class FakeNotification {
  static permission: string = "granted";
  static requestPermission = async () => FakeNotification.permission;
  static instances: FakeNotification[] = [];
  onclick: ((this: unknown, ev: unknown) => void) | null = null;
  closed = false;
  title: string;
  options: Record<string, unknown>;
  constructor(title: string, options: Record<string, unknown> = {}) {
    this.title = title;
    this.options = options;
    FakeNotification.instances.push(this);
  }
  close() {
    this.closed = true;
  }
}

function fakeWindowApi(events: {
  focused: Array<(event: { payload: boolean }) => void>;
  calls: string[];
}): DesktopWindowApi {
  return {
    async show() {
      events.calls.push("show");
    },
    async unminimize() {
      events.calls.push("unminimize");
    },
    async setFocus() {
      events.calls.push("focus");
    },
    async onFocusChanged(cb: (event: { payload: boolean }) => void) {
      events.focused.push(cb);
      return () => {
        events.focused = events.focused.filter((x) => x !== cb);
      };
    },
  };
}

test("web: permission and request map the Notification API", async () => {
  FakeNotification.permission = "default";
  const adapter = createWebAdapter({
    notification: FakeNotification as any,
    serviceWorker: null,
  });
  assert.equal(await adapter.permission(), "default");
  FakeNotification.permission = "granted";
  assert.equal(await adapter.request(), "granted");
  FakeNotification.permission = "denied";
  assert.equal(await adapter.permission(), "denied");
});

test("web: without Notification support the adapter is unsupported", async () => {
  const adapter = createWebAdapter({ notification: null, serviceWorker: null });
  assert.equal(await adapter.permission(), "unsupported");
  assert.deepEqual(await adapter.show(EVENT), {
    shown: false,
    reason: "permission",
  });
});

test("web: denied permission never shows a notification", async () => {
  FakeNotification.permission = "denied";
  FakeNotification.instances = [];
  const adapter = createWebAdapter({
    notification: FakeNotification as any,
    serviceWorker: null,
  });
  const result = await adapter.show(EVENT);
  assert.equal(result.shown, false);
  assert.equal(result.reason, "permission");
  assert.equal(FakeNotification.instances.length, 0);
});

test("web: prefers the service worker and forwards notification clicks", async () => {
  FakeNotification.permission = "granted";
  FakeNotification.instances = [];
  const shown: Array<Record<string, unknown>> = [];
  let messageListener: ((event: any) => void) | null = null;
  const serviceWorker = {
    ready: Promise.resolve({
      async showNotification(
        _title: string,
        options?: Record<string, unknown>,
      ) {
        shown.push(options ?? {});
      },
    }),
    addEventListener(type: string, listener: (event: any) => void) {
      if (type === "message") messageListener = listener;
    },
    removeEventListener() {
      messageListener = null;
    },
  };
  const adapter = createWebAdapter({
    notification: FakeNotification as any,
    serviceWorker,
  });
  const result = await adapter.show(EVENT);
  assert.equal(result.shown, true);
  assert.equal(FakeNotification.instances.length, 0);
  assert.deepEqual(shown[0].data, {
    page: "messages",
    type: "message",
    id: "42",
  });

  const targets: NotifyTarget[] = [];
  const cleanup = await adapter.onActivate((target) => targets.push(target));
  assert.ok(messageListener);
  const listener = messageListener as (event: any) => void;
  listener({
    data: {
      type: "friday-notification-click",
      page: "grades",
      notificationType: "grade",
      id: "9",
    },
  });
  assert.deepEqual(targets, [{ page: "grades", type: "grade", id: "9" }]);
  cleanup();
  assert.equal(messageListener, null);
});

test("web: falls back to a page Notification and focuses on click", async () => {
  FakeNotification.permission = "granted";
  FakeNotification.instances = [];
  let focused = 0;
  const adapter = createWebAdapter({
    notification: FakeNotification as any,
    serviceWorker: { ready: Promise.reject(new Error("no sw")) },
    focusWindow: () => {
      focused++;
    },
  });
  const targets: NotifyTarget[] = [];
  await adapter.onActivate((target) => targets.push(target));
  const result = await adapter.show(EVENT);
  assert.equal(result.shown, true);
  assert.equal(FakeNotification.instances.length, 1);
  const notification = FakeNotification.instances[0];
  assert.equal(notification.title, "Nieuw bericht");
  notification.onclick?.({});
  assert.equal(focused, 1);
  assert.deepEqual(targets, [{ page: "messages", type: "message", id: "42" }]);
  assert.equal(notification.closed, true);
});

test("desktop: permission request and sendNotification extra payload", async () => {
  let granted = false;
  const sent: Array<Record<string, unknown>> = [];
  const plugin: DesktopPluginApi = {
    async isPermissionGranted() {
      return granted;
    },
    async requestPermission() {
      granted = true;
      return "granted";
    },
    sendNotification(options) {
      sent.push(options);
    },
  };
  const adapter = createDesktopAdapter({ plugin });
  assert.equal(await adapter.permission(), "default");
  assert.equal(await adapter.request(), "granted");
  assert.equal(await adapter.permission(), "granted");
  assert.equal((await adapter.show(EVENT)).shown, true);
  assert.equal(sent[0].title, "Nieuw bericht");
  assert.equal(sent[0].body, "Mentor: rooster");
  assert.deepEqual(sent[0].extra, {
    page: "messages",
    type: "message",
    id: "42",
  });
});

test("desktop: onAction focuses the window and navigates", async () => {
  const windowEvents: {
    focused: Array<(event: { payload: boolean }) => void>;
    calls: string[];
  } = { focused: [], calls: [] };
  const win = fakeWindowApi(windowEvents);
  let actionListener: any = null;
  const plugin: DesktopPluginApi = {
    async isPermissionGranted() {
      return true;
    },
    async requestPermission() {
      return "granted";
    },
    sendNotification() {},
    async onAction(cb) {
      actionListener = cb;
      return () => {
        actionListener = null;
      };
    },
  };
  const adapter = createDesktopAdapter({ plugin, window: win });
  const targets: NotifyTarget[] = [];
  const cleanup = await adapter.onActivate((target) => targets.push(target));
  await adapter.show(EVENT);
  const listener = actionListener as (event: any) => void;
  listener({
    actionId: "tap",
    notification: {
      extra: { page: "grades", type: "grade", id: 12 },
    },
  });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(targets, [{ page: "grades", type: "grade", id: "12" }]);
  assert.deepEqual(windowEvents.calls, ["show", "unminimize", "focus"]);
  cleanup();
});

test("desktop: focus is the fallback when no action is delivered", async () => {
  const windowEvents: {
    focused: Array<(event: { payload: boolean }) => void>;
    calls: string[];
  } = { focused: [], calls: [] };
  const win = fakeWindowApi(windowEvents);
  const plugin: DesktopPluginApi = {
    async isPermissionGranted() {
      return true;
    },
    async requestPermission() {
      return "granted";
    },
    sendNotification() {},
    async onAction() {
      return () => {};
    },
  };
  const adapter = createDesktopAdapter({ plugin, window: win });
  const targets: NotifyTarget[] = [];
  await adapter.onActivate((target) => targets.push(target));
  await adapter.show({ ...EVENT, page: "assignments", type: "deadline" });
  windowEvents.focused[0]({ payload: true });
  assert.deepEqual(targets, [
    { page: "assignments", type: "deadline", id: "42" },
  ]);
  // The fallback is consumed once.
  windowEvents.focused[0]({ payload: true });
  assert.equal(targets.length, 1);
});

test("desktop: a rejected sendNotification is reported as an error, not success", async () => {
  const plugin: DesktopPluginApi = {
    async isPermissionGranted() {
      return true;
    },
    async requestPermission() {
      return "granted";
    },
    async sendNotification() {
      throw new Error("notification daemon unreachable");
    },
  };
  const adapter = createDesktopAdapter({ plugin });
  const result = await adapter.show(EVENT);
  assert.equal(result.shown, false);
  assert.equal(result.reason, "error");
  assert.match(result.error ?? "", /daemon unreachable/);
});

test("desktop: a rejected permission check is an error, not a silent refusal", async () => {
  let sent = 0;
  const plugin: DesktopPluginApi = {
    async isPermissionGranted() {
      throw new Error("notification.is_permission_granted not allowed");
    },
    async requestPermission() {
      throw new Error("notification.request_permission not allowed");
    },
    sendNotification() {
      sent++;
    },
  };
  const adapter = createDesktopAdapter({ plugin });
  assert.equal(await adapter.permission(), "unsupported");
  const result = await adapter.show(EVENT);
  assert.equal(result.shown, false);
  assert.equal(result.reason, "error");
  assert.match(result.error ?? "", /not allowed/);
  assert.equal(sent, 0);
});

test("desktop: denied permission does not call sendNotification", async () => {
  let sent = 0;
  const plugin: DesktopPluginApi = {
    async isPermissionGranted() {
      return false;
    },
    async requestPermission() {
      return "denied";
    },
    sendNotification() {
      sent++;
    },
  };
  const adapter = createDesktopAdapter({ plugin });
  const result = await adapter.show(EVENT);
  assert.equal(result.shown, false);
  assert.equal(result.reason, "permission");
  assert.equal(sent, 0);
});

test("desktop: PluginListener objects are unregistered on cleanup", async () => {
  let unregistered = 0;
  const plugin: DesktopPluginApi = {
    async isPermissionGranted() {
      return true;
    },
    async requestPermission() {
      return "granted";
    },
    sendNotification() {},
    async onAction() {
      return {
        async unregister() {
          unregistered++;
        },
      };
    },
  };
  const adapter = createDesktopAdapter({ plugin });
  const cleanup = await adapter.onActivate(() => {});
  cleanup();
  assert.equal(unregistered, 1);
});

test("ios: granted adapter sends through the plugin with target extra", async () => {
  const sent: Array<Record<string, unknown>> = [];
  const adapter = createIosAdapter({
    plugin: {
      async isPermissionGranted() {
        return true;
      },
      async requestPermission() {
        return "granted";
      },
      async sendNotification(options) {
        sent.push(options);
      },
    },
  });
  assert.equal(adapter.platform, "ios");
  assert.equal(await adapter.permission(), "granted");
  const result = await adapter.show(EVENT);
  assert.deepEqual(result, { shown: true });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].title, "Nieuw bericht");
  assert.deepEqual(sent[0].extra, {
    page: "messages",
    type: "message",
    id: "42",
  });
});

test("ios: denied permission skips send and errors are reported", async () => {
  let sent = 0;
  const denied = createIosAdapter({
    plugin: {
      async isPermissionGranted() {
        return false;
      },
      async requestPermission() {
        return "denied";
      },
      async sendNotification() {
        sent++;
      },
    },
  });
  assert.equal(await denied.request(), "denied");
  const skipped = await denied.show(EVENT);
  assert.deepEqual(skipped, { shown: false, reason: "permission" });
  assert.equal(sent, 0);

  const failing = createIosAdapter({
    plugin: {
      async isPermissionGranted() {
        return true;
      },
      async requestPermission() {
        return "granted";
      },
      async sendNotification() {
        throw new Error("schedule rejected");
      },
    },
  });
  const failed = await failing.show(EVENT);
  assert.equal(failed.shown, false);
  assert.equal(failed.reason, "error");
  assert.match(failed.error ?? "", /schedule rejected/);
});
