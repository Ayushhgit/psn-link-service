import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { npssoToCode } from "../src/psn/auth.js";
import { PsnError } from "../src/psn/errors.js";
import type { FetchLike } from "../src/psn/http.js";

const redirect = (location: string, status = 302): FetchLike => async () => new Response(null, { status, headers: { location } });
const NPSSO = "N".repeat(64);

async function err(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof PsnError);
    return e;
  }
  assert.fail("expected rejection");
}

describe("npsso -> code (own implementation, diagnosable)", () => {
  test("sends npsso as cookie, never in the URL; returns the code", async () => {
    let url = "";
    let cookie = "";
    const f: FetchLike = async (u, init) => {
      url = u;
      cookie = (init.headers as Record<string, string>).Cookie!;
      return new Response(null, { status: 302, headers: { location: "com.scee.psxandroid.scecompcall://redirect/?code=v3.ABC123&cid=x" } });
    };
    assert.equal(await npssoToCode(NPSSO, 1000, f), "v3.ABC123");
    assert.ok(!url.includes(NPSSO));
    assert.equal(cookie, `npsso=${NPSSO}`);
    assert.match(url, /client_id=09515159-7237-4370-9b40-3806e67c0891/);
  });

  test("Terms-of-Service re-acceptance is reported distinctly (new npsso alone won't fix it)", async () => {
    const e = await err(npssoToCode(NPSSO, 1000, redirect("com.scee.psxandroid.scecompcall://redirect/?error=access_denied&error_code=103&error_description=tosua")));
    assert.equal(e.kind, "npsso_invalid");
    assert.match(e.message, /Terms of Service/);
  });

  test("expired npsso", async () => {
    const e = await err(npssoToCode(NPSSO, 1000, redirect("https://my.account.sony.com/sonyacct/signin/?error=login_required&error_code=4165&error_description=User+is+not+authenticated")));
    assert.equal(e.kind, "npsso_invalid");
    assert.equal(e.details.psnCode, 4165);
  });

  test("Sony auth down / network / hang -> transient (retry, don't park the account)", async () => {
    assert.equal((await err(npssoToCode(NPSSO, 1000, async () => new Response("", { status: 503 })))).kind, "transient");
    assert.equal((await err(npssoToCode(NPSSO, 1000, async () => { throw new TypeError("fetch failed"); }))).kind, "transient");
    const hang: FetchLike = (_u, init) =>
      new Promise((_r, rej) => {
        const keep = setTimeout(() => undefined, 5000);
        init.signal?.addEventListener("abort", () => (clearTimeout(keep), rej(init.signal!.reason)));
      });
    assert.equal((await err(npssoToCode(NPSSO, 50, hang))).kind, "transient");
  });
});
