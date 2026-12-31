// `figala init`: what the folder looks like (framework, runtime, commands, Postgres, migration), the project name rules, and
// the figala.toml text. Reads only manifests, never .env files.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ProjectSigns } from "@figala/mcp/signs";
import { folderSigns } from "./signs.ts";

// A program that answers no HTTP requests: a chat bot is a worker, unless the app has a web framework too.
const BOTS = ["discord.js", "telegraf", "grammy", "node-telegram-bot-api", "@slack/bolt", "discord.py", "py-cord", "python-telegram-bot", "aiogram", "pytelegrambotapi", "slack-bolt"];
// A development or preview server in the start script: Figala serves the built site instead, so it is not the start command.
const DEV_SERVER = /^(?:cross-env )?(?:[A-Z_][A-Z0-9_]*=\S* )*(?:npx )?(?:vite(?: (?:dev|serve|preview))?|astro(?: (?:dev|start|preview))?|ng (?:serve|s)|(?:react-scripts|craco|react-app-rewired) start|docusaurus (?:start|serve)|gatsby (?:develop|serve|start)|(?:@11ty\/)?eleventy|hexo (?:server|s)|(?:vitepress|vuepress(?:-vite|-webpack)?) (?:dev|preview|serve)|nuxt (?:dev|preview))(?: [^;&|]*)?$/;
const NODE_FRAMEWORKS = [
  // The first match wins: meta-frameworks before the libraries they are built on.
  { dep: "next", framework: "nextjs", type: "web", port: 3000 },
  { dep: "nuxt", framework: "nuxt", type: "web", port: 3000 },
  { dep: "@react-router/node", framework: "react-router", type: "web", port: 3000 },
  { dep: "@remix-run/node", framework: "remix", type: "web", port: 3000 },
  { dep: "@sveltejs/kit", framework: "sveltekit", type: "web", port: 3000 },
  { dep: "@tanstack/react-start", framework: "tanstack-start", type: "web", port: 3000 },
  { dep: "@astrojs/node", framework: "astro", type: "web", port: 3000 },
  { dep: "astro", framework: "astro", type: "static" },
  { dep: "@docusaurus/core", framework: "docusaurus", type: "static" },
  { dep: "gatsby", framework: "gatsby", type: "static" },
  { dep: "@11ty/eleventy", framework: "eleventy", type: "static" },
  { dep: "hexo", framework: "hexo", type: "static" },
  { dep: "@angular/ssr", framework: "angular", type: "web", port: 3000 },
  { dep: "@angular/core", framework: "angular", type: "static" },
  { dep: "@nestjs/core", framework: "nestjs", type: "web", port: 3000 },
  { dep: "hono", framework: "hono", type: "web", port: 3000 },
  { dep: "fastify", framework: "fastify", type: "web", port: 3000 },
  { dep: "express", framework: "express", type: "web", port: 3000 },
  { dep: "react-scripts", framework: "create-react-app", type: "static" },
  { dep: "vite", framework: "vite", type: "static" },
  // After the app frameworks: a library or an app often has its documentation next to it.
  { dep: "vitepress", framework: "vitepress", type: "static" },
  { dep: "vuepress", framework: "vuepress", type: "static" },
] as const;
const PYTHON_FRAMEWORKS = [
  { dep: "django", framework: "django", type: "web", port: 8000 },
  { dep: "fastapi", framework: "fastapi", type: "web", port: 8000 },
  { dep: "flask", framework: "flask", type: "web", port: 8000 },
] as const;
const LOCKFILES: Array<[string, string]> = [["pnpm-lock.yaml", "pnpm"], ["yarn.lock", "yarn"], ["bun.lock", "bun"], ["bun.lockb", "bun"], ["package-lock.json", "npm"]];

export interface Detected {
  runtime: "node" | "python" | null; framework: string | null; type: "web" | "static" | "worker"; port: number | null;
  packageManager: string | null; start: string | null; build: string | null; wantsPostgres: boolean; packageName: string | null; dockerfile: boolean;
  /** The migration, the health route and what shows the database (the rule every way in shares). */
  signs: ProjectSigns;
}
type App = Omit<Detected, "signs" | "wantsPostgres">;

const readJson = (p: string): any => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } };

