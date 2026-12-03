// MCP tools: the read-only Garmin tools of garmin-personal-mcp 0.2.0 (minus
// garmin_download_activity, which only saved a file on the server's disk),
// plus garmin_get_activity_streams and the intervals.icu tools.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { call, GarminClient, HttpError, inWindows, parseDay, parseRange, query, without } from "./garmin.ts";
import * as intervals from "./intervals.ts";
import { parseFit } from "./streams.ts";

export interface ToolEnv {
  GARMIN_PERSONAL_API_KEY?: string;
  INTERVALS_API_KEY?: string;
  TIMEZONE?: string;
}

const READS_GARMIN = { readOnlyHint: true, openWorldHint: true };
const NO_DATA = {
  no_data:
    "Garmin returned nothing for this request: nothing was recorded " +
    "for that date yet, or your device doesn't measure it.",
};

const SUMMARIES_MAX_DAYS = 365;
const STATS_MAX_DAYS = { steps: 28, stress: 28, hydration: 31 } as const;
const SLEEP_MAX_DAYS = 31;
const BODY_BATTERY_MAX_DAYS = 31;
const HEART_RATE_SAMPLES = ["heartRateValues", "heartRateValueDescriptors"];
const SPO2_SAMPLES = ["spO2SingleValues", "spO2SingleValuesDescriptorList"];
const BODY_BATTERY_SAMPLES = ["bodyBatteryValuesArray", "bodyBatteryValueDescriptorDTOList"];
const DAY_ACTIVITY_LIMIT = 20;

const date = z.string().optional().describe("YYYY-MM-DD");
const start = z.string().optional().describe("YYYY-MM-DD, inclusive");
const end = z.string().optional().describe("YYYY-MM-DD, inclusive");

