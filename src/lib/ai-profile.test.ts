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
  profileForLayout,
  profileNames,
  toolLayout,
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

test("shared layout cases resolve identically", () => {
  for (const c of CASES.layoutCases) {
    assert.strictEqual(
      toolLayout(c.provider, c.baseUrl, c.profile),
      c.expected,
      `${c.provider}/${c.baseUrl} (${c.profile})`,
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

test("lite uses the compact budget values", () => {
  const p = getProfile("lite");
  assert.strictEqual(p.inputTargetTokens, 7500);
  assert.strictEqual(p.historyTokens, 2000);
  assert.strictEqual(p.toolResultMaxChars, 3000);
  assert.strictEqual(p.turnMaxChars, 9000);
  assert.strictEqual(p.maxTokens, 1536);
  assert.ok(p.maxTools <= 5);
  assert.strictEqual(p.tpm, 8000);
  assert.strictEqual(getProfile("standard").inputTargetTokens, 10000);
  assert.ok(getProfile("standard").maxTools <= 14);
});

test("compact layout uses lite budgets whatever the AI mode", () => {
  for (const mode of ["standard", "full"] as const) {
    const chosen = pickProfile("groq", "llama-3.3-70b-versatile", mode);
    const layout = toolLayout(
      "groq",
      "https://api.groq.com/openai/v1",
      chosen.name,
    );
    assert.strictEqual(layout, "compact");
    const effective = profileForLayout(chosen, layout);
    assert.strictEqual(effective.name, "lite");
    assert.strictEqual(effective.inputTargetTokens, 7500);
    assert.strictEqual(effective.maxTokens, 1536);
  }
  const full = pickProfile("openai", "gpt-4.1", "full");
  assert.strictEqual(profileForLayout(full, "full").name, "full");
  assert.strictEqual(profileForLayout(full, "full").maxTokens, 8192);
});

test("groq host match is exact and safe against substring hosts", () => {
  assert.strictEqual(
    toolLayout("openai", "https://api.groq.com/openai/v1", "standard"),
    "compact",
  );
  assert.strictEqual(
    toolLayout("openai", "api.groq.com/openai/v1", "standard"),
    "compact",
  );
  assert.strictEqual(
    toolLayout("openai", "https://evil.com/api.groq.com/openai/v1", "standard"),
    "full",
  );
  assert.strictEqual(
    toolLayout("openai", "https://api.groq.com.evil.com/v1", "standard"),
    "full",
  );
});

test("mini models are no longer downgraded automatically", () => {
  assert.strictEqual(
    pickProfile("openai", "gpt-4.1-mini", "auto").name,
    "standard",
  );
  assert.strictEqual(pickProfile("openai", "gpt-oss-20b", "auto").name, "lite");
  assert.strictEqual(
    pickProfile("openai", "gpt-oss-120b", "auto").name,
    "standard",
  );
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
