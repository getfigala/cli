// `figala deploy [folder]`: pack and upload the folder, build, deploy, and wait until it is live or failed.
//
// - Signed in: the project from --project, the linked project or figala.toml (created if it does not exist yet, with
//   --plan; default free, or the shared pool in an organization on the Business plan), the service from --service or the
//   primary one (created as `web` if the project has none). A figala.toml in the folder is applied first (PUT
//   /v1/projects/{id}/config: services, databases, variables, predeploy), so this deployment already runs with it; an
//   invalid file stops before the upload with every error at once.
// - Without a figala.toml the first deployment of a folder gets what its code asks for: a Postgres database and the migration as
//   the pre-deploy command (signs.ts). Until 0.4.4 such an app went live without a table, and its first page answered 500.
// - A service with `image` in figala.toml runs that ready image: nothing is uploaded or built.
// - Not signed in: a deployment before sign-in (sandbox, 03. fejezet 3.16) for a few hours; the server says until when.
//   figala.toml applies here too, within the limits (one service, one Postgres, variables); what is left out comes back in
//   config.warnings. Only the person who claims it can see the app: the result carries claim_url for the user, and stderr has it
//   as soon as the build starts, so a command that is cut off leaves it behind. A second `figala deploy` in the folder reuses the
//   app and the link; after the claim it asks for sign-in and then goes to the claimed project (sandbox.ts).
// - A sign-in that was started here: an approval that came meanwhile is taken over (context.ts), and while it still waits, no app
//   is made outside the account.
// - On failure the result carries the platform's explanation (cause, evidence, fix) and exits with 1.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { signNotes } from "@figala/mcp/signs";
import { Api } from "../api.ts";
import { writeLink, writeSandbox } from "../config.ts";
import { type Ctx, type Overview, defaultPlan, locateProject, needLogin, overview, pickEnvironment, pickService, readToml, serviceUrl, tomlProject } from "../context.ts";
import { suggestProjectName } from "../detect.ts";
import { notSet, publicNames, setHint } from "../env-files.ts";
import { firstAnswer } from "../first-answer.ts";
import { agentName, CliError, EXIT } from "../output.ts";
import { waitingError } from "../login.ts";
import { checkFolder, packFolder } from "../pack.ts";
import { claimedError, claimedMeanwhile, claimedSince, claimPart, clock, sandboxState } from "../sandbox.ts";
import { folderSigns, setupToml } from "../signs.ts";

export interface DeployFlags { dir?: string | undefined; project?: string | undefined; service?: string | undefined; plan?: string | undefined; env?: string | undefined; wait: boolean; timeoutSec: number }

const size = (b: number) => b < 1024 ? `${b} B` : b < 1024 * 1024 ? `${Math.round(b / 1024)} KB` : `${(b / 1024 / 1024).toFixed(1)} MB`;
const TERMINAL = new Set(["live", "failed", "cancelled", "superseded", "rolled_back"]);

/** An app that listens on localhost or on another port never answers: this long after the platform said so, an agent stops waiting. */
const HINT_HOLDS_MS = 20_000;
/** What the health check sees from outside (nothing on the port, an error status) can still be a slow start: an agent gives it this long. */
const PROBE_HOLDS_MS = 120_000;
const holds = (code: unknown) => code === "start.not_reachable" ? HINT_HOLDS_MS : ["start.refused", "start.status", "start.timeout", "start.not_http"].includes(String(code)) ? PROBE_HOLDS_MS : Infinity;

export interface Stage { name: string; seconds: number; running: boolean }
const DOING: Record<string, string> = { source: "fetching the source", scan: "checking for secrets and known vulnerabilities", prepare: "working out the build", build: "installing and building", upload: "uploading the image", wait: "the image is ready" };
const TOOK: Record<string, string> = { queued: "waiting", source: "source", scan: "checks", prepare: "prepare", build: "build", upload: "image upload", wait: "waiting to start", migrate: "migration", start: "start" };
const sec = (s: number) => s < 90 ? `${Math.round(s)} s` : `${Math.floor(Math.round(s) / 60)} min ${Math.round(s) % 60} s`;

