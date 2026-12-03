// Garmin Personal API MCP server as a Cloudflare Worker, behind single-user OAuth.
//
// - OAuth 2.1 with dynamic client registration (workers-oauth-provider), so
//   claude.ai can connect it as a custom connector. Access requires LOGIN_PASSWORD.
// - /mcp: stateless streamable HTTP MCP endpoint (JSON responses).
// - /healthz: {"ok": true}.
//
// Secrets (npx wrangler secret put <NAME>):
//   GARMIN_PERSONAL_API_KEY  Garmin Connect Personal API key
//   LOGIN_PASSWORD           password you type when connecting a client (>= 12 chars)
//   INTERVALS_API_KEY        optional; enables the intervals.icu tools
// Bindings: OAUTH_KV (KV namespace). Vars: TIMEZONE, ALLOWED_REDIRECT_HOSTS.

import {
  AuthorizationError,
  CimdFetchError,
  OAuthProvider,
  type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { registerTools } from "./tools.ts";

export interface Env {
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  GARMIN_PERSONAL_API_KEY?: string;
  LOGIN_PASSWORD?: string;
  INTERVALS_API_KEY?: string;
  TIMEZONE?: string;
  ALLOWED_REDIRECT_HOSTS?: string;
}

const USER_ID = "owner";
const ACCESS_TTL = 60 * 60;
const REFRESH_TTL = 90 * 24 * 60 * 60;
const SECURITY_HEADERS = { "Cache-Control": "no-store", "X-Frame-Options": "DENY" };

// --- MCP endpoint -----------------------------------------------------------

const mcpHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method !== "POST") {
      // Stateless server: no SSE stream to resume, no session to delete.
      return new Response(null, { status: 405, headers: { Allow: "POST" } });
    }
    const server = new McpServer({ name: "garmin", version: "1.0.0" });
    registerTools(server, env);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    return transport.handleRequest(request);
  },
};

// --- login / consent page ----------------------------------------------------

const escape = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(body: string, status = 200, headers?: Headers): Response {
  const h = headers ?? new Headers();
  h.set("Content-Type", "text/html; charset=utf-8");
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) h.set(k, v);
  const html = `<!doctype html><html lang="nl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Garmin MCP</title>
<style>body{background:#070B16;color:#E5E7EB;font:16px system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;padding:16px}
form,main{max-width:360px;width:100%}h1{font-size:20px}p{color:#9CA3AF}.err{color:#F43F5E}
input,button{width:100%;box-sizing:border-box;padding:12px;margin-top:12px;border-radius:8px;font-size:16px}
input{background:#111827;border:1px solid #374151;color:#E5E7EB}button{background:#FBBF24;border:0;font-weight:600;cursor:pointer}</style>
</head><body>${body}</body></html>`;
  return new Response(html, { status, headers: h });
}

const errorPage = (message: string, status = 400) =>
  page(`<main><h1>Garmin MCP</h1><p class="err">${escape(message)}</p></main>`, status);

function loginForm(clientName: string, redirectHost: string, handle: string, error = "") {
  return `<form method="post" action="/authorize">
<h1>Garmin MCP</h1>
<p>${escape(clientName || "Een app")} vraagt toegang tot je Garmin-data en stuurt je daarna terug naar <b>${escape(redirectHost)}</b>.</p>
${error ? `<p class="err">${escape(error)}</p>` : ""}<input type="hidden" name="handle" value="${escape(handle)}">
<input type="hidden" name="client" value="${escape(clientName)}"><input type="hidden" name="host" value="${escape(redirectHost)}">
<input type="password" name="password" placeholder="Wachtwoord" autocomplete="current-password" autofocus required>
<button type="submit">Toegang geven</button></form>`;
}

