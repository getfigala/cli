// The local folder for the shared detector (@figala/mcp/signs): the same rule reads a repository on the platform, so `figala init`,
// `figala deploy`, `figala git connect` and the dashboard say the same about the same code.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { NO_SIGNS, type ProjectSigns, projectSigns, type Source } from "@figala/mcp/signs";

const MAX = 512 * 1024;

/** The names in a folder and the text of a file; what is missing or too large is as if it were not there. A .env file is never read. */
export const folderSource = (dir: string): Source => ({
  list: async (d) => { try { return readdirSync(join(dir, d), { withFileTypes: true }).map((e) => (e.isDirectory() ? `${e.name}/` : e.name)); } catch { return []; } },
  read: async (p) => {
    const file = join(dir, p);
    try { return /(?:^|[/\\])\.env/.test(p) || !statSync(file).isFile() || statSync(file).size > MAX ? null : readFileSync(file, "utf8"); } catch { return null; }
  },
});

/** Never stops a command: a folder that cannot be read has no signs. */
export const folderSigns = (dir: string): Promise<ProjectSigns> => projectSigns(folderSource(dir)).catch(() => NO_SIGNS);

/**
 * The figala.toml of a folder that has none, for its first deployment: the database and the migration the code asks for. null when
 * there is nothing to set up. It is only sent, never written into the user's folder.
 */
export function setupToml(s: ProjectSigns): string | null {
  const predeploy = s.migration?.sure ? s.migration.command : null;
  if (!s.database) return null;
  return ["[services.web]", 'type = "web"', "primary = true", ...(predeploy ? [`predeploy = ${JSON.stringify(predeploy)}`] : []), "", "[databases.db]", 'engine = "postgres"', ""].join("\n");
}