/** "It took 1 min 36 s: waiting 3 s, source 2 s, …" from the platform's stages; null when it gave none (an older one). */
export function tookLine(stages: Stage[] | undefined): string | null {
  if (!stages?.length) return null;
  const parts = stages.filter((s) => s.seconds >= 1).map((s) => `${TOOK[s.name] ?? s.name} ${sec(s.seconds)}`);
  return `It took ${sec(stages.reduce((n, s) => n + s.seconds, 0))}${parts.length > 1 ? `: ${parts.join(", ")}` : ""}.`;
}

/**
 * Polls the deployment until it ends; status changes go to stderr, and so does the platform's hint about an app that does not
 * answer yet. A person at a terminal and a CI job wait on (the deployment may still go live); an agent gets the hint and acts on it.
 */
export async function waitDeployment(ctx: Ctx, api: Api, id: string, timeoutSec: number) {
  const until = Date.now() + timeoutSec * 1000;
  let last = "", said = "", since = 0, cold = false;
  const agent = !ctx.interactive && !ctx.env.CI;
  for (;;) {
    const d = (await api.request<any>("GET", `/v1/deployments/${id}`)).data;
    // The platform's reason says more than the stage only while the ready image waits for another service's pre-deploy command.
    const held = d?.status === "building" && String(d.reason ?? "").startsWith("the image is ready;") ? d.reason as string : undefined;
    const stage = held ?? (d?.status === "building" ? DOING[(d.stages as Stage[] | undefined)?.at(-1)?.name ?? ""] : undefined), now = `${d?.status}${stage ? `: ${stage}` : ""}`;
    if (now !== last) { last = now; ctx.out.info(`deployment ${id}: ${now}${d?.reason && !stage && !TERMINAL.has(d.status) ? ` (${d.reason})` : ""}`); }
    if (d?.cold_build && !cold && d.status === "building") { cold = true; ctx.out.info("the first build of a service has no cache yet, so it takes longer; the next ones are faster"); }
    if (TERMINAL.has(d?.status)) return d;
    const h = d?.status === "starting" ? d.hint : null;
    if (h && h.message !== said) { said = h.message; since = Date.now(); ctx.out.warn([h.message, h.fix?.[0]].filter(Boolean).join(" ")); }
    if (agent && h && Date.now() - since >= holds(h.code)) return { ...d, not_answering: true };
    if (Date.now() > until) return { ...d, timed_out: true };
    await ctx.sleep(3000);
  }
}

type Also = { service_id: string; service: string; build_id: string | null; deployment_id: string | null; error?: string };
/** `detected`: the folder has no figala.toml, and this is what its code asked for. */
type Applied = { detected?: { database: string | null; predeploy: string | null }; applied: true; changes: string[]; warnings: string[]; deployments: Array<{ deployment_id: string; service_id: string }>; image_errors: Array<{ service_id: string; code: string; message: string }> };
type Run = { upload?: { id: string; sha256: string; bytes: number; files: number }; build_id: string | null; deployment_id: string; /** Did this build start without a cache? The upload already knows it sometimes; the finished deployment always does. */ cold: boolean | null;
  /** Public variables of the left-out .env files that are not on the platform: the built page has no value for them. */
  variables_not_set?: string[];
  /** The other services of figala.toml that were queued from the same folder (a cron, a worker, an API next to the site). */
  also?: Also[];
  /** What the code asks for and the service does not have; asked only when the first page fails. */
  setup?: () => Promise<string[]> };

/**
 * The `image` key of the service in the folder's figala.toml: such a service runs a ready image, there is nothing to build.
 * Before sign-in the platform applies the file's primary service to the only one there is, even under another name (its
 * packages/core/src/sandbox-konfig.ts), so the same service of the file counts here.
 */
function tomlImage(dir: string, service: string, sandbox: boolean): string | null {
  const t = readToml(dir) as { services?: Record<string, { type?: unknown; image?: unknown; primary?: unknown }> } | null;
  const addressed = Object.values(t?.services ?? {}).filter((s) => ["web", "static", "image"].includes(String(s?.type ?? "web")));
  const image = (sandbox ? addressed.find((s) => s.primary) ?? addressed[0] : t?.services?.[service])?.image;
  return typeof image === "string" ? image : null;
}

