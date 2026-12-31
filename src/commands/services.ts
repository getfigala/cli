// `figala services [list | delete <name> | deleted | restore <name>]`: the project's services. Creating one is `figala deploy` (or [services.<name>] in
// figala.toml); deleting asks first (exit 2 for an agent until the user decides). Deleting stops the service and frees its
// address; a service with custom domains cannot be deleted (remove the domains first); its volume is kept for 7 days and
// the name stays reserved until then (D87).
import { type Ctx, confirm, pickEnvironment, projectTarget, trouble } from "../context.ts";
import { CliError, EXIT, table, UsageError } from "../output.ts";

export async function services(ctx: Ctx, args: string[], flags: { project?: string | undefined; env?: string | undefined; yes: boolean }) {
  const { api, o } = await projectTarget(ctx, flags);
  const envName = (id: string) => o.environments.find((e) => e.id === id)?.name ?? id;
  const [sub, name] = args;
  switch (sub ?? "list") {
    case "list": {
      const rows = o.services.filter((s) => !flags.env || s.environment_id === pickEnvironment(o, flags.env).id)
        .map((s) => { const t = trouble(s); return { name: s.name, environment: envName(s.environment_id), type: s.type, status: s.last_deployment?.status ?? "", url: s.urls[0] ?? "", id: s.id, ...(t ? { problem: t.what, next_step: t.next } : {}) }; });
      const bad = rows.flatMap((r) => ("problem" in r ? [`${r.name} (${r.environment}): ${r.problem} ${r.next_step}`] : []));
      ctx.out.result({ services: rows }, [table(rows, ["name", "environment", "type", "status", "url"]) || "No services yet: `figala deploy`.", ...bad].join("\n"));
      return EXIT.ok;
    }
    case "delete": {
      if (!name) throw new UsageError("usage: figala services delete <name> [--env <environment>] [--yes]");
      const env = pickEnvironment(o, flags.env);
      const s = o.services.find((x) => x.environment_id === env.id && (x.name === name || x.id === name));
      if (!s) throw new CliError(`no service ${name} in the ${env.name} environment of ${o.slug}`, EXIT.error,
        { code: "service.not_found", next_step: "List them with `figala services` (another environment: --env <name>)." });
      await confirm(ctx, { yes: flags.yes, action: `delete the service ${s.name} (${env.name}): it stops and its address is freed`, name: s.name });
      const r = (await api.request<{ id: string; name: string; deleted_at: string; volume_deleted_after?: string }>("DELETE", `/v1/services/${s.id}`, { query: { confirm: s.name } })).data;
      ctx.out.result({ deleted: s.name, id: s.id, environment: env.name, deleted_at: r?.deleted_at, ...(r?.volume_deleted_after ? { volume_deleted_after: r.volume_deleted_after } : {}) },
        `Service ${s.name} deleted. It can be restored for 7 days: figala services restore ${s.name}` + (r?.volume_deleted_after ? ` (its volume is kept until ${r.volume_deleted_after.slice(0, 10)}).` : "."));
      return EXIT.ok;
    }
    case "deleted":
    case "restore": {
      // A törölt szolgáltatás 7 napig visszaállítható (mentési szabályzat 3.1): a kötetével (ha még megvan) és a címével.
      const torolt = (await api.request<Array<{ id: string; name: string; type: string; environment: string; deleted_at: string; restorable_until: string }>>("GET", `/v1/projects/${o.id}/deleted-services`)).data ?? [];
      if (sub === "deleted") {
        ctx.out.result({ deleted_services: torolt }, table(torolt.map((x) => ({ ...x, restorable_until: x.restorable_until.slice(0, 16) })), ["name", "environment", "type", "restorable_until"]) || "No restorable deleted services.");
        return EXIT.ok;
      }
      if (!name) throw new UsageError("usage: figala services restore <name> [--env <environment>]");
      const envNev = flags.env ? pickEnvironment(o, flags.env).name : null;
      const jeloltek = torolt.filter((x) => (x.name === name || x.id === name) && (!envNev || x.environment === envNev));
      if (jeloltek.length !== 1) throw new CliError(jeloltek.length ? `${name} was deleted in several environments: pass --env <environment>` : `no restorable deleted service ${name} in ${o.slug}`, EXIT.error,
        { code: jeloltek.length ? "service.ambiguous" : "service.not_found", next_step: "List them with `figala services deleted` (a service can be restored for 7 days)." });
      const r = (await api.request<{ id: string; name: string; environment: string; volumes_restored: number }>("POST", `/v1/services/${jeloltek[0]!.id}/restore`)).data;
      ctx.out.result({ restored: name, ...(r ?? {}) }, `Service ${name} restored (${r?.environment ?? ""})${r?.volumes_restored ? " with its volume" : ""}; it starts again from its last deployment.`);
      return EXIT.ok;
    }
    default: throw new UsageError("usage: figala services [list | delete <name> | deleted | restore <name>]");
  }
}
