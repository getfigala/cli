// `figala login`: the device code flow (RFC 8628) against the platform's OAuth server, or an API token from stdin.
//
// - For a person at a terminal: the code and the link go to stderr, the browser opens (https only), we wait.
// - For an agent or CI it never blocks: it prints the link and the code (also in the JSON), saves the pending login, and
//   exits with 3. The agent gives the link to the user, then `figala login --continue` waits for the approval. A second
//   `figala login` keeps the link that waits: the user may be approving it right now, and a new one would lose that.
// - Any other command takes over an approval that waits (takeSignIn): an agent often deploys right after the user said "done",
//   without `figala login --continue`.
// - `figala login --with-token` reads an fgl_ API token from stdin (never from the command line, where other processes see it).
// - The token never goes to stdout. Polling follows RFC 8628 3.5: at least `interval` seconds, +5 on slow_down. A 429 (the
//   server's rate limit, shared by everyone behind one address) is a slow_down too, waiting at least its Retry-After, and so is
//   a dropped connection or a 5xx. When the wait ends on one of these, we say that the check did not get through: the user may
//   have approved long ago, and "not approved yet" would send them back to the link for nothing.
import { spawn } from "node:child_process";
import { join } from "node:path";
import { Api, unreachable } from "./api.ts";
import { checkConfigWritable, configDir, type Credentials, type CredentialStore, readConfig, readJson, writeConfig, writePrivateJson } from "./config.ts";
import { CliError, EXIT, type Out } from "./output.ts";
import { existsSync, rmSync } from "node:fs";

export interface CliOAuth { client_id: string; device_authorization_endpoint: string; token_endpoint: string; resource: string; scopes: string[] }
interface Pending {
  api: string; client_id: string; token_endpoint: string; resource: string;
  device_code: string; user_code: string; verification_uri: string; verification_uri_complete: string | null;
  interval: number; expires_at: number;
}

const pendingFile = (env: NodeJS.ProcessEnv) => join(configDir(env), "device.json");

/** The OAuth settings from GET /v1/cli. FIGALA_AUTH_URL overrides the auth base (for test clusters reached through a tunnel). */
export async function cliOAuth(api: Api, env: NodeJS.ProcessEnv): Promise<CliOAuth> {
  const { body } = await api.request<CliOAuth>("GET", "/v1/cli", { noOrg: true });
  const c = body as CliOAuth;
  if (env.FIGALA_AUTH_URL) {
    const b = env.FIGALA_AUTH_URL.replace(/\/+$/, "");
    return { ...c, device_authorization_endpoint: `${b}/device/code`, token_endpoint: `${b}/oauth2/token` };
  }
  return c;
}

export function openBrowser(url: string) {
  if (!/^https:\/\//.test(url)) return false;
  const [cmd, args] = process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  try { spawn(cmd as string, args as string[], { stdio: "ignore", detached: true }).on("error", () => {}).unref(); return true; } catch { return false; }
}

async function startDevice(c: CliOAuth, api: string, f: typeof fetch): Promise<Pending> {
  const res = await f(c.device_authorization_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({ client_id: c.client_id, scope: c.scopes.join(" "), resource: c.resource }) }).catch((e) => { throw unreachable(new URL(c.device_authorization_endpoint).host, e); });
  const j = await res.json().catch(() => ({})) as Record<string, any>;
  if (res.status === 429) throw new CliError("too many sign-ins from this network just now", EXIT.error, { code: "login.rate_limited", retryable: true, next_step: `Run \`figala login\` again in ${retryAfter(res) || 30} seconds.` });
  if (!res.ok || !j.device_code) throw new CliError(`the sign-in could not start (${res.status} ${j.error ?? ""})`, EXIT.error, { code: "login.start_failed", retryable: true });
  return { api, client_id: c.client_id, token_endpoint: c.token_endpoint, resource: c.resource, device_code: j.device_code, user_code: j.user_code,
    verification_uri: j.verification_uri, verification_uri_complete: j.verification_uri_complete ?? null,
    interval: Math.max(1, Number(j.interval ?? 5)), expires_at: Date.now() + Number(j.expires_in ?? 900) * 1000 };
}