/** Does any service of the folder's figala.toml run a ready image? Then the folder may hold nothing else, and is not uploaded. */
const runsReadyImage = (dir: string) => Object.values((readToml(dir) as { services?: Record<string, { image?: unknown }> } | null)?.services ?? {}).some((s) => typeof s?.image === "string");

/** The other services of the folder's figala.toml that are built from it: without --service one `figala deploy` puts all of them live. */
function siblings(dir: string, o: Overview, svc: { id: string; environment_id?: string }) {
  const t = (readToml(dir) as { services?: Record<string, { image?: unknown }> } | null)?.services ?? {};
  return o.services.filter((s) => s.id !== svc.id && s.environment_id === svc.environment_id && t[s.name] && typeof t[s.name]!.image !== "string").map((s) => s.id);
}

/** Runs the service: the ready image of figala.toml (deployed by the config, or again on request), or the uploaded folder. */
async function run(ctx: Ctx, api: Api, dir: string, projectId: string, svc: { id: string; name: string; environment_id?: string }, config: Applied | null, sandbox = false, others: string[] = [], packed?: Packed | null): Promise<Run> {
  const image = config ? tomlImage(dir, svc.name, sandbox) : null;
  if (!image) return uploadAndBuild(ctx, api, packed ?? await packFolder(dir), dir, svc.id, [`/v1/services/${svc.id}/variables`, ...(svc.environment_id ? [`/v1/environments/${svc.environment_id}/variables`] : []), ...(sandbox ? [] : [`/v1/projects/${projectId}/variables`])], others);
  const err = config!.image_errors.find((e) => e.service_id === svc.id);
  if (err) throw new CliError(err.message, EXIT.error, { code: err.code, service: svc.name, image });
  ctx.out.info(`${svc.name} runs the image ${image}: no build, the folder is not uploaded`);
  const started = config!.deployments.find((d) => d.service_id === svc.id);
  const id = started?.deployment_id ?? (await api.request<any>("POST", `/v1/services/${svc.id}/deployments`, { body: {} })).data.id as string;
  return { build_id: null, deployment_id: id, cold: null };
}

type Packed = Awaited<ReturnType<typeof packFolder>>;

async function uploadAndBuild(ctx: Ctx, api: Api, packed: Packed, dir: string, serviceId: string, scopes: string[], others: string[] = []): Promise<Run> {
  try {
    if (packed.skipped.env.length) ctx.out.info(`left out (secrets stay on this machine): ${packed.skipped.env.join(", ")}`);
    const missing = await notSet(api, publicNames(dir, packed.skipped.env), scopes);
    if (missing.length) ctx.out.warn(`the browser code reads these variables, and they are not set on Figala, so this build has no value for them: ${missing.join(", ")}`);
    if (packed.skipped.symlinks.length) ctx.out.warn(`symbolic links are not uploaded: ${packed.skipped.symlinks.slice(0, 5).join(", ")}${packed.skipped.symlinks.length > 5 ? " …" : ""}`);
    ctx.out.info(`uploading ${packed.files} files (${size(packed.bytes)})…`);
    const up = (await api.request<any>("POST", `/v1/services/${serviceId}/uploads`, { raw: readFileSync(packed.file), contentType: "application/gzip" })).data;
    const b = (await api.request<any>("POST", `/v1/services/${serviceId}/builds`, { body: { upload_id: up.id, deploy: true, ...(others.length ? { with_services: others } : {}) } })).data;
    const also = (b.also ?? []) as Also[];
    if (also.length) ctx.out.info(`the same folder also deploys: ${also.map((x) => x.service).join(", ")}`);
    return { upload: { id: up.id, sha256: packed.sha256, bytes: packed.bytes, files: packed.files }, build_id: b.id as string, deployment_id: b.deployment_id as string, cold: b.cold_start ?? null,
      ...(also.length ? { also } : {}), ...(missing.length ? { variables_not_set: missing } : {}) };
  } finally {
    rmSync(packed.dir, { recursive: true, force: true });
  }
}

