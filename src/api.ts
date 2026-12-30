// The API client: authentication, the Figala-Org header, refreshing OAuth tokens, and turning API errors into CLI errors
// that keep the API's code, next_step and links (the agent follows next_step before asking the user).
import { type CredentialStore, type Credentials, readConfig } from "./config.ts";
import { CliError, EXIT } from "./output.ts";

export type AuthKind = "oauth" | "api_token" | "sandbox" | "none";
export interface Auth { kind: AuthKind; bearer?: string; org?: string | null; refresh?: () => Promise<string | null> }

/**
 * A request that got no answer. Behind a proxy the reason is usually Node.js: fetch reads HTTPS_PROXY only with
 * NODE_USE_ENV_PROXY=1 (Node.js 22.21 and 24.0 or newer; https://nodejs.org/api/cli.html). Bun, in the single-file binary, reads it alone.
 */
export function unreachable(host: string, e: unknown, env: NodeJS.ProcessEnv = process.env): CliError {
  const cause = (e as { cause?: { code?: string } })?.cause?.code;
  const proxy = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"].find((k) => env[k]);
  return new CliError(`cannot reach ${host}: ${(e as Error)?.message ?? e}${cause ? ` (${cause})` : ""}`, EXIT.error, { code: "network.unreachable", retryable: true,
    next_step: proxy && env.NODE_USE_ENV_PROXY !== "1" && !process.versions.bun
      ? `${proxy} is set, and Node.js uses it only with NODE_USE_ENV_PROXY=1 (Node.js 22.21, 24 or newer): set that variable too (for \`figala mcp\`: in the server's env), then retry.`
      : "Check the network. In a sandbox or behind a firewall allow outgoing HTTPS to api.figala.dev and figala.dev (an agent asks the user for network access), then retry." });
}

export interface ApiOptions { base: string; auth: Auth; userAgent: string; fetch?: typeof fetch }

export interface RequestOptions {
  body?: unknown;
  raw?: Uint8Array;
  contentType?: string;
  query?: Record<string, string | number | boolean | undefined | null>;
  /** These statuses are returned instead of thrown. */
  allow?: number[];
  /** Skip the Figala-Org header (calls that do not belong to an organization). */
  noOrg?: boolean;
}

export class Api {
  readonly base: string;
  readonly auth: Auth;
  readonly userAgent: string;
  readonly fetch: typeof fetch;
  constructor(o: ApiOptions) { this.base = o.base; this.auth = o.auth; this.userAgent = o.userAgent; this.fetch = o.fetch ?? globalThis.fetch; }

  async request<T = unknown>(method: string, path: string, o: RequestOptions = {}): Promise<{ status: number; data: T; body: any }> {
    const url = new URL(path.startsWith("http") ? path : `${this.base}${path}`);
    for (const [k, v] of Object.entries(o.query ?? {})) if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
    const send = async (bearer: string | undefined) => {
      const headers: Record<string, string> = { "user-agent": this.userAgent, accept: "application/json" };
      if (bearer) headers.authorization = `Bearer ${bearer}`;
      // An fgl_ token belongs to one organization, so it needs no header; an agency's token gets one (inOrg) for a client's.
      if ((this.auth.kind === "oauth" || this.auth.kind === "api_token") && this.auth.org && !o.noOrg) headers["figala-org"] = this.auth.org;
      let body: string | Uint8Array | undefined;
      if (o.raw) { headers["content-type"] = o.contentType ?? "application/octet-stream"; body = o.raw; }
      else if (o.body !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(o.body); }
      try {
        // Cast: under the DOM types (the panel typechecks this file too) a Uint8Array is not always a body type; at runtime it is.
        return await this.fetch(url, { method, headers, ...(body !== undefined ? { body: body as NonNullable<RequestInit["body"]> } : {}), redirect: "manual" });
      } catch (e) {
        throw unreachable(url.host, e);
      }
    };
    let res = await send(this.auth.bearer);
    if (res.status === 401 && this.auth.kind === "oauth" && this.auth.refresh) {
      const fresh = await this.auth.refresh();
      if (fresh) { this.auth.bearer = fresh; res = await send(fresh); }
    }
    const text = await res.text();
    let body: any;
    try { body = text ? JSON.parse(text) : undefined; } catch { body = text; }
    if (res.ok || o.allow?.includes(res.status)) return { status: res.status, data: (body?.data ?? body) as T, body };
    throw apiError(res.status, body);
  }

