// GitHub and templates.
//
//   figala git connect <owner/repo> [--branch b]   connects it and builds it now; after that a push to the branch deploys. The
//                                                  repository must be in the organization's Figala Deploy installation (otherwise
//                                                  the error gives the install link); without a project it creates one. A new
//                                                  service gets the database and the migration its code asks for; --predeploy,
//                                                  --database and --no-database say otherwise
//   figala templates [list]
//   figala templates deploy <id> [--repo <name>] [--owner o] [--public] [--service-name web]
//     (a közvetlen sablon repó nélkül települ; a repós sablonnak --repo kell)
//                                                  a new GitHub repository from the template, built and deployed
//     without a project (no --project, no linked folder, no figala.toml) it creates one, like `figala deploy`
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Api } from "../api.ts";
import { type Ctx, defaultPlan, locateProject, overview, pickService, type ProjectSummary, signedIn, tomlProject } from "../context.ts";
import { writeLink } from "../config.ts";
import { projectNameProblems, suggestProjectName } from "../detect.ts";
import { CliError, EXIT, table, UsageError } from "../output.ts";
import { madeNotes, missingNotes, predeployValue, setUpConnected, type SeenSetup } from "../setup.ts";

/** Has the folder nothing of the user's? Only then is it linked: a link in a code folder would send its next deploy into the template's project. */
function emptyFolder(root: string): boolean {
  try { return readdirSync(root).every((n) => n === ".figala" || n === ".git" || n === ".DS_Store"); } catch { return false; }
}

/**
 * The project a template or a repository goes into: --project, the linked project, figala.toml's; else a new one. Our pages
 * give these commands to people who have no project yet, and until 0.4.2 they stopped there with an error (found 12-29). A
 * name we choose ourselves never lands in an existing project: a taken one gets a suffix. `check` runs before anything is
 * created; `link` says whether the folder belongs to the new project.
 */
async function ensureProject(ctx: Ctx, flag: string | undefined, o: { name: string; base: string; createNamed: boolean; check: (api: Api) => Promise<void>; link: () => boolean }): Promise<{ project: ProjectSummary; api: Api; created: boolean; linked: boolean }> {
  const api = await signedIn(ctx);
  const fromToml = flag || ctx.link ? null : tomlProject(ctx.root);
  const key = flag ?? ctx.link?.project_id ?? fromToml;
  if (key) {
    const found = await locateProject(api, key);
    if (found) return { ...found, created: false, linked: !flag };
    if ((flag && !o.createNamed) || projectNameProblems(key).length) throw new CliError(`no project ${key} in your organizations`, EXIT.error, { code: "project.not_found", next_step: "List them with `figala projects`, or choose the organization with --org." });
  }
  await o.check(api);

  const plan = await defaultPlan(api);
  const base = key ?? suggestProjectName(o.base) ?? `app-${suffix()}`;
  let refused = false;
  for (let i = 0; ; i++) {
    // A repository named after a brand (netflix-clone) cannot be an address, with a suffix neither: that project gets a neutral one.
    const slug = refused ? `app-${suffix()}` : i ? `${base.slice(0, 19).replace(/-+$/, "")}-${suffix()}` : base;
    try {
      const p = (await api.request<ProjectSummary>("POST", "/v1/projects", { body: { name: refused ? slug : key ?? o.name, slug, plan } })).data;
      const linked = !!fromToml || o.link();
      if (linked) writeLink(ctx.root, { project_id: p.id, ...(api.auth.org ? { org_id: api.auth.org } : {}), api: ctx.apiBase });
      ctx.out.info(`created project ${p.slug ?? slug} (${p.plan ?? plan})`);
      return { project: { ...p, slug: p.slug ?? slug }, api, created: true, linked };
    } catch (e) {
      // A name the user gave is theirs to change; the one we chose gets a suffix.
      if (key || i >= 3 || !(e instanceof CliError) || (e.data?.code !== "project.name_taken" && e.data?.code !== "project.name_invalid")) throw e;
      refused = e.data?.code === "project.name_invalid";
    }
  }
}
/** The new project stays after an error (a checkout link names it): the error says which one, and how to go on in it. */
const namesProject = (e: unknown, made: Record<string, unknown>, again: string) => e instanceof CliError
  ? new CliError(e.message, e.exit, { ...e.data, ...made, next_step: typeof e.data?.next_step === "string" ? `${e.data.next_step} ${again}` : again }) : e;

/** Is the folder a clone of this repository? */
function cloneOf(root: string, repo: string): boolean {
  try { return readFileSync(join(root, ".git", "config"), "utf8").split("\n").some((l) => /^\s*url\s*=/.test(l) && l.trim().replace(/\.git$/, "").toLowerCase().match(/github\.com[:/](.+)$/)?.[1] === repo.toLowerCase()); } catch { return false; }
}

