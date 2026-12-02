/**
 * Model-profile parity: TS loader and Rust loader must resolve the same
 * profile for the shared cases. The Rust half of this fixture lives in
 * `src-tauri/src/ai/profile.rs` tests.
 */
import test from "node:test";
import assert from "node:assert";

import CASES from "../../shared/ai-spec/profile-cases.json" with { type: "json" };
import {
  downgrade,
  getProfile,
  pickProfile,
  profileNames,
} from "./ai-profile.ts";

test("shared profile cases resolve identically", () => {
  for (const c of CASES.cases) {
    assert.strictEqual(
      pickProfile(c.provider, c.model, c.setting).name,
      c.expected,
      `${c.provider}/${c.model} (${c.setting})`,
    );
  }
});

test("full profile reproduces today's context budget", () => {
  const p = getProfile("full");
  assert.strictEqual(p.historyTokens, 24000);
  assert.strictEqual(p.toolResultMaxChars, 6000);
  assert.strictEqual(p.turnMaxChars, 24000);
  assert.strictEqual(p.maxTokens, 8192);
});

test("lite and standard fit their input targets", () => {
  assert.strictEqual(getProfile("lite").inputTargetTokens, 2500);
  assert.strictEqual(getProfile("standard").inputTargetTokens, 10000);
  assert.ok(getProfile("lite").maxTools <= 5);
  assert.ok(getProfile("standard").maxTools <= 14);
  assert.strictEqual(getProfile("lite").tpm, 8000);
});

test("downgrade walks full → standard → lite and stops", () => {
  assert.strictEqual(downgrade(getProfile("full")).name, "standard");
  assert.strictEqual(downgrade(getProfile("standard")).name, "lite");
  assert.strictEqual(downgrade(getProfile("lite")).name, "lite");
});

test("every profile has sane defaults", () => {
  for (const name of profileNames()) {
    const p = getProfile(name);
    assert.ok(p.historyTokens > 0);
    assert.ok(p.toolResultMaxChars > 0);
    assert.ok(p.turnMaxChars >= p.toolResultMaxChars);
    assert.ok(p.maxTokens >= 256);
    assert.ok(p.maxRounds >= 8);
    assert.ok(p.temperature >= 0 && p.temperature <= 1);
  }
});