/** `unchecked`: the last check did not get through (rate limit, network, server), so the approval may already be there. */
type Poll = { status: "ok"; access_token: string; refresh_token?: string; expires_in?: number } | { status: "pending"; unchecked?: "rate_limited" | "unreachable"; retryAfter?: number } | { status: "denied" | "expired" };

/** Seconds to wait: the standard header, or the auth library's own X-Retry-After. */
const retryAfter = (res: Response) => Math.min(Number(res.headers.get("retry-after")) || Number(res.headers.get("x-retry-after")) || 0, 300);

async function pollOnce(p: Pending, f: typeof fetch): Promise<Poll & { slowDown?: boolean }> {
  const res = await f(p.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: p.device_code, client_id: p.client_id }) }).catch(() => null);
  if (res?.status === 429) return { status: "pending", slowDown: true, unchecked: "rate_limited", retryAfter: retryAfter(res) };
  if (!res || res.status >= 500) return { status: "pending", slowDown: true, unchecked: "unreachable" };
  const j = await res.json().catch(() => ({})) as Record<string, any>;
  if (res.ok && j.access_token) return { status: "ok", access_token: j.access_token, refresh_token: j.refresh_token, expires_in: j.expires_in };
  if (j.error === "authorization_pending") return { status: "pending" };
  if (j.error === "slow_down") return { status: "pending", slowDown: true };
  if (j.error === "access_denied") return { status: "denied" };
  if (j.error === "expired_token") return { status: "expired" };
  throw new CliError(`the sign-in failed (${res.status} ${j.error ?? ""})`, EXIT.error, { code: "login.failed" });
}

/** Polls until approved, denied, expired, or `until` (ms epoch). */
async function poll(p: Pending, f: typeof fetch, until: number, sleep: (ms: number) => Promise<void>): Promise<Poll> {
  let interval = p.interval * 1000, last: Poll = { status: "pending" };
  const end = Math.min(until, p.expires_at);
  while (Date.now() < end) {
    const r = await pollOnce(p, f);
    if (r.status !== "pending") return r;
    last = r;
    if (r.slowDown) interval += 5000;
    const wait = Math.max(interval, (r.retryAfter ?? 0) * 1000), left = end - Date.now();
    if (wait >= left) { await sleep(Math.max(0, left)); break; } // a tool call must return in time, whatever the server asks for
    await sleep(wait);
  }
  return Date.now() >= p.expires_at ? { status: "expired" } : last;
}

/** Why there is no approval yet, and what to do: `again` is the command or the tool to call. */
function pendingText(r: Extract<Poll, { status: "pending" }>, p: Pending, again: string) {
  const link = p.verification_uri_complete ?? p.verification_uri;
  if (r.unchecked === "rate_limited") return { code: "login.rate_limited", message: "the approval could not be checked yet: too many sign-in checks from this network",
    next_step: `If the user already approved, nothing is lost: ${again} in ${Math.max(10, r.retryAfter ?? 0)} seconds. If not, the link is ${link}.` };
  if (r.unchecked === "unreachable") return { code: "login.unreachable", message: "the approval could not be checked yet: Figala did not answer",
    next_step: `If the user already approved, nothing is lost: ${again} in 10 seconds. If not, the link is ${link}.` };
  return { code: "login.pending", message: "no approval yet", next_step: `Not approved yet: ask the user to open ${link}, check that it shows the code ${p.user_code}, and approve; then ${again}.` };
}

const REUSE_MS = 5 * 60_000;
/** The sign-in that already waits for this API address, asked once: approved meanwhile, or still open long enough to give its link again. */
async function waiting(ctx: LoginContext, f: typeof fetch): Promise<{ pending: Pending; first: Poll | null } | null> {
  const p = readJson<Pending>(pendingFile(ctx.env));
  if (!p || p.api !== ctx.apiBase || p.expires_at <= Date.now()) return null;
  const r = await pollOnce(p, f).catch(() => null);
  if (r?.status === "ok") return { pending: p, first: r };
  return r?.status === "pending" && p.expires_at - Date.now() > REUSE_MS ? { pending: p, first: null } : null;
}

