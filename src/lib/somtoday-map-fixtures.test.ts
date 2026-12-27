/**
 * Runtime sanity checks for the synthetic Somtoday Stage 5 fixtures
 * (`shared/somtoday-fixtures/`). Shapes themselves are type-checked by
 * `somtoday-map-fixtures.ts` with `satisfies` and by the Rust fixture test.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../shared/somtoday-fixtures/expected",
);

function read<T>(name: string): T {
  return JSON.parse(readFileSync(path.join(root, name), "utf8")) as T;
}

test("calendar fixtures cover cancelled, test, exam and missing fields", () => {
  const events = read<Array<Record<string, unknown>>>("calendar.json");
  assert.ok(events.some((e) => e.Status === 5));
  assert.ok(
    events.some((e) => e.Status === 5 && String(e.Inhoud).includes("vervalt")),
  );
  assert.ok(events.some((e) => e.InfoType === 2));
  assert.ok(events.some((e) => e.InfoType === 3));
  assert.ok(events.every((e) => typeof e.Start === "string"));
  assert.ok(
    events.every((e) => typeof e.Start !== "string" || !e.Start.endsWith("Z")),
    "timestamps carry an Amsterdam local offset, not UTC Z",
  );
  assert.ok(
    events.every((e) => !String(e.Inhoud ?? "").includes("<script")),
    "fixture HTML is sanitized",
  );
});

test("homework fixtures map every huiswerkType and attach to a lesson", () => {
  const merged = read<Array<Record<string, unknown>>>(
    "calendar_with_homework.json",
  );
  const types = new Set(merged.map((e) => e.InfoType));
  for (const type of [0, 1, 2, 3]) assert.ok(types.has(type));
  const assignments = read<Array<Record<string, unknown>>>("assignments.json");
  assert.equal(assignments.length, 6);
  assert.ok(assignments.some((a) => a.StatusLaatsteOpdrachtVersie === 3));
});

test("grade fixtures cover letter, retake, exemption, missed and weging", () => {
  const grades = read<Array<Record<string, any>>>("grades.json");
  assert.ok(grades.some((g) => g.CijferStr === "V" && g.Vrijstelling));
  assert.ok(grades.some((g) => g.Inhalen));
  assert.ok(grades.some((g) => g.TeltMee === false));
  assert.ok(grades.some((g) => g.Weging === 1));
  assert.ok(grades.some((g) => g.CijferKolom.IsHerkansingKolom === true));
  const averages = read<Array<Record<string, any>>>("averages.json");
  assert.ok(
    averages.every((g) => g.CijferKolom.KolomSoort === 2 && !g.TeltMee),
  );
  const exam = read<Array<Record<string, any>>>("grades_exam.json");
  assert.ok(exam.every((g) => g.extra_weight !== null));
});

test("message fixtures cover inbox/sent, unread marker and attachments", () => {
  const messages = read<Array<Record<string, any>>>("messages.json");
  assert.ok(messages.some((m) => m.mapId === 1 && m.isGelezen === false));
  assert.ok(messages.some((m) => m.mapId === 2 && m.heeftPrioriteit === true));
  assert.ok(messages.some((m) => m.heeftBijlagen === true));
  const folders = read<Array<Record<string, unknown>>>("message_folders.json");
  assert.deepEqual(
    folders.map((f) => [f.id, f.naam]),
    [
      [1, "Postvak IN"],
      [2, "Verzonden"],
    ],
  );
});

test("schoolyear and account fixtures are synthetic and internally stable", () => {
  const years = read<Array<Record<string, any>>>("schoolyears.json");
  assert.ok(years.length >= 2);
  assert.ok(years.every((y) => typeof y.id === "number" && y.id > 0));
  assert.ok(years.every((y) => !String(y.begin).includes("T")));
  const account = read<Record<string, any>>("account.json");
  assert.equal(account.Persoon.Achternaam, "Voorbeeld");
  assert.ok(account.UuId.startsWith("account-uuid-"));
});
