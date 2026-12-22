// `figala buckets [list | delete <name>]`: a projekt fájltára (S3-kompatibilis, R2 az EU-ban; 03. fejezet, D63). Létrehozni a
// figala.toml-ban (`[buckets.<név>]`, a deploy alkalmazza) vagy az MCP add_bucket eszközével lehet; a törlés kérdez (ügynöknél
// 2-es kód, amíg a felhasználó nem dönt), és végleges. A 8. lépés átvétele találta, hogy a CLI-ből hiányzott (11-13).
import { type Ctx, confirm, projectTarget } from "../context.ts";
import { CliError, EXIT, table, UsageError } from "../output.ts";

type Bucket = { id: string; name: string; public?: boolean; size_bytes?: number | null; status?: string; public_url?: string | null };

export async function buckets(ctx: Ctx, args: string[], flags: { project?: string | undefined; yes: boolean }) {
  const { api, project } = await projectTarget(ctx, flags);
  const list = (await api.request<Bucket[]>("GET", `/v1/projects/${project.id}/buckets`)).data ?? [];
  const [sub, name] = args;
  switch (sub ?? "list") {
    case "list":
      ctx.out.result({ buckets: list }, table(list.map((b) => ({ name: b.name, status: b.status, public: b.public ? "yes" : "no", size: b.size_bytes ?? "" })), ["name", "status", "public", "size"])
        || "No file storage: add [buckets.<name>] to figala.toml and deploy.");
      return EXIT.ok;
    case "delete": {
      if (!name) throw new UsageError("usage: figala buckets delete <name> [--yes]");
      const b = list.find((x) => x.name === name || x.id === name);
      if (!b) throw new CliError(`no file storage ${name} in project ${project.slug}`, EXIT.error, { code: "bucket.not_found", next_step: "List them with `figala buckets`." });
      await confirm(ctx, { yes: flags.yes, action: `delete the file storage ${b.name} and every file in it permanently`, name: b.name });
      await api.request("DELETE", `/v1/buckets/${b.id}`, { query: { confirm: b.name } });
      ctx.out.result({ deleted: b.name, id: b.id }, `File storage ${b.name} deleted.`);
      return EXIT.ok;
    }
    default: throw new UsageError("usage: figala buckets [list | delete <name>]");
  }
}