/** The other services, one after the other: their builds started with the first one, so by now most of them are done. */
async function waitOthers(ctx: Ctx, api: Api, also: Also[], timeoutSec: number) {
  const until = Date.now() + timeoutSec * 1000, done: Array<Record<string, unknown> & { service: string; status: string }> = [];
  for (const x of also) {
    if (!x.deployment_id) { done.push({ service: x.service, deployment_id: null, status: "not_started", ...(x.error ? { reason: x.error } : {}) }); continue; }
    ctx.out.info(`waiting for ${x.service}`);
    const d = await waitDeployment(ctx, api, x.deployment_id, Math.max(30, Math.round((until - Date.now()) / 1000)));
    done.push({ service: x.service, deployment_id: x.deployment_id, build_id: x.build_id, status: d.status, ...(d.status === "live" ? {} : { reason: d.failure?.message ?? d.hint?.message ?? d.reason ?? null }) });
  }
  return { done, bad: done.filter((x) => x.status !== "live" && x.status !== "superseded") };
}

export async function finish(ctx: Ctx, api: Api, { setup, ...r }: Pick<Run, "build_id" | "deployment_id" | "variables_not_set" | "setup" | "also">, flags: Pick<DeployFlags, "wait" | "timeoutSec">, extra: Record<string, unknown>) {
  const sandbox = extra.sandbox as { id: string; expires_at?: string } | undefined;
  if (!flags.wait) {
    const claim = sandbox ? await claimPart(ctx, api, sandbox) : null;
    ctx.out.result({ status: "queued", ...r, ...extra, ...claim?.data, next_step: `Follow it: figala status${r.build_id ? `, or figala logs --build ${r.build_id}` : ""}.${claim ? ` ${claim.say}` : ""}` },
      [`Deployment ${r.deployment_id} queued.`, ...(claim?.text ?? [])].join("\n"));
    return EXIT.ok;
  }
  // The build takes minutes, and an agent's command may be cut off before the end: the link is on the screen from the start.
  const early = sandbox ? await claimPart(ctx, api, sandbox) : null;
  if (early?.data.claim_url) ctx.out.info(`${ctx.interactive ? "to keep the app" : "for the user, to keep the app"}: open ${early.data.claim_url as string} and sign in, now or when it is live`);
  const d = await waitDeployment(ctx, api, r.deployment_id, flags.timeoutSec).catch(async (e) => {
    // The token stops working when the user claims the app; the build goes on in their account.
    if (sandbox && e instanceof CliError && e.data?.status === 401 && await claimedSince(ctx, api, sandbox.id)) throw claimedMeanwhile({ ...r, ...extra });
    throw e;
  });
  if (d.status === "live") {
    const unset = r.variables_not_set?.length ? `The page was built without ${r.variables_not_set.join(", ")}. ${setHint(r.variables_not_set, !sandbox, (extra.service as { name?: string } | undefined)?.name)}, then deploy again.` : null;
    // Before sign-in the address alone is a dead end: nobody can open it, and the app is deleted. The last line is what the user does.
    const claim = sandbox ? await claimPart(ctx, api, sandbox) : null;
    // Before sign-in only the person who claims the app can open it.
    const answer = sandbox ? null : await firstAnswer(extra.url as string | null | undefined, ctx.fetch, ctx.sleep);
    // A failing first page and a migration that nothing runs: the exact command says more than the list of usual causes.
    const missing = answer && answer.status >= 500 && setup ? await setup().catch((): string[] => []) : [];
    const others = r.also?.length ? await waitOthers(ctx, api, r.also, flags.timeoutSec) : null;
    const failed = others?.bad.length ? `${others.bad.map((x) => `${x.service} is not live (${x.status}${x.reason ? `: ${x.reason}` : ""})`).join("; ")}. Read why with \`figala logs --service ${others.bad[0]!.service}\` or \`figala status\`, fix it, and deploy again.` : null;
    const next = [failed, unset, ...(missing.length ? missing : [answer && answer.status !== 404 ? answer.fix : null]), claim ? `${claim.say} For a new link run \`figala claim\`.` : null].filter(Boolean).join(" ");
    ctx.out.result({ status: "live", ...r, ...extra, ...(others ? { also: others.done } : {}), ...(typeof d.cold_build === "boolean" ? { cold: d.cold_build } : {}), ...(d.stages ? { stages: d.stages } : {}), ...(d.hint ? { hint: d.hint } : {}), ...(d.security ? { security: d.security } : {}), ...(answer ? { first_answer: answer } : {}), ...claim?.data, ...(next ? { next_step: next } : {}) },
      [extra.url ? `Live: ${extra.url}` : `Live: ${(extra.service as { name?: string } | undefined)?.name ?? "the service"} is running (it has no web address).`, ...(others?.done.some((x) => x.status === "live") ? [`Live too: ${others.done.filter((x) => x.status === "live").map((x) => x.service).join(", ")}.`] : []), ...(failed ? [failed] : []), ...(tookLine(d.stages) ? [tookLine(d.stages)!] : []), ...(d.security ? [`${d.security.message} ${d.security.url}`] : []), ...(d.hint ? [`${d.hint.message} ${d.hint.fix[0]}`] : []), ...(answer ? [`${answer.message} ${missing.length ? missing.join(" ") : answer.fix}`] : []), ...(unset ? [unset] : []), ...(claim?.text ?? [])].join("\n"));
    return failed ? EXIT.error : EXIT.ok;
  }
  if (d.not_answering) {
    throw new CliError(d.hint.message, EXIT.error, { code: "deploy.not_answering", ...r, ...extra, status: d.status, hint: d.hint,
      next_step: `${d.hint.fix[0]} Then deploy again: the new deployment replaces this one. (This one keeps trying for a few more minutes: \`figala status\`.)` });
  }
  if (d.timed_out) {
    throw new CliError(`the deployment is still ${d.status} after ${flags.timeoutSec} s`, EXIT.error,
      { code: "deploy.timeout", retryable: true, ...r, ...extra, next_step: "Check again later with `figala status`; the deployment keeps going." });
  }
  const ex = (await api.request<any>("GET", `/v1/deployments/${r.deployment_id}/explanation`, { allow: [403, 404] }).catch(() => null))?.data?.explanation ?? null;
  // The reason is stored as "<code>: <text>"; the message carries the text once, the code goes to `code`.
  const why = d.failure?.message ?? (d.reason ? String(d.reason).split("\n")[0] : null);
  throw new CliError(`the deployment ${d.status === "superseded" ? "was replaced" : d.status === "cancelled" ? "was cancelled" : d.status}${why ? `: ${why}` : ""}`, EXIT.error, {
    code: d.failure?.code ?? `deploy.${d.status}`, status: d.status, ...r, ...extra, failure: d.failure ?? null, explanation: ex,
    next_step: d.status === "superseded" ? "A newer deployment of this service replaced this one, nothing is broken: follow the newer one with `figala status`."
      : ex?.fix?.[0] ?? (r.build_id ? `Read the build log: figala logs --build ${r.build_id}.` : "Read the log: figala logs."),
  });
}

