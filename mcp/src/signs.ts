// What a folder or a repository needs before its first page works: a Postgres database, and the command that makes its tables. One
// rule for every way in: `figala init` and `figala deploy` read the folder on the user's machine, the platform reads the repository on
// GitHub (git connect, connect_git, the dashboard). It reads manifests and the names in folders, never a .env file.
//
// Why it exists: an app that came from another platform had its migration in that platform's settings. Here it went live without a
// single table, and its first page answered 500.

/** A folder or a repository. `list` gives the names in a folder ("" is the root), a folder's name ends with "/"; a missing one is empty. */
export interface Source { list(dir: string): Promise<string[]>; read(path: string): Promise<string | null> }

export interface ProjectSigns {
  /** The app talks to Postgres; `from` is what shows it ("pg in package.json"). */
  database: { from: string } | null;
  /**
   * The command that makes the tables. `sure`: it can be set without asking, everything it needs is in the image. Not sure: an own
   * Dockerfile may leave its files or its program out, so it is only a suggestion.
   */
  migration: { command: string; from: string; sure: boolean } | null;
  /** What makes the tables already, when the app does it at its start ("the start script"): no command is needed then. */
  migrates_at_start: string | null;
  /** SQL migrations that no command was found for. */
  sql_folder: string | null;
  health: { path: string; from: string } | null;
}
export const NO_SIGNS: ProjectSigns = { database: null, migration: null, migrates_at_start: null, sql_folder: null, health: null };

/** A command that makes or updates tables, wherever it stands (a start script, an entrypoint, a Dockerfile). */
const MIGRATES = /\bmigrat|\bmigral|\bdb[: _-]?push\b|\bdb:prepare\b|\balembic\s+upgrade\b|\bschema:update\b/i;
/** The name of a script that migrates, in the languages our users name them: db:migrate, migrate:deploy, dbMigrate, db:migral, migrar. */
const MIGRATE_NAME = /(?:^|[:._-])(?:migrat(?:e|ion|ions)|migral\w*|migracio\w*|migrar|migrer|migrieren)(?:$|[:._-])/i;
const PUSH_NAME = /^(?:(?:db|prisma|drizzle|schema)[:._-](?:push|sync)|push[:._-](?:db|schema))$/i;
/** The same word in a script that does something else with migrations, or is for the developer's own machine. */
const OTHER_NAME = /(?:^|[:._-])(?:dev|create|new|make|add|gen|generate|down|rollback|revert|undo|redo|reset|drop|status|check|list|tests?|e2e|studio|seed|fresh|refresh|local|docker|diff|resolve|watch|init|baseline|squash|lint|validate|fix|staging|preview|types?)(?:$|[:._-])/i;
const OTHER_BODY = /\bmigrate\s+(?:dev|reset)\b|\bgenerate\b|\bdotenv\b|\benv-cmd\b|--env-file[= ]|\bdocker\b|\bsupabase\b|\bwrangler\b|\bturso\b|\blocalhost\b|127\.0\.0\.1|(?:^|[\s/])\.env\b/i;
/** Between several candidates: the one made for production first, then the shortest name. */
const PRODUCTION_NAME = /(?:^|[:._-])(?:deploy|prod|production|latest|up)(?:$|[:._-])/i;