/** After a successful sign-in: the user and the organizations; the only organization becomes the default. */
async function afterLogin(apiBase: string, token: string, env: NodeJS.ProcessEnv, f: typeof fetch, ua: string) {
  const api = new Api({ base: apiBase, auth: { kind: "oauth", bearer: token }, userAgent: ua, fetch: f });
  const me = (await api.request<any>("GET", "/v1/me", { noOrg: true })).data;
  const orgs = (me?.organizations ?? []) as Array<{ id: string; slug: string; name: string; role: string }>;
  const cfg = readConfig(env);
  if (!cfg.org && orgs.length === 1) writeConfig({ ...cfg, org: orgs[0]!.id }, env);
  return { user: me?.user ?? null, organizations: orgs, organization: (readConfig(env).org ? orgs.find((o) => o.id === readConfig(env).org) : null) ?? null };
}

/** Keeps the approved sign-in on this computer; the pending one is done. */
async function keep(ctx: Pick<LoginContext, "apiBase" | "env" | "store" | "out" | "userAgent">, p: Pending, r: Extract<Poll, { status: "ok" }>, f: typeof fetch) {
  const where = await ctx.store.set({ type: "oauth", access_token: r.access_token, ...(r.refresh_token ? { refresh_token: r.refresh_token } : {}),
    expires_at: Date.now() + (r.expires_in ?? 3600) * 1000, client_id: p.client_id, resource: p.resource, token_endpoint: p.token_endpoint });
  // After the store: another process that finds no pending sign-in looks for the credentials (taken).
  rmSync(pendingFile(ctx.env), { force: true });
  if (where.where === "file") ctx.out.warn(`no system keychain: the credentials are stored in ${join(configDir(ctx.env), "credentials.json")} (mode 0600)`);
  return { ...await afterLogin(ctx.apiBase, r.access_token, ctx.env, f, ctx.userAgent), stored_in: where.where };
}

/** The sign-in that another command of this computer completed while this one was waiting for the same approval; it may be just storing it. */
async function taken(ctx: Pick<LoginContext, "env" | "store">, sleep?: (ms: number) => Promise<void>): Promise<Extract<Credentials, { type: "oauth" }> | null> {
  if (existsSync(pendingFile(ctx.env))) { await sleep?.(1500); if (existsSync(pendingFile(ctx.env))) return null; }
  const c = await ctx.store.get();
  return c?.type === "oauth" ? c : null;
}

/** A sign-in that was started here and is not approved yet. */
export interface Waiting { pending: Pending; poll: Extract<Poll, { status: "pending" }> }

/**
 * The sign-in that waits on this computer, looked at before a command goes on without an account. Until 0.4.5 only
 * `figala login --continue` took the approval over: an agent that deployed right after the user had approved made a throwaway
 * app next to the account, and an hour later it was deleted (30 December 2026).
 */
export async function takeSignIn(ctx: Pick<LoginContext, "apiBase" | "env" | "store" | "out" | "userAgent"> & { fetch: typeof fetch; sleep: (ms: number) => Promise<void> }): Promise<Waiting | "signed_in" | null> {
  const p = readJson<Pending>(pendingFile(ctx.env));
  if (!p || p.api !== ctx.apiBase || p.expires_at <= Date.now()) return null;
  let r = await pollOnce(p, ctx.fetch).catch(() => null);
  // Asked too soon after the last check, by `figala login --continue` in another process: once more after the interval.
  if (r?.status === "pending" && r.slowDown && !r.unchecked) { await ctx.sleep((p.interval + 1) * 1000); r = await pollOnce(p, ctx.fetch).catch(() => null); }
  if (r?.status === "ok") {
    const i = await keep(ctx, p, r, ctx.fetch);
    ctx.out.info(`the sign-in was approved: signed in as ${i.user?.email ?? "?"}${i.organization ? `, organization ${i.organization.slug}` : ""}`);
    return "signed_in";
  }
  if (await taken(ctx, r?.status === "pending" ? undefined : ctx.sleep)) return "signed_in";
  if (r?.status === "pending") return { pending: p, poll: r };
  rmSync(pendingFile(ctx.env), { force: true });
  ctx.out.info(r?.status === "denied" ? "the sign-in was denied in the browser" : "the sign-in link no longer works");
  return null;
}

