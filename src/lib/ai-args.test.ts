import test from "node:test";
import assert from "node:assert";

import {
  parseDateInput,
  parseTimeInput,
  repairToolArgs,
  resolveToolName,
} from "./ai-args.ts";

const TODAY = "2026-12-01"; // dinsdag

test("dates: ISO, d-m-y, month names and relative days", () => {
  assert.strictEqual(parseDateInput("2026-12-01", TODAY), "2026-12-01");
  assert.strictEqual(parseDateInput("01-12-2026", TODAY), "2026-12-01");
  assert.strictEqual(parseDateInput("1 dec", TODAY), "2026-12-01");
  assert.strictEqual(parseDateInput("morgen", TODAY), "2026-12-02");
  assert.strictEqual(parseDateInput("overmorgen", TODAY), "2026-12-03");
  assert.strictEqual(parseDateInput("maandag", TODAY), "2026-12-07");
  assert.strictEqual(parseDateInput("1 jan", TODAY), "2027-01-01");
  assert.strictEqual(parseDateInput("geen datum", TODAY), null);
});

test("times: colon, dot, u and Dutch pm", () => {
  assert.strictEqual(parseTimeInput("16:00"), "16:00");
  assert.strictEqual(parseTimeInput("16.30"), "16:30");
  assert.strictEqual(parseTimeInput("16u"), "16:00");
  assert.strictEqual(parseTimeInput("4 uur 's middags"), "16:00");
  assert.strictEqual(parseTimeInput("9 uur 's ochtends"), "09:00");
  assert.strictEqual(parseTimeInput("25:00"), null);
});

test("args: strings become numbers/booleans, dates/times normalize", () => {
  const schema = {
    type: "object",
    properties: {
      limit: { type: "integer" },
      include_all: { type: "boolean" },
      date: { type: "string" },
      starttijd: { type: "string" },
      soort: { type: "string", enum: ["proefwerk", "so"] },
    },
  };
  const out = repairToolArgs(
    {
      limit: "5",
      include_all: "true",
      date: "01-12-2026",
      starttijd: "4 uur 's middags",
      soort: "Proefwerk",
    },
    schema,
    TODAY,
  );
  assert.deepStrictEqual(out.args, {
    limit: 5,
    include_all: true,
    date: "2026-12-01",
    starttijd: "16:00",
    soort: "proefwerk",
  });
});

test("fuzzy tool names repair typos up to distance 2", () => {
  const known = ["get_calendar_events", "get_assignments"];
  assert.deepStrictEqual(resolveToolName("get_calender_events", known), {
    name: "get_calendar_events",
    corrected: true,
  });
  assert.strictEqual(resolveToolName("send_email", known), null);
  assert.deepStrictEqual(resolveToolName("get_assignments", known), {
    name: "get_assignments",
    corrected: false,
  });
});
