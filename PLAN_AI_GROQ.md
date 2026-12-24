# Plan: make Friday's in-app AI work, also on free Groq

Written against `main` at `759c949` (v2.29.0). Save this file in the repo root.

## 0. Instructions for the orchestrator

- Read `AGENTS.md` and this whole file first. You coordinate; subagents write the code.
- Run the waves in order. Work packages (WP) inside one wave run in parallel and may only edit the files listed for them. Give each subagent section 2 plus its own WP.
- After each wave: run all tests, fix failures, commit. Then start the next wave.
- After each WP, a different subagent reviews the diff against its "Done when" list.
- Do not report a check as passed unless you ran it. List anything you skipped.

## 1. What is wrong (verified in the code)

1. The keyword router drops whole tool groups that exceed `maxTools`. In `lite`, only `get_today_summary` and `get_server_info` are ever offered. In `standard`, "Wanneer is mijn volgende toets?" gets the same two.
2. `previousPacks` is always `[]`, so follow-ups like "ja, doe maar" lose tools.
3. Word-matching on replies replaces correct answers with "Er is nog niets gewijzigd" (for example when a lesson was "verplaatst").
4. Prompt examples use parameter names that don't exist (`van`, `tot`, `titel`, `eind`).
5. No bulk create, and at most 10 plan writes per turn.
6. Free Groq allows 8,000 tokens/min, 200,000/day, 10 requests/min and 100 requests/day for `gpt-oss-20b` and `-120b`. All 54 schemas are about 7,000 tokens. Cached tokens don't count, but caching needs an identical prefix, and the prompt starts with the current time.

The MCP server works well and uses the same tool functions. The problem is the layer around the in-app AI.

## 2. Rules for every agent

- **Do not touch** `src-tauri/src/mcp_server.rs` or `src-tauri/src/mcp/`.
- Web and desktop behave the same. Shared behaviour gets a JSON cases file in `shared/ai-spec/` that both TS and Rust tests read.
- Every write keeps its current protection: confirmation, scope/settings check, per-turn cap, undo. No new path may skip these.
- UI text and prompt text are Dutch.
- Use `pnpm` only. Add no dependencies.
- Keep tool order deterministic everywhere. No timestamps, random ids or map-iteration order in the system prompt or tool definitions.

Test commands:

```bash
pnpm test && pnpm test:tz && pnpm check
(cd src-tauri && cargo test --lib)
(cd crates/web-api && cargo test)
```

## Wave 0 (orchestrator)

Create branch `ai-groq`. Run all test commands and write down failures that already exist.

## Wave 1 (parallel)

### WP1: stop breaking replies

Files: `src/lib/ai-loop.ts`, `ai-loop.test.ts`, `src/lib/ai.ts` (only the `needsAction` code), `src-tauri/src/commands/ai.rs` (only the nudge/replacement block).

- Remove `claimsChange`, `promisesAction`, `needsAction`, the nudge messages and the "Er is nog niets gewijzigd." replacement, plus their Rust twins and tests.
- Keep the fallback for an empty reply.

Done when: after a read tool, a fake model replies "Je wiskundeles is verplaatst naar lokaal 12." and the user gets exactly that, with no extra model call. Same for a reply containing "even".

### WP2: compact tool layer (new files only)

Files: `shared/ai-spec/compact.json`, `compact-cases.json`, `src/lib/ai-compact.ts` + test, `src-tauri/src/ai/compact.rs`. The orchestrator adds the `mod` lines.

