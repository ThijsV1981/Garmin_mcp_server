// Push planned workouts to the intervals.icu calendar. Port of intervals.py.
//
// intervals.icu sends them on to Garmin Connect (Settings -> Connections ->
// Garmin -> upload planned workouts). Events are written with the bulk
// endpoint and upsert=true, keyed on our own external_id. Workouts created
// earlier (external_id starting with PREFIX) that are no longer in the plan
// can be removed within a date range ("prune"). Anything planned by hand in
// intervals.icu is never touched.

const BASE = "https://intervals.icu/api/v1/athlete/0"; // 0 = athlete that owns the API key
export const PREFIX = "lr-";
export const TYPES = ["Run", "Ride", "Swim", "TrailRun", "WeightTraining"] as const;

export class IntervalsError extends Error {}

export interface PlannedWorkout {
  external_id: string;
  date: string;
  type?: string;
  name: string;
  fit_base64?: string | null;
  description?: string | null;
}

function day(value: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const d = m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null;
  if (!d || d.toISOString().slice(0, 10) !== value) {
    throw new Error(`dates must be YYYY-MM-DD, got ${JSON.stringify(value)}`);
  }
  return value;
}

class Client {
  private readonly auth: string;
  constructor(key: string | undefined) {
    const k = (key ?? "").trim();
    if (!k) {
      throw new IntervalsError(
        "INTERVALS_API_KEY is not set on the server. Set it with: npx wrangler secret put INTERVALS_API_KEY",
      );
    }
    this.auth = "Basic " + btoa(`API_KEY:${k}`);
  }

  async request(method: string, path: string, params?: Record<string, string>, body?: unknown): Promise<any> {
    const qs = params ? `?${new URLSearchParams(params)}` : "";
    const resp = await fetch(`${BASE}${path}${qs}`, {
      method,
      headers: {
        Authorization: this.auth,
        Accept: "application/json",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    const text = await resp.text();
    if (resp.status === 401 || resp.status === 403) {
      throw new IntervalsError("intervals.icu rejected the API key (401/403). Check INTERVALS_API_KEY.");
    }
    if (resp.status >= 400) throw new IntervalsError(`intervals.icu error ${resp.status}: ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : null;
  }
}

function base64Valid(value: string): boolean {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0) return false;
  try {
    atob(value);
    return true;
  } catch {
    return false;
  }
}

function toEvent(w: PlannedWorkout): Record<string, string> {
  const ext = String(w.external_id ?? "");
  if (!ext.startsWith(PREFIX)) throw new Error(`external_id must start with '${PREFIX}', got '${ext}'`);
  const type = w.type || "Run";
  if (!(TYPES as readonly string[]).includes(type)) {
    throw new Error(`type must be one of ${[...TYPES].sort().join(", ")}, got '${type}'`);
  }
  const ev: Record<string, string> = {
    category: "WORKOUT",
    start_date_local: `${day(w.date)}T00:00:00`,
    type,
    name: String(w.name || "Workout").slice(0, 80),
    external_id: ext,
  };
  if (w.fit_base64) {
    if (!base64Valid(w.fit_base64)) throw new Error(`${ext}: fit_base64 is not valid base64`);
    ev.filename = `${ext}.fit`;
    ev.file_contents_base64 = w.fit_base64;
  } else if (w.description) {
    ev.description = String(w.description);
  } else {
    throw new Error(`${ext}: give fit_base64 or description`);
  }
  return ev;
}

const summary = (e: any) => ({
  date: String(e.start_date_local ?? "").slice(0, 10),
  name: e.name,
  external_id: e.external_id,
});

export async function listWorkouts(key: string | undefined, oldest: string, newest: string) {
  const c = new Client(key);
  const events: any[] = await c.request("GET", "/events", {
    oldest: day(oldest),
    newest: day(newest),
    category: "WORKOUT",
  });
  return events.map((e) => ({
    id: e.id,
    date: String(e.start_date_local ?? "").slice(0, 10),
    type: e.type,
    name: e.name,
    external_id: e.external_id,
    moving_time_s: e.moving_time,
    distance_m: e.distance,
  }));
}

export async function upsertWorkouts(
  key: string | undefined,
  workouts: PlannedWorkout[],
  pruneFrom?: string | null,
  pruneTo?: string | null,
) {
  const events = workouts.map(toEvent);
  const ids = new Set(events.map((e) => e.external_id));
  if (ids.size !== events.length) throw new Error("external_id values must be unique");
  const c = new Client(key);
  let written: ReturnType<typeof summary>[] = [];
  if (events.length) {
    const result: any[] = await c.request("POST", "/events/bulk", { upsert: "true" }, events);
    written = result.map(summary);
  }
  const removed: ReturnType<typeof summary>[] = [];
  if (pruneFrom && pruneTo) {
    const existing: any[] = await c.request("GET", "/events", {
      oldest: day(pruneFrom),
      newest: day(pruneTo),
      category: "WORKOUT",
    });
    for (const e of existing) {
      const ext = e.external_id || "";
      if (ext.startsWith(PREFIX) && !ids.has(ext)) {
        await c.request("DELETE", `/events/${e.id}`);
        removed.push({ ...summary(e), external_id: ext });
      }
    }
  }
  return { written: written.length, removed: removed.length, workouts: written, removed_workouts: removed };
}