function pythonDependencies(dir: string): Set<string> {
  const names = new Set<string>();
  for (const f of ["requirements.txt", "pyproject.toml"]) {
    const p = join(dir, f);
    if (!existsSync(p)) continue;
    for (const m of readFileSync(p, "utf8").matchAll(/^[\s"']*([A-Za-z][A-Za-z0-9._-]*)/gm)) names.add(m[1]!.toLowerCase());
  }
  return names;
}

/** The port of the last EXPOSE line in the Dockerfile (`EXPOSE 8080/tcp`); null without one, or when it is a variable. */
function exposedPort(dir: string): number | null {
  const p = join(dir, "Dockerfile");
  if (!existsSync(p)) return null;
  const port = Number([...readFileSync(p, "utf8").matchAll(/^[ \t]*EXPOSE[ \t]+(\d{1,5})(?:\/tcp)?\b/gim)].at(-1)?.[1] ?? 0);
  return port >= 1 && port <= 65535 ? port : null;
}

export async function detectProject(dir: string): Promise<Detected> {
  const signs = await folderSigns(dir);
  return { ...detectType(dir), wantsPostgres: signs.database !== null, signs };
}

function detectType(dir: string): App {
  const r = detectApp(dir);
  if (!r.dockerfile) return r;
  // A static site in a Dockerfile runs its own server, so it is a web service. A bot stays a worker unless the image exposes a port.
  const port = exposedPort(dir);
  return { ...r, type: r.type === "worker" && port === null ? "worker" : "web", port: port ?? r.port };
}

function detectApp(dir: string): App {
  const r: App = { runtime: null, framework: null, type: "web", port: null, packageManager: null, start: null, build: null,
    packageName: null, dockerfile: existsSync(join(dir, "Dockerfile")) };
  const pkg = readJson(join(dir, "package.json"));
  if (pkg) {
    const deps = { ...pkg.dependencies, ...pkg.devDependencies } as Record<string, string>;
    r.runtime = "node";
    r.packageName = typeof pkg.name === "string" ? pkg.name : null;
    r.packageManager = LOCKFILES.find(([f]) => existsSync(join(dir, f)))?.[1] ?? "npm";
    const run = r.packageManager === "npm" ? "npm run" : r.packageManager;
    const known = NODE_FRAMEWORKS.find(({ dep }) => dep in deps);
    if (known) { r.framework = known.framework; r.type = known.type; r.port = "port" in known ? known.port : null; }
    if (pkg.scripts?.build) r.build = `${run} build`;
    if (!known && BOTS.some((n) => n in deps)) r.type = "worker";
    // `start: "npm run dev"` counts as the script it points to.
    const target = /^(?:npm|pnpm|yarn|bun)(?: run)? ([\w:-]+)$/.exec(String(pkg.scripts?.start ?? ""))?.[1];
    const script = String((target && pkg.scripts?.[target]) ?? pkg.scripts?.start ?? "");
    if (pkg.scripts?.start && !DEV_SERVER.test(script)) r.start = r.packageManager === "npm" ? "npm start" : `${run} start`;
    return r;
  }
  const py = pythonDependencies(dir);
  if (py.size) {
    r.runtime = "python";
    const known = PYTHON_FRAMEWORKS.find(({ dep }) => py.has(dep));
    if (known) { r.framework = known.framework; r.type = known.type; r.port = known.port; }
    if (!known && BOTS.some((n) => py.has(n))) r.type = "worker";
  }
  return r;
}

const RESERVED = new Set(["www", "api", "app", "admin", "status", "mail", "db", "cdn", "cname", "docs", "figala", "getfigala"]);
const SHAPE = /^[a-z](?:[a-z0-9-]*[a-z0-9])?$/;

/** The problems of a project name (empty: acceptable). The platform checks again; this is for an early, clear message. */
export function projectNameProblems(name: string): string[] {
  const p: string[] = [];
  if (name.length < 3 || name.length > 24) p.push("must be 3 to 24 characters");
  if (!SHAPE.test(name)) p.push("may use a-z, 0-9 and -, must start with a letter and not end with -");
  if (name.includes("--")) p.push("must not contain --");
  if (RESERVED.has(name)) p.push("is a reserved name");
  return p;
}

/** The closest valid project name to a folder or package name, or null. */
export function suggestProjectName(raw: string): string | null {
  const c = String(raw).replace(/^@[^/]+\//, "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-").replace(/-{2,}/g, "-").replace(/^[^a-z]+/, "").slice(0, 24).replace(/-+$/, "");
  return projectNameProblems(c).length === 0 ? c : null;
}

const q = (v: string) => JSON.stringify(v); // JSON string escaping is valid for TOML basic strings

export function renderToml(project: string, f: Detected): string {
  const name = f.type === "worker" ? "bot" : "web";
  const lines = [
    "# Generated by figala init. Detection is a suggestion: check this file before you commit it.",
    "# Secrets do not belong here; set them with `figala env set` instead.",
    `project = ${q(project)}`, "", `[services.${name}]`, `type = ${q(f.type)}`, ...(f.type === "worker" ? [] : ["primary = true"]),
  ];
  // With a Dockerfile the image brings its own build and start commands.
  if (f.dockerfile) lines.push('dockerfile = "Dockerfile"');
  if (f.build && !f.dockerfile) lines.push(`build = ${q(f.build)}`);
  if (f.start && !f.dockerfile && f.type !== "static") lines.push(`start = ${q(f.start)}`);
  if (f.port && f.type !== "static") lines.push(`port = ${f.port}`);
  if (f.signs.health && f.type === "web") lines.push(`health = ${q(f.signs.health.path)}`);
  // Without it the app goes live with an empty database. What is not sure stays a comment: the user decides.
  const m = f.signs.migration;
  if (m?.sure) lines.push(`predeploy = ${q(m.command)}`);
  else if (m) lines.push(`# Makes the tables (${m.from}). Turn it on if your image contains this command:`, `# predeploy = ${q(m.command)}`);
  else if (f.signs.sql_folder && f.wantsPostgres) lines.push(`# ${f.signs.sql_folder} holds SQL migrations. Write the command that runs them, or the app starts without tables:`, '# predeploy = "<command>"');
  if (f.wantsPostgres) lines.push("", `[services.${name}.env]`, 'DATABASE_URL = "${{db.DATABASE_URL}}"', "", "[databases.db]", 'engine = "postgres"');
  return `${lines.join("\n")}\n`;
}
