// Garmin Connect Personal API client: exchanges the personal API key for a
// short-lived bearer token and reads JSON endpoints. Port of the Python
// packages garmin-connect-personal-api-python and garmin-personal-mcp.

export const BASE_URL = "https://personal.connectapi.garmin.com";
const TOKEN_PATH = "/personalapitoken-service/personal-api/personal-api-key/token";
const KEY_PAGE = "https://connect.garmin.com/app/settings/personalApiToken";
const RECONNECT_HINT =
  `Create a new key at ${KEY_PAGE} and set it with ` +
  "`npx wrangler secret put GARMIN_PERSONAL_API_KEY`.";
const REFRESH_WINDOW_S = 60 * 60;
const TIMEOUT_MS = 30_000;

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, method: string, url: string, text: string) {
    const body = text.trim();
    super(`${method} ${url} returned HTTP ${status}${body ? `: ${body.slice(0, 500)}` : ""}`);
    this.status = status;
  }
}

export class ApiKeyError extends Error {}

export type QueryValue = string | number | boolean | Date | string[] | null | undefined;

/** Drops unset values and empty lists; booleans go out lowercase. */
export function query(values: Record<string, QueryValue>): URLSearchParams {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(values)) {
    if (value === null || value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) params.append(name, item);
    } else {
      params.append(name, String(value));
    }
  }
  return params;
}

interface CachedToken {
  fingerprint: string;
  token: string;
  expiresAt: number;
}

// Lives as long as the Worker isolate; a cold isolate exchanges the key again.
let cached: CachedToken | null = null;

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function jwtExpiration(token: string): number {
  try {
    const part = token.split(".")[1];
    const json = atob(part.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (part.length % 4)) % 4));
    const exp = Number(JSON.parse(json).exp);
    if (!Number.isFinite(exp)) throw new Error();
    return exp;
  } catch {
    throw new ApiKeyError("The Garmin token endpoint did not return a JWT with an exp claim.");
  }
}

async function bearerToken(apiKey: string | undefined, forceRefresh: boolean): Promise<string> {
  const key = (apiKey ?? "").trim();
  if (!key) throw new ApiKeyError(`No Garmin Personal API key is set on the server. ${RECONNECT_HINT}`);
  const fingerprint = await sha256(key);
  const now = Date.now() / 1000;
  if (!forceRefresh && cached && cached.fingerprint === fingerprint && cached.expiresAt - now > REFRESH_WINDOW_S) {
    return cached.token;
  }
  const url = `${BASE_URL}${TOKEN_PATH}`;
  const resp = await fetch(url, {
    method: "POST",
    headers: { Accept: "*/*", Authorization: `ApiKey ${key}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await resp.text();
  if (!resp.ok) {
    if ([400, 401, 403].includes(resp.status)) {
      throw new ApiKeyError(
        `Garmin rejected the Personal API key (HTTP ${resp.status}); it may have expired or been deleted. ${RECONNECT_HINT}`,
      );
    }
    throw new HttpError(resp.status, "POST", url, text);
  }
  const token = text.trim();
  cached = { fingerprint, token, expiresAt: jwtExpiration(token) };
  return token;
}

export class GarminClient {
  private readonly bearer: string;
  constructor(bearer: string) {
    this.bearer = bearer;
  }

  private async response(path: string, params?: URLSearchParams, accept = "application/json"): Promise<Response> {
    const qs = params && [...params.keys()].length ? `?${params}` : "";
    const url = `${BASE_URL}${path}`;
    const resp = await fetch(url + qs, {
      headers: { Accept: accept, Authorization: `Bearer ${this.bearer}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!resp.ok) throw new HttpError(resp.status, "GET", url, await resp.text());
    return resp;
  }

  /** GET a path and return decoded JSON, or null when the body is empty. */
  async get(path: string, params?: URLSearchParams): Promise<any> {
    const text = await (await this.response(path, params)).text();
    return text ? JSON.parse(text) : null;
  }

  /** The original activity file as ZIP bytes. */
  async downloadActivity(activityId: number): Promise<Uint8Array> {
    if (!Number.isSafeInteger(activityId) || activityId <= 0) {
      throw new Error("activity_id must be a positive integer");
    }
    const resp = await this.response(
      `/download-service/files/activity/${activityId}`,
      undefined,
      "application/zip, application/x-zip-compressed, application/octet-stream",
    );
    const bytes = new Uint8Array(await resp.arrayBuffer());
    if (!bytes.length) throw new Error("The original activity file response was empty");
    return bytes;
  }
}

/** Run op with a bearer token; a 401 gets one retry with a freshly exchanged token. */
export async function call<T>(apiKey: string | undefined, op: (c: GarminClient) => Promise<T>): Promise<T> {
  try {
    return await op(new GarminClient(await bearerToken(apiKey, false)));
  } catch (e) {
    if (!(e instanceof HttpError) || e.status !== 401) throw e;
  }
  return op(new GarminClient(await bearerToken(apiKey, true)));
}

// --- dates ------------------------------------------------------------------

export const DEFAULT_SPAN_DAYS = 7;

export function today(timeZone: string): string {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(
    new Date(),
  );
}

export function parseDay(value: string | null | undefined, timeZone: string): string {
  if (value === null || value === undefined) return today(timeZone);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const d = m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null;
  if (!d || d.toISOString().slice(0, 10) !== value) {
    throw new Error(`dates must be YYYY-MM-DD, got ${JSON.stringify(value)}`);
  }
  return value;
}

export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function parseRange(
  start: string | null | undefined,
  end: string | null | undefined,
  timeZone: string,
): [string, string] {
  const last = parseDay(end, timeZone);
  if (start === null || start === undefined) return [addDays(last, -(DEFAULT_SPAN_DAYS - 1)), last];
  const first = parseDay(start, timeZone);
  if (first > last) throw new Error(`start (${first}) must be on or before end (${last}); swap them`);
  return [first, last];
}

export function* windows(start: string, end: string, maxDays: number): Generator<[string, string]> {
  let first = start;
  while (first <= end) {
    const candidate = addDays(first, maxDays - 1);
    const last = candidate < end ? candidate : end;
    yield [first, last];
    first = addDays(last, 1);
  }
}

/** Split a range over an endpoint's maximum into consecutive requests and concatenate the rows. */
export async function inWindows(
  start: string,
  end: string,
  maxDays: number,
  fetchRows: (first: string, last: string) => Promise<any[] | null | undefined>,
): Promise<any[]> {
  const rows: any[] = [];
  for (const [first, last] of windows(start, end, maxDays)) rows.push(...((await fetchRows(first, last)) ?? []));
  return rows;
}

export function without(record: any, fields: readonly string[]): any {
  if (Array.isArray(record)) return record.map((item) => without(item, fields));
  if (record === null || typeof record !== "object") return record;
  return Object.fromEntries(Object.entries(record).filter(([k]) => !fields.includes(k)));
}
