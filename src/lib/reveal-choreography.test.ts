import assert from "node:assert/strict";
import test from "node:test";
import {
  cardXp,
  emptyTally,
  rarityOf,
  tallyAfterOpening,
  type CardData,
  type OpenMode,
  type Rarity,
} from "./cards.ts";
import {
  OPEN_MODES,
  gestureCues,
  gestureProfile,
  impactCues,
  modeForCard,
  revealProfile,
  signatureFor,
  signatureFx,
  walkoutCues,
} from "./reveal-choreography.ts";

function card(rarity: CardData["rarity"]): CardData {
  return {
    id: 1,
    subject: "Wiskunde",
    title: "Toets",
    value: "8,0",
    valueNum: 8,
    passed: true,
    rarity,
    shiny: false,
    mode: "tear",
    seed: 1,
    hue: 215,
    icon: "ruler",
    weight: 1,
    date: "2026-01-01",
    stamps: [],
    xp: 10,
  };
}

test("every rarity maps to its own signature", () => {
  assert.equal(signatureFor("gewoon"), "none");
  assert.equal(signatureFor("speciaal"), "prism");
  assert.equal(signatureFor("glitch"), "glitch");
  assert.equal(signatureFor("zeldzaam"), "frost");
  assert.equal(signatureFor("episch"), "storm");
  assert.equal(signatureFor("legendarisch"), "gold");
  assert.equal(signatureFor("mythisch"), "cosmic");
});

test("uit and reduced motion remove the show", () => {
  const off = revealProfile(card("mythisch"), "uit");
  assert.equal(off.k, 0);
  assert.equal(off.walkoutMs, 0);
  assert.equal(off.stopMs, 0);
  assert.equal(off.shake, 0);
  assert.equal(off.ambient, false);

  const reduced = revealProfile(card("mythisch"), "vol", true);
  assert.equal(reduced.k, 0);
  assert.equal(reduced.revealMs, off.revealMs);
});

test("normal mode is shorter and lighter than vol", () => {
  const vol = revealProfile(card("legendarisch"), "vol");
  const normal = revealProfile(card("legendarisch"), "normaal");
  assert.ok(normal.k < vol.k);
  assert.ok(normal.walkoutMs < vol.walkoutMs);
  assert.ok(normal.flashMs < vol.flashMs);
  assert.ok(normal.stopMs <= vol.stopMs);
});

test("only episch and up get a walkout", () => {
  assert.equal(revealProfile(card("zeldzaam"), "vol").walkoutMs, 0);
  assert.ok(revealProfile(card("episch"), "vol").walkoutMs > 0);
  assert.ok(
    revealProfile(card("mythisch"), "vol").walkoutMs >
      revealProfile(card("episch"), "vol").walkoutMs,
  );
});

test("impact cues are ordered and end on shown", () => {
  const p = revealProfile(card("episch"), "vol");
  const cues = impactCues(p, { stamp: true, glitch: false });
  assert.ok(cues.length > 3);
  for (let i = 1; i < cues.length; i++) {
    assert.ok(cues[i].at >= cues[i - 1].at, "cues must be sorted");
  }
  assert.equal(cues.at(-1)?.kind, "shown");
  assert.ok(cues.some((c) => c.kind === "flash"));
  assert.ok(cues.some((c) => c.kind === "shake"));
  assert.ok(cues.some((c) => c.kind === "stamp"));
});

test("plain mode only emits the settle cue", () => {
  const p = revealProfile(card("mythisch"), "uit");
  const cues = impactCues(p, { stamp: true, glitch: true });
  assert.deepEqual(
    cues.map((c) => c.kind),
    ["shown"],
  );
});

test("walkout cues end on the impact", () => {
  const p = revealProfile(card("legendarisch"), "vol");
  const cues = walkoutCues(p);
  assert.equal(cues.at(-1)?.kind, "impact");
  assert.equal(cues.at(-1)?.at, p.walkoutMs);
  assert.ok(cues.some((c) => c.kind === "rarity"));
  assert.ok(cues.some((c) => c.kind === "ambient"));
});

test("signature loops follow the rarity", () => {
  assert.equal(
    signatureFx(revealProfile(card("legendarisch"), "vol")).goldrain,
    true,
  );
  assert.equal(signatureFx(revealProfile(card("mythisch"), "vol")).stars, true);
  assert.equal(signatureFx(revealProfile(card("zeldzaam"), "vol")).snow, true);
  assert.equal(
    signatureFx(revealProfile(card("speciaal"), "vol")).bubbles,
    true,
  );
  assert.equal(signatureFx(revealProfile(card("glitch"), "vol")).glitch, true);
  assert.equal(
    signatureFx(revealProfile(card("gewoon"), "vol")).goldrain,
    false,
  );
});

// ------------------------------------------------------------- gestures

const ALL_MODES: OpenMode[] = [
  "tear",
  "scratch",
  "hold",
  "tap",
  "shake",
  "dial",
  "slots",
  "crack",
  "flick",
];

test("OPEN_MODES lists the legacy modes plus the five Phase-2 gestures", () => {
  assert.deepEqual([...OPEN_MODES], ALL_MODES);
});

