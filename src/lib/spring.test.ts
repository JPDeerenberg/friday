import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { makeSpring, SPRINGS } from "./spring.ts";

const peak = (f: (t: number) => number) =>
  Math.max(...Array.from({ length: 401 }, (_, i) => f(i / 400)));

describe("spring", () => {
  for (const [name, s] of Object.entries(SPRINGS)) {
    it(`${name} starts at 0 and ends at exactly 1`, () => {
      const f = makeSpring(s.stiffness, s.damping);
      assert.equal(f(0), 0);
      assert.equal(f(1), 1);
      assert.equal(f(-0.5), 0);
      assert.equal(f(2), 1);
    });
  }
  it("spatialFast bounces visibly (5-15 % overshoot)", () => {
    const p = peak(makeSpring(800, 0.6));
    assert.ok(p > 1.05 && p < 1.15, String(p));
  });
  it("spatial overshoots only a little (< 3 %)", () => {
    const p = peak(makeSpring(380, 0.8));
    assert.ok(p > 1.005 && p < 1.03, String(p));
  });
  it("effects never overshoot (colour / opacity must not)", () => {
    assert.ok(peak(makeSpring(1600, 1)) <= 1.0005);
  });
  it("effects is monotonic", () => {
    const f = makeSpring(1600, 1);
    for (let i = 1; i <= 100; i++) assert.ok(f(i / 100) >= f((i - 1) / 100));
  });
});