Six tools are offered instead of 54. Keep schemas lenient (Groq rejects arguments that don't match), with no `additionalProperties: false`.

| Tool | Parameters (* = required) | Runs |
|---|---|---|
| `agenda` | `start`*, `end`* (yyyy-MM-dd) | `get_calendar_events`, `get_ai_schedule`, `get_assignments` |
| `zoek` | `query`*, `start`, `end` | `search_everything` |
| `cijfers` | `vak` | `get_full_grade_overview` for the current school year, filtered on `vak` |
| `plan_toevoegen` | `items`* [`title`*, `start`*, `end`*, `item_type`] | one `create_ai_schedule_item` per item, default type `study_block` |
| `plan_wijzig` | `id`*, `start`, `end`, `title`, `actie` (`klaar`/`verwijder`) | see below |
| `run` | `tool`* (string), `args` (object) | any other real tool |

- `plan_wijzig`: `klaar` → `complete_ai_schedule_item`; `verwijder` → `delete_ai_schedule_item`; only `start` → `move_ai_schedule_item` (`new_start`); otherwise `update_ai_schedule_item`.
- `cijfers` needs `schoolyear_id` (from `get_schoolyears`) and `einde` (today). Return placeholders that the executor fills in.
- The description of `run` is: "Alle andere acties. Kies `tool` uit deze lijst (? = optioneel):" followed by one line per tool, `name(arg,arg?)`, generated from `tools.json`. Leave out the tools the other five already cover, and every tool the user's settings disable.
- API: `compactToolDefs(allowedDefs)` and `expandCall(name, args, allowedNames)` → `{calls}` or `{error}`. Both are pure.
- `run` refuses unknown, disabled or nested `run` targets. A missing required argument returns that tool's full parameter schema in the error.
- A real, allowed tool name called directly passes through unchanged.

Done when: cases cover each row, each refusal, and `args` sent as a JSON string; TS and Rust give identical output.

### WP3: compact results (new files only)

Files: `src/lib/ai-format.ts` + test, `src-tauri/src/ai/format.rs`, `shared/ai-spec/format-cases.json`.

`formatResult(value, maxChars)` returns the text the model sees:

- Array of objects: one header line `key|key|key`, then one row per item. Drop columns empty in every row. Flatten nested objects one level.
- Datetimes become `yyyy-MM-dd HH:mm`. Remove newlines and `|` inside values.
- Plain objects: `key: value` lines, with arrays as tables under their key.
- Never drop id columns. Over `maxChars`, drop whole rows from the end and add `(+N meer; gebruik offset)`.
- Strings (attachment text) pass through under the existing cap. Errors stay JSON.

Done when: a 30-lesson fixture is at most 45% of its `JSON.stringify` length, and TS and Rust match.

### WP4: safe request building

Files: `crates/web-api/src/ai.rs`, `src-tauri/src/ai/providers/openai.rs`.

- `fit_wire_budget`, when the request has tools: never remove tool definitions and never cut the system prompt. Drop the oldest whole history turns, then shorten the oldest tool results, then return a clear Dutch "verzoek te groot" error. Requests without tools behave as now.
- Groq host and model containing `gpt-oss`: send `"reasoning_effort": "low"`.
- The error returned to the client must keep a recognisable marker for Groq's `tool_use_failed`.

Done when: tests prove tools and system prompt are byte-identical before and after trimming.

## Wave 2a (one agent)

### WP5: prompt and profiles

Files: `shared/ai-spec/prompt.nl.md`, `profiles.json`, `profile-cases.json`, `src/lib/ai-spec.ts`, `ai-profile.ts` + tests, `src-tauri/src/ai/spec.rs`, `profile.rs`.

- Move `{{NOW}}` (with its sentence), `{{NOTES}}` and `{{CONTEXT}}` out of the static prompt into a new section `DYNAMIC`.
- Add `renderStaticPrompt(layout)` and `renderDynamicBlock(input)` in TS and Rust. Keep `renderPrompt` until Wave 2b has switched, then delete it.
- `full` layout = HEAD + all PACK sections + TAIL_SHARED. `compact` = HEAD + COMPACT + TAIL_SHARED.
- Add to the rules: data under "Vooraf opgehaald" counts as a tool result from this turn.
- Fix the examples: `get_calendar_events` uses `start`/`end`; `create_ai_schedule_item` uses `title`, `item_type`, `start`, `end`.
- Add `SECTION:COMPACT`:

  > Tools: gebruik `agenda` voor rooster, toetsen, huiswerk en planblokken; `zoek` als je niet weet waar iets staat; `cijfers` voor cijfers en gemiddelden; `plan_toevoegen` (alle blokken in één aanroep) en `plan_wijzig` voor Friday's Plan; `run` voor al het andere. Staan de gegevens al onder 'Vooraf opgehaald', antwoord dan direct zonder tool.

- `toolLayout(provider, baseUrl, profileName)` returns `compact` for Groq (provider or `api.groq.com`), even in AI mode `full`, and for profile `lite`. Otherwise `full`.
- The `compact` layout always uses the `lite` budget values, whatever the AI mode.
- `lite` values: `inputTargetTokens` 7500, `historyTokens` 2000, `toolResultMaxChars` 3000, `turnMaxChars` 9000, `maxTokens` 1536.
- `modelPattern`: remove `mini` (those models are capable) and change `gpt-oss` to `gpt-oss-20b`.

Done when: a test checks every `tool({...})` example in the prompt against `tools.json`/`compact.json` (parameters exist, required ones present), and the static prompt contains no date or time.

## Wave 2b (two agents in parallel)

### WP6: web loop. Files: `src/lib/ai.ts`, `ai-loop.ts`, `components/AIAssistant.svelte`, their tests.
### WP7: desktop loop. Files: `src-tauri/src/commands/ai.rs`, `ai_client.rs`.

Both do the following:

1. Choose tools with `toolLayout`. `full`: every tool the settings allow. `compact`: the six from WP2. **Remove all pack filtering of tools** (`routePacks` / `route_packs` stays in the code for WP9).
2. Message order: static system prompt, older history, summary + recent facts + dynamic block (system messages), newest user message. WP6 changes `AIAssistant.svelte`, which currently puts summary and facts before history.
3. Compute NOW once per turn, not per round.
4. Expand compact calls **before** write detection, write caps, staging, scope checks, diagnostics and trace. In the messages sent back to the model, keep its original call name and id, with exactly one tool result per id. For `agenda`, merge the three results; if one part fails or is disabled, return the others with a note.
5. The model-facing tool content is `formatResult(...)`. UI, staged actions and trace keep structured data. Check `traceBlock` and the source chips for code that parses the old JSON text.
6. On `tool_use_failed`, retry once: add a system message naming the problem (unknown tool → "gebruik run"; bad arguments → the error; tool called on the closing round → "antwoord alleen in tekst").
7. Keep the existing rate-limit waiting and the downgrade to `lite` (which now also switches to `compact`).

Done when: with a fake model, (a) `run{tool:"send_message"}` only stages the message; (b) a disabled tool is refused through `run`; (c) two consecutive turns send byte-identical system prompt and tool list; (d) "Wanneer is mijn volgende toets?" and "ja, doe maar" both get the full tool set of their layout; (e) Settings → "Test met tools" uses the same layout.

## Wave 3 (one agent)

### WP8: add many plan blocks with one preview

Files: `web-ai-tools.ts`, `ai.ts`, `AIAssistant.svelte`, `src-tauri/src/ai/tools.rs`, `commands/ai.rs`.

- `plan_toevoegen` with more than 3 items stages one `plan_add_batch` action and writes nothing. 3 or fewer are written directly, as now.
- The card lists date, time and title of each block, with "Alles toevoegen" and "Annuleren".
- Validate every item before staging and report invalid ones. Maximum 25 items. A batch counts as one plan write.
- One undo reverts the whole batch. Read how undo entries are recorded before designing this.
- The model is told the blocks are waiting for confirmation and nothing has been added yet.
- In the `full` layout, also offer the `plan_toevoegen` definition from `compact.json` and handle it the same way.

Done when: confirm writes exactly N items once, a second confirm fails, cancel writes nothing, on web and desktop.

## Wave 4 (one agent)

### WP9: fetch likely data in advance (saves a request)

Files: `shared/ai-spec/prefetch.json`, `prefetch-cases.json`, `src/lib/ai-prefetch.ts`, `src-tauri/src/ai/prefetch.rs`, wiring in `ai.ts` and `commands/ai.rs`.

Only for the `compact` layout and only for the newest user message. Match whole words:

| Words | Fetch |
|---|---|
| toets, toetsen, proefwerk, test | `find_upcoming_tests` (4 weeks) |
| cijfer, cijfers, gemiddelde, grade | grade overview |
| huiswerk, homework | `get_unfinished_homework` |
| vandaag, morgen, rooster, les, weekday names | `agenda` for today + 7 days |
| plan, studieblok | `get_ai_schedule` for today + 7 days |

- At most 2 fetches, 1,500 characters each, read tools only, settings respected, errors ignored.
- Put the result in the dynamic block under "Vooraf opgehaald" and record it in the trace.
- A wrong match may cost tokens but never changes which tools are offered.

Done when: cases pass in TS and Rust, and a fake model can answer the test question in one call.

## Wave 5: final verification

Reviewer subagents with fresh context check:

1. Every write route (direct, `run`, compact, batch) goes through confirmation, settings and caps.
2. TS and Rust pass the same shared cases.
3. Budget test: static prompt + compact tools ≤ 3,000 estimated tokens (`chars / 3.5`), and a first request with one tool result plus `maxTokens` stays under 8,000.
4. `git diff --stat` shows nothing under `mcp_server.rs` or `mcp/`.

Then:

- Write `scripts/ai-eval.mjs`: 20 Dutch student questions with the expected first tool and arguments, run against Groq using `GROQ_API_KEY`. Send only the first model request per question, 30 s apart. Run it once each for `gpt-oss-20b` and `gpt-oss-120b` (20 of that model's 100 daily requests). Do not rerun it in a loop. Without a key, report "not run".
- If `run` calls score clearly worse than the named tools, give the most-missed tools their own schema, and re-check the budget.
- If the devtools bridge works (`AGENTS.md` §9), screenshot the batch card in dark and light mode and check it.
- Bump the version to 2.30.0, update `CHANGELOG.nl.md`.
- Tell the user: the web API on Render must be redeployed.

## Manual checks for the user

- "Wanneer is mijn volgende toets?"
- "Plan 8 studieblokken voor wiskunde deze week" → one preview card.
- "Ja, doe maar" after a suggestion.
- "Is er iets verplaatst in mijn rooster?"
- A question in the web version with a Groq key, twice in a row.

## Out of scope

MCP server, AI key storage, reminders, new providers, paid Groq tier.