async function deployAsSandbox(ctx: Ctx, dir: string, flags: Omit<DeployFlags, "wait" | "timeoutSec">, client: Client): Promise<Started> {
  // The token works only while the app is not claimed; after a claim the user signs in instead. A folder that already belongs
  // to a project in an account needs sign-in too: a throwaway app next to it would become a second project.
  await sandboxState(ctx);
  if (ctx.link?.claimed) throw claimedError();
  if (ctx.link && (ctx.link.api ?? ctx.apiBase) === ctx.apiBase) throw needLogin("this folder belongs to a project in a Figala account; deploying to it needs sign-in");
  let packed: Packed | null = null;
  let s = ctx.sandbox && new Date(ctx.sandbox.expires_at).getTime() > Date.now() + 60_000 ? ctx.sandbox : null;
  const first = !s;
  let api = s ? ctx.sandboxApi() : null;
  if (!s || !api) {
    if (ctx.waiting) throw waitingError(ctx.waiting);
    // Packed before the app is made: a folder over the limit must not leave an empty one behind.
    if (!tomlImage(dir, "web", true)) packed = await packFolder(dir);
    const anon = new Api({ base: ctx.apiBase, auth: { kind: "none" }, userAgent: ctx.userAgent, fetch: ctx.fetch });
    let created;
    try {
      created = (await anon.request<any>("POST", "/v1/sandbox/deployments", { body: { client_id: agentName(ctx.env) ?? "figala-cli", cli_version: ctx.version } })).data;
    } catch (e) {
      if (packed) rmSync(packed.dir, { recursive: true, force: true });
      // The per-address limit or no capacity: signing in removes the limit.
      if (e instanceof CliError && (e.data?.status === 429 || e.data?.status === 503)) throw new CliError(e.message, EXIT.login, e.data);
      throw e;
    }
    s = { id: created.id, token: created.agent_token, project_id: created.project_id, service_id: created.service_id, environment_id: created.environment_id,
      url: created.url, expires_at: created.expires_at, api: ctx.apiBase };
    writeSandbox(ctx.root, s);
    ctx.out.info(`not signed in: deploying without an account (it lives until ${s.expires_at}; only the person who claims it can see it)`);
    if (ctx.interactive) ctx.out.info("Have an account? Stop with Ctrl+C, run `figala login`, then deploy again: the app goes straight into it.");
    api = new Api({ base: ctx.apiBase, auth: { kind: "sandbox", bearer: s.token }, userAgent: ctx.userAgent, fetch: ctx.fetch });
  }
  // figala.toml applies here too (database, variables, Dockerfile, health): the sandbox token may write its own project.
  const config = await applyToml(ctx, api, dir, s.project_id) ?? (first ? await applySigns(ctx, api, dir, s.project_id, client) : null);
  const svc = config ? pickService(await overview(api, s.project_id), flags.service, s.service_id) : { id: s.service_id, name: "web", environment_id: s.environment_id };
  const r = await run(ctx, api, dir, s.project_id, svc, config, true, [], packed);
  return { api, r, extra: { service: { id: svc.id, name: svc.name }, url: s.url, ...configOut(config), sandbox: { id: s.id, expires_at: s.expires_at, claimed: false } } };
}