function json(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

/** MCP clients render a bare list as one block per item, so wrap lists and say when there is no data. */
function wrap(result: unknown) {
  if (result === null || result === undefined) return json(NO_DATA);
  if (Array.isArray(result)) return json({ results: result });
  return json(result);
}

// --- endpoint wrappers -------------------------------------------------------

const dailySummary = (c: GarminClient, day: string) =>
  c.get("/usersummary-service/usersummary/daily", query({ calendarDate: day }));

const stats = (c: GarminClient, metric: keyof typeof STATS_MAX_DAYS, first: string, last: string) =>
  inWindows(first, last, STATS_MAX_DAYS[metric], (a, b) => c.get(`/usersummary-service/stats/${metric}/daily/${a}/${b}`));

const sleepDay = (c: GarminClient, day: string) => c.get("/sleep-service/sleep/dailySleep", query({ date: day }));

const hrvSummaries = (c: GarminClient, first: string, last: string) => c.get(`/hrv-service/hrv/daily/${first}/${last}`);

async function bodyBattery(c: GarminClient, first: string, last: string, chunks?: number | null) {
  const reports = await inWindows(first, last, BODY_BATTERY_MAX_DAYS, (a, b) =>
    c.get("/wellness-service/wellness/bodyBattery/reports/daily", query({ startDate: a, endDate: b, chunks })),
  );
  return chunks === null || chunks === undefined ? without(reports, BODY_BATTERY_SAMPLES) : reports;
}

const searchActivities = (c: GarminClient, filters: URLSearchParams, limit: number, offset: number) => {
  const params = query({ start: offset, limit });
  for (const [k, v] of filters) params.append(k, v);
  return c.get("/activitylist-service/activities/search/activities", params);
};

export function registerTools(server: McpServer, env: ToolEnv) {
  const tz = env.TIMEZONE || "Europe/Amsterdam";
  const fetchGarmin = async (op: (c: GarminClient) => Promise<unknown>) =>
    wrap(await call(env.GARMIN_PERSONAL_API_KEY, op));
  const day = (v?: string) => parseDay(v, tz);
  const range = (a?: string, b?: string) => parseRange(a, b, tz);

  server.registerTool(
    "garmin_get_day",
    {
      title: "Get day overview",
      description:
        "One day at a glance: daily summary (steps, calories, intensity minutes, resting HR, stress, body battery), " +
        "last night's sleep, HRV, body battery, stress, and the day's activities. A section Garmin has no data for " +
        'yet comes back as {"error": ...} while the rest still load.\n\ndate: YYYY-MM-DD (default: today).',
      inputSchema: { date },
      annotations: READS_GARMIN,
    },
    async ({ date }) => {
      const d = day(date);
      return fetchGarmin(async (c) => {
        const sections: Record<string, () => Promise<unknown>> = {
          summary: () => dailySummary(c, d),
          sleep: () => sleepDay(c, d),
          hrv: () => hrvSummaries(c, d, d),
          body_battery: () => bodyBattery(c, d, d),
          stress: () => stats(c, "stress", d, d),
          activities: () =>
            searchActivities(c, query({ startDate: d, endDate: d, excludeChildren: true }), DAY_ACTIVITY_LIMIT, 0),
        };
        const record: Record<string, unknown> = { date: d };
        for (const [name, read] of Object.entries(sections)) {
          try {
            record[name] = await read();
          } catch (e) {
            // A 401 propagates so call() can retry with a fresh token.
            if (!(e instanceof HttpError) || e.status === 401) throw e;
            record[name] = { error: e.message };
          }
        }
        return record;
      });
    },
  );

  server.registerTool(
    "garmin_get_daily_summary",
    {
      title: "Get daily summary",
      description:
        "Every all-day wellness total for one date: steps, distance, floors, total/active/BMR calories, intensity " +
        "minutes, heart rate, stress, body battery, SpO2, respiration, and time active/sedentary/asleep.\n\n" +
        "date: YYYY-MM-DD (default: today).",
      inputSchema: { date },
      annotations: READS_GARMIN,
    },
    async ({ date }) => {
      const d = day(date);
      return fetchGarmin((c) => dailySummary(c, d));
    },
  );

  server.registerTool(
    "garmin_get_daily_summaries",
    {
      title: "Get daily summaries",
      description:
        "Daily wellness summaries across a date range, grouped per day (movement, calories, heart rate, intensity " +
        "minutes, stress, body battery, hydration, respiration, pulse ox, jet lag). About 1-2 KB per day, so for a " +
        "long trend in one metric prefer garmin_get_steps, garmin_get_stress, or garmin_get_sleep_summaries.\n\n" +
        "start, end: YYYY-MM-DD inclusive (default: the 7 days ending today). Ranges over a year are fetched in " +
        "yearly requests.",
      inputSchema: { start, end },
      annotations: READS_GARMIN,
    },
    async ({ start, end }) => {
      const [a, b] = range(start, end);
      return fetchGarmin(async (c) => ({
        data: await inWindows(a, b, SUMMARIES_MAX_DAYS, async (x, y) => {
          const page = await c.get("/usersummary-service/v2/dailysummaries", query({ startDate: x, endDate: y }));
          return page?.data;
        }),
      }));
    },
  );

  const statsTool = (
    name: string,
    title: string,
    metric: keyof typeof STATS_MAX_DAYS,
    text: string,
  ) =>
    server.registerTool(
      name,
      {
        title,
        description:
          `${text}\n\nstart, end: YYYY-MM-DD inclusive (default: the 7 days ending today). Any length works; long ` +
          `ranges are fetched ${STATS_MAX_DAYS[metric]} days at a time.`,
        inputSchema: { start, end },
        annotations: READS_GARMIN,
      },
      async ({ start, end }) => {
        const [a, b] = range(start, end);
        return fetchGarmin((c) => stats(c, metric, a, b));
      },
    );

  statsTool("garmin_get_steps", "Get steps", "steps", "Daily total steps, distance (meters), and step goal.");
  statsTool(
    "garmin_get_stress",
    "Get stress",
    "stress",
    "Daily overall stress level (0-100) and seconds spent in high, medium, low, and rest stress.",
  );
  statsTool(
    "garmin_get_hydration",
    "Get hydration",
    "hydration",
    "Daily water intake, goal, estimated sweat loss, and intake logged during activities, all in mL.",
  );

  server.registerTool(
    "garmin_get_body_battery",
    {
      title: "Get body battery",
      description:
        "Daily Body Battery: amount charged and drained, plus the events that moved it (sleep, activities, stress) " +
        "with Garmin's feedback.\n\nstart, end: YYYY-MM-DD inclusive (default: the 7 days ending today). Any length " +
        "works; long ranges are fetched 31 days at a time.\nchunks: split each day into this many intervals (e.g. 24 " +
        "for hourly) and include each interval's lowest and highest level. Omitted, the every-few-minutes readings " +
        "are left out to keep the response small.",
      inputSchema: { start, end, chunks: z.number().int().optional() },
      annotations: READS_GARMIN,
    },
    async ({ start, end, chunks }) => {
      const [a, b] = range(start, end);
      return fetchGarmin((c) => bodyBattery(c, a, b, chunks));
    },
  );

  server.registerTool(
    "garmin_get_heart_rate",
    {
      title: "Get heart rate",
      description:
        "Resting, minimum, and maximum heart rate for a day, the 7-day resting average, and any abnormal high/low " +
        "heart rate alerts.\n\ndate: YYYY-MM-DD (default: today).\ninclude_samples: also return the all-day readings " +
        "(large).",
      inputSchema: { date, include_samples: z.boolean().default(false) },
      annotations: READS_GARMIN,
    },
    async ({ date, include_samples }) => {
      const d = day(date);
      return fetchGarmin(async (c) => {
        const record = await c.get("/wellness-service/wellness/dailyHeartRate", query({ date: d }));
        return include_samples ? record : without(record, HEART_RATE_SAMPLES);
      });
    },
  );

  server.registerTool(
    "garmin_get_spo2",
    {
      title: "Get SpO2",
      description:
        "Blood oxygen (pulse ox) for a day: average, lowest, latest, sleep average, 7-day average, hourly averages, " +
        "and altitude acclimation.\n\ndate: YYYY-MM-DD (default: today).\ninclude_samples: also return every " +
        "individual reading (large).",
      inputSchema: { date, include_samples: z.boolean().default(false) },
      annotations: READS_GARMIN,
    },
    async ({ date, include_samples }) => {
      const d = day(date);
      return fetchGarmin(async (c) => {
        const record = await c.get(`/wellness-service/wellness/daily/spo2acclimation/${d}`);
        return include_samples ? record : without(record, SPO2_SAMPLES);
      });
    },
  );

  server.registerTool(
    "garmin_get_wellness_activities",
    {
      title: "Get wellness activities",
      description:
        "Wellness activities recorded by the device, each with its type, start and end time, per-metric summary " +
        "values, and time in zones. Regular workouts like runs and rides are in garmin_search_activities instead.\n\n" +
        "start, end: YYYY-MM-DD inclusive (default: the 7 days ending today).",
      inputSchema: { start, end },
      annotations: READS_GARMIN,
    },
    async ({ start, end }) => {
      const [a, b] = range(start, end);
      return fetchGarmin((c) => c.get(`/wellnessactivity-service/activity/summary/range/${a}/${b}`));
    },
  );

  server.registerTool(
    "garmin_get_sleep",
    {
      title: "Get sleep",
      description:
        "The full sleep record for the night ending on date: sleep score and its components, deep/light/REM/awake " +
        "seconds, start and end times, overnight heart rate, SpO2, respiration, sleep stress, naps, and Garmin's " +
        "feedback.\n\ndate: YYYY-MM-DD, the morning you woke up (default: today, i.e. last night).",
      inputSchema: { date },
      annotations: READS_GARMIN,
    },
    async ({ date }) => {
      const d = day(date);
      return fetchGarmin((c) => sleepDay(c, d));
    },
  );

  server.registerTool(
    "garmin_get_sleep_summaries",
    {
      title: "Get sleep summaries",
      description:
        "Nightly sleep records across a date range, same fields as garmin_get_sleep. Use it for sleep trends.\n\n" +
        "start, end: YYYY-MM-DD inclusive (default: the 7 days ending today). Any length works; long ranges are " +
        "fetched 31 days at a time.",
      inputSchema: { start, end },
      annotations: READS_GARMIN,
    },
    async ({ start, end }) => {
      const [a, b] = range(start, end);
      return fetchGarmin((c) =>
        inWindows(a, b, SLEEP_MAX_DAYS, (x, y) =>
          c.get("/sleep-service/sleep/dailySleepSummariesByDate", query({ startDate: x, endDate: y })),
        ),
      );
    },
  );

  server.registerTool(
    "garmin_get_hrv",
    {
      title: "Get HRV night",
      description:
        "One night of heart-rate variability: the summary (last-night average, 5-minute high, weekly average, " +
        "baseline band, status) plus every reading taken during sleep.\n\ndate: YYYY-MM-DD, the morning you woke up " +
        "(default: today).",
      inputSchema: { date },
      annotations: READS_GARMIN,
    },
    async ({ date }) => {
      const d = day(date);
      return fetchGarmin((c) => c.get(`/hrv-service/hrv/${d}`));
    },
  );

  server.registerTool(
    "garmin_get_hrv_summaries",
    {
      title: "Get HRV summaries",
      description:
        "Nightly HRV summaries across a date range: last-night average, weekly average, baseline band, status, and " +
        "Garmin's feedback.\n\nstart, end: YYYY-MM-DD inclusive (default: the 7 days ending today).",
      inputSchema: { start, end },
      annotations: READS_GARMIN,
    },
    async ({ start, end }) => {
      const [a, b] = range(start, end);
      return fetchGarmin((c) => hrvSummaries(c, a, b));
    },
  );

  server.registerTool(
    "garmin_get_weight",
    {
      title: "Get weight",
      description:
        "Daily weight summaries over a range, the range average, and the nearest weigh-ins before and after it " +
        "(handy when the range itself has none). Weights are in grams; body composition (BMI, body fat %, muscle " +
        "and bone mass) appears when a smart scale recorded it.\n\nstart, end: YYYY-MM-DD inclusive (default: the 7 " +
        "days ending today).\ninclude_all: list every weigh-in per day with its time and body composition, not just " +
        "the latest.",
      inputSchema: { start, end, include_all: z.boolean().default(false) },
      annotations: READS_GARMIN,
    },
    async ({ start, end, include_all }) => {
      const [a, b] = range(start, end);
      return fetchGarmin((c) => c.get(`/weight-service/weight/range/${a}/${b}`, query({ includeAll: include_all })));
    },
  );

  server.registerTool(
    "garmin_get_weight_goals",
    {
      title: "Get weight goals",
      description:
        "Weight goals in effect during a date range and their target ranges.\n\nstart, end: YYYY-MM-DD inclusive " +
        "(default: the 7 days ending today).",
      inputSchema: { start, end },
      annotations: READS_GARMIN,
    },
    async ({ start, end }) => {
      const [a, b] = range(start, end);
      return fetchGarmin((c) => c.get(`/goal-service/goal/user/effective/weightgoal/${a}/${b}`));
    },
  );

  server.registerTool(
    "garmin_get_food_log",
    {
      title: "Get food log",
      description:
        "Foods logged in Garmin Connect's nutrition tracker for a day, with serving sizes, calories and nutrients " +
        "consumed, nutrition goals, and a per-meal breakdown.\n\ndate: YYYY-MM-DD (default: today).\nmeal_id: limit " +
        "to one meal; ids appear in mealDetails of an unfiltered call.\ninclude_media: also return logged food photos.",
      inputSchema: {
        date,
        meal_id: z.number().int().optional(),
        include_goals: z.boolean().default(true),
        include_nutrition: z.boolean().default(true),
        include_media: z.boolean().default(false),
      },
      annotations: READS_GARMIN,
    },
    async ({ date, meal_id, include_goals, include_nutrition, include_media }) => {
      const d = day(date);
      return fetchGarmin((c) =>
        c.get(
          `/nutrition-service/food/logs/${d}`,
          query({
            mealId: meal_id,
            includeGoals: include_goals,
            includeNutrition: include_nutrition,
            includeMedia: include_media,
          }),
        ),
      );
    },
  );

  server.registerTool(
    "garmin_search_activities",
    {
      title: "Search activities",
      description:
        "Recorded activities (runs, rides, swims, strength, dives, ...), newest first, with name, type, start time, " +
        "distance, duration, pace/speed, HR, power, cadence, calories, elevation, and training effect. Pass an " +
        "activityId to garmin_get_activity for splits and full detail.\n\nAll filters are optional and combine:\n" +
        "start, end: YYYY-MM-DD, by the activity's local start date.\nsearch: text in the activity name or " +
        "description.\nactivity_type: parent type key, e.g. running, cycling, swimming, strength_training, hiking, " +
        "walking. activity_subtype: a child key such as trail_running or indoor_cycling. excluded_activity_subtypes: " +
        "child keys to leave out.\nevent_type: race, training, recreation, fitness, specialEvent, or uncategorized. " +
        "favorite: true for favorites only, false for non-favorites.\nexclude_children: hide individual legs of " +
        "multisport activities.\nsort_by: a field such as distance, duration, or name (default: start time).\n" +
        "sort_order: asc or desc (default desc).\nmin_/max_distance (meters), min_/max_duration (timer seconds), " +
        "min_/max_elapsed_duration (seconds including pauses), min_/max_elevation (gain, meters), min_avg_power " +
        "(watts).\nnorth, south, east, west: a bounding box in decimal degrees around the start location; give all " +
        "four or none.\nDives: min_/max_max_depth (centimeters), deco_dive, min_/max_bottom_time (seconds).\n" +
        "required_fields: activity fields that must be present, e.g. avgPower.\nlimit, offset: page through results " +
        "(each activity is about 3-4 KB).",
      inputSchema: {
        start,
        end,
        search: z.string().optional(),
        activity_type: z.string().optional(),
        activity_subtype: z.string().optional(),
        excluded_activity_subtypes: z.array(z.string()).optional(),
        event_type: z.string().optional(),
        favorite: z.boolean().optional(),
        exclude_children: z.boolean().default(true),
        sort_by: z.string().optional(),
        sort_order: z.enum(["asc", "desc"]).optional(),
        min_distance: z.number().int().optional(),
        max_distance: z.number().int().optional(),
        min_duration: z.number().int().optional(),
        max_duration: z.number().int().optional(),
        min_elapsed_duration: z.number().int().optional(),
        max_elapsed_duration: z.number().int().optional(),
        min_elevation: z.number().int().optional(),
        max_elevation: z.number().int().optional(),
        min_avg_power: z.number().int().optional(),
        north: z.number().optional(),
        south: z.number().optional(),
        east: z.number().optional(),
        west: z.number().optional(),
        min_max_depth: z.number().int().optional(),
        max_max_depth: z.number().int().optional(),
        deco_dive: z.boolean().optional(),
        min_bottom_time: z.number().int().optional(),
        max_bottom_time: z.number().int().optional(),
        required_fields: z.array(z.string()).optional(),
        limit: z.number().int().default(10),
        offset: z.number().int().default(0),
      },
      annotations: READS_GARMIN,
    },
    async (a) => {
      let first: string | undefined;
      let last: string | undefined;
      if (a.start !== undefined || a.end !== undefined) [first, last] = range(a.start, a.end);
      const edges = [a.north, a.south, a.east, a.west];
      const anyEdge = edges.some((e) => e !== undefined);
      if (anyEdge && !edges.every((e) => e !== undefined)) {
        throw new Error(
          "Garmin filters by start location only with all four edges: pass north, south, east, and west " +
            "latitudes/longitudes, or none of them.",
        );
      }
      const filters = query({
        startDate: first,
        endDate: last,
        search: a.search,
        activityType: a.activity_type,
        activitySubType: a.activity_subtype,
        excludedActivitySubType: a.excluded_activity_subtypes,
        eventType: a.event_type,
        favorite: a.favorite === undefined ? undefined : Number(a.favorite),
        excludeChildren: a.exclude_children,
        sortBy: a.sort_by,
        sortOrder: a.sort_order,
        minDistance: a.min_distance,
        maxDistance: a.max_distance,
        minDuration: a.min_duration,
        maxDuration: a.max_duration,
        minElapsedDuration: a.min_elapsed_duration,
        maxElapsedDuration: a.max_elapsed_duration,
        minElevation: a.min_elevation,
        maxElevation: a.max_elevation,
        minAvgPower: a.min_avg_power,
        ...(anyEdge
          ? { upperLatitude: a.north, lowerLatitude: a.south, rightLongitude: a.east, leftLongitude: a.west }
          : {}),
        lowerMaxDepth: a.min_max_depth,
        upperMaxDepth: a.max_max_depth,
        decoDive: a.deco_dive,
        minBottomTime: a.min_bottom_time,
        maxBottomTime: a.max_bottom_time,
        requiredField: a.required_fields,
      });
      return fetchGarmin((c) => searchActivities(c, filters, a.limit, a.offset));
    },
  );

  server.registerTool(
    "garmin_get_activity",
    {
      title: "Get activity",
      description:
        "Full detail for one activity: summary metrics (distance, time, pace, HR, power, cadence, elevation, training " +
        "effect, calories), device and location metadata, and split/lap summaries.\n\nactivity_id: activityId from " +
        "garmin_search_activities or garmin_get_day.",
      inputSchema: { activity_id: z.number().int() },
      annotations: READS_GARMIN,
    },
    async ({ activity_id }) => fetchGarmin((c) => c.get(`/activity-service/activity/${activity_id}`)),
  );

  server.registerTool(
    "garmin_get_activity_workouts",
    {
      title: "Get activity workouts",
      description:
        "The structured workout(s) followed during an activity, step by step with targets.\n\nactivity_id: " +
        "activityId from garmin_search_activities or garmin_get_day.",
      inputSchema: { activity_id: z.number().int() },
      annotations: READS_GARMIN,
    },
    async ({ activity_id }) => fetchGarmin((c) => c.get(`/activity-service/activity/${activity_id}/workouts`)),
  );

  server.registerTool(
    "garmin_get_activity_streams",
    {
      title: "Get activity streams",
      description:
        "Time series and laps from the activity's original .FIT file: one row per `interval_s` seconds with t (s " +
        "since start), hr, speed_ms, distance_m, cadence, power_w, altitude_m, temp_c (and lat/lon if include_gps). " +
        "Use for pace/HR curves, zone time and decoupling. interval_s 1-60, default 10.\n\nactivity_id: activityId " +
        "from garmin_search_activities or garmin_get_day.",
      inputSchema: {
        activity_id: z.number().int(),
        interval_s: z.number().int().default(10),
        include_gps: z.boolean().default(false),
      },
      annotations: READS_GARMIN,
    },
    async ({ activity_id, interval_s, include_gps }) => {
      const interval = Math.min(Math.max(interval_s, 1), 60);
      const content = await call(env.GARMIN_PERSONAL_API_KEY, (c) => c.downloadActivity(activity_id));
      return json(parseFit(content, interval, include_gps));
    },
  );

  server.registerTool(
    "garmin_get_profile",
    {
      title: "Get profile settings",
      description:
        "Profile settings: display name, measurement system and display formats, time zone, hydration units and " +
        "containers, and preferred training days. Check measurementSystem before converting units for the user.",
      inputSchema: {},
      annotations: READS_GARMIN,
    },
    async () => fetchGarmin((c) => c.get("/userprofile-service/userprofile/settings")),
  );

  server.registerTool(
    "garmin_get_heart_rate_zones",
    {
      title: "Get heart rate zones",
      description:
        "Heart rate zone floors per sport, with the training method and the resting, max, and lactate threshold " +
        "heart rates the zones were built on.\n\ngenerate_defaults: return Garmin's default zones when none are " +
        "configured.",
      inputSchema: { generate_defaults: z.boolean().default(true) },
      annotations: READS_GARMIN,
    },
    async ({ generate_defaults }) =>
      fetchGarmin((c) => c.get("/biometric-service/heartRateZones/v2", query({ generateDefaults: generate_defaults }))),
  );

  server.registerTool(
    "garmin_get_fitness_age",
    {
      title: "Get fitness age",
      description:
        "Fitness age versus chronological age as of a date, the achievable fitness age, and the components behind " +
        "it (vigorous days and minutes, resting heart rate, BMI or body fat %), or the reason none is available.\n\n" +
        "date: YYYY-MM-DD (default: today).\nfull_history_scan: search all history for the latest value; false " +
        "limits it to the 28 days before date.",
      inputSchema: { date, full_history_scan: z.boolean().default(true) },
      annotations: READS_GARMIN,
    },
    async ({ date, full_history_scan }) => {
      const d = day(date);
      return fetchGarmin((c) =>
        c.get(`/fitnessage-service/fitnessage/v2/${d}`, query({ fullHistoryScan: full_history_scan })),
      );
    },
  );

  server.registerTool(
    "garmin_get_menstrual_cycle",
    {
      title: "Get menstrual cycle",
      description:
        "Menstrual cycle summary as of a date: current phase, day in cycle, days until the next phase, period " +
        "length, fertile window, predicted ovulation and cycle length, and pregnancy details when tracking a " +
        "pregnancy.\n\ndate: YYYY-MM-DD (default: today).",
      inputSchema: { date },
      annotations: READS_GARMIN,
    },
    async ({ date }) => {
      const d = day(date);
      return fetchGarmin((c) => c.get(`/periodichealth-service/menstrualcycle/summary/${d}`));
    },
  );

  server.registerTool(
    "garmin_get_menstrual_day",
    {
      title: "Get menstrual cycle day",
      description:
        "One day in detail: logged symptoms, flow, mood, and other entries, that day's cycle summary, and weekly " +
        "weight goal ranges during pregnancy.\n\ndate: YYYY-MM-DD (default: today).\ntoday: the reference date for " +
        "predictions (default: today).\nreduced: return a lighter response.\nskip_baby_movement: leave out kick " +
        "counts.\ninclude_analysis: add Garmin's cycle analysis.",
      inputSchema: {
        date,
        today: z.string().optional(),
        reduced: z.boolean().default(false),
        skip_baby_movement: z.boolean().default(false),
        include_analysis: z.boolean().default(false),
      },
      annotations: READS_GARMIN,
    },
    async ({ date, today, reduced, skip_baby_movement, include_analysis }) => {
      const d = day(date);
      const ref = day(today);
      return fetchGarmin((c) =>
        c.get(
          `/periodichealth-service/menstrualcycle/dayview/${d}`,
          query({
            todayDate: ref,
            reducedResponse: reduced,
            skipbm: skip_baby_movement,
            includeAnalysis: include_analysis,
          }),
        ),
      );
    },
  );

  // --- intervals.icu ---------------------------------------------------------

  const plannedWorkout = z.object({
    external_id: z.string().describe("Own stable key, must start with 'lr-', e.g. 'lr-2026-11-09-0'"),
    date: z.string().describe("YYYY-MM-DD (local)"),
    type: z.string().default("Run").describe("Run, Ride, Swim, TrailRun or WeightTraining"),
    name: z.string().describe("Title shown in intervals.icu and on the watch"),
    fit_base64: z.string().nullable().optional().describe("Structured workout as a base64 .FIT file (preferred)"),
    description: z.string().nullable().optional().describe("Workout in intervals.icu text syntax, if no FIT file"),
  });

  server.registerTool(
    "intervals_upsert_workouts",
    {
      title: "Upsert planned workouts in intervals.icu",
      description:
        "Write planned workouts to the intervals.icu calendar (which sends them on to Garmin Connect). Upsert on " +
        "external_id: sending the same id again overwrites that workout. With prune_from and prune_to (YYYY-MM-DD), " +
        "workouts with an 'lr-' external_id in that range that are not in `workouts` are deleted, so sessions " +
        "removed from the plan disappear. Workouts created in intervals.icu by hand are never touched.",
      inputSchema: {
        workouts: z.array(plannedWorkout),
        prune_from: z.string().nullable().optional(),
        prune_to: z.string().nullable().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ workouts, prune_from, prune_to }) =>
      json(await intervals.upsertWorkouts(env.INTERVALS_API_KEY, workouts, prune_from, prune_to)),
  );

  server.registerTool(
    "intervals_list_workouts",
    {
      title: "List planned workouts in intervals.icu",
      description:
        "Planned workouts in the intervals.icu calendar between oldest and newest (YYYY-MM-DD), with their " +
        "external_id ('lr-' = written by the training plan).",
      inputSchema: { oldest: z.string(), newest: z.string() },
      annotations: READS_GARMIN,
    },
    async ({ oldest, newest }) => wrap(await intervals.listWorkouts(env.INTERVALS_API_KEY, oldest, newest)),
  );
}