function allowedHosts(env: Env): string[] {
  return (env.ALLOWED_REDIRECT_HOSTS || "claude.ai,claude.com")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

export function redirectAllowed(uri: string, hosts: string[]): boolean {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  return url.protocol === "https:" && hosts.some((h) => host === h || host.endsWith(`.${h}`));
}

async function timingSafeEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(ha, hb);
}

async function authorize(request: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const password = env.LOGIN_PASSWORD ?? "";
  if (password.length < 12) return errorPage("LOGIN_PASSWORD is niet ingesteld (minimaal 12 tekens).", 500);

  try {
    if (request.method === "GET") {
      const authRequest = await oauth.parseAuthRequest(request);
      const details = await oauth.describeConsent(authRequest);
      if (!redirectAllowed(details.redirectUri, allowedHosts(env))) {
        return errorPage("Deze app mag niet terugsturen naar " + details.redirectHost + ".", 403);
      }
      const consent = await oauth.beginConsent(authRequest);
      return page(loginForm(details.clientName, details.redirectHost, consent.handle), 200, consent.headers);
    }

    if (request.method === "POST") {
      const form = await request.formData();
      const handle = String(form.get("handle") ?? "");
      const ok = await timingSafeEqual(String(form.get("password") ?? ""), password);
      if (!ok) {
        await new Promise((r) => setTimeout(r, 2000)); // slow down guessing
        const client = String(form.get("client") ?? "");
        const host = String(form.get("host") ?? "");
        return page(loginForm(client, host, handle, "Onjuist wachtwoord."), 401);
      }
      const approved = await oauth.approveConsent(request, handle);
      if (!redirectAllowed(approved.request.redirectUri, allowedHosts(env))) {
        return errorPage("Deze app mag hier niet naartoe terugsturen.", 403);
      }
      const { redirectTo } = await oauth.completeAuthorization({
        request: approved.request,
        userId: USER_ID,
        metadata: {},
        scope: approved.request.scope,
        props: { userId: USER_ID },
      });
      approved.headers.set("Location", redirectTo);
      return new Response(null, { status: 302, headers: approved.headers });
    }
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
    if (error instanceof AuthorizationError) {
      return errorPage(`Verlopen of ongeldig verzoek. Start de koppeling opnieuw. (${error.description ?? ""})`);
    }
    if (error instanceof CimdFetchError) return errorPage("Deze app kon niet worden geverifieerd.");
    throw error;
  }
  return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });
}

const defaultHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/healthz") return Response.json({ ok: true });
    if (pathname === "/authorize") return authorize(request, env);
    return new Response("Not found", { status: 404 });
  },
};

// --- provider ----------------------------------------------------------------

// The resource URL must be absolute, so the provider is built on the first
// request from the hostname the Worker is served on.
const providers = new Map<string, OAuthProvider<Env>>();

function providerFor(origin: string, env: Env): OAuthProvider<Env> {
  let provider = providers.get(origin);
  if (!provider) {
    const hosts = allowedHosts(env);
    provider = new OAuthProvider<Env>({
      apiRoute: "/mcp",
      apiHandler: mcpHandler as any,
      defaultHandler: defaultHandler as any,
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/token",
      clientRegistrationEndpoint: "/register",
      resourceMetadata: { resource: `${origin}/mcp`, authorization_servers: [origin] },
      accessTokenTTL: ACCESS_TTL,
      refreshTokenTTL: REFRESH_TTL,
      // Like the Fly version: a connection stays valid while it keeps refreshing.
      refreshTokenIdleTTL: REFRESH_TTL,
      clientRegistrationCallback: ({ clientMetadata }) => {
        const uris = Array.isArray(clientMetadata.redirect_uris) ? clientMetadata.redirect_uris.map(String) : [];
        if (!uris.length || !uris.every((u) => redirectAllowed(u, hosts))) {
          return { code: "invalid_redirect_uri", description: "redirect_uri host is not allowed on this server" };
        }
      },
    });
    providers.set(origin, provider);
  }
  return provider;
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return providerFor(new URL(request.url).origin, env).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
