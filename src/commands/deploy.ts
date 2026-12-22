// `figala deploy [folder]`: pack and upload the folder, build, deploy, and wait until it is live or failed.
//
// - Signed in: the project from --project, the linked project or figala.toml (created if it does not exist yet, with
//   --plan; default free, or the shared pool in a Studio or Agency organization), the service from --service or the
//   primary one (created as `web` if the project has none). A figala.toml in the folder is applied first (PUT
//   /v1/projects/{id}/config: services, databases, variables, predeploy), so this deployment already runs with it; an
//   invalid file stops before the upload with every error at once.
// - Not signed in: a deployment before sign-in (sandbox, 03. fejezet 3.16) for one hour. Only the person who claims it can
//   see the app: `figala claim` prints the link for the user. A second `figala deploy` in the same folder reuses it.
// - On failure the result carries the platform's explanation (cause, evidence, fix) and exits with 1.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { Api } from "../api.ts";
import { removeSandbox, writeLink, writeSandbox } from "../config.ts";
import { type Ctx, defaultPlan, locateProject, overview, pickEnvironment, pickService, tomlProject } from "../context.ts";
import { suggestProjectName } from "../detect.ts";
import { agentName, CliError, EXIT } from "../output.ts";
import { packFolder } from "../pack.ts";

export interface DeployFlags { dir?: string | undefined; project?: string | undefined; service?: string | undefined; plan?: string | undefined; env?: string | undefined; wait: boolean; timeoutSec: number }

const size = (b: number) => b < 1024 ? `${b} B` : b < 1024 * 1024 ? `${Math.round(b / 1024)} KB` : `${(b / 1024 / 1024).toFixed(1)} MB`;
const TERMINAL = new Set(["live", "failed", "cancelled", "superseded", "rolled_back"]);

/** Polls the deployment until it ends; status changes go to stderr. */
export async function waitDeployment(ctx: Ctx, api: Api, id: string, timeoutSec: number) {
  const until = Date.now() + timeoutSec * 1000;
  let last = "";
  for (;;) {
    const d = (await api.request<any>("GET", `/v1/deployments/${id}`)).data;
    if (d?.status !== last) { last = d?.status; ctx.out.info(`deployment ${id}: ${last}${d?.reason && !TERMINAL.has(last) ? ` (${d.reason})` : ""}`); }
    if (TERMINAL.has(d?.status)) return d;
    if (Date.now() > until) return { ...d, timed_out: true };
    await ctx.sleep(3000);
  }
}

async function uploadAndBuild(ctx: Ctx, api: Api, dir: string, serviceId: string) {
  const packed = await packFolder(dir);
  try {
    if (packed.skipped.env.length) ctx.out.info(`left out (secrets stay on this machine): ${packed.skipped.env.join(", ")}`);
    if (packed.skipped.symlinks.length) ctx.out.warn(`symbolic links are not uploaded: ${packed.skipped.symlinks.slice(0, 5).join(", ")}${packed.skipped.symlinks.length > 5 ? " …" : ""}`);
    ctx.out.info(`uploading ${packed.files} files (${size(packed.bytes)})…`);
    const up = (await api.request<any>("POST", `/v1/services/${serviceId}/uploads`, { raw: readFileSync(packed.file), contentType: "application/gzip" })).data;
    const b = (await api.request<any>("POST", `/v1/services/${serviceId}/builds`, { body: { upload_id: up.id, deploy: true } })).data;
    return { upload: { id: up.id, sha256: packed.sha256, bytes: packed.bytes, files: packed.files }, build_id: b.id as string, deployment_id: b.deployment_id as string, cold: b.cold_start ?? null };
  } finally {
    rmSync(packed.dir, { recursive: true, force: true });
  }
}

export async function finish(ctx: Ctx, api: Api, r: { build_id: string | null; deployment_id: string }, flags: Pick<DeployFlags, "wait" | "timeoutSec">, extra: Record<string, unknown>) {
  if (!flags.wait) {
    ctx.out.result({ status: "queued", ...r, ...extra, next_step: `Follow it: figala status${r.build_id ? `, or figala logs --build ${r.build_id}` : ""}.` }, `Deployment ${r.deployment_id} queued.`);
    return EXIT.ok;
  }
  const d = await waitDeployment(ctx, api, r.deployment_id, flags.timeoutSec);
  if (d.status === "live") {
    ctx.out.result({ status: "live", ...r, ...extra }, `Live: ${extra.url ?? ""}`.trim());
    return EXIT.ok;
  }
  if (d.timed_out) {
    throw new CliError(`the deployment is still ${d.status} after ${flags.timeoutSec} s`, EXIT.error,
      { code: "deploy.timeout", retryable: true, ...r, ...extra, next_step: "Check again later with `figala status`; the deployment keeps going." });
  }
  const ex = (await api.request<any>("GET", `/v1/deployments/${r.deployment_id}/explanation`, { allow: [403, 404] }).catch(() => null))?.data?.explanation ?? null;
  // The reason is stored as "<code>: <text>"; the message carries the text once, the code goes to `code`.
  const why = d.failure?.message ?? (d.reason ? String(d.reason).split("\n")[0] : null);
  throw new CliError(`the deployment ${d.status}${why ? `: ${why}` : ""}`, EXIT.error, {
    code: d.failure?.code ?? `deploy.${d.status}`, status: d.status, ...r, ...extra, failure: d.failure ?? null, explanation: ex,
    next_step: ex?.fix?.[0] ?? (r.build_id ? `Read the build log: figala logs --build ${r.build_id}.` : "Read the log: figala logs."),
  });
}