/**
 * Connects a repository and builds it. A project without a service (or no project at all) gets one from the repository in
 * the same step; a service that is there gets the repository as its source. Until 0.4.3 the command stopped at "no project",
 * and after connecting nothing ran until the next push. A new service also gets the database and the migration its code asks
 * for; one that is there keeps its settings, and the output says what is missing (until 0.4.4 nothing did, and the first page
 * of such an app answered 500). A service that never ran counts as new (setUpConnected).
 */
export async function gitConnect(ctx: Ctx, repo: string | undefined, flags: { project?: string | undefined; service?: string | undefined; branch?: string | undefined; noDeploy?: boolean | undefined;
  predeploy?: string | undefined; database?: boolean | undefined }) {
  if (!repo || !/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/.test(repo)) throw new UsageError("usage: figala git connect <owner/repo> [--branch <branch>] [--predeploy \"<command>\"] [--database | --no-database] [--no-deploy]");
  const name = repo.slice(repo.indexOf("/") + 1), branch = flags.branch ? { branch: flags.branch } : {};
  const predeploy = flags.predeploy === undefined ? undefined : predeployValue(flags.predeploy);
  const { project, api, created, linked } = await ensureProject(ctx, flags.project, { name, base: name, createNamed: false, link: () => emptyFolder(ctx.root) || cloneOf(ctx.root, repo),
    // Without access to the repository a new project would stay empty: the link comes first.
    check: async (a) => {
      const org = a.auth.org ?? (await a.request<any>("GET", "/v1/me", { noOrg: true })).data?.organization?.id;
      const list = org ? await a.request<any>("GET", `/v1/orgs/${org}/repositories`).then((r) => r.data).catch(() => null) : null;
      if (list && !list.repositories.some((x: { full_name: string }) => x.full_name.toLowerCase() === repo.toLowerCase()) && list.installations.every((i: { reachable: boolean }) => i.reachable)) throw new CliError(`Figala cannot see ${repo} yet`, EXIT.error, { code: "source.repo_not_found",
        github_connect_url: list.github_connect_url, next_step: "Open github_connect_url and pick the repository, then run the same command again." });
    } });
  const at = linked ? "" : ` --project ${project.slug}`, made = created ? { created_project: { id: project.id, slug: project.slug } } : {};
  /** What was set up from the code, then what is missing with the command that fixes it, then how to go on. */
  const say = (r: SeenSetup, first: string, next: string) => {
    const done = madeNotes(r), missing = missingNotes(r, "cli").map((n) => (at ? n.replace(/figala (redeploy|db create)/g, `figala $1${at}`) : n));
    return { extra: { ...(done.length ? { set_up: done } : {}), ...(missing.length ? { missing } : {}), next_step: [...missing, next].join(" ") }, text: [first, ...done, ...missing].join("\n") };
  };
  const o = created ? null : await overview(api, project.id);
  if (!o?.services.length) {
    if (flags.service) throw new CliError(`no service ${flags.service} in project ${project.slug}`, EXIT.usage, { code: "service.not_found", next_step: "Leave out --service: the repository's service is created with it." });
    if (flags.noDeploy) throw new CliError(`project ${project.slug} has no service to connect`, EXIT.usage, { code: "service.not_found", ...made, next_step: `Leave out --no-deploy: \`figala git connect ${repo}${at}\` creates the service from the repository and builds it.` });
    const r = await api.request<any>("POST", `/v1/projects/${project.id}/repository`, { body: { repository: repo, ...branch, ...(predeploy !== undefined ? { predeploy } : {}), ...(flags.database !== undefined ? { database: flags.database } : {}) } })
      .then((x) => x.data, (e) => { throw created ? namesProject(e, made, `Then run \`figala git connect ${repo}${at}\` again.`) : e; });
    const x = say(r, `${project.slug} is connected to ${r.repository} (${r.branch}); the first build runs. Follow it: figala status${at}`, `The first build runs: \`figala status${at}\` shows when it is live. After that a push to ${r.branch} deploys.`);
    ctx.out.result({ ...r, ...made, ...x.extra }, x.text);
    return EXIT.ok;
  }
  const svc = pickService(o, flags.service, ctx.link?.service_id);
  const r = (await api.request<any>("PUT", `/v1/services/${svc.id}/source`, { body: { provider: "github", repo, ...branch } })).data;
  // Before the build: the deployment that comes from it carries the command and the address of the database.
  const { seen, warning } = await setUpConnected(ctx, api, svc, r, { predeploy, database: flags.database });
  Object.assign(r, seen);
  if (warning) ctx.out.warn(warning);
  const done = { service: { id: svc.id, name: svc.name }, ...r };
  if (flags.noDeploy) {
    const x = say(r, `${svc.name} is connected to ${r.repo} (${r.branch}): a push deploys.`, `Push to ${r.branch} to deploy; follow it with \`figala status${at}\`.`);
    ctx.out.result({ ...done, ...x.extra }, x.text);
    return EXIT.ok;
  }
  const b = await api.request<any>("POST", `/v1/services/${svc.id}/builds`, { body: { source: "git", deploy: true } }).then((x) => x.data, (e) => {
    const message = `${svc.name} is connected to ${r.repo}, but the build did not start: ${e.message}`;
    throw e instanceof CliError ? new CliError(message, e.exit, { ...e.data, message, connected: done }) : e; });
  const x = say(r, `${svc.name} is connected to ${r.repo} (${r.branch}); building it now. Follow it: figala status${at}`, `The build runs: \`figala status${at}\` shows when it is live. After that a push to ${r.branch} deploys.`);
  ctx.out.result({ ...done, build_id: b.id, ...(b.deployment_id ? { deployment_id: b.deployment_id } : {}), ...x.extra }, x.text);
  return EXIT.ok;
}

