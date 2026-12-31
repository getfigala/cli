// `figala previews`: the pull request previews of the project (03. fejezet 3.7).
//
//   figala previews [list]
//   figala previews approve <pr>      a fork's pull request: its code runs only after a person approves (signed in, owner or admin)
//   figala previews sleep|wake <pr>
//   figala previews protect [<pr>] none|password|figala_login [--stdin]
//                                     without <pr>: the project's default for every preview; the password comes from stdin
import { type Api, apiError } from "../api.ts";
import { type Ctx, currentProject, signedIn } from "../context.ts";
import { CliError, EXIT, table, UsageError } from "../output.ts";

type Env = { id: string; name: string; kind: string; preview?: { pr_number: number; status: string; from_fork: boolean; title: string | null; sleeping: boolean; protection: string;
  config?: { error: string | null; left_out: string[]; changes_on_merge: string[] } | null } };

async function previewEnvs(api: Api, projectId: string) {
  return ((await api.request<Env[]>("GET", `/v1/projects/${projectId}/environments`)).data ?? []).filter((e) => e.kind === "preview");
}

function find(list: Env[], key: string) {
  const n = key.replace(/^#|^pr-/i, "");
  const e = list.find((x) => x.id === key || x.name === key || String(x.preview?.pr_number) === n);
  if (!e) throw new CliError(`no preview ${key}`, EXIT.error, { code: "preview.not_found", previews: list.map((x) => x.name), next_step: "List them: `figala previews`." });
  return e;
}

export async function previews(ctx: Ctx, sub: string | undefined, args: string[], flags: { project?: string | undefined; stdin: boolean }, readStdin: () => Promise<string>) {
  const { project, api } = await currentProject(ctx, await signedIn(ctx), flags.project);
  const list = await previewEnvs(api, project.id);
  switch (sub ?? "list") {
    case "list": {
      const rows = list.map((e) => ({ name: e.name, pr: e.preview?.pr_number, status: e.preview?.status, fork: e.preview?.from_fork, sleeping: e.preview?.sleeping, protection: e.preview?.protection, title: e.preview?.title }));
      // The pull request's own figala.toml: why it was not built, and what is missing from the preview on purpose.
      const notes = list.flatMap((e) => { const c = e.preview?.config; return c?.error ? [`${e.name}: not built. ${c.error.replace(/^plan: /, "").replaceAll("\n", "\n  ")}`] : (c?.left_out ?? []).map((x) => `${e.name}: not in the preview: ${x}`); });
      const broken = list.filter((e) => e.preview?.config?.error && !e.preview.config.error.startsWith("plan: "));
      ctx.out.result({ previews: list, ...(broken.length ? { next_step: `Fix figala.toml on the branch of ${broken.map((e) => e.name).join(", ")} and push: production would refuse it after the merge.` } : {}) },
        [table(rows, ["name", "status", "sleeping", "protection", "title"]) || "No previews: open a pull request on the connected repository.", ...notes].join("\n"));
      return EXIT.ok;
    }
    case "approve": case "sleep": case "wake": {
      if (!args[0]) throw new UsageError(`usage: figala previews ${sub} <pr>`);
      const e = find(list, args[0]);
      if (sub === "approve") {
        // A fork kódját csak ember engedheti a fürtbe, böngészőben: az API a jóváhagyó lap címét adja (preview.needs_person).
        const a = await api.request<any>("POST", `/v1/environments/${e.id}/approve`, { allow: [403] });
        const err = a.body?.error;
        if (a.status === 403 && err?.code === "preview.needs_person") {
          ctx.out.result({ preview: e.name, status: "needs_person", approve_url: err.approve_url, next_step: err.next_step },
            `${e.name}: a person approves a fork's code in the browser. Open:\n  ${err.approve_url}`);
          return EXIT.ok;
        }
        if (a.status === 403) throw apiError(403, a.body);
        ctx.out.result({ preview: e.name, ...a.data }, `${e.name}: approved, building.`);
        return EXIT.ok;
      }
      const r = (await api.request<any>("POST", `/v1/environments/${e.id}/${sub}`)).data;
      ctx.out.result({ preview: e.name, ...r }, `${e.name}: ${sub === "approve" ? "approved, building" : sub === "sleep" ? "going to sleep" : "waking"}.`);
      return EXIT.ok;
    }
    case "protect": {
      const [a, b] = args;
      const mode = b ?? a;
      if (mode !== "none" && mode !== "password" && mode !== "figala_login") throw new UsageError("usage: figala previews protect [<pr>] none|password|figala_login [--stdin]");
      let password: string | undefined;
      if (mode === "password") {
        if (!flags.stdin) throw new UsageError("the password comes from stdin: echo … | figala previews protect password --stdin");
        password = (await readStdin()).replace(/\r?\n$/, "");
      }
      const body = { protection: mode, ...(password ? { password } : {}) };
      if (b) {
        const e = find(list, a!);
        const r = (await api.request<any>("PATCH", `/v1/environments/${e.id}/protection`, { body })).data;
        ctx.out.result({ preview: e.name, protection: mode, ...r, password: undefined }, `${e.name}: protection ${mode}.`);
      } else {
        const r = (await api.request<any>("PATCH", `/v1/projects/${project.id}/preview-protection`, { body })).data;
        ctx.out.result({ project: project.slug, protection: mode, updated_previews: r.updated_previews }, `Previews of ${project.slug}: protection ${mode}.`);
      }
      return EXIT.ok;
    }
    default: throw new UsageError("usage: figala previews [list | approve | sleep | wake | protect]");
  }
}