const configOut = (c: Applied | null) => !c ? {} : c.detected ? { set_up: c.detected, ...(c.warnings.length ? { warnings: c.warnings } : {}) } : { config: { applied: true, changes: c.changes, warnings: c.warnings } };

/** Who reads the notes: a person or an agent with the CLI, or an agent with the MCP tools. */
type Client = "cli" | "mcp";
export type Started = { api: Api; r: Run; extra: Record<string, unknown> };

/** `figala deploy`: start, then wait until live or failed. */
export async function deploy(ctx: Ctx, flags: DeployFlags) {
  const s = await startDeploy(ctx, flags);
  return finish(ctx, s.api, s.r, flags, s.extra);
}

/** Pack, upload, build and queue the deployment; returns without waiting (the MCP deploy tool polls separately). */
export async function startDeploy(ctx: Ctx, flags: Omit<DeployFlags, "wait" | "timeoutSec">, client: Client = "cli"): Promise<Started> {
  const dir = flags.dir ? resolve(flags.dir) : ctx.root;
  // Before anything is created: a wrong folder must not leave an empty project or deployment behind.
  if (!runsReadyImage(dir)) checkFolder(dir);
  const signed = await ctx.api();
  if (signed.auth.kind === "sandbox") return deployWithSandboxToken(ctx, signed, dir, flags, client);
  if (signed.auth.kind === "none") return deployAsSandbox(ctx, dir, flags, client);

  // Deployed before sign-in and claimed since: that project is the folder's, never a second one next to it.
  const before = ctx.link ? "none" : await sandboxState(ctx);
  // The project: --project, the linked project, figala.toml, else one named after the folder (created when missing).
  const key = flags.project ?? ctx.link?.project_id ?? tomlProject(dir) ?? suggestProjectName(basename(dir));
  if (!key) throw new CliError("cannot derive a project name from the folder", EXIT.usage, { next_step: "Pass --project <name>." });
  const found = await locateProject(signed, key);
  let api = found?.api ?? signed;
  let p = found?.project ?? null;
  let note: string | null = null;
  if (!p) {
    if (key === ctx.link?.project_id || /^[0-9A-Z]{26}$/.test(key)) {
      throw new CliError(ctx.link?.claimed ? "this folder's app was claimed into another account" : `no project ${key} in your organizations`, EXIT.error, { code: "project.not_found",
        next_step: "Sign in with the account that has this project (`figala logout`, then `figala login`), or pass --project <name> to deploy the folder as a separate project." });
    }
    if (ctx.link?.claimed) await askSecond(ctx, signed, key);
    const plan = flags.plan ?? await defaultPlan(api);
    const made = await api.request<any>("POST", "/v1/projects", { body: { name: key, slug: key, plan } });
    p = made.data;
    if (before === "active") ctx.out.warn(note = `${ctx.sandbox!.url} was deployed before sign-in and stays a separate app: it is deleted at ${clock(ctx.sandbox!.expires_at)}, and claiming it now would add it as another project`);
    ctx.out.info(`created project ${key} (${made.data?.plan ?? plan})`);
    // D97: a fizetős csomag előfizetés nélkül ingyenesként jön létre; a telepítés megy, a pénztár linkje a projektre szól.
    if (made.data?.payment_required) ctx.out.info(`${plan} needs a subscription: the project runs on the free plan now; the checkout moves it to ${plan}: ${made.data.checkout_url}`);
  }
  writeLink(ctx.root, { project_id: p!.id, ...(api.auth.org ? { org_id: api.auth.org } : {}), api: ctx.apiBase });
  let config = await applyToml(ctx, api, dir, p!.id);
  let o = await overview(api, p!.id);
  if (!o.services.length && !flags.service && !flags.env) {
    config ??= await applySigns(ctx, api, dir, p!.id, client);
    if (!config?.detected) await api.request("POST", `/v1/projects/${p!.id}/services`, { body: { name: "web", type: "web", primary: true } });
    o = await overview(api, p!.id);
  }
  // --env: a szolgáltatás a megadott környezetből (05. fejezet 5.4; a 8. lépés átvétele találta, hogy hiányzott).
  const env = flags.env ? pickEnvironment(o, flags.env) : null;
  const svc = env ? pickService({ ...o, services: o.services.filter((s) => s.environment_id === env.id) }, flags.service)
    : pickService(o, flags.service, ctx.link?.service_id);
  const r = { ...await run(ctx, api, dir, o.id, svc, config, false, flags.service ? [] : siblings(dir, o, svc)), setup: () => missingSetup(api, dir, o.id, svc) };
  return { api, r, extra: { project: { id: o.id, slug: o.slug }, service: { id: svc.id, name: svc.name }, url: serviceUrl(svc, o.url), ...configOut(config), ...(note ? { note } : {}) } };
}

