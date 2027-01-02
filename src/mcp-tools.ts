// The tool handlers that work through the Figala API alone (05. fejezet 5.5): the local server (`figala mcp`, mcp.ts) adds
// the folder and the sign-in to them, the remote one (in the panel, https://mcp.figala.dev/mcp) runs them with an
// in-process API. The handlers reach the outside only through the context (`Ctx`): the remote one has no folder, link,
// sandbox or keychain, and its API never leaves the panel process.
import { bovitmenyJegyzek, bovitmenyTelepites, WpHiba, wpEllenoriz, wpParancs, type Handler } from "@figala/mcp";
import { type ReadFile, agencyHandlers } from "./agency-tools.ts";
import { Api, apiError } from "./api.ts";
import { type Connect, connectInfo, dnsFields, withHosts } from "./dns-help.ts";
import { type Ctx, currentProject, defaultPlan, held, listProjects, overview, pickEnvironment, pickService, serviceUrl, signedIn, stopped, trouble } from "./context.ts";
import { fileLink, listBuckets, pickBucket, readFolder, typeOf } from "./commands/buckets.ts";
import { sinceToIso } from "./commands/logs.ts";
import { eventGroup, listTransfers, orgId, pickChannel, readNotifications, type Members } from "./commands/manage.ts";
import { ComposeError, composeToFigala } from "./compose.ts";
import { suggestProjectName } from "./detect.ts";
import { firstAnswer } from "./first-answer.ts";
import { readBilling, readUsage } from "./commands/account.ts";
import { waitAwake } from "./commands/resume.ts";
import { CliError, EXIT } from "./output.ts";
import { redeployService } from "./redeploy.ts";
import { madeNotes, missingNotes, hintStep, missingSetupOf, predeployValue, savePredeploy, setUpConnected } from "./setup.ts";
import { claimPart, liveSandbox, sandboxState } from "./sandbox.ts";
import { findShare, type Share } from "./shares.ts";

export type A = Record<string, any>;

/** Values that must not reach the model: dropped wherever they appear. */
const SECRET = /^(password|secret|secret_access_key|token|agent_token|smtp_url|api_key|access_token|refresh_token)$/i;
export function noSecrets<T>(v: T): T {
  if (Array.isArray(v)) return v.map(noSecrets) as T;
  // Only a string value is a secret: `secret: true` (a variable's flag) stays.
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).filter(([k, x]) => !(SECRET.test(k) && typeof x === "string")).map(([k, x]) => [k, noSecrets(x)])) as T;
  return v;
}

/** Signed in, else the sandbox of this folder (read tools work with it), else sign-in needed. */
export async function anyApi(ctx: Ctx): Promise<Api> {
  const api = await ctx.api();
  if (api.auth.kind !== "none") return api;
  await liveSandbox(ctx);
  const s = ctx.sandboxApi();
  if (s) return s;
  throw needSignIn();
}
export const needSignIn = () => new CliError("not signed in", EXIT.login, { code: "auth.required",
  next_step: "Call the login tool and give the user its link. If the user has no Figala account yet, deploy works for a folder before sign-in, and they claim the app with a link." });

async function target(ctx: Ctx, a: A) {
  const api0 = await anyApi(ctx);
  if (api0.auth.kind === "sandbox" && ctx.sandbox) {
    const o = await overview(api0, ctx.sandbox.project_id);
    return { api: api0, project: { id: o.id, slug: o.slug, plan: "sandbox", url: o.url, name: o.slug, status: "sandbox" }, o };
  }
  const { project, api } = await currentProject(ctx, api0, a.project);
  return { api, project, o: await overview(api, project.id) };
}
async function svcTarget(ctx: Ctx, a: A) {
  const t = await target(ctx, a);
  // A környezet (alapból az éles): a szolgáltatás abból választódik (a deploy eszköz environment paramétere, 8. lépés).
  if (a.environment) {
    const env = pickEnvironment(t.o, a.environment);
    return { ...t, svc: pickService({ ...t.o, services: t.o.services.filter((s) => s.environment_id === env.id) }, a.service) };
  }
  return { ...t, svc: pickService(t.o, a.service, ctx.link?.service_id) };
}
async function database(ctx: Ctx, a: A) {
  const t = await target(ctx, a);
  const env = pickEnvironment(t.o, a.environment);
  const dbs = (await t.api.request<A[]>("GET", `/v1/environments/${env.id}/databases`)).data ?? [];
  const d = a.database ? dbs.find((x) => x.name === a.database || x.id === a.database) : dbs.length === 1 ? dbs[0] : undefined;
  if (!d) throw new CliError(a.database ? `no database ${a.database} in ${env.name}` : dbs.length ? "which database? pass its name" : `${env.name} has no database`, EXIT.usage,
    { code: "database.not_found", databases: dbs.map((x) => x.name), next_step: dbs.length ? `Databases: ${dbs.map((x) => x.name).join(", ")}.` : "Create one with add_database." });
  return { ...t, env, db: d };
}

const UNDERWAY = ["queued", "building", "migrating", "starting"];

/**
 * Waits while `going` holds, reading again every 3 seconds, up to wait_seconds (at most 50: under the 60-second request
 * timeout of the MCP SDK clients). An agent cannot sleep between tool calls; without this it polls in a tight loop (the
 * headless Claude Code probe: 134 turns for one deployment). `first`, when given, is the value already in hand.
 */
async function waitWhile(ctx: Ctx, seconds: number | undefined, get: () => Promise<A>, going: (x: A) => boolean, first?: A): Promise<A> {
  const s = Math.min(Math.max(seconds ?? 0, 0), 50);
  const until = Date.now() + s * 1000;
  let x = first ?? await get();
  for (let i = 0; going(x) && i < Math.ceil(s / 3) && Date.now() < until; i++) {
    await ctx.sleep(Math.min(3000, Math.max(until - Date.now(), 0)));
    x = await get();
  }
  return x;
}

const STARTING = "The app is still starting; the first request can take up to a minute. project_status shows its state, logs what it prints.";
/** After a resume or a wake: does the address answer already? Short enough for a tool call (the clients give up at 60 s). */
const started = async (ctx: Ctx, api: Api, projectId: string) => {
  const w = await waitAwake(ctx, api, projectId, { tries: 12, totalMs: 30_000 }).catch(() => null);
  return { ...(w ?? {}), ...(w?.answers ? {} : { next_step: STARTING }) };
};

