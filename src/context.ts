// What every command needs: the output, the API with the right authentication, the project folder, and resolving the
// project and the service from flags, the linked project, figala.toml or the sandbox.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { Api, type Auth, resolveAuth } from "./api.ts";
import { apiBase, credentialStore, type CredentialStore, projectRoot, type ProjectLink, readLink, readSandbox, type SandboxState } from "./config.ts";
import { takeSignIn, type Waiting } from "./login.ts";
import { CliError, EXIT, type Out } from "./output.ts";
import { sandboxState } from "./sandbox.ts";

export interface Ctx {
  env: NodeJS.ProcessEnv;
  out: Out;
  interactive: boolean;
  apiBase: string;
  store: CredentialStore;
  root: string;
  link: ProjectLink | null;
  sandbox: SandboxState | null;
  orgFlag: string | undefined;
  version: string;
  userAgent: string;
  fetch: typeof fetch;
  /** For addresses outside the API. The remote MCP server calls the API inside its own process, so there the two differ. */
  outside?: typeof fetch;
  /** The address of the dashboard, when it does not follow from the API's address (the remote MCP server's is internal). */
  panel?: string;
  sleep: (ms: number) => Promise<void>;
  /** All of stdin (for a secret value: never from the command line, where other processes see it). */
  readStdin(): Promise<string>;
  /** Resolves when the user stops a long-running command (Ctrl-C, SIGTERM). */
  stopped(): Promise<void>;
  /** The API with the stored or given authentication (FIGALA_TOKEN first); a sign-in that the user approved meanwhile is taken over. */
  api(): Promise<Api>;
  /** After api(): the sign-in that was started on this computer and still waits for the user's approval. */
  waiting: Waiting | null;
  /** The API with the sandbox token of this folder (deploy before sign-in). */
  sandboxApi(): Api | null;
  /** The options this context was made from (the MCP server makes a fresh context per tool call). */
  options: CtxOptions;
}

export type CtxOptions = { env: NodeJS.ProcessEnv; out: Out; interactive: boolean; apiFlag?: string | undefined; orgFlag?: string | undefined; cwd?: string;
  version: string; fetch?: typeof fetch; sleep?: (ms: number) => Promise<void>; readStdin?: () => Promise<string>; stopped?: () => Promise<void> };

export function makeCtx(o: CtxOptions): Ctx {
  const base = apiBase(o.env, o.apiFlag);
  const root = projectRoot(o.cwd);
  const store = credentialStore(base, o.env);
  const link = readLink(root);
  const sandbox = readSandbox(root);
  const f = o.fetch ?? fetch;
  const ua = `figala-cli/${o.version} (${process.platform}; node ${process.versions.node})`;
  let cached: Api | null = null;
  const ctx: Ctx = {
    waiting: null, options: o, env: o.env, out: o.out, interactive: o.interactive, apiBase: base, store, root, link, sandbox, orgFlag: o.orgFlag, version: o.version, userAgent: ua, fetch: f,
    sleep: o.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms))),
    readStdin: o.readStdin ?? readStdin,
    stopped: o.stopped ?? (() => new Promise<void>((r) => { process.once("SIGINT", () => r()); process.once("SIGTERM", () => r()); })),
    async api() {
      if (cached) return cached;
      const resolved = () => resolveAuth({ env: o.env, store, orgFlag: o.orgFlag, linkOrg: link?.org_id, f });
      let auth: Auth = await resolved();
      if (auth.kind === "none") {
        const w = await takeSignIn(ctx);
        if (w === "signed_in") auth = await resolved();
        else ctx.waiting = w;
      }
      cached = await byOrgId(new Api({ base, auth, userAgent: ua, fetch: f }));
      return cached;
    },
    sandboxApi() {
      if (!sandbox || sandbox.api !== base) return null;
      return new Api({ base, auth: { kind: "sandbox", bearer: sandbox.token }, userAgent: ua, fetch: f });
    },
  };
  return ctx;
}

/** `--org` and FIGALA_ORG take a slug too: the API addresses organizations by id, so a slug is looked up among the user's organizations (and an agency's clients). */
async function byOrgId(api: Api): Promise<Api> {
  const org = api.auth.kind === "oauth" ? api.auth.org : null;
  if (!org || !/^[a-z0-9-]+$/.test(org)) return api;
  const me = (await api.request<{ organizations?: OrgRef[]; client_organizations?: OrgRef[] }>("GET", "/v1/me", { noOrg: true })).data;
  const found = [...(me?.organizations ?? []), ...(me?.client_organizations ?? [])].find((o) => o.slug === org || o.id === org);
  if (!found) throw new CliError(`no organization ${org} among yours`, EXIT.usage, { code: "org.not_found", next_step: "List them with `figala orgs`." });
  return found.id === org ? api : inOrg(api, found.id);
}
type OrgRef = { id: string; slug: string };

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) throw new CliError("this reads the value from stdin: pipe it in (… | figala …) or redirect a file (< file)", EXIT.usage);
  let s = "";
  for await (const c of process.stdin) { s += c; if (s.length > 1024 * 1024) throw new CliError("stdin is larger than 1 MB", EXIT.usage); }
  return s;
}