/**
 * --project with a new name right after a claim: usually the agent wants the claimed app under that name, and a second
 * project would leave the claimed one behind. It asks once; the same command again makes the second project.
 */
async function askSecond(ctx: Ctx, api: Api, name: string) {
  const { claimed: _, ...link } = ctx.link!;
  const mine = await locateProject(api, link.project_id);
  writeLink(ctx.root, link);
  if (!mine) return;
  throw new CliError(`this folder's app is already the project ${mine.project.slug}: it was deployed before sign-in and claimed`, EXIT.usage, { code: "project.already_claimed", project: mine.project.slug, url: mine.project.url,
    next_step: `Run \`figala deploy\` without --project to update it; \`figala rename ${name}\` gives it that name. For a second, separate project run the same command again.` });
}

/** The folder's figala.toml onto the project before the build (05. fejezet 5.6); null when the folder has none. */
async function applyToml(ctx: Ctx, api: Api, dir: string, projectId: string): Promise<Applied | null> {
  const file = join(dir, "figala.toml");
  if (!existsSync(file)) return null;
  const a = (await api.request<Partial<Applied> & { requires: string }>("PUT", `/v1/projects/${projectId}/config`,
    { raw: new TextEncoder().encode(readFileSync(file, "utf8")), contentType: "application/toml", query: { with_deploy: "true" } })).data;
  for (const c of a.changes ?? []) ctx.out.info(`figala.toml: ${c}`);
  for (const w of a.warnings ?? []) ctx.out.info(`figala.toml (warning): ${w}`);
  return { applied: true, changes: a.changes ?? [], warnings: a.warnings ?? [], deployments: a.deployments ?? [], image_errors: a.image_errors ?? [] };
}

