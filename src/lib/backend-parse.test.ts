// parseJsonResponse: empty/malformed success bodies must never surface as a
// raw `SyntaxError: JSON.parse: unexpected end of data` (the web-sync bug).
// 204/empty DELETEs parse as undefined; empty or garbage 200s become a
// retryable 503 "server starting" WebApiError.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseJsonResponse, WebApiError } from "./backend.ts";

test("204 No Content parses as undefined (sync DELETE cleanup)", async () => {
  const res = new Response(null, { status: 204 });
  assert.equal(await parseJsonResponse(res), undefined);
});

test("valid JSON parses", async () => {
  const res = new Response(JSON.stringify({ Items: [1, 2] }), { status: 200 });
  assert.deepEqual(await parseJsonResponse(res), { Items: [1, 2] });
});

test("empty 200 body becomes retryable 503, not SyntaxError", async () => {
  const res = new Response("", { status: 200 });
  await assert.rejects(parseJsonResponse(res), (e: unknown) => {
    assert.ok(e instanceof WebApiError);
    assert.equal((e as WebApiError).status, 503);
    return true;
  });
});

test("whitespace-only and HTML error bodies become retryable 503", async () => {
  for (const body of ["  \n ", "<html><body>waking up</body></html>"]) {
    const res = new Response(body, { status: 200 });
    await assert.rejects(parseJsonResponse(res), (e: unknown) => {
      assert.ok(e instanceof WebApiError);
      assert.equal((e as WebApiError).status, 503);
      return true;
    });
  }
});