/** Sign-in required: exit 3 with the next step (the agent runs `figala login` and gives the link to the user). */
export function needLogin(message = "sign-in required") {
  return new CliError(message, EXIT.login, { code: "auth.required", next_step: "Run `figala login` (or set FIGALA_TOKEN); for an agent it prints a link for the user and exits with 3." });
}

export async function signedIn(ctx: Ctx): Promise<Api> {
  const api = await ctx.api();
  if (api.auth.kind === "none") throw needLogin();
  return api;
}

/** figala.toml of the folder, parsed (the server checks the content); null when the folder has none. */
export function readToml(root: string): Record<string, unknown> | null {
  const p = join(root, "figala.toml");
  if (!existsSync(p)) return null;
  try {
    return parseToml(readFileSync(p, "utf8"));
  } catch (e) {
    throw new CliError(`figala.toml is not valid TOML: ${(e as Error).message.split("\n")[0]}`, EXIT.usage);
  }
}

/** The `project` key of figala.toml in the project folder, if any. */
export function tomlProject(root: string): string | null {
  const t = readToml(root);
  return typeof t?.project === "string" ? t.project : null;
}

export interface ProjectSummary { id: string; slug: string; name: string; plan: string; url: string; status: string;
  /** Agencies: the client's organization the project lives in, and the client it belongs to. */
  organization?: { id: string; slug: string; name: string }; client?: { id: string; name: string };
  /** A live app of it answers with an error on its address. */
  hint?: Hint & { service: string } }

/** A live app whose address answers with an error, and what the scan of its last build found (API 0.4.5 and newer). */
export interface Hint { code: string; url: string; status: number | null; message: string; fix: string[] }
export interface Security { secrets: number; critical_vulnerabilities: number; files: string[]; more_files: number; message: string; url: string }

/** All projects of the organization (following the cursor); for an agency its connected clients' projects too. */
export async function listProjects(api: Api): Promise<ProjectSummary[]> {
  const all: ProjectSummary[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 50; i++) {
    const r = await api.request<ProjectSummary[]>("GET", "/v1/projects", { query: { limit: 100, cursor, include: "clients" } });
    all.push(...(r.data ?? []).map(({ organization, client, hint, ...p }) => ({ ...p, ...(hint ? { hint } : {}), ...(organization ? { organization } : {}), ...(client ? { client } : {}) })));
    cursor = r.body?.next_cursor ?? undefined;
    if (!cursor) break;
  }
  return all;
}

/** A project by id or slug among the organization's projects; null if none. */
export async function findProject(api: Api, idOrSlug: string): Promise<ProjectSummary | null> {
  return (await listProjects(api)).find((p) => p.id === idOrSlug || p.slug === idOrSlug) ?? null;
}

export interface Overview { id: string; slug: string; url: string; status?: string; services: Array<{ id: string; name: string; type: string; primary: boolean; urls: string[]; environment_id: string;
  live_deployment_id: string | null; last_deployment: { id: string; status: string; failure: { code: string | null; message: string | null } | null } | null; hint?: Hint | null; security?: Security | null;
  /** The process stopped by itself and was started again (the live version); a cron service's last finished run. */
  last_restart?: { at: string; reason: string; exit_code: number | null; memory_limit_mb: number | null; count_24h: number; message: string; fix: string } | null;
  last_run?: { status: string; started_at: string | null; finished_at: string; exit_code: number | null; message: string | null } | null }>;
  environments: Array<{ id: string; name: string; kind: string; protection?: string }>;
  suspended?: { reason: string; not_free: string[] | null } | null;
  /** Deployed before sign-in and claimed, until it is public; `review`: the check before publishing held it back. */
  sandbox?: { status: string; review?: { since: string; decided_at: string | null; page_answered: boolean; reasons: string[] } | null } | null;
  /** A plan that is ordered already: it waits for its first day, or for its first payment. */
  pending_plan?: { plan: string; starts_at: string } | null; pending_payment?: { plan: string; pay_by: string | null } | null }

export const overview = async (api: Api, projectId: string) => (await api.request<Overview>("GET", `/v1/projects/${projectId}`)).data;

