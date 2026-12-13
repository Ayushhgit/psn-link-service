import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PsnError } from "../src/psn/errors.js";
import { psnRequest, type FetchLike } from "../src/psn/http.js";

const respond = (status: number, body: string, headers: Record<string, string> = {}): FetchLike =>
  async () => new Response(body, { status, headers });

const call = (f: FetchLike, timeoutMs = 2000) => psnRequest({ url: "https://m.np.playstation.com/x", accessToken: "t", timeoutMs }, f);

async function kind(p: Promise<unknown>) {
  try {
    await p;
    return "ok";
  } catch (e) {
    assert.ok(e instanceof PsnError, `expected PsnError, got ${e}`);
    return e.kind;
  }
}

describe("psnRequest: every PSN failure becomes a typed, actionable error", () => {
  test("200 JSON passes through", async () => {
    assert.deepEqual(await call(respond(200, '{"a":1}')), { a: 1 });
  });
  test("200 with error body (psn-api would treat this as success)", async () => {
    assert.equal(await kind(call(respond(200, '{"error":{"code":2240526,"message":"Not permitted by access control"}}'))), "private");
  });
  test("401 -> auth", async () => assert.equal(await kind(call(respond(401, '{"error":{"message":"Invalid token"}}'))), "auth"));
  test("403 -> private", async () => assert.equal(await kind(call(respond(403, "{}"))), "private"));
  test("404 -> not_found", async () => assert.equal(await kind(call(respond(404, ""))), "not_found"));
  test("known not-found code on 400", async () =>
    assert.equal(await kind(call(respond(400, '{"error":{"code":2105356,"message":"User not found"}}'))), "not_found"));
  test("429 -> rate_limited with Retry-After", async () => {
    try {
      await call(respond(429, "<html>slow down</html>", { "retry-after": "120" }));
      assert.fail();
    } catch (e) {
      assert.ok(e instanceof PsnError);
      assert.equal(e.kind, "rate_limited");
      assert.equal(e.details.retryAfterMs, 120_000);
    }
  });
  test("PSN's X-RateLimit-Next-Available beats Retry-After", async () => {
    const next = String(Math.floor(Date.now() / 1000) + 300);
    try {
      await call(respond(429, "", { "x-ratelimit-next-available": next, "retry-after": "5" }));
      assert.fail();
    } catch (e) {
      assert.ok(e instanceof PsnError && e.kind === "rate_limited");
      assert.ok(e.details.retryAfterMs! > 280_000 && e.details.retryAfterMs! <= 300_000);
    }
  });
  test("2281604 = bad account ID -> not_found (not 'private')", async () =>
    assert.equal(await kind(call(respond(404, '{"error":{"code":2281604,"message":"Not Found"}}'))), "not_found"));
  test("2281486 (friends list private) -> private", async () =>
    assert.equal(await kind(call(respond(403, '{"error":{"code":2281486,"message":"Not permitted by access control"}}'))), "private"));
  test("502 HTML page -> transient (psn-api would crash on JSON.parse)", async () =>
    assert.equal(await kind(call(respond(502, "<html>Bad gateway</html>"))), "transient"));
  test("200 non-JSON -> schema", async () => assert.equal(await kind(call(respond(200, "<html></html>"))), "schema"));
  test("network error -> transient", async () =>
    assert.equal(await kind(call(async () => { throw new TypeError("fetch failed"); })), "transient"));
  test("hung request times out -> transient (psn-api has no timeout)", async () => {
    // AbortSignal.timeout is unref'd; hold the loop open like a running server would
    const hang: FetchLike = (_u, init) =>
      new Promise((_r, rej) => {
        const keepAlive = setTimeout(() => undefined, 5000);
        init.signal?.addEventListener("abort", () => (clearTimeout(keepAlive), rej(init.signal!.reason)));
      });
    const t = Date.now();
    assert.equal(await kind(call(hang, 100)), "transient");
    assert.ok(Date.now() - t < 2000);
  });
});

describe("redirect handling", () => {
  test("unexpected redirect -> transient, never followed", async () => {
    let seen: RequestInit | undefined;
    const f: FetchLike = async (_u, init) => ((seen = init), new Response(null, { status: 302, headers: { location: "https://evil.example" } }));
    assert.equal(await kind(call(f)), "transient");
    assert.equal(seen?.redirect, "manual", "must not use redirect:'error' (rejected by Cloudflare workerd)");
  });
});