/** The app listens where it cannot be reached (localhost, another port): waiting longer does not help, the code or the port has to change. */
const notReachable = (d: A) => d.status === "starting" && d.hint?.code === "start.not_reachable";
/** The health check gets no good answer from outside: usually the code, but a slow start looks the same. */
const probeFails = (d: A) => d.status === "starting" && /^start\.(refused|status|timeout|not_http)$/.test(d.hint?.code ?? "");
const deploymentView = (d: A, detailed: boolean) => ({
  id: d.id, status: d.status, service_id: d.service_id, build_id: d.build_id, trigger: d.trigger, failure: d.failure ?? null, ...(d.hint ? { hint: d.hint } : {}), ...(d.security ? { security: d.security } : {}),
  created_at: d.created_at, live_at: d.live_at, ...(d.stages ? { stages: detailed || !UNDERWAY.includes(d.status) ? d.stages : d.stages.slice(-1) } : {}), ...(d.cold_build && d.status === "building" ? { note: "The first build of a service has no cache yet, so it takes longer; the next ones are faster." } : {}), ...(detailed ? { reason: d.reason, events: d.events, image_digest: d.image_digest } : {}),
  ...(d.status === "failed" ? { next_step: "Call explain_failure with this deployment_id." } : notReachable(d) ? { next_step: `Do not wait for it. ${d.hint.fix[0]} Then deploy again: the new deployment replaces this one.` }
    : probeFails(d) ? { next_step: `${d.hint.fix[0]} Then deploy again: the new deployment replaces this one. Only if the app does long work at its start, call deployment_status again with wait_seconds 50.` } : UNDERWAY.includes(d.status) ? { next_step: "Call deployment_status again with wait_seconds 50." }
    : d.status === "live" && d.hint ? { next_step: d.hint.fix[0] } : {}),
});

/** What the app says on its address, for a deployment that went live in the last minutes: an agent calls the work done here. */
async function answerOf(ctx: Ctx, api: Api, d: A) {
  if (!(Date.now() - Date.parse(d.live_at ?? "") < 600_000)) return null;
  const svc = (await api.request<A>("GET", `/v1/services/${d.service_id}`).catch(() => null))?.data;
  const url = (svc?.urls ?? []).find((u: string) => /^https:\/\/[a-z0-9-]+\.figala\.app\/?$/.test(u)) ?? null;
  return svc?.live_deployment_id === d.id ? firstAnswer(url, ctx.outside ?? ctx.fetch, ctx.sleep, { tries: 1, timeoutMs: 6_000 }) : null;
}

export interface ToolSide {
  side: "local" | "remote";
  /** Local: deploy a folder (the server's working folder or inside it). Remote: none, the server cannot see files. */
  deployFolder?: (ctx: Ctx, a: A) => Promise<A>;
  /** Local: the figala.toml of a folder when no config text is given. */
  readConfig?: (ctx: Ctx, a: A) => string;
  /** Local: a file of the working folder (a PDF for a document). */
  readFile?: ReadFile;
}

/** Next steps that name tools instead of CLI commands (an agent on MCP calls tools). */
function toolNextStep(code: unknown, side: ToolSide["side"], a: A): string | null {
  if (code === "project.already_claimed") return "Call deploy again without project to update it; manage_project with action rename changes its name. For a second, separate project repeat this call.";
  if (code === "sandbox.expired") return "Call deploy again for a new one and give the user its claim_url at once; or call login first, then the app goes straight into their account.";
  // An account without a project: a template and a repository need one first, only a folder makes its own.
  if (code === "project.unknown") return `Pass project (its slug or id; list_projects lists them). If there is none yet, call create_project first, then repeat this call with it${side === "local" && !a.template && !a.repo ? "; or deploy the folder: that creates the project" : ""}.`;
  if (code === "project.not_found") return "Call list_projects for the projects of this organization, or create_project for a new one.";
  return null;
}

const SIGN_IN = "Call the login tool, give the user its link, and call login again after they approved.";
/** What a signed-out agent does next. Deploying before sign-in is offered only where it works: not at its limit, not after a claim, not in a folder that belongs to a project already. */
function signInStep(code: unknown, linked: boolean): string {
  if (code === "auth.required" && !linked) return needSignIn().data!.next_step as string;
  if (code === "sandbox.daily_limit" || code === "sandbox.no_capacity") return `Do not deploy again before sign-in. ${SIGN_IN} Then deploy: signed in there is no such limit.`;
  if (code === "sandbox.claimed") return `${SIGN_IN} Then deploy: it updates the same project.`;
  return `${SIGN_IN} Then repeat this call.`;
}

/**
 * The handlers of every tool that works through the API alone: the local server adds the folder and the sign-in, the
 * remote one (in the panel) runs them with an in-process API. `mk` makes a fresh context per call.
 */
