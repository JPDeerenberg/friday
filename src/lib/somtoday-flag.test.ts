import test from "node:test";
import assert from "node:assert/strict";

import {
  isSomtodayDesktopHost,
  isSomtodayEnabled,
  somtodayEnabledFromEnv,
} from "./somtoday-flag.ts";

test("somtoday flag is off by default and only VITE_SOMTODAY=1 enables it", () => {
  assert.equal(somtodayEnabledFromEnv(undefined), false);
  assert.equal(somtodayEnabledFromEnv(null), false);
  assert.equal(somtodayEnabledFromEnv({}), false);
  assert.equal(somtodayEnabledFromEnv({ VITE_SOMTODAY: "0" }), false);
  assert.equal(somtodayEnabledFromEnv({ VITE_SOMTODAY: "true" }), false);
  assert.equal(somtodayEnabledFromEnv({ VITE_SOMTODAY: 1 }), false);
  assert.equal(somtodayEnabledFromEnv({ VITE_SOMTODAY: "1" }), true);
});

test("isSomtodayEnabled defaults to false in Node (no Vite env)", () => {
  assert.equal(isSomtodayEnabled(), false);
});

test("Somtoday login hook is desktop Tauri only, not web or mobile", () => {
  assert.equal(isSomtodayDesktopHost({}), false);
  assert.equal(
    isSomtodayDesktopHost({
      __TAURI__: {},
      navigator: { userAgent: "Mozilla/5.0 (X11; Linux x86_64)" },
    }),
    true,
  );
  assert.equal(
    isSomtodayDesktopHost({
      __TAURI__: {},
      navigator: { userAgent: "Mozilla/5.0 (Linux; Android 14)" },
    }),
    false,
  );
  assert.equal(
    isSomtodayDesktopHost({
      __TAURI__: {},
      navigator: { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)" },
    }),
    false,
  );
});