/** Deploying while the user still has the sign-in link open would make an app outside their account: say what is missing instead. */
export function waitingError(w: Waiting) {
  const { message, next_step, code } = pendingText(w.poll, w.pending, "run `figala deploy` again");
  return new CliError(`nothing was deployed: a sign-in is open on this computer, and ${message}`, EXIT.login, { code, retryable: true,
    verification_uri_complete: w.pending.verification_uri_complete ?? w.pending.verification_uri, user_code: w.pending.user_code,
    next_step: `${next_step} To deploy without an account instead: \`figala logout\`, then \`figala deploy\`.` });
}

export interface LoginContext {
  api: Api; apiBase: string; env: NodeJS.ProcessEnv; store: CredentialStore; out: Out; interactive: boolean;
  fetch?: typeof fetch; userAgent: string; sleep?: (ms: number) => Promise<void>; readStdin?: () => Promise<string>;
}

export async function login(ctx: LoginContext, o: { continue?: boolean; withToken?: boolean; noBrowser?: boolean; timeoutSec?: number }) {
  const f = ctx.fetch ?? fetch;
  const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  if (o.withToken) {
    const token = (await (ctx.readStdin ?? readStdin)()).trim();
    if (!/^fgl_[A-Za-z0-9_-]{10,}$/.test(token)) throw new CliError("--with-token reads an API token (fgl_…) from stdin", EXIT.usage);
    const probe = new Api({ base: ctx.apiBase, auth: { kind: "api_token", bearer: token }, userAgent: ctx.userAgent, fetch: f });
    const me = (await probe.request<any>("GET", "/v1/me")).data;
    const where = await ctx.store.set({ type: "api_token", token });
    if (where.where === "file") ctx.out.warn(`no system keychain: the token is stored in ${join(configDir(ctx.env), "credentials.json")} (mode 0600)`);
    ctx.out.result({ status: "signed_in", auth: me?.auth, organization: me?.organization ?? null, stored_in: where.where },
      `Signed in with an API token for ${me?.organization?.slug ?? "the organization"}.`);
    return EXIT.ok;
  }

  const signedIn = (i: Awaited<ReturnType<typeof afterLogin>> & { stored_in?: string }) => {
    ctx.out.result({ status: "signed_in", ...i,
      ...(i.organization ? {} : i.organizations.length ? { next_step: "Choose the organization: `figala orgs use <slug>` (or pass --org)." } : {}) },
      `Signed in as ${i.user?.email ?? "?"}${i.organization ? `, organization ${i.organization.slug}` : ""}.`);
    return EXIT.ok;
  };
  /** Another command (a deploy) took the approval over: this one has nothing left to wait for. */
  const already = async (wait?: typeof sleep) => {
    const c = await taken(ctx, wait);
    return c ? signedIn(await afterLogin(ctx.apiBase, c.access_token, ctx.env, f, ctx.userAgent)) : null;
  };

  let pending: Pending | null = o.continue ? readJson<Pending>(pendingFile(ctx.env)) : null;
  if (o.continue && !pending) { const done = await already(); if (done !== null) return done; }
  if (o.continue && (!pending || pending.expires_at <= Date.now())) {
    throw new CliError("no sign-in is waiting (or it expired); run `figala login` again", EXIT.login, { code: "login.no_pending", next_step: "Run `figala login` to get a new link." });
  }
  const again = pending ? null : await waiting(ctx, f);
  if (again?.first) pending = again.pending;
  if (!pending) {
    checkConfigWritable(ctx.env);
    pending = again?.pending ?? await startDevice(await cliOAuth(ctx.api, ctx.env), ctx.apiBase, f);
    writePrivateJson(pendingFile(ctx.env), pending);
    const link = pending.verification_uri_complete ?? pending.verification_uri;
    ctx.out.info(`To sign in, open ${link}\nand check that the page shows the code ${pending.user_code}.`);
    if (!ctx.interactive) {
      // An agent or CI: never wait here. The agent shows the link to the user and continues with --continue.
      ctx.out.result({ status: "pending", verification_uri: pending.verification_uri, verification_uri_complete: pending.verification_uri_complete,
        user_code: pending.user_code, expires_in: Math.round((pending.expires_at - Date.now()) / 1000),
        next_step: "Give the user the link (verification_uri_complete) and the code; then run `figala login --continue`, which waits for the approval." });
      return EXIT.login;
    }
    if (!o.noBrowser && openBrowser(link)) ctx.out.info("The browser opened. Waiting for the approval…");
    else ctx.out.info("Waiting for the approval…");
  }
  const until = Date.now() + (o.timeoutSec ?? 900) * 1000;
  const r = again?.first ?? await poll(pending, f, until, sleep).catch((e) => e as CliError);
  if (r instanceof Error || r.status !== "ok") {
    const done = await already(r instanceof Error || r.status !== "pending" ? sleep : undefined);
    if (done !== null) return done;
    if (r instanceof Error) throw r;
    if (r.status === "pending") {
      const { message, ...rest } = pendingText(r, pending, "run `figala login --continue`");
      throw new CliError(message, EXIT.login, { ...rest, retryable: true });
    }
    rmSync(pendingFile(ctx.env), { force: true });
    throw new CliError(r.status === "denied" ? "the sign-in was denied" : "the sign-in link expired", EXIT.login, { code: `login.${r.status}`, next_step: "Run `figala login` for a new link." });
  }
  return signedIn(await keep(ctx, pending, r, f));
}