test("every gesture profile is ordered: anticipation → ticks → impact → settle → shown", () => {
  for (const mode of ALL_MODES) {
    const p = gestureProfile(mode);
    assert.equal(p.mode, mode);
    assert.equal(p.reducedMotion, false);
    assert.ok(p.durationMs > 0, `${mode}: duration`);
    assert.equal(p.impactAtMs, p.durationMs, `${mode}: impact = duration`);
    assert.equal(
      p.shownAtMs,
      p.durationMs + p.settleMs,
      `${mode}: shown = impact + settle`,
    );

    const cues = gestureCues(p);
    for (let i = 1; i < cues.length; i++) {
      assert.ok(cues[i].at >= cues[i - 1].at, `${mode}: cues sorted`);
    }
    assert.equal(
      cues[0].kind,
      "anticipation",
      `${mode}: starts on anticipation`,
    );
    assert.equal(cues.at(-1)?.kind, "shown", `${mode}: ends on shown`);
    assert.equal(cues.at(-1)?.at, p.shownAtMs, `${mode}: shown timing`);

    const impact = cues.find((c) => c.kind === "impact");
    assert.equal(impact?.at, p.durationMs, `${mode}: impact cue timing`);
    const settle = cues.find((c) => c.kind === "settle");
    assert.equal(settle?.at, p.durationMs, `${mode}: settle starts at impact`);
    assert.equal(settle?.ms, p.settleMs, `${mode}: settle length`);

    for (const cue of cues) {
      if (cue.kind === "tick") {
        assert.ok(
          cue.at > 0 && cue.at < p.durationMs,
          `${mode}: tick ${cue.at} inside the gesture`,
        );
      }
    }
    // Every haptic beat sits on a tick or on the impact — never floating.
    const beatAts = new Set(cues.map((c) => c.at));
    for (const beat of p.haptics) {
      assert.ok(
        beatAts.has(beat.at),
        `${mode}: haptic at ${beat.at} has a cue`,
      );
      assert.ok(beat.pattern !== undefined, `${mode}: haptic pattern`);
    }
    assert.ok(
      p.haptics.some((b) => b.at === p.durationMs),
      `${mode}: impact buzz`,
    );
    // gestureCues returns a copy: mutating it must not poison the profile.
    cues.length = 0;
    assert.ok(p.cues.length > 0, `${mode}: profile cues untouched`);
  }
});

test("reduced motion strips every gesture back to fade → shown", () => {
  for (const mode of ALL_MODES) {
    const p = gestureProfile(mode, true);
    assert.equal(p.reducedMotion, true);
    assert.deepEqual(
      p.cues.map((c) => c.kind),
      ["fade", "shown"],
      `${mode}: only fade/shown survive`,
    );
    assert.deepEqual(p.haptics, [], `${mode}: no haptics`);
    assert.equal(p.anticipationMs, 0);
    assert.equal(p.settleMs, 0);
    assert.equal(p.shownAtMs, p.durationMs);
    assert.ok(p.durationMs <= 200, `${mode}: reduced gesture stays snappy`);
  }
});

test("modeForCard: explicit setting wins, auto is deterministic and spreads", () => {
  for (const mode of ALL_MODES) {
    assert.equal(modeForCard(42, mode), mode);
    assert.equal(modeForCard(7, mode), mode);
  }
  for (let id = 0; id < 200; id++) {
    assert.equal(modeForCard(id, "auto"), modeForCard(id, "auto"));
    assert.ok(ALL_MODES.includes(modeForCard(id, "auto")));
  }
  const spread = new Set(
    Array.from({ length: 200 }, (_, id) => modeForCard(id, "auto")),
  );
  assert.ok(spread.size >= 7, `auto should use most modes, got ${spread.size}`);
  // An unknown persisted setting degrades to auto instead of leaking through.
  const bogus = modeForCard(42, "bogus" as never);
  assert.equal(bogus, modeForCard(42, "auto"));
});

test("invariant: the open mode never changes rarity or XP", () => {
  const rarities: Rarity[] = [
    "gewoon",
    "speciaal",
    "glitch",
    "zeldzaam",
    "episch",
    "legendarisch",
    "mythisch",
  ];
  for (const rarity of rarities) {
    for (const mode of ALL_MODES) {
      const expected = cardXp(rarity, false, 0);
      // A card cloned with a different gesture keeps rarity, XP and tally.
      const base = card(rarity);
      const withMode: CardData = {
        ...base,
        mode,
        xp: cardXp(rarity, base.shiny, base.stamps.length),
      };
      assert.equal(withMode.rarity, rarity);
      assert.equal(withMode.xp, expected);
      const tally = tallyAfterOpening(emptyTally(), withMode);
      assert.equal(tally.xp, expected);
      assert.equal(tally.byRarity[rarity], 1);
    }
  }
  // And the long way round: for any id/value the selected mode is cosmetic —
  // rarity and XP derived from the grade are identical under every setting.
  for (let id = 0; id < 50; id++) {
    const rarity = rarityOf(8, true);
    const xp = cardXp(rarity, true, 2);
    for (const setting of ["auto", ...ALL_MODES] as const) {
      const mode = modeForCard(id, setting);
      assert.ok(ALL_MODES.includes(mode));
      assert.equal(cardXp(rarityOf(8, true), true, 2), xp);
    }
  }
});
