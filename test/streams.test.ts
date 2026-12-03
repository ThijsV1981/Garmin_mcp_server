import assert from "node:assert/strict";
import { test } from "node:test";
import { parseFit } from "../src/streams.ts";
import { buildFit, buildZip, START } from "./fixture.ts";

test("samples records every interval_s seconds and reads laps from a zipped FIT file", () => {
  const out = parseFit(buildZip(600), 10, false);
  assert.equal(out.start, START.toISOString());
  assert.equal(out.records.length, 60);
  assert.deepEqual(out.records[1], {
    t: 10,
    hr: 130,
    speed_ms: 3,
    distance_m: 32,
    cadence: 85,
    power_w: 250,
    altitude_m: 11,
    temp_c: 12,
  });
  assert.equal(out.laps.length, 1);
  assert.equal(out.laps[0].avg_hr, 135);
  assert.equal(out.laps[0].trigger, "manual");
  assert.equal(out.laps[0].start, START.toISOString());
});

test("adds lat/lon in degrees only when asked", () => {
  const out = parseFit(buildFit(30), 10, true);
  const row = out.records[0] as Record<string, number>;
  assert.ok(Math.abs(row.lat - 52.37) < 1e-6);
  assert.ok(Math.abs(row.lon - 4.89) < 1e-6);
  assert.equal("lat" in parseFit(buildFit(30), 10, false).records[0], false);
});

test("rejects a zip without a FIT file", async () => {
  const { zipSync } = await import("fflate");
  assert.throws(() => parseFit(zipSync({ "a.txt": new Uint8Array([1]) })), /no \.fit file/);
});