const suffix = () => Math.random().toString(36).slice(2, 6).padEnd(4, "0");

export async function templates(ctx: Ctx, sub: string | undefined, args: string[], flags: { project?: string | undefined; repo?: string | undefined; owner?: string | undefined;
  public: boolean; serviceName?: string | undefined }) {
  if ((sub ?? "list") === "list") {
    const api = await ctx.api();
    const list = (await api.request<any[]>("GET", "/v1/templates", { noOrg: true })).data ?? [];
    ctx.out.result({ templates: list }, table(list, ["id", "name", "deploy", "description"]) || "No templates.");
    return EXIT.ok;
  }
  if (sub !== "deploy") throw new UsageError("usage: figala templates [list | deploy <id> [--repo <name>]]");
  const id = args[0];
  if (!id) throw new UsageError("usage: figala templates deploy <id> [--repo <new repository name>] [--owner <account>] [--public] (repository templates need --repo)");
  const { project, api, created, linked } = await ensureProject(ctx, flags.project, { name: id, base: flags.repo ?? id, createNamed: true, link: () => emptyFolder(ctx.root),
    // Nothing is created for a template that cannot deploy: an unknown id, or a repository template without its name.
    check: async (a) => {
      const t = ((await a.request<Array<{ id: string; deploy: string }>>("GET", "/v1/templates", { noOrg: true })).data ?? []).find((x) => x.id === id);
      if (!t) throw new CliError(`no template ${id}`, EXIT.error, { code: "template.not_found", next_step: "List them with `figala templates`." });
      if (t.deploy === "repository" && !flags.repo) throw new CliError(`template ${id} creates a GitHub repository: give its name`, EXIT.usage, { code: "template.repo_name_required", next_step: `Run \`figala templates deploy ${id} --repo <name>\`.` });
    } });
  // The later commands of this folder: they need --project when the folder is not linked.
  const at = linked ? "" : ` --project ${project.slug}`;
  const made = created ? { created_project: { id: project.id, slug: project.slug } } : {};
  const send = async (body: Record<string, unknown>) => {
    try { return (await api.request<any>("POST", `/v1/templates/${encodeURIComponent(id)}/deploy`, { body: { project_id: project.id, ...body } })).data; } catch (e) {
      throw created ? namesProject(e, made, `Then run \`figala templates deploy ${id}${flags.repo ? ` --repo ${flags.repo}` : ""}${at}\` again.`) : e;
    }
  };
  if (!flags.repo) {
    // Közvetlen sablon (F14): repó nélkül, a sablon figala.toml-ja és kész képek; a repós sablonra az API template.repo_name_required-dal felel.
    const r = await send({});
    const n = r.deployments?.length ?? 0;
    ctx.out.result({ ...r, ...made, next_step: n ? `The deployments are queued: \`figala status${at}\` shows when they are live.` : `Nothing to deploy: the template is in the project already, and it is live or starting. \`figala status${at}\` shows it.` },
      [n ? `Deployed template ${id} into ${project.slug ?? project.id}: ${n} deployment${n === 1 ? "" : "s"} queued.`
        : `Nothing to deploy: template ${id} is in ${project.slug ?? project.id} already, and it is live or starting.`, ...(n ? [`Follow it: figala status${at}`] : []), ...(r.notes ?? []).map((x: string) => `Note: ${x}`)].join("\n"));
    return EXIT.ok;
  }
  const r = await send({ repo_name: flags.repo, private: !flags.public, ...(flags.owner ? { owner: flags.owner } : {}), ...(flags.serviceName ? { service_name: flags.serviceName } : {}) });
  ctx.out.result({ ...r, ...made, next_step: `The build runs: \`figala logs --build ${r.build_id}${at}\`, then \`figala status${at}\`. Clone it: git clone https://github.com/${r.repo}.git` },
    `Created ${r.repo} from ${id}; building (${r.build_id}).`);
  return EXIT.ok;
}