const NODE_DRIVERS = ["pg", "postgres", "pg-promise", "pg-native", "slonik", "@prisma/adapter-pg", "@payloadcms/db-postgres"];
const PYTHON_DRIVERS = ["psycopg", "psycopg2", "psycopg2-binary", "psycopg-binary", "asyncpg", "pg8000"];
/** Other languages: the file, and how the Postgres driver looks in it. */
const OTHER_DRIVERS: Array<[string, RegExp]> = [
  ["Gemfile", /^\s*gem\s+["']pg["']/m], ["composer.json", /"ext-(?:pdo_)?pgsql"/], ["go.mod", /github\.com\/(?:jackc\/pgx|lib\/pq|uptrace\/bun\/driver\/pgdriver)|gorm\.io\/driver\/postgres/],
  ["mix.exs", /:postgrex\b/], ["pom.xml", /<groupId>org\.postgresql<\/groupId>/], ["build.gradle", /org\.postgresql:postgresql/], ["build.gradle.kts", /org\.postgresql:postgresql/],
  ["Cargo.toml", /^\s*(?:tokio-postgres|postgres)\b|^\s*(?:sqlx|diesel|sea-orm)\b.*postgres/m],
];
const HEALTH_NAME = /^(?:health|healthz|healthcheck|egeszseg|livez|readyz)$/;
const HEALTH_ROUTE = /["'`](\/(?:api\/)?(?:health|healthz|healthcheck|egeszseg|livez|readyz))["'`]/;

const json = (t: string | null): any => { try { return t === null ? null : JSON.parse(t); } catch { return null; } };
const isFile = (names: string[], re: RegExp) => names.find((n) => !n.endsWith("/") && re.test(n)) ?? null;
/** The lines of a Dockerfile or a shell script without its comments: a comment often says how the other platform migrated. */
const code = (t: string) => t.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
/** `node scripts/migrate.mjs`: it runs in any image that has the file, without npm and without package.json. */
const PLAIN_NODE = /^node\s+(?:\.\/)?([\w./-]+\.[cm]?js)((?:\s+[\w./:=@-]+)*)$/;

/** Does the last stage of the Dockerfile hold this file: the whole folder is copied, or its folder, or the file. */
function inImage(dockerfile: string, file: string): boolean {
  const lines = code(dockerfile).replace(/\\\n/g, " ").split("\n"), last = lines.slice(lines.findLastIndex((l) => /^\s*FROM\s/i.test(l)) + 1);
  const parts = file.split("/");
  return last.some((l) => {
    const m = /^\s*(?:COPY|ADD)\s+(.+)$/i.exec(l);
    if (!m) return false;
    const from = m[1]!.replace(/[[\]",]/g, " ").split(/\s+/).filter((x) => x && !x.startsWith("--")).slice(0, -1).map((x) => x.replace(/^\.?\/+/, "").replace(/\/+$/, ""));
    // `.`; `scripts`; `/app/scripts` and `/app` of an earlier stage.
    return from.some((x) => x === "" || x === "." || parts.some((_, i) => { const p = parts.slice(0, i + 1).join("/"); return x === p || x.endsWith(`/${p}`); }) || (/--from=/.test(m[1]!) && /^(?:app|usr\/src\/app|src|code|workspace|build)$/.test(x)));
  });
}

/** The release command of another platform's file: the user said it once, it stays the same here. */
async function releaseCommand(s: Source, root: string[]): Promise<{ command: string; from: string } | null> {
  const files: Array<[string, (t: string) => string | null | undefined, string]> = [
    ["Procfile", (t) => /^release:\s*(.+)$/m.exec(t)?.[1], "the release line of the Procfile"],
    ["fly.toml", (t) => /^\s*release_command\s*=\s*(["'])(.+)\1/m.exec(t)?.[2], "release_command in fly.toml"],
    ["railway.toml", (t) => /^\s*preDeployCommand\s*=\s*\[?\s*(["'])(.+?)\1/m.exec(t)?.[2], "preDeployCommand in railway.toml"],
    ["railway.json", (t) => { const c = json(t)?.deploy?.preDeployCommand; return typeof c === "string" ? c : Array.isArray(c) && c.every((x) => typeof x === "string") ? c.join(" && ") : null; }, "preDeployCommand in railway.json"],
    ["render.yaml", (t) => /^\s*preDeployCommand:\s*(["']?)(.+?)\1\s*$/m.exec(t)?.[2], "preDeployCommand in render.yaml"],
  ];
  for (const [file, find, from] of files) {
    if (!root.includes(file)) continue;
    const command = find((await s.read(file)) ?? "")?.trim();
    if (command && command.length <= 500) return { command, from };
  }
  return null;
}

/** The script of package.json that migrates, by its name; null when only developer scripts are there. */
export function migrationScript(scripts: Record<string, unknown>): { name: string; body: string } | null {
  const plain = (n: string) => n.replace(/([a-z])([A-Z])/g, "$1:$2");
  const all = Object.entries(scripts).flatMap(([name, body]) => {
    const n = plain(name);
    if (typeof body !== "string" || !body.trim() || OTHER_NAME.test(n) || OTHER_BODY.test(body) || /^(?:pre|post)/.test(name) && String(name).replace(/^(?:pre|post)/, "") in scripts) return [];
    const kind = MIGRATE_NAME.test(n) ? 0 : PUSH_NAME.test(n) ? 1 : null;
    return kind === null ? [] : [{ name, body: body.trim(), rank: [kind, PRODUCTION_NAME.test(n) ? 0 : 1, name.length] as const }];
  });
  const best = all.sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1] || a.rank[2] - b.rank[2])[0];
  return best ? { name: best.name, body: best.body } : null;
}

/** The migration tool's own command, when no script names one. */
async function toolCommand(s: Source, root: string[], deps: Set<string>, prismaMigrations: boolean | null): Promise<{ command: string; from: string } | null> {
  if (prismaMigrations !== null) return prismaMigrations ? { command: "npx prisma migrate deploy", from: "prisma/migrations" } : { command: "npx prisma db push", from: "prisma/schema.prisma" };
  const drizzle = deps.has("drizzle-kit") ? isFile(root, /^drizzle\.config\.(?:[cm]?[jt]s|json)$/) : null;
  if (drizzle) {
    const text = (await s.read(drizzle)) ?? "", out = (/["']?\bout["']?\s*:\s*["'`]([^"'`]+)["'`]/.exec(text)?.[1] ?? "drizzle").replace(/^\.\/|\/+$/g, "");
    if (!/dialect["']?\s*:\s*["'`](?:sqlite|turso|mysql|singlestore|gel)/.test(text) && (await s.list(out)).some((n) => n === "meta/" || n.endsWith(".sql"))) return { command: "npx drizzle-kit migrate", from: `${drizzle} and ${out}/` };
  }
  if (deps.has("knex") && isFile(root, /^knexfile\.[cm]?[jt]s$/) && root.includes("migrations/")) return { command: "npx knex migrate:latest", from: "the knexfile and migrations/" };
  if (deps.has("node-pg-migrate") && root.includes("migrations/")) return { command: "npx node-pg-migrate up", from: "node-pg-migrate and migrations/" };
  if (deps.has("sequelize-cli") && (root.includes("migrations/") || root.includes(".sequelizerc"))) return { command: "npx sequelize-cli db:migrate", from: "sequelize-cli and its migrations" };
  return null;
}

/** A folder with .sql migrations that no command was found for: the user has to say how they run. */
async function sqlFolder(s: Source, root: string[]): Promise<string | null> {
  const names = root.filter((n) => /^(?:migrations?|migraciok|migraciones|drizzle|sql|db|database|schema)\/$/i.test(n)).map((n) => n.slice(0, -1)).slice(0, 4);
  for (const n of names) {
    const inside = await s.list(n);
    if (inside.some((f) => f.endsWith(".sql"))) return `${n}/`;
    if (inside.includes("migrations/") && (await s.list(`${n}/migrations`)).some((f) => f.endsWith(".sql"))) return `${n}/migrations/`;
  }
  return null;
}

async function health(s: Source, root: string[], start: string): Promise<ProjectSigns["health"]> {
  const src = root.includes("src/") ? await s.list("src") : [];
  // Next.js: app/api/health/route.ts, pages/api/health.ts.
  for (const base of [...(root.includes("app/") ? ["app"] : []), ...(src.includes("app/") ? ["src/app"] : [])]) {
    const n = (await s.list(`${base}/api`)).find((x) => x.endsWith("/") && HEALTH_NAME.test(x.slice(0, -1)));
    if (n) return { path: `/api/${n.slice(0, -1)}`, from: `${base}/api/${n}` };
  }
  for (const base of [...(root.includes("pages/") ? ["pages"] : []), ...(src.includes("pages/") ? ["src/pages"] : [])]) {
    const f = (await s.list(`${base}/api`)).find((x) => HEALTH_NAME.test(x.replace(/\.[cm]?[jt]sx?$/, "")));
    if (f) return { path: `/api/${f.replace(/\.[cm]?[jt]sx?$/, "")}`, from: `${base}/api/${f}` };
  }
  // A server in one file: the route is in the file that starts.
  const file = PLAIN_NODE.exec(start)?.[1] ?? ["main.py", "app.py"].find((f) => root.includes(f));
  const route = file ? HEALTH_ROUTE.exec((await s.read(file).catch(() => null)) ?? "")?.[1] : null;
  return route ? { path: route, from: file! } : null;
}

export async function projectSigns(s: Source): Promise<ProjectSigns> {
  const root = await s.list("");
  if (!root.length) return NO_SIGNS;
  const get = (f: string) => (root.includes(f) ? s.read(f) : Promise.resolve(null));
  const [pkgText, dockerfile, req, pyproject] = await Promise.all([get("package.json"), get("Dockerfile"), get("requirements.txt"), get("pyproject.toml")]);
  const pkg = json(pkgText), scripts: Record<string, unknown> = pkg?.scripts ?? {};
  const deps = new Set(Object.keys({ ...pkg?.dependencies, ...pkg?.devDependencies }));
  const python = new Set([...`${req ?? ""}\n${pyproject ?? ""}`.matchAll(/^[\s"']*([A-Za-z][A-Za-z0-9._-]*)/gm)].map((m) => m[1]!.toLowerCase()));

  // Prisma names its database in the schema; a schema outside prisma/ stays unknown.
  const prisma = deps.has("prisma") || deps.has("@prisma/client") ? (root.includes("prisma/") ? await s.list("prisma") : []) : [];
  const provider = prisma.includes("schema.prisma") ? /datasource\s+\w+\s*\{[^}]*?provider\s*=\s*"(\w+)"/s.exec((await s.read("prisma/schema.prisma")) ?? "")?.[1] ?? null : null;
  const otherDatabase = (provider !== null && !/^(?:postgresql|postgres|cockroachdb)$/.test(provider)) || (["better-sqlite3", "@libsql/client", "mysql2", "mysql", "mongodb", "mongoose"].some((d) => deps.has(d)) && !NODE_DRIVERS.some((d) => deps.has(d)));

  let database: ProjectSigns["database"] = null;
  const node = NODE_DRIVERS.find((d) => deps.has(d)), py = PYTHON_DRIVERS.find((d) => python.has(d));
  if (provider && !otherDatabase) database = { from: "prisma/schema.prisma" };
  else if (node && !(provider && otherDatabase)) database = { from: `${node} in package.json` };
  else if (py) database = { from: `${py} in ${new RegExp(`^[\\s"']*${py}\\b`, "mi").test(req ?? "") ? "requirements.txt" : "pyproject.toml"}` };
  else for (const [file, re] of OTHER_DRIVERS) if (root.includes(file) && re.test((await s.read(file)) ?? "")) { database = { from: file }; break; }

  // `start: "npm run serve"` counts as the script it points to; `prestart` runs before it.
  const target = /^(?:npm|pnpm|yarn|bun)(?: run)? ([\w:-]+)$/.exec(String(scripts.start ?? ""))?.[1];
  const start = String((target && scripts[target]) ?? scripts.start ?? "");
  const signs: ProjectSigns = { ...NO_SIGNS, database, health: await health(s, root, start) };

  const release = await releaseCommand(s, root);
  if (release) return { ...signs, migration: { ...release, sure: true } };

  // Something migrates at the start already. A Dockerfile brings its own start, so the start script counts only when it calls it.
  const entry = dockerfile === null ? null : isFile(root, /^(?:docker-)?(?:entrypoint|start)\.sh$/);
  const dockerStart = dockerfile === null ? "" : code(dockerfile).split("\n").filter((l) => /^\s*(?:CMD|ENTRYPOINT)\b/i.test(l)).join("\n");
  if (dockerfile !== null && (MIGRATES.test(dockerStart) || (entry && MIGRATES.test(code((await s.read(entry)) ?? ""))))) return { ...signs, migrates_at_start: MIGRATES.test(dockerStart) ? "the Dockerfile" : entry };
  if ((dockerfile === null || /\bstart\b/.test(dockerStart)) && [start, scripts.prestart].some((x) => MIGRATES.test(String(x ?? "")))) return { ...signs, migrates_at_start: "the start script" };
  // Laravel migrates before it serves (Railpack's own start command); Django without a Postgres driver has its SQLite file in the container.
  const django = root.includes("manage.py") && python.has("django");
  if (dockerfile === null && (root.includes("artisan") || (django && !database))) return { ...signs, migrates_at_start: root.includes("artisan") ? "Laravel's start" : "Django's start" };
  if (otherDatabase && !database) return signs;

  const script = migrationScript(scripts);
  if (script) {
    const plain = PLAIN_NODE.exec(script.body);
    const run = root.includes("bun.lock") || root.includes("bun.lockb") ? "bun run" : dockerfile === null && root.includes("pnpm-lock.yaml") ? "pnpm" : dockerfile === null && root.includes("yarn.lock") ? "yarn" : "npm run";
    return { ...signs, migration: { command: plain ? script.body : `${run} ${script.name}`, from: `the ${script.name} script in package.json`, sure: dockerfile === null || (!!plain && inImage(dockerfile, plain[1]!)) } };
  }
  const tool = pkg ? await toolCommand(s, root, deps, prisma.includes("schema.prisma") && provider !== null ? prisma.includes("migrations/") : null) : null;
  if (tool) return { ...signs, migration: { ...tool, sure: dockerfile === null } };
  const other = django ? { command: "python manage.py migrate --noinput", from: "manage.py" }
    : root.includes("alembic.ini") ? { command: "alembic upgrade head", from: "alembic.ini" }
    : root.includes("Gemfile") && root.includes("db/") && /^\s*gem\s+["']rails["']/m.test((await s.read("Gemfile")) ?? "") && (await s.list("db")).includes("migrate/") ? { command: "bundle exec rails db:prepare", from: "db/migrate" }
    : root.includes("composer.json") && root.includes("migrations/") && /doctrine\/doctrine-migrations-bundle/.test((await s.read("composer.json")) ?? "") ? { command: "php bin/console doctrine:migrations:migrate --no-interaction", from: "migrations/" }
    : null;
  if (other) return { ...signs, migration: { ...other, sure: dockerfile === null } };
  return { ...signs, sql_folder: await sqlFolder(s, root) };
}

/** What the project has already, next to what the code shows. */
export interface SetUp {
  /** The service gets a DATABASE_URL. */
  database_url: boolean;
  /** Its pre-deploy command. */
  predeploy: string | null;
  /** A figala.toml describes the service: a setting made elsewhere is gone with the next push, so the change belongs in the file. */
  config_file?: boolean;
}
const shell = (c: string) => (c.includes('"') || c.includes("$") || c.includes("`") ? `'${c.replaceAll("'", "'\\''")}'` : `"${c}"`);
const HOW = {
  cli: { database: "create it with `figala db create`, then `figala redeploy`", predeploy: (c: string) => `\`figala redeploy --predeploy ${shell(c)}\`` },
  mcp: { database: "call add_database, then deploy with redeploy true", predeploy: (c: string) => `call deploy with redeploy true and predeploy ${JSON.stringify(c)}` },
};

/** What is still missing before the first page can work, each with its fix; empty when everything the code asks for is there. */
export function signNotes(s: ProjectSigns, has: SetUp, client: keyof typeof HOW): string[] {
  const notes: string[] = [], how = HOW[client];
  const run = (c: string) => (has.config_file ? `add predeploy = ${JSON.stringify(c)} to the service in figala.toml, then deploy again` : how.predeploy(c));
  if (s.database && !has.database_url) notes.push(`The code talks to Postgres (${s.database.from}), and the service has no DATABASE_URL: ${how.database}.`);
  if (has.predeploy || s.migrates_at_start) return notes;
  if (s.migration) {
    notes.push(s.migration.sure
      ? `The tables are made by \`${s.migration.command}\` (${s.migration.from}), and nothing runs it here: ${run(s.migration.command)}.`
      : `The tables are made by \`${s.migration.command}\` (${s.migration.from}). It was not set, because the app has its own Dockerfile and the image has to contain that command: if it does, ${run(s.migration.command)}.`);
  } else if (s.sql_folder && s.database) notes.push(`${s.sql_folder} holds SQL migrations, and no command that runs them was found: ${run("<your migration command>")}.`);
  return notes;
}