async function deployAsSandbox(ctx: Ctx, dir: string, _flags: Omit<DeployFlags, "wait" | "timeoutSec">): Promise<Started> {
  let s = ctx.sandbox && new Date(ctx.sandbox.expires_at).getTime() > Date.now() + 60_000 ? ctx.sandbox : null;
  let api = s ? ctx.sandboxApi() : null;
  if (s && api) {
    // The token works only while the deployment is not claimed; after a claim the user signs in instead.
    const st = (await api.request<any>("GET", `/v1/sandbox/deployments/${s.id}`, { allow: [401, 404] })).data;
    if (st?.status !== "active") { removeSandbox(ctx.root); s = null; api = null; if (st?.status === "claimed") throw claimedError(); }
  }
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
    api = new Api({ base: ctx.apiBase, auth: { kind: "sandbox", bearer: s.token }, userAgent: ctx.userAgent, fetch: ctx.fetch });
  }
  const r = await uploadAndBuild(ctx, api, dir, s.service_id);
  return { api, r, extra: { url: s.url, sandbox: { id: s.id, expires_at: s.expires_at, claimed: false },
    next_step: "Nobody can see the app until it is claimed: run `figala claim` and give the user the claim_url." } as Record<string, unknown> };
}

export const claimedError = () => new CliError("this folder's deployment was claimed; the sandbox token no longer works", EXIT.login,
  { code: "sandbox.claimed", next_step: "Sign in to continue: run `figala login` and give the user the link it prints, then deploy again." });

export type Started = { api: Api; r: Awaited<ReturnType<typeof uploadAndBuild>>; extra: Record<string, unknown> };

/** `figala deploy`: start, then wait until live or failed. */
export async function deploy(ctx: Ctx, flags: DeployFlags) {
  const s = await startDeploy(ctx, flags);
  return finish(ctx, s.api, s.r, flags, s.extra);
}

/** Pack, upload, build and queue the deployment; returns without waiting (the MCP deploy tool polls separately). */
export async function startDeploy(ctx: Ctx, flags: Omit<DeployFlags, "wait" | "timeoutSec">): Promise<Started> {
  const dir = flags.dir ? resolve(flags.dir) : ctx.root;
  const signed = await ctx.api();
  if (signed.auth.kind === "sandbox") return deployWithSandboxToken(ctx, signed, dir, flags);
  if (signed.auth.kind === "none") return deployAsSandbox(ctx, dir, flags);

  // The project: --project, the linked project, figala.toml, else one named after the folder (created when missing).
  const key = flags.project ?? ctx.link?.project_id ?? tomlProject(dir) ?? suggestProjectName(basename(dir));
  if (!key) throw new CliError("cannot derive a project name from the folder", EXIT.usage, { next_step: "Pass --project <name>." });
  const found = await locateProject(signed, key);
  let api = found?.api ?? signed;
  let p = found?.project ?? null;
  if (!p) {
    if (/^[0-9A-Z]{26}$/.test(key)) throw new CliError(`no project ${key} in your organizations`, EXIT.error, { code: "project.not_found" });
    const plan = flags.plan ?? await defaultPlan(api);
    const made = await api.request<any>("POST", "/v1/projects", { body: { name: key, slug: key, plan } });
    p = made.data;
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
  const r = await uploadAndBuild(ctx, api, dir, svc.id);
  return { api, r, extra: { project: { id: o.id, slug: o.slug }, service: { id: svc.id, name: svc.name }, url: svc.urls[0] ?? o.url, ...(config ? { config } : {}) } };
}

/** The folder's figala.toml onto the project before the build (05. fejezet 5.6); null when the folder has none. */
async function applyToml(ctx: Ctx, api: Api, dir: string, projectId: string) {
  const file = join(dir, "figala.toml");
  if (!existsSync(file)) return null;
  const a = (await api.request<{ changes: string[]; warnings: string[]; requires: string }>("PUT", `/v1/projects/${projectId}/config`,
    { raw: new TextEncoder().encode(readFileSync(file, "utf8")), contentType: "application/toml" })).data;
  for (const c of a.changes ?? []) ctx.out.info(`figala.toml: ${c}`);
  for (const w of a.warnings ?? []) ctx.out.info(`figala.toml (warning): ${w}`);
  return { applied: true, changes: a.changes ?? [], warnings: a.warnings ?? [] };
}

/** FIGALA_TOKEN=fsb_…: the sandbox token given from outside (for example by an agent host), without .figala/sandbox.json. */
async function deployWithSandboxToken(ctx: Ctx, api: Api, dir: string, flags: Omit<DeployFlags, "wait" | "timeoutSec">): Promise<Started> {
  const me = (await api.request<any>("GET", "/v1/me")).data;
  const projectId = me?.auth?.project_ids?.[0];
  if (!projectId) throw claimedError();
  const o = await overview(api, projectId);
  const svc = pickService(o, flags.service);
  const r = await uploadAndBuild(ctx, api, dir, svc.id);
  return { api, r, extra: { url: svc.urls[0] ?? o.url, sandbox: { project_id: projectId, claimed: false },
    next_step: "Nobody can see the app until it is claimed: run `figala claim` and give the user the claim_url." } };
}
