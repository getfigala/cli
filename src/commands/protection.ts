// `figala protection`: who can open an environment's addresses (D92).
//
//   figala protection [status]        the protection of every environment of the project
//   figala protection on|off [--env <name>]
//                                     on: private to the organization (Figala sign-in); off: public. Default: production.
//                                     A template whose first visitor becomes the admin starts private: turn it off after setup.
import { type Ctx, currentProject, overview, pickEnvironment, signedIn } from "../context.ts";
import { EXIT, table, UsageError } from "../output.ts";

const USAGE = "usage: figala protection [status | on | off] [--env <name>]";

export async function protection(ctx: Ctx, sub: string | undefined, flags: { project?: string | undefined; env?: string | undefined }) {
  const { project, api } = await currentProject(ctx, await signedIn(ctx), flags.project);
  const o = await overview(api, project.id);
  switch (sub ?? "status") {
    case "status": {
      const rows = o.environments.map((e) => ({ name: e.name, kind: e.kind, protection: e.protection ?? "none" }));
      ctx.out.result({ project: project.slug, environments: rows }, table(rows, ["name", "kind", "protection"]));
      return EXIT.ok;
    }
    case "on": case "off": {
      const e = pickEnvironment(o, flags.env);
      const mode = sub === "on" ? "figala_login" : "none";
      const r = (await api.request<{ protection: string }>("PATCH", `/v1/environments/${e.id}/protection`, { body: { protection: mode } })).data;
      const human = sub === "on" ? `${e.name}: private (only members of the organization, after Figala sign-in), within a minute.`
        : `${e.name}: public, within a minute.`;
      ctx.out.result({ project: project.slug, environment: e.name, protection: r?.protection ?? mode }, human);
      return EXIT.ok;
    }
    default: throw new UsageError(USAGE);
  }
}
