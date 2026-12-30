// `figala deploy [folder]`: pack and upload the folder, build, deploy, and wait until it is live or failed.
//
// - Signed in: the project from --project, the linked project or figala.toml (created if it does not exist yet, with
//   --plan; default free, or the shared pool in an organization on the Business plan), the service from --service or the
//   primary one (created as `web` if the project has none). A figala.toml in the folder is applied first (PUT
//   /v1/projects/{id}/config: services, databases, variables, predeploy), so this deployment already runs with it; an
//   invalid file stops before the upload with every error at once.
// - A service with `image` in figala.toml runs that ready image: nothing is uploaded or built.
// - Not signed in: a deployment before sign-in (sandbox, 03. fejezet 3.16) for one hour. figala.toml applies here too, within
//   the limits (one service, one Postgres, variables); what is left out comes back in config.warnings. Only the person who
//   claims it can see the app: the result carries claim_url for the user, asked for when the app is live (the link works for
//   15 minutes). A second `figala deploy` in the folder reuses the app and the link; after the claim it asks for sign-in and
//   then goes to the claimed project (sandbox.ts).
// - On failure the result carries the platform's explanation (cause, evidence, fix) and exits with 1.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { Api } from "../api.ts";
import { writeLink, writeSandbox } from "../config.ts";
import { type Ctx, defaultPlan, locateProject, needLogin, overview, pickEnvironment, pickService, readToml, serviceUrl, tomlProject } from "../context.ts";
import { suggestProjectName } from "../detect.ts";
import { notSet, publicNames, setHint } from "../env-files.ts";
import { firstAnswer } from "../first-answer.ts";
import { agentName, CliError, EXIT } from "../output.ts";
import { checkFolder, packFolder } from "../pack.ts";
import { claimedError, claimPart, clock, sandboxState } from "../sandbox.ts";

export interface DeployFlags { dir?: string | undefined; project?: string | undefined; service?: string | undefined; plan?: string | undefined; env?: string | undefined; wait: boolean; timeoutSec: number }

const size = (b: number) => b < 1024 ? `${b} B` : b < 1024 * 1024 ? `${Math.round(b / 1024)} KB` : `${(b / 1024 / 1024).toFixed(1)} MB`;
const TERMINAL = new Set(["live", "failed", "cancelled", "superseded", "rolled_back"]);

/** An app that listens on localhost or on another port never answers: this long after the platform said so, an agent stops waiting. */
const HINT_HOLDS_MS = 20_000;

/**
 * Polls the deployment until it ends; status changes go to stderr, and so does the platform's hint about an app that does not
 * answer yet. A person at a terminal and a CI job wait on (the deployment may still go live); an agent gets the hint and acts on it.
 */
export async function waitDeployment(ctx: Ctx, api: Api, id: string, timeoutSec: number) {
  const until = Date.now() + timeoutSec * 1000;
  let last = "", said = "", since = 0;
  const agent = !ctx.interactive && !ctx.env.CI;
  for (;;) {
    const d = (await api.request<any>("GET", `/v1/deployments/${id}`)).data;
    if (d?.status !== last) { last = d?.status; ctx.out.info(`deployment ${id}: ${last}${d?.reason && !TERMINAL.has(last) ? ` (${d.reason})` : ""}`); }
    if (TERMINAL.has(d?.status)) return d;
    const h = d?.status === "starting" ? d.hint : null;
    if (h && h.message !== said) { said = h.message; since = Date.now(); ctx.out.warn([h.message, h.fix?.[0]].filter(Boolean).join(" ")); }
    if (agent && h?.code === "start.not_reachable" && Date.now() - since >= HINT_HOLDS_MS) return { ...d, not_answering: true };
    if (Date.now() > until) return { ...d, timed_out: true };
    await ctx.sleep(3000);
  }
}

type Applied = { applied: true; changes: string[]; warnings: string[]; deployments: Array<{ deployment_id: string; service_id: string }>; image_errors: Array<{ service_id: string; code: string; message: string }> };
type Run = { upload?: { id: string; sha256: string; bytes: number; files: number }; build_id: string | null; deployment_id: string; cold: string | null;
  /** Public variables of the left-out .env files that are not on the platform: the built page has no value for them. */
  variables_not_set?: string[] };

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

/** Runs the service: the ready image of figala.toml (deployed by the config, or again on request), or the uploaded folder. */
async function run(ctx: Ctx, api: Api, dir: string, projectId: string, svc: { id: string; name: string; environment_id?: string }, config: Applied | null, sandbox = false): Promise<Run> {
  const image = config ? tomlImage(dir, svc.name, sandbox) : null;
  if (!image) return uploadAndBuild(ctx, api, dir, svc.id, [`/v1/services/${svc.id}/variables`, ...(svc.environment_id ? [`/v1/environments/${svc.environment_id}/variables`] : []), ...(sandbox ? [] : [`/v1/projects/${projectId}/variables`])]);
  const err = config!.image_errors.find((e) => e.service_id === svc.id);
  if (err) throw new CliError(err.message, EXIT.error, { code: err.code, service: svc.name, image });
  ctx.out.info(`${svc.name} runs the image ${image}: no build, the folder is not uploaded`);
  const started = config!.deployments.find((d) => d.service_id === svc.id);
  const id = started?.deployment_id ?? (await api.request<any>("POST", `/v1/services/${svc.id}/deployments`, { body: {} })).data.id as string;
  return { build_id: null, deployment_id: id, cold: null };
}