export async function logout(ctx: Pick<LoginContext, "store" | "out" | "env">) {
  await ctx.store.delete();
  rmSync(pendingFile(ctx.env), { force: true });
  ctx.out.result({ status: "signed_out" }, "Signed out.");
  return EXIT.ok;
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) throw new CliError("--with-token reads the token from stdin: `figala login --with-token < token.txt`", EXIT.usage);
  let s = "";
  for await (const c of process.stdin) { s += c; if (s.length > 4096) break; }
  return s;
}

/**
 * One step of the device sign-in for the MCP login tool: without a pending sign-in it starts one and returns the link;
 * with one it waits up to `waitSec` for the approval. It never blocks longer, so a tool call returns in time.
 */
export async function loginStep(ctx: LoginContext, waitSec = 30): Promise<Record<string, unknown>> {
  const f = ctx.fetch ?? fetch;
  const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let pending = readJson<Pending>(pendingFile(ctx.env));
  if (pending && (pending.expires_at <= Date.now() || pending.api !== ctx.apiBase)) pending = null;
  if (!pending) {
    checkConfigWritable(ctx.env);
    pending = await startDevice(await cliOAuth(ctx.api, ctx.env), ctx.apiBase, f);
    writePrivateJson(pendingFile(ctx.env), pending);
    return { status: "pending", verification_uri: pending.verification_uri, verification_uri_complete: pending.verification_uri_complete, user_code: pending.user_code,
      expires_in: Math.round((pending.expires_at - Date.now()) / 1000),
      next_step: "Give the user the link (verification_uri_complete) and the code; after they approved, call login again." };
  }
  const r = await poll(pending, f, Date.now() + waitSec * 1000, sleep);
  if (r.status === "pending") {
    const t = pendingText(r, pending, "call login again");
    return { status: "pending", verification_uri_complete: pending.verification_uri_complete ?? pending.verification_uri, user_code: pending.user_code,
      ...(r.unchecked ? { reason: t.message } : {}), next_step: t.next_step };
  }
  if (r.status !== "ok") {
    rmSync(pendingFile(ctx.env), { force: true });
    throw new CliError(r.status === "denied" ? "the sign-in was denied" : "the sign-in link expired", EXIT.login, { code: `login.${r.status}`, next_step: "Call login again for a new link." });
  }
  const info = await keep(ctx, pending, r, f);
  return { status: "signed_in", user: info.user, organization: info.organization, organizations: info.organizations };
}