/**
 * The first deployment of a folder without figala.toml: the database and the migration its code asks for, sent as a config the
 * folder does not have. null when it asks for nothing, or when the platform refuses it (a used-up quota): then the app deploys
 * without them, and the reason is said.
 */
async function applySigns(ctx: Ctx, api: Api, dir: string, projectId: string, client: Client): Promise<Applied | null> {
  const signs = await folderSigns(dir), toml = setupToml(signs);
  if (!toml) return null;
  const predeploy = signs.migration?.sure ? signs.migration.command : null;
  try {
    const a = (await api.request<Partial<Applied>>("PUT", `/v1/projects/${projectId}/config`, { raw: new TextEncoder().encode(toml), contentType: "application/toml", query: { with_deploy: "true" } })).data;
    const notes = signNotes(signs, { database_url: true, predeploy }, client);
    ctx.out.info(`a Postgres database is created for the app (${signs.database!.from}); its address is in DATABASE_URL`);
    if (predeploy) ctx.out.info(`before each new version goes live, \`${predeploy}\` runs (${signs.migration!.from})`);
    for (const n of notes) ctx.out.warn(n);
    return { detected: { database: signs.database!.from, predeploy }, applied: true, changes: a.changes ?? [], warnings: notes, deployments: [], image_errors: [] };
  } catch (e) {
    if (!(e instanceof CliError) || Number(e.data?.status ?? 0) >= 500) throw e;
    ctx.out.warn(`the app asks for Postgres (${signs.database!.from}), and it could not be created: ${e.message}`);
    return null;
  }
}

/** What the folder's code asks for and the service does not have yet, each with its fix. */
async function missingSetup(api: Api, dir: string, projectId: string, svc: { id: string; environment_id?: string }): Promise<string[]> {
  const signs = await folderSigns(dir);
  if (!signs.database && !signs.migration && !signs.sql_folder) return [];
  const [s, missing] = await Promise.all([api.request<{ predeploy_cmd?: string | null }>("GET", `/v1/services/${svc.id}`).then((r) => r.data),
    notSet(api, ["DATABASE_URL"], [`/v1/services/${svc.id}/variables`, ...(svc.environment_id ? [`/v1/environments/${svc.environment_id}/variables`] : []), `/v1/projects/${projectId}/variables`])]);
  return signNotes(signs, { database_url: !missing.length, predeploy: s.predeploy_cmd ?? null, config_file: existsSync(join(dir, "figala.toml")) }, "cli");
}

/** FIGALA_TOKEN=fsb_…: the sandbox token given from outside (for example by an agent host), without .figala/sandbox.json. */
async function deployWithSandboxToken(ctx: Ctx, api: Api, dir: string, flags: Omit<DeployFlags, "wait" | "timeoutSec">, client: Client): Promise<Started> {
  const me = (await api.request<any>("GET", "/v1/me")).data;
  const projectId = me?.auth?.project_ids?.[0];
  if (!projectId) throw claimedError();
  const id = String(me.auth.token_id ?? "").replace(/^sandbox:/, "");
  const config = await applyToml(ctx, api, dir, projectId);
  let o = await overview(api, projectId);
  // The first deployment of this token's app, in a folder without figala.toml.
  if (!config && !flags.service && o.services.length === 1 && !o.services[0]!.last_deployment && !o.services[0]!.live_deployment_id && await applySigns(ctx, api, dir, projectId, client)) o = await overview(api, projectId);
  const svc = pickService(o, flags.service);
  const r = await run(ctx, api, dir, projectId, svc, config, true);
  return { api, r, extra: { service: { id: svc.id, name: svc.name }, url: serviceUrl(svc, o.url), ...configOut(config), sandbox: { id, project_id: projectId, claimed: false } } };
}