export function toolHandlers(mk: () => Ctx, o: ToolSide): Record<string, Handler> {
  const h = (f: (ctx: Ctx, a: A) => Promise<A>): Handler => async (a) => {
    let ctx: Ctx | null = null;
    try {
      return noSecrets(await f(ctx = mk(), a));
    } catch (e) {
      if (e instanceof CliError) {
        // A sign-in error points to the login tool (locally) or to the client's own sign-in (remotely), never to a terminal command.
        if (e.exit === EXIT.login) throw new CliError(e.message, e.exit, { ...e.data, next_step: o.side === "local" ? signInStep(e.data?.code, Boolean(ctx?.link)) : "Sign in again in the client (OAuth)." });
        const next = toolNextStep(e.data?.code, o.side, a);
        if (next) throw new CliError(e.message, e.exit, { ...e.data, next_step: next });
      }
      throw e;
    }
  };
  return {
    ...agencyHandlers(h, { readFile: o.readFile }),
    whoami: h(async (ctx, a) => {
      const api = await ctx.api();
      if (api.auth.kind === "none") {
        // The folder's app deployed before sign-in: its claim link, or that the user claimed it meanwhile (offline: as stored).
        await sandboxState(ctx).catch(() => null);
        const s = ctx.sandbox;
        if (!s && ctx.link?.claimed) return { signed_in: false, sandbox: { status: "claimed", project_id: ctx.link.project_id }, next_step: signInStep("sandbox.claimed", true) };
        const c = s && ctx.sandboxApi() ? await claimPart(ctx, ctx.sandboxApi()!, s) : null;
        return { signed_in: false, sandbox: s ? { id: s.id, url: s.url, expires_at: s.expires_at, ...c?.data } : null,
          next_step: c ? c.say : ctx.link ? signInStep("auth.required", true) : "Call login and give the user its link. If the user has no Figala account yet, a folder can be deployed before sign-in (deploy) and claimed with a link." };
      }
      const me = (await api.request<A>("GET", "/v1/me")).data;
      const inc = (a?.include ?? []) as string[];
      return { ...(inc.includes("usage") ? { usage: await readUsage(api) } : {}), ...(inc.includes("billing") ? { billing: await readBilling(ctx, api) } : {}), signed_in: true, user: me.user ? { email: me.user.email, name: me.user.name } : null, organization: me.organization,
        organizations: (me.organizations ?? []).map((o: A) => ({ id: o.id, slug: o.slug, role: o.role, ...(o.agency ? { agency: true } : {}) })), auth: { type: me.auth?.type, scopes: me.auth?.scopes },
        ...(me.client_organizations?.length ? { client_organizations: me.client_organizations.map((o: A) => ({ id: o.id, slug: o.slug, client: o.client?.name ?? o.name, via_agency: o.via_agency?.slug })) } : {}) };
    }),
    list_projects: h(async (ctx) => ({ projects: await listProjects(await signedIn(ctx)) })),
    project_status: h(async (ctx, a) => {
      const { api, project, o } = await target(ctx, a), stop = stopped(o), wait = held(o), bad = o.services.find((s) => s.hint), ill = o.services.find((s) => trouble(s)), what = ill && trouble(ill)!;
      // Live, and its address answers with an error: the state alone would hide it.
      const all = stop ? { stopped: stop.reason, next_step: stop.say } : wait ? { in_review_since: wait.since, next_step: wait.say } : bad ? { next_step: `${bad.name}: ${await hintStep(api, bad.id, bad.hint!, "mcp")}` }
        // Stopped and started again, or a scheduled run that failed: the state alone says live.
        : what ? { next_step: `${ill!.name}: ${what.what} ${what.next} Call logs with service "${ill!.name}".` } : {};
      if (a.response_format === "detailed") return { project, ...o, ...all };
      return { project: { id: o.id, slug: o.slug, url: o.url, plan: project.plan }, ...all, environments: o.environments.map((e) => e.name),
        services: o.services.map((s) => ({ name: s.name, type: s.type, primary: s.primary, url: s.urls[0] ?? null, live_deployment_id: s.live_deployment_id,
          last_deployment: s.last_deployment ? { id: s.last_deployment.id, status: s.last_deployment.status, failure_code: s.last_deployment.failure?.code ?? null } : null,
          ...(s.hint ? { hint: s.hint } : {}), ...(s.security ? { security: s.security } : {}), ...(s.last_restart ? { last_restart: s.last_restart } : {}), ...(s.last_run ? { last_run: s.last_run } : {}) })) };
    }),
    create_project: h(async (ctx, a) => {
      const slug = a.slug ?? suggestProjectName(a.name);
      if (!slug) throw new CliError("cannot derive a slug from the name", EXIT.usage, { code: "project.invalid_slug", next_step: "Pass slug: 3-24 characters [a-z0-9-]." });
      // The Pro plan may cost money at once (a live subscription: the next invoice), so the user agrees first.
      if (a.plan === "pro" && a.confirm !== true) {
        return { needs_confirmation: true, will: { name: a.name, slug, plan: "pro" },
          next_step: "Nothing was created. Tell the user: with a live subscription this project is added to the next invoice, prorated; without one it starts on the free plan with a checkout link. If they agree, call again with the same arguments and confirm: true." };
      }
      const api = await signedIn(ctx);
      const p = (await api.request<A>("POST", "/v1/projects", { body: { name: a.name, slug, plan: a.plan ?? await defaultPlan(api) } })).data;
      return { ...p, ...(p.checkout_url ? { next_step: p.next_step ?? "The project is on the free plan and can deploy now; give the user checkout_url to move it to the requested plan." } : {}) };
    }),
    validate_config: h(async (ctx, a) => {
      if (a.compose !== undefined) {
        if (a.config !== undefined) throw new CliError("give config or compose, not both", EXIT.usage, { code: "config.one_source" });
        try {
          return { ...composeToFigala(a.compose, { ...(a.project ? { project: a.project } : {}) }),
            next_step: "Save toml as figala.toml (or apply it with the CLI: `figala deploy`), tell the user the notes, and set the variables in set_after with set_env after the first deploy." };
        } catch (e) {
          if (e instanceof ComposeError) throw new CliError(e.message, EXIT.usage, { code: "config.compose_invalid", next_step: "Fix the Compose file and call again." });
          throw e;
        }
      }
      if (a.config === undefined && !o.readConfig) {
        throw new CliError("pass config: the figala.toml text", EXIT.usage, { code: "config.text_required", next_step: "Pass the figala.toml text as config; the remote server cannot read local files." });
      }
      const text = a.config ?? o.readConfig!(ctx, a);
      const api = (await ctx.api()).auth.kind === "none" ? new Api({ base: ctx.apiBase, auth: { kind: "none" }, userAgent: ctx.userAgent, fetch: ctx.fetch }) : await ctx.api();
      const r = await api.request<A>("POST", "/v1/config/validate", { raw: new TextEncoder().encode(text), contentType: "application/toml", allow: [422], noOrg: true });
      return r.status === 422 ? { valid: false, message: r.body?.error?.message, errors: r.body?.error?.details ?? [] } : r.data;
    }),
    deploy: h(async (ctx, a) => {
      if ([a.folder !== undefined, !!a.repo, !!a.template, !!a.redeploy].filter(Boolean).length > 1) throw new CliError("give one source: folder, repo, template or redeploy", EXIT.usage, { code: "deploy.one_source" });
      if (a.predeploy !== undefined && !a.redeploy && !a.repo) throw new CliError("predeploy goes with redeploy or repo", EXIT.usage, { code: "deploy.predeploy_source",
        next_step: `For a folder write predeploy = ${JSON.stringify(a.predeploy)} under [services.<name>] in its figala.toml, then deploy the folder.` });
      const setPredeploy = async (api: Api, svc: { id: string }) => {
        if (a.predeploy === undefined) return {};
        const predeploy = predeployValue(a.predeploy), warning = await savePredeploy(ctx, api, svc.id, predeploy, { localFile: false });
        return { predeploy, ...(warning ? { warning } : {}) };
      };
      if (a.redeploy) {
        // Az élő verzió újra, build nélkül (a változók így érvényesülnek; mappából telepített szolgáltatásnál a távoli MCP-n
        // csak így; a 8. lépés átvétele találta, hogy hiányzott).
        const { api, svc, o } = await svcTarget(ctx, a);
        const set = await setPredeploy(api, svc);
        const r = await redeployService(api, svc, "mcp");
        return { deployment_id: r.deployment_id, ...set, ...(r.rebuild ? { build_id: r.build_id } : {}), redeploy_of: r.redeploy_of, service: svc.name, url: serviceUrl(svc, o.url),
          ...(r.from === "last_attempt" ? { note: `Nothing was live yet: ${r.rebuild ? "the last code is built again" : "the last attempt starts again"}.` } : {}), next_step: "Call deployment_status with deployment_id and wait_seconds 50." };
      }
      if (a.template) {
        const { project, api } = await currentProject(ctx, await signedIn(ctx), a.project);
        // Közvetlen sablon (F14): repó nélkül; a repós sablonra az API template.repo_name_required-dal felel (next_step-pel).
        const r = (await api.request<A>("POST", `/v1/templates/${encodeURIComponent(a.template)}/deploy`, { body: { project_id: project.id, ...(a.repo_name ? { repo_name: a.repo_name, private: true } : {}) } })).data;
        if (r.mode === "direct") {
          const d = r.deployments?.[0]?.deployment_id;
          return { ...r, ...(d ? { deployment_id: d } : {}), next_step: d ? "Call deployment_status with each deployment_id and wait_seconds 50; tell the user the notes." : "Nothing changed: the template is already in the project." };
        }
        return { ...r, next_step: "The build runs; call list_deployments for the service, then deployment_status with wait_seconds 50." };
      }
      if (a.repo) {
        const { api, svc, o } = await svcTarget(ctx, a);
        const set = await setPredeploy(api, svc);
        const b = (await api.request<A>("POST", `/v1/services/${svc.id}/builds`, { body: { source: "git", deploy: true, ...(a.ref ? { ref: a.ref } : {}) } })).data;
        return { deployment_id: b.deployment_id, build_id: b.id, ...set, service: svc.name, url: serviceUrl(svc, o.url), next_step: "Call deployment_status with deployment_id and wait_seconds 50." };
      }
      if (!o.deployFolder) {
        throw new CliError("the remote server cannot see local files: deploy a repository or a template", EXIT.usage, { code: "deploy.source_required",
          next_step: "Pass repo true (the service's connected GitHub repository; connect_git connects one) or template with repo_name. A local folder deploys through the local MCP server (figala mcp)." });
      }
      return o.deployFolder(ctx, a);
    }),
    list_deployments: h(async (ctx, a) => {
      const { api, svc } = await svcTarget(ctx, a);
      const list = (await api.request<A[]>("GET", `/v1/services/${svc.id}/deployments`)).data ?? [];
      return { service: svc.name, deployments: list.slice(0, a.limit ?? 10).map((d) => ({ id: d.id, status: d.status, trigger: d.trigger, created_at: d.created_at,
        live_at: d.live_at, failure_code: d.failure?.code ?? null, live: d.id === svc.live_deployment_id, ...(d.hint ? { hint: d.hint } : {}) })) };
    }),
    deployment_status: h(async (ctx, a) => {
      const api = await anyApi(ctx);
      const d = await waitWhile(ctx, a.wait_seconds, async () => (await api.request<A>("GET", `/v1/deployments/${encodeURIComponent(a.deployment_id)}`)).data,
        (x) => UNDERWAY.includes(x.status) && !notReachable(x));
      const claim = d.status === "live" && api.auth.kind === "sandbox" && ctx.sandbox ? await claimPart(ctx, api, ctx.sandbox) : null;
      const answer = d.status === "live" && api.auth.kind !== "sandbox" ? await answerOf(ctx, api, d) : null;
      // The first page fails and the code has a migration that nothing runs: the exact call says more than the usual causes.
      const missing = answer && answer.status >= 500 ? await missingSetupOf(api, d.service_id, "mcp") : [];
      return { ...deploymentView(d, a.response_format === "detailed"), ...(answer ? { first_answer: answer, ...(missing.length || answer.status !== 404 ? { next_step: missing.length ? missing.join(" ") : answer.fix } : {}) } : {}), ...(claim ? { url: ctx.sandbox!.url, ...claim.data, next_step: claim.say } : {}) };
    }),
    logs: h(async (ctx, a) => {
      const limit = a.limit ?? 100;
      if (a.deployment_id) {
        const api = await anyApi(ctx);
        const d = (await api.request<A>("GET", `/v1/deployments/${encodeURIComponent(a.deployment_id)}`)).data;
        if (!d.build_id) throw new CliError("this deployment was made from an image, without a build log", EXIT.error, { code: "build.none" });
        const text = (await api.request<string>("GET", `/v1/builds/${d.build_id}/logs`, { query: { format: "text" } })).body as string;
        const all = String(text ?? "").split("\n").filter(Boolean);
        return { build_id: d.build_id, lines: all.slice(-limit), total_lines: all.length, ...(all.length > limit ? { note: `the last ${limit} of ${all.length} lines` } : {}) };
      }
      const { api, svc } = await svcTarget(ctx, a);
      const r = await api.request<A[]>("GET", `/v1/services/${svc.id}/logs`, { query: { since: sinceToIso(a.since ?? "1h"), until: a.cursor, q: a.query, level: a.level, limit } });
      const lines = [...(r.data ?? [])].reverse().map((l) => `${l.time} ${l.pod} ${l.message}`);
      const oldest = r.data?.[r.data.length - 1]?.time;
      return { service: svc.name, lines, next_cursor: (r.data ?? []).length >= limit && oldest ? oldest : null };
    }),
    explain_failure: h(async (ctx, a) => (await (await anyApi(ctx)).request<A>("GET", `/v1/deployments/${encodeURIComponent(a.deployment_id)}/explanation`)).data),
    add_service: h(async (ctx, a) => {
      const { api, o } = await target(ctx, a);
      const s = (await api.request<A>("POST", `/v1/projects/${o.id}/services`, { body: { name: a.name, type: a.type ?? "web", ...(a.environment ? { environment: pickEnvironment(o, a.environment).name } : {}),
        ...(a.port ? { port: a.port } : {}) } })).data;
      if (a.start_command || a.cron_schedule) {
        await api.request("PATCH", `/v1/services/${s.id}`, { body: { ...(a.start_command ? { start_cmd: a.start_command } : {}), ...(a.cron_schedule ? { cron_schedule: a.cron_schedule } : {}) } });
      }
      const dep = a.image ? (await api.request<A>("POST", `/v1/services/${s.id}/deployments`, { body: { image: a.image } })).data : null;
      return { service: { id: s.id, name: s.name ?? a.name, type: s.type ?? a.type }, ...(dep ? { deployment_id: dep.id, next_step: "Call deployment_status with wait_seconds 50." } : { next_step: "Deploy it: deploy with service set to this name." }) };
    }),
    restart_service: h(async (ctx, a) => { const { api, svc } = await svcTarget(ctx, a); return { service: svc.name, ...(await api.request<A>("POST", `/v1/services/${svc.id}/restart`)).data }; }),
    scale_service: h(async (ctx, a) => {
      const { api, svc } = await svcTarget(ctx, a);
      const r = await api.request<A>("POST", `/v1/services/${svc.id}/scale`, { body: { replicas: a.replicas } });
      return { service: svc.name, replicas: a.replicas, warnings: r.body?.warnings ?? [] };
    }),
    sleep_environment: h(async (ctx, a) => { const { api, o } = await target(ctx, a); const e = pickEnvironment(o, a.environment); return { environment: e.name, ...(await api.request<A>("POST", `/v1/environments/${e.id}/sleep`)).data }; }),
    wake_environment: h(async (ctx, a) => {
      const { api, o } = await target(ctx, a);
      const e = pickEnvironment(o, a.environment);
      // A szünetelő ingyenes projekt (7 nap forgalom nélkül) ébresztése a folytatás (D97; a Cursor 40-es eszközkorlátja miatt
      // nincs külön resume eszköz).
      if (o.status === "paused" && !a.always_awake) {
        const r = (await api.request<A>("POST", `/v1/projects/${o.id}/resume`)).data;
        return { environment: e.name, resumed: true, ...r, ...(r.awake ? await started(ctx, api, o.id) : {}) };
      }
      const w = (await api.request<A>("POST", `/v1/environments/${e.id}/wake`, a.always_awake ? { body: { always_awake: true } } : {})).data;
      return { environment: e.name, ...w, ...(w.changed && e.kind === "production" ? await started(ctx, api, o.id) : w.changed ? { next_step: STARTING } : {}) };
    }),
    set_env: h(async (ctx, a) => {
      const { api, path, name } = await scopePath(ctx, a);
      const wrap = (value: string) => (a.plain || a.build ? { value, ...(a.plain ? { secret: false } : {}), ...(a.build ? { build: true } : {}) } : value);
      const r = await api.request<A>("PUT", path, { body: { variables: Object.fromEntries(Object.entries(a.variables as Record<string, string>).map(([k, v]) => [k, wrap(v)])) } });
      const req = r.body?.requires ?? "none";
      return { scope: a.scope ?? "service", name, set: Object.keys(a.variables), requires: req,
        ...(req === "redeploy" ? { next_step: "Redeploy so the running app gets them: deploy again, or the CLI's figala redeploy." } : req === "rebuild" ? { next_step: "A build-time variable changed: deploy again to rebuild." } : {}) };
    }),
    get_env: h(async (ctx, a) => {
      const { api, path, name } = await scopePath(ctx, a);
      const vars = (await api.request<A[]>("GET", path)).data ?? [];
      return { scope: a.scope ?? "service", name, variables: vars.map((v) => ({ key: v.key, value: v.secret ? null : v.value, secret: v.secret, build: v.build, runtime: v.runtime })) };
    }),
    add_database: h(async (ctx, a) => {
      const { api, o } = await target(ctx, a);
      const env = pickEnvironment(o, a.environment);
      const d = (await api.request<A>("POST", `/v1/environments/${env.id}/databases`, { body: { ...(a.name ? { name: a.name } : {}), ...(a.engine ? { engine: a.engine } : {}),
        ...(a.version ? { version: a.version } : {}), ...(a.extensions?.length ? { extensions: a.extensions } : {}) } })).data;
      return { id: d.id, name: d.name, engine: d.engine, status: d.status, reference: d.reference,
        next_step: `It is being created (database_status with wait_seconds 50 waits until it is ready). The app reads it from ${d.reference}; redeploy the app after.` };
    }),
    database_status: h(async (ctx, a) => {
      const { api, db: found } = await database(ctx, a);
      const db = await waitWhile(ctx, a.wait_seconds, async () => (await api.request<A>("GET", `/v1/databases/${found.id}`)).data, (x) => x.status === "creating", found);
      const b = (await api.request<A>("GET", `/v1/databases/${db.id}/backups`)).data;
      return { ...db, backups: { enabled: b.enabled, kind: b.kind ?? null, status: b.status, first_recoverability_point: b.first_recoverability_point ?? null, last_backup_at: b.last_backup_at ?? null,
        recent: (b.backups ?? []).filter((x: A) => x.status === "completed").slice(0, 5).map((x: A) => ({ id: x.id, finished_at: x.finished_at })) } };
    }),
    restore_database: h(async (ctx, a) => {
      const { api, db } = await database(ctx, a);
      const r = (await api.request<A>("POST", `/v1/databases/${db.id}/restore`, { body: a.backup_id ? { backup_id: a.backup_id } : a.target_time ? { target_time: new Date(a.target_time).toISOString() } : {} })).data;
      return { ...r, next_step: "The database keeps running. When the restore is ready, look at the copy with query_database and restore_id, then the user swaps it in the panel or with the CLI (figala db swap <id>)." };
    }),
    query_database: h(async (ctx, a) => {
      const { api, db } = await database(ctx, a);
      const r = (await api.request<A>("POST", `/v1/databases/${db.id}/query`, { body: { sql: a.sql, mode: "read", limit: a.limit ?? 50, ...(a.params?.length ? { params: a.params } : {}), ...(a.restore_id ? { restore_id: a.restore_id } : {}) } })).data;
      return { columns: (r.columns ?? []).map((c: A) => c.name), rows: r.rows, row_count: r.row_count, truncated: r.truncated, command: r.command };
    }),
    add_bucket: h(async (ctx, a) => {
      const { api, o } = await target(ctx, a);
      const b = (await api.request<A>("POST", `/v1/projects/${o.id}/buckets`, { body: { name: a.name, ...(a.public ? { public: true } : {}) } })).data;
      return { bucket: { id: b.id, name: b.name ?? a.name, status: b.status, public: !!a.public },
        variables: ["S3_ENDPOINT", "S3_REGION", "S3_BUCKET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", ...(a.public ? ["S3_PUBLIC_URL"] : [])],
        next_step: "Ready within a minute; the production environment gets these variables (redeploy the app)." };
    }),
    // Everything the panel's settings pages do and no other tool does: one tool, so that the list stays within Cursor's 40.
    manage_project: h(async (ctx, a) => {
      const need = (k: string): string => { if (typeof a[k] === "string" && a[k]) return a[k]; throw new CliError(`${a.action} needs ${k}`, EXIT.usage, { code: "request.invalid", next_step: `Call again with ${k}.` }); };
      const org = async () => { const api = await signedIn(ctx); return { api, ...(await readNotifications(api)) }; };
      const proj = async () => currentProject(ctx, await signedIn(ctx), a.project);
      switch (a.action) {
        case "read_config": { const { api, project } = await proj(); return { project: project.slug, ...(await api.request<A>("GET", `/v1/projects/${project.id}/config`)).data }; }
        case "apply_config": {
          const toml = need("toml"), { api, project } = await proj();
          const r = (await api.request<A>("PUT", `/v1/projects/${project.id}/config`, { raw: new TextEncoder().encode(toml), contentType: "application/toml", query: a.dry_run ? { dry_run: "true" } : {} })).data;
          return { project: project.slug, dry_run: !!a.dry_run, ...r, ...(a.dry_run ? { next_step: "Nothing was changed; call again without dry_run to apply it." } : r.requires === "none" || !r.requires ? {} : { next_step: "Call deploy so that the app starts with the new settings." }) };
        }
        case "pause": { const { api, project } = await proj(); return { project: project.slug, ...(await api.request<A>("POST", `/v1/projects/${project.id}/pause`)).data, next_step: "resume brings it back; without that it is deleted on deletion_date, after two emails." }; }
        case "resume": {
          const { api, project } = await proj(), r = (await api.request<A>("POST", `/v1/projects/${project.id}/resume`)).data;
          return { project: project.slug, ...r, ...(r.awake ? await started(ctx, api, project.id) : {}) };
        }
        case "rename": {
          const address = need("address").trim().toLowerCase().replace(/\.figala\.app$/, ""), { api, project } = await proj();
          return { project: project.slug, ...(await api.request<A>("PATCH", `/v1/projects/${project.id}`, { body: { address } })).data };
        }
        case "transfer": {
          const to = need("to"), { api, project } = await proj();
          return { transfer: (await api.request<A>("POST", `/v1/projects/${project.id}/transfer`, { body: { to, ...(a.note ? { note: a.note } : {}) } })).data, next_step: "The receiver has an email with the link (accept_url); cancel_transfer withdraws the offer." };
        }
        case "transfers": return { transfers: await listTransfers(await signedIn(ctx)) };
        case "cancel_transfer": { const id = need("transfer_id"); await (await signedIn(ctx)).request("DELETE", `/v1/transfers/${encodeURIComponent(id)}`); return { canceled: id }; }
        case "share_database": case "unshare_database": {
          const reader = need("reader"), { api, db } = await database(ctx, { project: a.project });
          if (a.action === "share_database") {
            const s = (await api.request<Share>("POST", `/v1/databases/${db.id}/shares`, { body: { project: reader, ...(a.share_name ? { name: a.share_name } : {}) } })).data;
            return { share: s, next_step: `Ready in about a minute (shared_databases shows it). ${s.variable ? `${s.project.slug} gets it in ${s.variable}` : `Set a variable of ${s.project.slug} to ${s.reference} (set_env)`}; then deploy ${s.project.slug} again.` };
          }
          const s = await findShare(api, db.id, reader), r = await api.request<Share>("DELETE", `/v1/databases/${db.id}/shares/${s.id}`);
          return { stopped: s.project.slug, database: db.name, ...(r.body?.requires === "redeploy" ? { next_step: `${s.variable} is removed from ${s.project.slug}: deploy it again.` } : {}) };
        }
        case "shared_databases": {
          const { api, project } = await proj(), o = await overview(api, project.id), env = pickEnvironment(o);
          const dbs = ((await api.request<A[]>("GET", `/v1/environments/${env.id}/databases`)).data ?? []).filter((d) => d.engine === "postgres");
          return { project: project.slug, shared_with: (await Promise.all(dbs.map(async (d) => (await api.request<A[]>("GET", `/v1/databases/${d.id}/shares`)).data ?? []))).flat(),
            reads: (await api.request<A[]>("GET", `/v1/projects/${project.id}/shared-databases`)).data ?? [] };
        }
        case "files": case "file_link": {
          const { api, project } = await proj(), b = pickBucket(await listBuckets(api, project.id), a.bucket, project.slug);
          if (a.action === "files") return { bucket: b.name, ...(await readFolder(api, b.id, a.folder, a.cursor)) };
          const key = need("key").replace(/^\/+/, ""), l = await fileLink(api, b.id, key, !!a.upload);
          return { bucket: b.name, key, ...l, next_step: a.upload ? `PUT the file's bytes to url before expires_at, with the header content-type: ${typeOf(key)} (a public file is served with the type the upload said).` : "Anyone with the address can download the file until expires_at." };
        }
        case "notifications": return { ...(await org()).n };
        case "set_notification": {
          if (typeof a.enabled !== "boolean") throw new CliError("set_notification needs enabled", EXIT.usage, { code: "request.invalid", next_step: "Call again with enabled true or false." });
          const event = need("event"), key = need("channel"), { api, org: id, n } = await org();
          const channel = pickChannel(n, key), events = eventGroup(n, event);
          const r = (await api.request<A>("PATCH", `/v1/orgs/${id}/alert-rules`, { body: { events, channel, enabled: a.enabled } })).data;
          return { events, channel, enabled: a.enabled, goes_to: r.rules?.[events[0]!] ?? [] };
        }
        case "connect_channel": {
          const api = await signedIn(ctx);
          const c = (await api.request<A>("POST", `/v1/orgs/${await orgId(api)}/notification-channels`, { body: { kind: "telegram", ...(a.group ? { group: true } : {}) } })).data;
          return { channel: c, next_step: "Give connect_url to the user: they open it in Telegram within 30 minutes and press Start. For Slack or Discord: figala notifications connect slack --stdin, or the panel." };
        }
        case "test_channel": case "remove_channel": {
          const { api, n } = await org(), id = pickChannel(n, need("channel"));
          if (id === "email") throw new CliError("email is always on; it has no test and cannot be removed", EXIT.usage, { code: "notification.email_required" });
          if (a.action === "test_channel") { await api.request("POST", `/v1/notification-channels/${id}/test`); return { tested: id, next_step: "The test message arrives within a minute." }; }
          await api.request("DELETE", `/v1/notification-channels/${id}`); return { removed: id };
        }
        case "members": { const api = await signedIn(ctx); return { ...(await api.request<Members>("GET", `/v1/orgs/${await orgId(api)}/members`)).data, next_step: "Inviting, changing a role and removing are for a signed-in person: Settings, Members in the panel." }; }
        default: throw new CliError(`no such action: ${a.action}`, EXIT.usage, { code: "request.invalid" });
      }
    }),
    run_job: h(async (ctx, a) => {
      let api: Api;
      let id = a.job_id as string | undefined;
      if (!id) {
        if (!a.command) throw new CliError("pass command, or job_id to keep waiting", EXIT.usage, { code: "job.command_required" });
        const t = await svcTarget(ctx, a);
        api = t.api;
        id = (await api.request<A>("POST", `/v1/services/${t.svc.id}/jobs`, { body: { command: a.command, ...(a.timeout_seconds ? { timeout_seconds: a.timeout_seconds } : {}) } })).data.id;
      } else api = await signedIn(ctx);
      const lines: string[] = [];
      let end: A | null = null;
      try {
        for await (const ev of api.stream(`/v1/jobs/${id}/logs`, { query: { follow: true }, signal: AbortSignal.timeout(Math.min(a.wait_seconds ?? 45, 50) * 1000) })) {
          if (ev.event === "line") lines.push(JSON.parse(ev.data).t);
          else if (ev.event === "end") { end = JSON.parse(ev.data); break; }
        }
      } catch (e) { if ((e as Error).name !== "TimeoutError" && (e as Error).name !== "AbortError") throw e; }
      const tail = lines.slice(-200);
      if (!end) return { job_id: id, status: "running", lines: tail, next_step: "Still running: call run_job with job_id to keep waiting." };
      return { job_id: id, status: end.status, exit_code: end.exit_code, reason: end.reason, lines: tail, ...(lines.length > 200 ? { note: `the last 200 of ${lines.length} lines` } : {}) };
    }),
    wordpress: h(async (ctx, a) => {
      let api: Api;
      let id = a.job_id as string | undefined;
      const figyelmeztetesek: string[] = [];
      if (!id) {
        const args = (a.args as string[] | undefined) ?? [];
        try { wpEllenoriz(args); } catch (e) {
          if (e instanceof WpHiba) throw new CliError(e.message, EXIT.usage, { code: e.code, next_step: "Use an allowed WP-CLI command; the site's secrets and arbitrary code stay out of reach." });
          throw e;
        }
        // A jegyzékből telepített bővítmény: a lezárt és a nem létező nem települ, a régóta nem frissített figyelmeztetést kap.
        for (const slug of bovitmenyTelepites(args).slugok) {
          const it = await bovitmenyJegyzek(slug);
          if (!it.ok) throw new CliError(`plugin ${slug}: ${it.ok_szoveg}`, EXIT.usage, { code: "wordpress.plugin_refused", next_step: "Choose a maintained plugin from the wordpress.org directory." });
          if (it.figyelmeztetes) figyelmeztetesek.push(`plugin ${slug}: ${it.figyelmeztetes}`);
        }
        const t = await svcTarget(ctx, a);
        api = t.api;
        id = (await api.request<A>("POST", `/v1/services/${t.svc.id}/jobs`, { body: { command: wpParancs(args), timeout_seconds: a.timeout_seconds ?? 300 } })).data.id;
      } else api = await signedIn(ctx);
      const lines: string[] = [];
      let end: A | null = null;
      try {
        for await (const ev of api.stream(`/v1/jobs/${id}/logs`, { query: { follow: true }, signal: AbortSignal.timeout(Math.min(a.wait_seconds ?? 45, 50) * 1000) })) {
          if (ev.event === "line") lines.push(JSON.parse(ev.data).t);
          else if (ev.event === "end") { end = JSON.parse(ev.data); break; }
        }
      } catch (e) { if ((e as Error).name !== "TimeoutError" && (e as Error).name !== "AbortError") throw e; }
      const kimenet = lines.join("\n");
      const vag = kimenet.length > 30_000 ? kimenet.slice(-30_000) : kimenet;
      const extra = figyelmeztetesek.length ? { warnings: figyelmeztetesek } : {};
      if (!end) return { job_id: id, status: "running", output: vag, ...extra, next_step: "Still running: call wordpress with job_id to keep waiting." };
      return { job_id: id, status: end.status, exit_code: end.exit_code, output: vag, ...extra, ...(kimenet.length > 30_000 ? { note: "the last 30 000 characters of the output" } : {}),
        ...(end.status !== "succeeded" ? { next_step: "Read the output: WP-CLI says what went wrong. Fix the arguments and call again." } : {}) };
    }),
    add_domain: h(async (ctx, a) => {
      // A `<név>.figala.app` cím nem saját domain: az ingyenes projekt címének átnevezése (D97; a régi 30 napig átirányít).
      const host = String(a.hostname ?? "").trim().toLowerCase().replace(/\.$/, "");
      if (host.endsWith(".figala.app") && !host.slice(0, -".figala.app".length).includes(".")) {
        const { api, project } = await target(ctx, a);
        const r = (await api.request<A>("PATCH", `/v1/projects/${project.id}`, { body: { address: host.slice(0, -".figala.app".length) } })).data;
        return { address: r.address, url: r.url, ...(r.previous_url ? { previous_url: r.previous_url, redirect_until: r.redirect_until } : {}),
          next_step: r.next_step ?? "The address did not change." };
      }
      const { api, svc } = await svcTarget(ctx, a);
      const d = (await api.request<A>("POST", `/v1/services/${svc.id}/domains`, { body: { hostname: a.hostname, ...(a.apex_mode ? { apex_mode: a.apex_mode } : {}), ...(a.migration ? { migration: true } : {}) } })).data;
      const c = await connectInfo(api, `/v1/domains/${d.id}`);
      return { id: d.id, hostname: d.hostname, status: d.status, ...dnsFields(c, d.records), records: withHosts(d.records, c), warnings: d.warnings,
        next_step: `${dnsForUser(c)} After that, call domain_status with check true.` };
    }),
    domain_status: h(async (ctx, a) => {
      const { api, o } = await target(ctx, a);
      let found: A | undefined;
      for (const s of o.services) {
        found = ((await api.request<A[]>("GET", `/v1/services/${s.id}/domains`)).data ?? []).find((d) => d.id === a.hostname || d.hostname === String(a.hostname).toLowerCase());
        if (found) break;
      }
      if (!found) throw new CliError(`no domain ${a.hostname} in this project`, EXIT.error, { code: "domain.not_found", next_step: "Add it with add_domain." });
      const get = async () => (await api.request<A>("GET", `/v1/domains/${found!.id}`)).data;
      let d = await get();
      if (a.check) {
        const before = d.last_checked_at;
        await api.request("POST", `/v1/domains/${found.id}/check`);
        for (let i = 0; i < 10 && d.last_checked_at === before && d.status !== "active"; i++) { await ctx.sleep(2000); d = await get(); }
      }
      const c = d.status === "pending_dns" || d.status === "failed" ? await connectInfo(api, `/v1/domains/${d.id}`) : null;
      const next = d.status === "active" ? null
        : d.status === "pending_dns" || d.status === "pending_verification" ? `${dnsForUser(c)} The platform checks on its own every minute; call domain_status again to see it.`
        : d.reason === "cutover.ready" ? `${d.reason_text} Then call domain_status again.`
        : d.status === "failed" ? `${d.reason_text ?? "The domain failed."} The user fixes the records, then call domain_status with check true.`
        : "The certificate is on its way, usually a few minutes: call domain_status again in a minute.";
      return { hostname: d.hostname, status: d.status, reason: d.reason_text, ...(d.status !== "active" && d.detail ? { dns_answers: d.detail } : {}), ...(next ? { next_step: next } : {}), ssl_status: d.ssl_status, ...dnsFields(c, d.records), records: d.status === "active" ? [] : withHosts(d.records, c), warnings: d.warnings,
        last_checked_at: d.last_checked_at };
    }),
    connect_git: h(async (ctx, a) => {
      const branch = a.branch ? { branch: a.branch } : {}, predeploy = a.predeploy === undefined ? undefined : predeployValue(a.predeploy);
      const t = await target(ctx, a);
      if (!t.o.services.length && !a.service) {
        const r = (await t.api.request<A>("POST", `/v1/projects/${t.o.id}/repository`, { body: { repository: a.repo, ...branch, ...(predeploy !== undefined ? { predeploy } : {}), ...(a.database !== undefined ? { database: a.database } : {}) } })).data;
        const d = r.builds?.[0]?.deployment_id ?? r.deployments?.[0]?.deployment_id, set = madeNotes(r), missing = missingNotes(r, "mcp");
        return { ...r, ...(d ? { deployment_id: d } : {}), url: t.o.url, ...(set.length ? { set_up: set } : {}), ...(missing.length ? { missing } : {}),
          next_step: [...missing, `The first build runs: ${d ? "call deployment_status with deployment_id and wait_seconds 50" : "call project_status"}. After that a push to ${r.branch} deploys.`].join(" ") };
      }
      const { api, svc } = await svcTarget(ctx, a);
      const r = (await api.request<A>("PUT", `/v1/services/${svc.id}/source`, { body: { provider: "github", repo: a.repo, ...branch } })).data;
      const { seen, warning } = await setUpConnected(ctx, api, svc, r, { predeploy, database: a.database });
      Object.assign(r, seen);
      const set = madeNotes(r), missing = missingNotes(r, "mcp");
      return { service: svc.name, ...r, ...(set.length ? { set_up: set } : {}), ...(warning ? { warning } : {}), ...(missing.length ? { missing } : {}), next_step: [...missing, "A push to the branch deploys; deploy with repo true builds it now."].join(" ") };
    }),
    list_previews: h(async (ctx, a) => {
      const { api, o } = await target(ctx, a);
      const envs = (await api.request<A[]>("GET", `/v1/projects/${o.id}/environments`)).data ?? [];
      const list = envs.filter((e) => e.kind === "preview").map((e) => ({ name: e.name, ...e.preview }) as A);
      const broken = list.filter((e) => e.config?.error && !e.config.error.startsWith("plan: "));
      return { previews: list, ...(broken.length ? { next_step: `Fix figala.toml on the branch of ${broken.map((e) => e.name).join(", ")} and push: production would refuse it after the merge.` } : {}) };
    }),
    set_protection: h(async (ctx, a) => {
      const { api, o } = await target(ctx, a);
      const e = pickEnvironment(o, a.environment);
      const r = (await api.request<A>("PATCH", `/v1/environments/${e.id}/protection`, { body: { protection: a.protection } })).data;
      return { environment: e.name, protection: r?.protection ?? a.protection,
        note: a.protection === "none" ? "Public within a minute." : "Private within a minute: only members of the organization, after Figala sign-in." };
    }),
    approve_preview: h(async (ctx, a) => {
      const { api, o } = await target(ctx, a);
      const envs = (await api.request<A[]>("GET", `/v1/projects/${o.id}/environments`)).data ?? [];
      const n = String(a.preview).replace(/^#|^pr-/i, "");
      const e = envs.find((x) => x.kind === "preview" && (x.name === a.preview || x.id === a.preview || String(x.preview?.pr_number) === n));
      if (!e) throw new CliError(`no preview ${a.preview}`, EXIT.error, { code: "preview.not_found", next_step: "Call list_previews." });
      // A fork kódját csak ember engedheti a fürtbe: tokennel az API a jóváhagyó lap címét adja, azt kapja a felhasználó.
      const r = await api.request<A>("POST", `/v1/environments/${e.id}/approve`, { allow: [403] });
      const err = (r.body as A)?.error;
      if (r.status === 403 && err?.code === "preview.needs_person") return { preview: e.name, status: "needs_person", approve_url: err.approve_url, next_step: err.next_step };
      if (r.status === 403) throw apiError(403, r.body);
      return { preview: e.name, ...r.data };
    }),
    rollback: h(async (ctx, a) => {
      const { api, svc } = await svcTarget(ctx, a);
      let to = a.deployment_id as string | undefined;
      if (!to) {
        const list = (await api.request<A[]>("GET", `/v1/services/${svc.id}/deployments`)).data ?? [];
        to = list.find((d) => d.live_at && d.id !== svc.live_deployment_id)?.id;
        if (!to) throw new CliError("there is no earlier live deployment", EXIT.error, { code: "rollback.no_target", next_step: "Call list_deployments." });
      }
      const r = await api.request<A>("POST", `/v1/deployments/${encodeURIComponent(to)}/rollback`);
      return { deployment_id: r.data.id, rollback_of: to, service: svc.name, migration_between: !!r.body?.migration_between,
        ...(r.body?.migration_between ? { warning: "A migration ran after that deployment: the database does not roll back." } : {}), next_step: "Call deployment_status with deployment_id and wait_seconds 50." };
    }),
    // A belépett felhasználó tokenjével (a vak ellenőrzés találta, hogy token nélkül hívott, és belépve is 401 jött).
    list_templates: h(async (ctx) => ({ templates: (await (await signedIn(ctx)).request<A[]>("GET", "/v1/templates", { noOrg: true })).data ?? [] })),
    // Az export állapota ugyanezzel az eszközzel (export_id), a Cursor 40-es eszközkorlátja alatt maradva.
    export_project: h(async (ctx, a) => {
      if (a.export_id) return (await (await signedIn(ctx)).request<A>("GET", `/v1/exports/${encodeURIComponent(a.export_id)}`)).data;
      const { api, o } = await target(ctx, a);
      const e = (await api.request<A>("POST", `/v1/projects/${o.id}/export`)).data;
      return { export_id: e.id, status: e.status, next_step: "Call export_project again with export_id; when ready it has one-hour download links." };
    }),
    mail_setup: h(async (ctx, a) => {
      const { api, o } = await target(ctx, a);
      const base = `/v1/projects/${o.id}/mail`;
      let requires = "none";
      if (a.enabled !== undefined) requires = (await api.request<A>("PATCH", base, { body: { smtp: a.enabled } })).body?.requires ?? "none";
      let domain: A | null = null;
      if (a.domain) {
        const r = await api.request<A>("POST", `${base}/domains`, { body: { name: a.domain }, allow: [409] });
        domain = r.status === 409 ? (await api.request<A>("GET", `${base}/domains/${encodeURIComponent(a.domain)}`)).data : r.data;
      }
      const s = (await api.request<A>("GET", base)).data;
      const c = domain && domain.state !== "active" ? await connectInfo(api, `${base}/domains/${encodeURIComponent(domain.name)}`) : null;
      return { ...s, ...(domain ? { domain: { name: domain.name, state: domain.state, ...dnsFields(c, withHosts(domain.records, c)), records: withHosts(domain.records, c) } } : {}), requires,
        ...(domain && domain.state !== "active" ? { next_step: `${dnsForUser(c)} mail_dns_status shows progress.` } : requires === "redeploy" ? { next_step: "Redeploy so the services get SMTP_URL." } : {}) };
    }),
    create_smtp_credential: h(async (ctx, a) => {
      const { api, o, svc } = await svcTarget(ctx, a);
      const c = (await api.request<A>("POST", `/v1/projects/${o.id}/mail/smtp-credentials`, { body: { service_id: svc.id } })).data;
      return { id: c.id, username: c.username, service: svc.name, host: c.host, port: c.port,
        note: "The password is not returned here. The service already gets ${{mail.SMTP_URL}}; for use outside Figala the user creates one in the panel or with figala mail smtp create, which shows the password once." };
    }),
    mail_log: h(async (ctx, a) => {
      const { api, o } = await target(ctx, a);
      return { messages: (await api.request<A[]>("GET", `/v1/projects/${o.id}/mail/log`, { query: { recipient: a.recipient, status: a.status, limit: a.limit } })).data ?? [] };
    }),
    mail_suppressions: h(async (ctx, a) => {
      const { api, o } = await target(ctx, a);
      return { suppressions: (await api.request<A[]>("GET", `/v1/projects/${o.id}/mail/suppressions`, { query: { limit: a.limit } })).data ?? [] };
    }),
    mail_dns_status: h(async (ctx, a) => {
      const { api, o } = await target(ctx, a);
      const ut = `/v1/projects/${o.id}/mail/domains/${encodeURIComponent(a.domain)}`;
      const d = (await api.request<A>("GET", ut)).data;
      if (d.state === "active") return d;
      const c = await connectInfo(api, ut), records = withHosts(d.records ?? [], c);
      return { ...d, records, ...dnsFields(c, records) };
    }),
  };
}

/** The sentence for the agent: what to hand to the user (a one-click link, the DNS page, or only the records). */
const dnsForUser = (c: Connect | null) => (c?.one_click ? `Give the user one_click_url: signed in at ${c.one_click.provider} they approve the records with one click. If they prefer to set them by hand, give the records (host is the name to type) and dns_url.`
  : c?.provider ? `Give the user the records (host is the name to type) and dns_url, their DNS page at ${c.provider.name}.` : "Give the user these records for their DNS provider.");

async function scopePath(ctx: Ctx, a: A) {
  const { api, o, project } = await target(ctx, a);
  const scope = a.scope ?? "service";
  if (scope === "environment") { const e = pickEnvironment(o, a.environment); return { api, path: `/v1/environments/${e.id}/variables`, name: e.name }; }
  if (scope === "project") return { api, path: `/v1/projects/${project.id}/variables`, name: project.slug };
  const s = pickService(o, a.service, ctx.link?.service_id, "Before the first deployment use scope \"project\": every service of the project gets the variable.");
  return { api, path: `/v1/services/${s.id}/variables`, name: s.name };
}