  /** A file from the API (a PDF, a ZIP): its bytes and the name the server gives it. */
  async download(path: string): Promise<{ name: string; bytes: Uint8Array }> {
    const headers: Record<string, string> = { "user-agent": this.userAgent };
    if (this.auth.bearer) headers.authorization = `Bearer ${this.auth.bearer}`;
    if ((this.auth.kind === "oauth" || this.auth.kind === "api_token") && this.auth.org) headers["figala-org"] = this.auth.org;
    const res = await this.fetch(new URL(`${this.base}${path}`), { headers, redirect: "manual" });
    if (!res.ok) {
      const t = await res.text();
      let b: any; try { b = JSON.parse(t); } catch { b = t; }
      throw apiError(res.status, b);
    }
    // Only the last part of the name: it must not leave the folder.
    const name = decodeURIComponent(/filename\*=UTF-8''([^;]+)/i.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? "").split(/[\\/]/).pop()?.replace(/^\.+/, "") || "download";
    return { name, bytes: new Uint8Array(await res.arrayBuffer()) };
  }

  /** An event stream (SSE): yields {event, data} until the server closes it. */
  async *stream(path: string, o: { query?: RequestOptions["query"]; signal?: AbortSignal } = {}) {
    const url = new URL(`${this.base}${path}`);
    for (const [k, v] of Object.entries(o.query ?? {})) if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
    const headers: Record<string, string> = { "user-agent": this.userAgent, accept: "text/event-stream" };
    if (this.auth.bearer) headers.authorization = `Bearer ${this.auth.bearer}`;
    if (this.auth.kind === "oauth" && this.auth.org) headers["figala-org"] = this.auth.org;
    const res = await this.fetch(url, { headers, ...(o.signal ? { signal: o.signal } : {}) });
    if (!res.ok || !res.body) {
      const t = await res.text();
      let b: any; try { b = JSON.parse(t); } catch { b = t; }
      throw apiError(res.status, b);
    }
    const dec = new TextDecoder();
    let buf = "";
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buf += dec.decode(chunk, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        let event = "message";
        const data: string[] = [];
        for (const line of block.split("\n")) {
          if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
        }
        if (data.length) yield { event, data: data.join("\n") };
      }
    }
  }
}

/** API error → CLI error: 401 means sign in (exit 3); the API's code, next_step and links stay in the data. */
export function apiError(status: number, body: any): CliError {
  const e = body?.error && typeof body.error === "object" ? body.error : { message: typeof body === "string" && body ? body.slice(0, 300) : `HTTP ${status}` };
  const data = { status, ...e };
  if (status === 401) {
    return new CliError(e.message ?? "sign-in required", EXIT.login, { ...data, next_step: e.next_step ?? "Sign in: run `figala login` (or set FIGALA_TOKEN)." });
  }
  if (e.code === "org.not_selected") {
    return new CliError(e.message, EXIT.usage, { ...data, next_step: "Choose the organization: `figala orgs` lists them, `figala orgs use <slug>` sets the default (or pass --org)." });
  }
  return new CliError(e.message ?? `HTTP ${status}`, EXIT.error, data);
}

// --- resolving the authentication ---------------------------------------------------------------------------------

/** Refreshes an OAuth token with its refresh token; null if it cannot (then the user signs in again). */
export async function refreshOAuth(c: Extract<Credentials, { type: "oauth" }>, store: CredentialStore, f: typeof fetch = fetch): Promise<string | null> {
  if (!c.refresh_token) return null;
  const res = await f(c.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: c.refresh_token, client_id: c.client_id, resource: c.resource }) }).catch(() => null);
  if (!res?.ok) return null;
  const t = await res.json() as { access_token?: string; refresh_token?: string; expires_in?: number };
  if (!t.access_token) return null;
  const next = { ...c, access_token: t.access_token, ...(t.refresh_token ? { refresh_token: t.refresh_token } : {}), expires_at: Date.now() + (t.expires_in ?? 3600) * 1000 };
  await store.set(next);
  return t.access_token;
}

/**
 * The order: FIGALA_TOKEN (never stored; fgl_ API token, fsb_ sandbox token, or an OAuth access token), then the stored
 * credentials (refreshed when about to expire), else none. The organization for OAuth: --org, FIGALA_ORG, the linked
 * project's, the configured default.
 */
export async function resolveAuth(o: { env: NodeJS.ProcessEnv; store: CredentialStore; orgFlag?: string | undefined; linkOrg?: string | undefined; f?: typeof fetch }): Promise<Auth> {
  const org = o.orgFlag || o.env.FIGALA_ORG || o.linkOrg || readConfig(o.env).org || null;
  const env = o.env.FIGALA_TOKEN?.trim();
  if (env) {
    if (env.startsWith("fgl_")) return { kind: "api_token", bearer: env };
    if (env.startsWith("fsb_")) return { kind: "sandbox", bearer: env };
    return { kind: "oauth", bearer: env, org };
  }
  const c = await o.store.get();
  if (!c) return { kind: "none" };
  if (c.type === "api_token") return { kind: "api_token", bearer: c.token };
  const refresh = () => refreshOAuth(c, o.store, o.f);
  const bearer = c.expires_at - Date.now() < 60_000 ? (await refresh()) ?? c.access_token : c.access_token;
  return { kind: "oauth", bearer, org, refresh };
}