const utc = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;
/** What happened to a live service since it went live: a stop in the last day, a scheduled run that failed. Null when all is well. */
export function trouble(s: Overview["services"][number]): { what: string; next: string } | null {
  if (s.last_run?.status === "failed" && s.last_run.message) return { what: `${s.last_run.message} (${utc(s.last_run.finished_at)})`, next: "The log of the service has the lines of that run; the next run starts on its schedule." };
  const r = s.last_restart;
  return r && r.count_24h > 0 ? { what: `${r.message} (${utc(r.at)})`, next: r.fix } : null;
}

const STOPPED: Record<string, string> = {
  payment_overdue: "an invoice of the organization is still open. The user pays it on the Billing page of the dashboard; then the project starts again by itself.",
  plan_ended: "its paid period has ended. The user chooses a plan on the project's page in the dashboard, or moves it to the free plan there if it fits.",
  withdrawn: "the order for its plan was withdrawn. The user chooses a plan on the project's page in the dashboard, or moves it to the free plan there if it fits.",
  no_subscription: "it is on a paid plan and the organization has no subscription. The user chooses a plan on the project's page in the dashboard, or moves it to the free plan there if it fits.",
  restricted: "a measure under the Acceptable Use Policy. The reason is in the email to the owners and admins; the project's page in the dashboard says how to object.",
};
/** Why nothing in the project runs now although its last deployment is live, and what starts it again; null when nothing stops it. */
export function stopped(o: Pick<Overview, "status" | "suspended" | "pending_plan" | "pending_payment">): { reason: string; say: string } | null {
  // A plan is ordered already: a second order would be refused, so the way on is its start or its payment.
  if (o.suspended && ["plan_ended", "withdrawn", "no_subscription"].includes(o.suspended.reason) && (o.pending_plan || o.pending_payment)) return { reason: o.suspended.reason, say: `The project is stopped until its new plan starts: ${o.pending_plan
    ? `the plan is ordered and starts on ${o.pending_plan.starts_at.slice(0, 10)}; the user can start it now on the Billing page of the dashboard.`
    : "the plan is ordered, but its first payment did not go through. The user pays it on the Billing page of the dashboard; then the project starts again by itself."} Its data is kept.` };
  if (o.suspended) return { reason: o.suspended.reason, say: `The project is stopped: ${STOPPED[o.suspended.reason] ?? "the project's page in the dashboard says why."} Its data is kept.` };
  if (o.status === "paused") return { reason: "paused", say: "The project is paused (7 days without a visitor or a deployment). `figala resume` or the next deployment starts it again; its data is kept." };
  return null;
}

/** Live, but visitors cannot open it: the check before publishing held it back, and a person decides. The state alone says live. */
export function held(o: Pick<Overview, "sandbox">): { since: string; say: string } | null {
  const r = o.sandbox?.review;
  if (!r) return null;
  const why = r.page_answered ? `the automated check of its start page found ${r.reasons.join("; ") || "a pattern that needs a closer look"}` : "its start page gave no answer for 10 minutes";
  return { since: r.since, say: `The app runs, but visitors cannot open it: before it became public, ${why}. ${r.decided_at
    ? "A person looked at it and did not clear it. Change the page, deploy again, and the user writes to legal@figala.dev what changed."
    : `A person looks at it and decides; another deployment does not speed this up. ${r.page_answered ? "It helps if the user writes to legal@figala.dev what the page is for." : "Make the start page answer, then the user writes to legal@figala.dev."}`} Until then only the user's team opens it, signed in.` };
}

/**
 * The plan of a new project when none is given: the shared pool in an organization on the Business plan, else free. The API
 * defaults to free in a per-project organization and refuses another plan in a pooled organization, so the client picks it.
 */
export async function defaultPlan(api: Api): Promise<string> {
  const kind = (await api.request<any>("GET", "/v1/me").catch(() => null))?.data?.organization?.plan_kind;
  return kind === "business" ? "pool" : "free";
}

/** The same API in another organization (the Figala-Org header: one of the user's, or a client's of an agency). */
export const inOrg = (api: Api, org: string) => new Api({ base: api.base, auth: { ...api.auth, org }, userAgent: api.userAgent, fetch: api.fetch });

/**
 * A project by id or slug: first in the current organization, then (OAuth, by id: for example after a claim moved it to
 * the personal organization) in the user's other organizations. Returns the API set to the project's organization.
 */
