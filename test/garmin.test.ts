import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { addDays, call, parseRange, query, windows } from "../src/garmin.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function jwt(exp: number): string {
  const b64 = (o: object) => btoa(JSON.stringify(o)).replace(/=+$/, "");
  return `${b64({ alg: "none" })}.${b64({ exp })}.sig`;
}

test("query drops unset values, repeats lists and lowercases booleans", () => {
  const q = query({ a: undefined, b: null, c: true, d: ["x", "y"], e: [], f: 0 });
  assert.equal(q.toString(), "c=true&d=x&d=y&f=0");
});

test("date helpers", () => {
  assert.equal(addDays("2026-02-28", 1), "2026-03-01");
  assert.deepEqual(parseRange(undefined, "2026-12-07", "UTC"), ["2026-12-01", "2026-12-07"]);
  assert.throws(() => parseRange("2026-12-08", "2026-12-07", "UTC"), /swap them/);
  assert.throws(() => parseRange(undefined, "2026-02-30", "UTC"), /YYYY-MM-DD/);
  assert.deepEqual([...windows("2026-01-01", "2026-03-01", 28)], [
    ["2026-01-01", "2026-01-28"],
    ["2026-01-29", "2026-02-25"],
    ["2026-02-26", "2026-03-01"],
  ]);
});

test("exchanges the key once, then retries a 401 with a fresh token", async () => {
  const calls: string[] = [];
  let tokens = 0;
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    const url = String(input);
    const auth = new Headers(init?.headers).get("Authorization") ?? "";
    calls.push(`${init?.method ?? "GET"} ${new URL(url).pathname} ${auth.split(" ")[0]}`);
    if (url.endsWith("/token")) {
      tokens++;
      return new Response(jwt(Date.now() / 1000 + 86400), { status: 200 });
    }
    if (calls.filter((c) => c.startsWith("GET")).length === 1) return new Response("expired", { status: 401 });
    return Response.json({ displayName: "me" });
  }) as typeof fetch;

  const result = await call("key-1", (c) => c.get("/userprofile-service/userprofile/settings"));
  assert.deepEqual(result, { displayName: "me" });
  assert.equal(tokens, 2);
  assert.deepEqual(calls.map((c) => c.split(" ")[0]), ["POST", "GET", "POST", "GET"]);
});

test("a rejected key gives a clear message", async () => {
  globalThis.fetch = (async () => new Response("nope", { status: 401 })) as typeof fetch;
  await assert.rejects(call("key-2", (c) => c.get("/x")), /rejected the Personal API key \(HTTP 401\)/);
});

test("an empty body reads as null", async () => {
  globalThis.fetch = (async (input: string) =>
    String(input).endsWith("/token")
      ? new Response(jwt(Date.now() / 1000 + 86400))
      : new Response("", { status: 200 })) as typeof fetch;
  assert.equal(await call("key-3", (c) => c.get("/x")), null);
});