async function uploadAndBuild(ctx: Ctx, api: Api, dir: string, serviceId: string, scopes: string[]): Promise<Run> {
  const packed = await packFolder(dir);
  try {
    if (packed.skipped.env.length) ctx.out.info(`left out (secrets stay on this machine): ${packed.skipped.env.join(", ")}`);
    const missing = await notSet(api, publicNames(dir, packed.skipped.env), scopes);
    if (missing.length) ctx.out.warn(`the browser code reads these variables, and they are not set on Figala, so this build has no value for them: ${missing.join(", ")}`);
    if (packed.skipped.symlinks.length) ctx.out.warn(`symbolic links are not uploaded: ${packed.skipped.symlinks.slice(0, 5).join(", ")}${packed.skipped.symlinks.length > 5 ? " …" : ""}`);
    ctx.out.info(`uploading ${packed.files} files (${size(packed.bytes)})…`);
    const up = (await api.request<any>("POST", `/v1/services/${serviceId}/uploads`, { raw: readFileSync(packed.file), contentType: "application/gzip" })).data;
    const b = (await api.request<any>("POST", `/v1/services/${serviceId}/builds`, { body: { upload_id: up.id, deploy: true } })).data;
    return { upload: { id: up.id, sha256: packed.sha256, bytes: packed.bytes, files: packed.files }, build_id: b.id as string, deployment_id: b.deployment_id as string, cold: b.cold_start ?? null,
      ...(missing.length ? { variables_not_set: missing } : {}) };
  } finally {
    rmSync(packed.dir, { recursive: true, force: true });
  }
}