export async function locateProject(api: Api, key: string): Promise<{ project: ProjectSummary; api: Api } | null> {
  if (api.auth.org || api.auth.kind !== "oauth") {
    const p = await findProject(api, key).catch((e) => { if (e instanceof CliError && e.data?.code === "org.not_selected") return null; throw e; });
    if (p) return { project: p, api };
  }
  if (api.auth.kind !== "oauth") return null;
  const orgs = ((await api.request<any>("GET", "/v1/me", { noOrg: true })).data?.organizations ?? []) as Array<{ id: string }>;
  for (const o of orgs) {
    if (o.id === api.auth.org) continue;
    const other = inOrg(api, o.id);
    const p = await findProject(other, key);
    if (p) return { project: p, api: other };
  }
  return null;
}

/** The project of this folder (signed-in): --project, the linked project, or figala.toml's project key. */
export async function currentProject(ctx: Ctx, api: Api, flag?: string): Promise<{ project: ProjectSummary; api: Api }> {
  // Deployed before sign-in and claimed since: the claimed project is the folder's.
  if (!flag && !ctx.link) await sandboxState(ctx);
  const key = flag ?? ctx.link?.project_id ?? tomlProject(ctx.root);
  if (!key) throw new CliError("no project for this folder", EXIT.usage, { code: "project.unknown", next_step: "Run `figala link <project>`, pass --project, or deploy (it creates the project)." });
  const found = await locateProject(api, key);
  if (!found) throw new CliError(`no project ${key} in your organizations`, EXIT.error, { code: "project.not_found", next_step: "List them with `figala projects`, or choose the organization with --org." });
  return found;
}

/** The service: --service by name, the linked service, else the primary one. */
export function pickService(o: Overview, name?: string, linked?: string, noService = "Deploy first: `figala deploy`.") {
  const s = name ? o.services.find((x) => x.name === name || x.id === name) : (linked && o.services.find((x) => x.id === linked)) || o.services.find((x) => x.primary) || o.services[0];
  if (!s) throw new CliError(name ? `no service ${name} in project ${o.slug}` : `project ${o.slug} has no service yet`, EXIT.error,
    { code: "service.not_found", next_step: name ? `Services: ${o.services.map((x) => x.name).join(", ") || "none"}.` : noService });
  return s;
}

/** Signed in: the project (--project, the link, figala.toml) and its overview; no service needed (databases, variables). */
export async function projectTarget(ctx: Ctx, flags: { project?: string | undefined }) {
  const { project, api } = await currentProject(ctx, await signedIn(ctx), flags.project);
  return { api, project, o: await overview(api, project.id) };
}

/** Signed in: the project (--project, the link, figala.toml), its overview and the service (--service, the linked, the primary). */
export async function serviceTarget(ctx: Ctx, flags: { project?: string | undefined; service?: string | undefined }) {
  const { api, project, o } = await projectTarget(ctx, flags);
  return { api, project, o, svc: pickService(o, flags.service, ctx.link?.service_id) };
}

/** The environment by name or id; default: the production environment. */
export function pickEnvironment(o: Overview, name?: string) {
  // The production environment is stored as "prod"; everybody (and our own descriptions) calls it "production".
  const production = o.environments.find((x) => x.kind === "production");
  const e = name ? o.environments.find((x) => x.name === name || x.id === name) ?? (name === "production" ? production : undefined) : production ?? o.environments[0];
  if (!e) throw new CliError(name ? `no environment ${name} in project ${o.slug}` : `project ${o.slug} has no environment`, EXIT.usage,
    { code: "environment.not_found", next_step: `Environments: ${o.environments.map((x) => x.name).join(", ") || "none"}.` });
  return e;
}

/**
 * Confirmation of a destructive or irreversible step. --yes confirms. A person at a terminal types the name; an agent
 * (no terminal) gets exit 2 and asks the user first: the human decides, then the agent runs it again with --yes.
 */
export async function confirm(ctx: Ctx, o: { yes: boolean; action: string; name: string }) {
  if (o.yes) return;
  if (!ctx.interactive) {
    throw new CliError(`${o.action} needs confirmation`, EXIT.usage, { code: "confirmation_required", action: o.action, target: o.name,
      next_step: `Ask the user whether to ${o.action}; if they agree, run the same command with --yes.` });
  }
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question(`To ${o.action}, type ${o.name}: `);
    if (answer.trim() !== o.name) throw new CliError("not confirmed", EXIT.usage, { code: "confirmation_declined" });
  } finally { rl.close(); }
}

/** The address of the service; a worker or a cron has none, and the project's address would lead nowhere. */
export const serviceUrl = (svc: { type?: string; urls: string[] }, projectUrl: string | null) =>
  svc.urls[0] ?? (svc.type === "worker" || svc.type === "cron" ? null : projectUrl);
