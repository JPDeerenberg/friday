import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { summarizeAbsences } from "./absence-stats.ts";
import type { Absence } from "./types.ts";

let nextId = 1;

function absence(overrides: Partial<Absence> = {}): Absence {
  return {
    Id: nextId++,
    Start: null,
    Eind: null,
    Lesuur: null,
    Geoorloofd: true,
    AfspraakId: null,
    Omschrijving: null,
    Verantwoordingtype: null,
    Code: null,
    Afspraak: null,
    ...overrides,
  };
}

describe("absence stats", () => {
  it("returns zeroes for an empty list", () => {
    assert.deepEqual(summarizeAbsences([]), {
      total: 0,
      homeworkForgotten: 0,
      late: 0,
      sick: 0,
      unexcused: 0,
      forgottenBooks: 0,
    });
  });

  it("counts type 8 as huiswerk vergeten", () => {
    const stats = summarizeAbsences([absence({ Verantwoordingtype: 8 })]);
    assert.equal(stats.total, 1);
    assert.equal(stats.homeworkForgotten, 1);
    assert.equal(stats.late, 0);
    assert.equal(stats.sick, 0);
  });

  it("counts type 2 and code L as te laat", () => {
    assert.equal(
      summarizeAbsences([absence({ Verantwoordingtype: 2 })]).late,
      1,
    );
    assert.equal(summarizeAbsences([absence({ Code: "L" })]).late, 1);
  });

  it("counts a late record once when both its type and code match", () => {
    const stats = summarizeAbsences([
      absence({ Verantwoordingtype: 2, Code: "L" }),
    ]);
    assert.equal(stats.total, 1);
    assert.equal(stats.late, 1);
  });

  it("counts type 3 and codes S and Z as ziek", () => {
    assert.equal(
      summarizeAbsences([absence({ Verantwoordingtype: 3 })]).sick,
      1,
    );
    assert.equal(summarizeAbsences([absence({ Code: "S" })]).sick, 1);
    assert.equal(summarizeAbsences([absence({ Code: "Z" })]).sick, 1);
  });

  it("counts a sick record once when both its type and code match", () => {
    const stats = summarizeAbsences([
      absence({ Verantwoordingtype: 3, Code: "Z" }),
    ]);
    assert.equal(stats.total, 1);
    assert.equal(stats.sick, 1);
  });

  it("counts type 7 as boeken vergeten", () => {
    const stats = summarizeAbsences([absence({ Verantwoordingtype: 7 })]);
    assert.equal(stats.total, 1);
    assert.equal(stats.forgottenBooks, 1);
  });

  it("counts unexcused records separately from their type", () => {
    const stats = summarizeAbsences([
      absence({ Verantwoordingtype: 8, Geoorloofd: false }),
      absence({ Verantwoordingtype: 8, Geoorloofd: true }),
    ]);
    assert.equal(stats.total, 2);
    assert.equal(stats.homeworkForgotten, 2);
    assert.equal(stats.unexcused, 1);
  });

  it("does not count one record twice in its category", () => {
    const stats = summarizeAbsences([
      absence({ Verantwoordingtype: 2, Code: "L", Geoorloofd: false }),
    ]);
    assert.equal(stats.total, 1);
    assert.equal(stats.late, 1);
    assert.equal(stats.unexcused, 1);
  });

  it("folds duplicate records with the same id", () => {
    const record = absence({ Verantwoordingtype: 8 });
    const stats = summarizeAbsences([record, record]);
    assert.equal(stats.total, 1);
    assert.equal(stats.homeworkForgotten, 1);
  });

  it("keeps distinct records with the same values", () => {
    const stats = summarizeAbsences([
      absence({ Verantwoordingtype: 8 }),
      absence({ Verantwoordingtype: 8 }),
    ]);
    assert.equal(stats.total, 2);
    assert.equal(stats.homeworkForgotten, 2);
  });

  it("keeps records without a usable id separate", () => {
    const stats = summarizeAbsences([
      absence({ Id: 0, Verantwoordingtype: 8 }),
      absence({ Id: 0, Verantwoordingtype: 8 }),
    ]);
    assert.equal(stats.total, 2);
    assert.equal(stats.homeworkForgotten, 2);
  });
});
