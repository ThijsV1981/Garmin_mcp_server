// Turn an activity's original .FIT file into compact time series and laps,
// small enough to send over MCP. Port of streams.py.

import { Decoder, Stream } from "@garmin/fitsdk";
import { unzipSync } from "fflate";

// FIT SDK field name -> output key. Earlier entries win when both exist
// (enhanced_speed over speed, enhanced_altitude over altitude).
const RECORD_FIELDS: [string, string][] = [
  ["heartRate", "hr"],
  ["enhancedSpeed", "speed_ms"],
  ["speed", "speed_ms"],
  ["distance", "distance_m"],
  ["cadence", "cadence"],
  ["power", "power_w"],
  ["enhancedAltitude", "altitude_m"],
  ["altitude", "altitude_m"],
  ["temperature", "temp_c"],
  ["positionLat", "lat"],
  ["positionLong", "lon"],
];

const LAP_FIELDS: [string, string][] = [
  ["startTime", "start"],
  ["totalElapsedTime", "elapsed_s"],
  ["totalTimerTime", "timer_s"],
  ["totalDistance", "distance_m"],
  ["avgHeartRate", "avg_hr"],
  ["maxHeartRate", "max_hr"],
  ["enhancedAvgSpeed", "avg_speed_ms"],
  ["avgSpeed", "avg_speed_ms"],
  ["avgCadence", "avg_cadence"],
  ["avgPower", "avg_power_w"],
  ["totalAscent", "ascent_m"],
  ["totalDescent", "descent_m"],
  ["lapTrigger", "trigger"],
];

const SEMICIRCLE = 180 / 2 ** 31;

export function fitBytes(content: Uint8Array): Uint8Array {
  if (content[0] === 0x50 && content[1] === 0x4b) {
    const files = unzipSync(content, { filter: (f) => f.name.toLowerCase().endsWith(".fit") });
    const name = Object.keys(files)[0];
    if (!name) throw new Error("no .fit file in the activity archive");
    return files[name];
  }
  return content;
}

function clean(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "number" && !Number.isInteger(value)) return Math.round(value * 1000) / 1000;
  return value;
}

export function parseFit(content: Uint8Array, intervalS = 10, includeGps = false) {
  intervalS = Math.max(1, Math.trunc(intervalS));
  const decoder = new Decoder(Stream.fromByteArray(fitBytes(content)));
  const { messages, errors } = decoder.read({ includeUnknownData: false });
  if (!messages.recordMesgs && !messages.lapMesgs && errors.length) {
    throw new Error(`could not read the FIT file: ${errors[0]}`);
  }

  const records: Record<string, unknown>[] = [];
  let start: Date | null = null;
  let lastKept: number | null = null;
  for (const msg of (messages.recordMesgs ?? []) as Record<string, unknown>[]) {
    const ts = msg.timestamp;
    if (!(ts instanceof Date)) continue;
    if (start === null) start = ts;
    const t = (ts.getTime() - start.getTime()) / 1000;
    if (lastKept !== null && t - lastKept < intervalS) continue;
    lastKept = t;
    const row: Record<string, unknown> = { t: Math.trunc(t) };
    for (const [field, key] of RECORD_FIELDS) {
      if (key in row) continue;
      if ((key === "lat" || key === "lon") && !includeGps) continue;
      let value = msg[field];
      if (value === null || value === undefined || typeof value === "object") continue;
      if (key === "lat" || key === "lon") value = (value as number) * SEMICIRCLE;
      row[key] = clean(value);
    }
    records.push(row);
  }

  const laps: Record<string, unknown>[] = [];
  for (const msg of (messages.lapMesgs ?? []) as Record<string, unknown>[]) {
    const lap: Record<string, unknown> = {};
    for (const [field, key] of LAP_FIELDS) {
      if (key in lap) continue;
      const value = msg[field];
      if (value !== null && value !== undefined) lap[key] = clean(value);
    }
    laps.push(lap);
  }

  return {
    start: start ? start.toISOString() : null,
    interval_s: intervalS,
    fields: { t: "seconds since start", speed_ms: "m/s", distance_m: "metres" },
    laps,
    records,
  };
}
