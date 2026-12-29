// GitHub and templates.
//
//   figala git connect <owner/repo> [--branch b]   a push to the branch deploys; the repository must be in the organization's
//                                                  Figala Deploy installation (otherwise the error gives the install link)
//   figala templates [list]
//   figala templates deploy <id> [--repo <name>] [--owner o] [--public] [--service-name web]
//     (a közvetlen sablon repó nélkül települ; a repós sablonnak --repo kell)
//                                                  a new GitHub repository from the template, built and deployed
//     without a project (no --project, no linked folder, no figala.toml) it creates one, like `figala deploy`
import { readdirSync } from "node:fs";
import type { Api } from "../api.ts";
import { type Ctx, defaultPlan, locateProject, type ProjectSummary, serviceTarget, signedIn, tomlProject } from "../context.ts";
import { writeLink } from "../config.ts";
import { projectNameProblems, suggestProjectName } from "../detect.ts";
import { CliError, EXIT, table, UsageError } from "../output.ts";

export async function gitConnect(ctx: Ctx, repo: string | undefined, flags: { project?: string | undefined; service?: string | undefined; branch?: string | undefined }) {
  if (!repo || !/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/.test(repo)) throw new UsageError("usage: figala git connect <owner/repo> [--branch <branch>]");
  const { api, svc } = await serviceTarget(ctx, flags);
  const r = (await api.request<any>("PUT", `/v1/services/${svc.id}/source`, { body: { provider: "github", repo, ...(flags.branch ? { branch: flags.branch } : {}) } })).data;
  ctx.out.result({ service: { id: svc.id, name: svc.name }, ...r, next_step: `Push to ${r.branch} to deploy; follow it with \`figala status\`.` },
    `${svc.name} is connected to ${r.repo} (${r.branch}): a push deploys.`);
  return EXIT.ok;
}

/** Has the folder nothing of the user's? Only then is it linked: a link in a code folder would send its next deploy into the template's project. */
function emptyFolder(root: string): boolean {
  try { return readdirSync(root).every((n) => n === ".figala" || n === ".git" || n === ".DS_Store"); } catch { return false; }
}

/**
 * The project a template goes into: --project, the linked project, figala.toml's; else a new one. Our template pages give
 * `figala templates deploy <id>` to people who have no project yet, and until 0.4.2 it stopped there with an error
 * (found 12-29). A name we choose ourselves never lands in an existing project: a taken one gets a suffix.
 */
async function templateProject(ctx: Ctx, id: string, flags: { project?: string | undefined; repo?: string | undefined }): Promise<{ project: ProjectSummary; api: Api; created: boolean; linked: boolean }> {
  const api = await signedIn(ctx);
  const fromToml = flags.project || ctx.link ? null : tomlProject(ctx.root);
  const key = flags.project ?? ctx.link?.project_id ?? fromToml;
  if (key) {
    const found = await locateProject(api, key);
    if (found) return { ...found, created: false, linked: !flags.project };
    if (projectNameProblems(key).length) throw new CliError(`no project ${key} in your organizations`, EXIT.error, { code: "project.not_found", next_step: "List them with `figala projects`, or choose the organization with --org." });
  }
  // Nothing is created for a template that cannot deploy: an unknown id, or a repository template without its name.
  const list = (await api.request<Array<{ id: string; deploy: string }>>("GET", "/v1/templates", { noOrg: true })).data ?? [];
  const t = list.find((x) => x.id === id);
  if (!t) throw new CliError(`no template ${id}`, EXIT.error, { code: "template.not_found", next_step: "List them with `figala templates`." });
  if (t.deploy === "repository" && !flags.repo) throw new CliError(`template ${id} creates a GitHub repository: give its name`, EXIT.usage, { code: "template.repo_name_required", next_step: `Run \`figala templates deploy ${id} --repo <name>\`.` });

  const plan = await defaultPlan(api);
  const base = key ?? suggestProjectName(flags.repo ?? id) ?? `app-${suffix()}`;
  for (let i = 0; ; i++) {
    const slug = i ? `${base.slice(0, 19).replace(/-+$/, "")}-${suffix()}` : base;
    try {
      const p = (await api.request<ProjectSummary>("POST", "/v1/projects", { body: { name: key ?? id, slug, plan } })).data;
      const linked = !!fromToml || emptyFolder(ctx.root);
      if (linked) writeLink(ctx.root, { project_id: p.id, ...(api.auth.org ? { org_id: api.auth.org } : {}), api: ctx.apiBase });
      ctx.out.info(`created project ${p.slug ?? slug} (${p.plan ?? plan})`);
      return { project: { ...p, slug: p.slug ?? slug }, api, created: true, linked };
    } catch (e) {
      // A name the user gave is theirs to change; the one we chose gets a suffix.
      if (key || i >= 3 || !(e instanceof CliError) || (e.data?.code !== "project.name_taken" && e.data?.code !== "project.name_invalid")) throw e;
    }
  }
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
  const { project, api, created, linked } = await templateProject(ctx, id, flags);
  // The later commands of this folder: they need --project when the folder is not linked.
  const at = linked ? "" : ` --project ${project.slug}`;
  const made = created ? { created_project: { id: project.id, slug: project.slug } } : {};
  const send = async (body: Record<string, unknown>) => {
    try { return (await api.request<any>("POST", `/v1/templates/${encodeURIComponent(id)}/deploy`, { body: { project_id: project.id, ...body } })).data; } catch (e) {
      // The new project stays (a checkout link names it): the error says which one, and how to go on in it.
      if (created && e instanceof CliError) {
        const again = `Then run \`figala templates deploy ${id}${flags.repo ? ` --repo ${flags.repo}` : ""}${at}\` again.`;
        throw new CliError(e.message, e.exit, { ...e.data, ...made, next_step: typeof e.data?.next_step === "string" ? `${e.data.next_step} ${again}` : again });
      }
      throw e;
    }
  };
  if (!flags.repo) {
    // Közvetlen sablon (F14): repó nélkül, a sablon figala.toml-ja és kész képek; a repós sablonra az API template.repo_name_required-dal felel.
    const r = await send({});
    const n = r.deployments?.length ?? 0;
    ctx.out.result({ ...r, ...made, next_step: n ? `The deployments are queued: \`figala status${at}\` shows when they are live.` : "Nothing changed: the template is already in the project." },
      [`Deployed template ${id} into ${project.slug ?? project.id}: ${n} deployment${n === 1 ? "" : "s"} queued.`, ...(n ? [`Follow it: figala status${at}`] : []), ...(r.notes ?? []).map((x: string) => `Note: ${x}`)].join("\n"));
    return EXIT.ok;
  }
  const r = await send({ repo_name: flags.repo, private: !flags.public, ...(flags.owner ? { owner: flags.owner } : {}), ...(flags.serviceName ? { service_name: flags.serviceName } : {}) });
  ctx.out.result({ ...r, ...made, next_step: `The build runs: \`figala logs --build ${r.build_id}${at}\`, then \`figala status${at}\`. Clone it: git clone https://github.com/${r.repo}.git` },
    `Created ${r.repo} from ${id}; building (${r.build_id}).`);
  return EXIT.ok;
}