export async function finish(ctx: Ctx, api: Api, r: { build_id: string | null; deployment_id: string; variables_not_set?: string[] }, flags: Pick<DeployFlags, "wait" | "timeoutSec">, extra: Record<string, unknown>) {
  const sandbox = extra.sandbox as { id: string; expires_at?: string } | undefined;
  if (!flags.wait) {
    const claim = sandbox ? await claimPart(ctx, api, sandbox) : null;
    ctx.out.result({ status: "queued", ...r, ...extra, ...claim?.data, next_step: `Follow it: figala status${r.build_id ? `, or figala logs --build ${r.build_id}` : ""}.${claim ? ` ${claim.say}` : ""}` },
      [`Deployment ${r.deployment_id} queued.`, ...(claim?.text ?? [])].join("\n"));
    return EXIT.ok;
  }
  const d = await waitDeployment(ctx, api, r.deployment_id, flags.timeoutSec);
  if (d.status === "live") {
    const unset = r.variables_not_set?.length ? `The page was built without ${r.variables_not_set.join(", ")}. ${setHint(r.variables_not_set, !sandbox, (extra.service as { name?: string } | undefined)?.name)}, then deploy again.` : null;
    // Before sign-in the address alone is a dead end: nobody can open it, and the app is deleted. The last line is what the user does.
    const claim = sandbox ? await claimPart(ctx, api, sandbox) : null;
    // Before sign-in only the person who claims the app can open it.
    const answer = sandbox ? null : await firstAnswer(extra.url as string | null | undefined, ctx.fetch, ctx.sleep);
    const next = [unset, answer && answer.status !== 404 ? answer.fix : null, claim ? `${claim.say} For a new link run \`figala claim\`.` : null].filter(Boolean).join(" ");
    ctx.out.result({ status: "live", ...r, ...extra, ...(d.hint ? { hint: d.hint } : {}), ...(answer ? { first_answer: answer } : {}), ...claim?.data, ...(next ? { next_step: next } : {}) },
      [extra.url ? `Live: ${extra.url}` : `Live: ${(extra.service as { name?: string } | undefined)?.name ?? "the service"} is running (it has no web address).`, ...(d.hint ? [`${d.hint.message} ${d.hint.fix[0]}`] : []), ...(answer ? [`${answer.message} ${answer.fix}`] : []), ...(unset ? [unset] : []), ...(claim?.text ?? [])].join("\n"));
    return EXIT.ok;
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

async function deployAsSandbox(ctx: Ctx, dir: string, flags: Omit<DeployFlags, "wait" | "timeoutSec">): Promise<Started> {
  // The token works only while the app is not claimed; after a claim the user signs in instead. A folder that already belongs
  // to a project in an account needs sign-in too: a throwaway app next to it would become a second project.
  await sandboxState(ctx);
  if (ctx.link?.claimed) throw claimedError();
  if (ctx.link && (ctx.link.api ?? ctx.apiBase) === ctx.apiBase) throw needLogin("this folder belongs to a project in a Figala account; deploying to it needs sign-in");
  let s = ctx.sandbox && new Date(ctx.sandbox.expires_at).getTime() > Date.now() + 60_000 ? ctx.sandbox : null;
  let api = s ? ctx.sandboxApi() : null;
  if (!s || !api) {
    const anon = new Api({ base: ctx.apiBase, auth: { kind: "none" }, userAgent: ctx.userAgent, fetch: ctx.fetch });
    let created;
    try {
      created = (await anon.request<any>("POST", "/v1/sandbox/deployments", { body: { client_id: agentName(ctx.env) ?? "figala-cli", cli_version: ctx.version } })).data;
    } catch (e) {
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
  const config = await applyToml(ctx, api, dir, s.project_id);
  const svc = config ? pickService(await overview(api, s.project_id), flags.service, s.service_id) : { id: s.service_id, name: "web", environment_id: s.environment_id };
  const r = await run(ctx, api, dir, s.project_id, svc, config, true);
  return { api, r, extra: { service: { id: svc.id, name: svc.name }, url: s.url, ...configOut(config), sandbox: { id: s.id, expires_at: s.expires_at, claimed: false } } };
}

const configOut = (c: Applied | null) => c ? { config: { applied: true, changes: c.changes, warnings: c.warnings } } : {};

export type Started = { api: Api; r: Run; extra: Record<string, unknown> };

/** `figala deploy`: start, then wait until live or failed. */
export async function deploy(ctx: Ctx, flags: DeployFlags) {
  const s = await startDeploy(ctx, flags);
  return finish(ctx, s.api, s.r, flags, s.extra);
}

/** Pack, upload, build and queue the deployment; returns without waiting (the MCP deploy tool polls separately). */
export async function startDeploy(ctx: Ctx, flags: Omit<DeployFlags, "wait" | "timeoutSec">): Promise<Started> {
  const dir = flags.dir ? resolve(flags.dir) : ctx.root;
  // Before anything is created: a wrong folder must not leave an empty project or deployment behind.
  if (!runsReadyImage(dir)) checkFolder(dir);
  const signed = await ctx.api();
  if (signed.auth.kind === "sandbox") return deployWithSandboxToken(ctx, signed, dir, flags);
  if (signed.auth.kind === "none") return deployAsSandbox(ctx, dir, flags);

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
  const config = await applyToml(ctx, api, dir, p!.id);
  let o = await overview(api, p!.id);
  if (!o.services.length && !flags.service && !flags.env) {
    await api.request("POST", `/v1/projects/${p!.id}/services`, { body: { name: "web", type: "web", primary: true } });
    o = await overview(api, p!.id);
  }
  // --env: a szolgáltatás a megadott környezetből (05. fejezet 5.4; a 8. lépés átvétele találta, hogy hiányzott).
  const env = flags.env ? pickEnvironment(o, flags.env) : null;
  const svc = env ? pickService({ ...o, services: o.services.filter((s) => s.environment_id === env.id) }, flags.service)
    : pickService(o, flags.service, ctx.link?.service_id);
  const r = await run(ctx, api, dir, o.id, svc, config);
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
    { raw: new TextEncoder().encode(readFileSync(file, "utf8")), contentType: "application/toml" })).data;
  for (const c of a.changes ?? []) ctx.out.info(`figala.toml: ${c}`);
  for (const w of a.warnings ?? []) ctx.out.info(`figala.toml (warning): ${w}`);
  return { applied: true, changes: a.changes ?? [], warnings: a.warnings ?? [], deployments: a.deployments ?? [], image_errors: a.image_errors ?? [] };
}

/** FIGALA_TOKEN=fsb_…: the sandbox token given from outside (for example by an agent host), without .figala/sandbox.json. */
async function deployWithSandboxToken(ctx: Ctx, api: Api, dir: string, flags: Omit<DeployFlags, "wait" | "timeoutSec">): Promise<Started> {
  const me = (await api.request<any>("GET", "/v1/me")).data;
  const projectId = me?.auth?.project_ids?.[0];
  if (!projectId) throw claimedError();
  const id = String(me.auth.token_id ?? "").replace(/^sandbox:/, "");
  const config = await applyToml(ctx, api, dir, projectId);
  const o = await overview(api, projectId);
  const svc = pickService(o, flags.service);
  const r = await run(ctx, api, dir, projectId, svc, config, true);
  return { api, r, extra: { service: { id: svc.id, name: svc.name }, url: serviceUrl(svc, o.url), ...configOut(config), sandbox: { id, project_id: projectId, claimed: false } } };
}
