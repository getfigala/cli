// GitHub and templates.
//
//   figala git connect <owner/repo> [--branch b]   a push to the branch deploys; the repository must be in the organization's
//                                                  Figala Deploy installation (otherwise the error gives the install link)
//   figala templates [list]
//   figala templates deploy <id> [--repo <name>] [--owner o] [--public] [--service-name web]
//     (a közvetlen sablon repó nélkül települ; a repós sablonnak --repo kell)
//                                                  a new GitHub repository from the template, built and deployed
import { type Ctx, serviceTarget, signedIn, currentProject } from "../context.ts";
import { EXIT, table, UsageError } from "../output.ts";

export async function gitConnect(ctx: Ctx, repo: string | undefined, flags: { project?: string | undefined; service?: string | undefined; branch?: string | undefined }) {
  if (!repo || !/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/.test(repo)) throw new UsageError("usage: figala git connect <owner/repo> [--branch <branch>]");
  const { api, svc } = await serviceTarget(ctx, flags);
  const r = (await api.request<any>("PUT", `/v1/services/${svc.id}/source`, { body: { provider: "github", repo, ...(flags.branch ? { branch: flags.branch } : {}) } })).data;
  ctx.out.result({ service: { id: svc.id, name: svc.name }, ...r, next_step: `Push to ${r.branch} to deploy; follow it with \`figala status\`.` },
    `${svc.name} is connected to ${r.repo} (${r.branch}): a push deploys.`);
  return EXIT.ok;
}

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
  const { project, api } = await currentProject(ctx, await signedIn(ctx), flags.project);
  if (!flags.repo) {
    // Közvetlen sablon (F14): repó nélkül, a sablon figala.toml-ja és kész képek; a repós sablonra az API template.repo_name_required-dal felel.
    const r = (await api.request<any>("POST", `/v1/templates/${encodeURIComponent(id)}/deploy`, { body: { project_id: project.id } })).data;
    const n = r.deployments?.length ?? 0;
    ctx.out.result({ ...r, next_step: n ? "The deployments are queued: `figala status` shows when they are live." : "Nothing changed: the template is already in the project." },
      [`Deployed template ${id} into ${project.slug ?? project.id}: ${n} deployment${n === 1 ? "" : "s"} queued.`, ...(r.notes ?? []).map((x: string) => `Note: ${x}`)].join("\n"));
    return EXIT.ok;
  }
  const r = (await api.request<any>("POST", `/v1/templates/${encodeURIComponent(id)}/deploy`, { body: { project_id: project.id, repo_name: flags.repo,
    private: !flags.public, ...(flags.owner ? { owner: flags.owner } : {}), ...(flags.serviceName ? { service_name: flags.serviceName } : {}) } })).data;
  ctx.out.result({ ...r, next_step: `The build runs: \`figala logs --build ${r.build_id}\`, then \`figala status\`. Clone it: git clone https://github.com/${r.repo}.git` },
    `Created ${r.repo} from ${id}; building (${r.build_id}).`);
  return EXIT.ok;
}
