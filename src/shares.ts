// A database read by another project of the organization (D138): shared by `figala db` and the MCP tools. Its own file, because
// the panel's remote MCP server imports the tools and must not pull in the tunnel and the database clients.
import type { Api } from "./api.ts";
import { CliError, EXIT } from "./output.ts";

export type Share = { id: string; database: { id: string; name: string; project: { slug: string } }; project: { id: string; slug: string }; name: string; reference: string;
  variable: string | null; status: string; status_reason: string | null };

/** The live share of a database with a project (slug or id). */
export async function findShare(api: Api, dbId: string, reader: string) {
  const list = (await api.request<Share[]>("GET", `/v1/databases/${dbId}/shares`)).data ?? [];
  const s = list.find((x) => x.project.slug === reader || x.project.id === reader || x.id === reader);
  if (!s) throw new CliError(`the database is not shared with ${reader}`, EXIT.error, { code: "database.not_found", next_step: `Shared with: ${list.map((x) => x.project.slug).join(", ") || "no project"}.` });
  return s;
}
