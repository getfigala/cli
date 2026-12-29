// Packing a folder for upload (`figala deploy`): a tar.gz in a temporary file, at most 100 MB.
//
// - Left out: what .gitignore files (the root's and nested ones) and .figalaignore exclude, and always .git, node_modules,
//   .figala and every .env* file (the platform's variables replace them; a .env never leaves the machine).
// - Symbolic links are never followed or packed (reported instead), so nothing outside the folder can get in.
import { createHash } from "node:crypto";
import { createReadStream, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, posix, resolve } from "node:path";
import ignore, { type Ignore } from "ignore";
import { create } from "tar";
import { isInside } from "./config.ts";
import { CliError, EXIT } from "./output.ts";

export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
const ALWAYS_DIRS = new Set([".git", "node_modules", ".figala"]);
const isEnvFile = (name: string) => name === ".env" || name.startsWith(".env.");

export interface Packed { file: string; dir: string; bytes: number; sha256: string; files: number; skipped: { env: string[]; symlinks: string[]; ignored: number } }

interface Rules { base: string; ig: Ignore }

/** The files to pack, as POSIX paths relative to the root. */
export function listFiles(root: string): { files: string[]; skipped: Packed["skipped"] } {
  const files: string[] = [];
  const skipped = { env: [] as string[], symlinks: [] as string[], ignored: 0 };
  const rootRules: Rules[] = [];
  const fi = join(root, ".figalaignore");
  if (existsSync(fi)) rootRules.push({ base: "", ig: ignore().add(readFileSync(fi, "utf8")) });
  const ignored = (rules: Rules[], rel: string, dir: boolean) => rules.some((r) => {
    const sub = r.base ? posix.relative(r.base, rel) : rel;
    return !sub.startsWith("..") && sub !== "" && r.ig.ignores(dir ? `${sub}/` : sub);
  });
  const walk = (relDir: string, parentRules: Rules[]) => {
    const abs = join(root, relDir);
    const rules = [...parentRules];
    const gi = join(abs, ".gitignore");
    if (existsSync(gi)) rules.push({ base: relDir, ig: ignore().add(readFileSync(gi, "utf8")) });
    for (const e of readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = relDir ? `${relDir}/${e.name}` : e.name;
      if (e.isSymbolicLink()) { skipped.symlinks.push(rel); continue; }
      if (e.isDirectory()) {
        if (ALWAYS_DIRS.has(e.name)) continue;
        if (ignored(rules, rel, true)) { skipped.ignored++; continue; }
        walk(rel, rules);
      } else if (e.isFile()) {
        if (isEnvFile(e.name)) { skipped.env.push(rel); continue; }
        if (ignored(rules, rel, false)) { skipped.ignored++; continue; }
        files.push(rel);
      }
    }
  };
  walk("", rootRules);
  return { files, skipped };
}

/**
 * What can be told from the folder alone. `figala deploy` asks this before it creates anything on the platform (a deployment
 * before sign-in, a project): a new terminal opens in the home folder, and the command used to leave an empty deployment behind.
 */
export function checkFolder(root: string, home = homedir()): ReturnType<typeof listFiles> {
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new CliError(`not a folder: ${root}`, EXIT.usage, { code: "deploy.not_a_folder" });
  // Never the home folder or a folder above it: it holds keys, shell history and other projects (0.2.0, 12-22).
  if (isInside(resolve(root), resolve(home))) {
    throw new CliError(`refusing to upload ${resolve(root)}: it is your home folder or contains it; run the command in the app's own folder`, EXIT.usage,
      { code: "deploy.home_folder", next_step: "Go to the app's folder first (cd path/to/your-app), then run the same command there. No app yet? Start from a template: https://figala.dev/templates" });
  }
  const found = listFiles(root);
  if (!found.files.length) throw new CliError("nothing to upload: the folder is empty after the ignore rules", EXIT.usage,
    { code: "deploy.empty_folder", next_step: "Run the command in the folder that holds the app's files, or pass it: figala deploy <folder>." });
  return found;
}

export async function packFolder(root: string, max = MAX_UPLOAD_BYTES, home = homedir()): Promise<Packed> {
  const { files, skipped } = checkFolder(root, home);
  const dir = mkdtempSync(join(tmpdir(), "figala-"));
  const file = join(dir, "source.tar.gz");
  // Every path is re-checked on the disk: a file swapped for a link after listing is left out.
  const safe = files.filter((f) => !lstatSync(join(root, f)).isSymbolicLink());
  await create({ gzip: true, cwd: root, file, portable: true, follow: false, noDirRecurse: true }, safe);
  const bytes = statSync(file).size;
  if (bytes > max) {
    rmSync(dir, { recursive: true, force: true });
    throw new CliError(`the packed folder is ${(bytes / 1024 / 1024).toFixed(1)} MB, more than ${max / 1024 / 1024} MB; exclude build output and large files in .figalaignore`, EXIT.usage);
  }
  const h = createHash("sha256");
  for await (const c of createReadStream(file)) h.update(c as Buffer);
  return { file, dir, bytes, sha256: h.digest("hex"), files: safe.length, skipped };
}
