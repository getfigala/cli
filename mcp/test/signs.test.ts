// What a folder or a repository needs: the database and the migration command, from its manifests and folder names.
import { describe, expect, it } from "vitest";
import { migrationScript, NO_SIGNS, projectSigns, signNotes, type Source } from "../src/signs.ts";

/** A folder from its files: "drizzle/0000_a.sql" makes the drizzle/ folder too. */
export function folder(files: Record<string, string | object>): Source {
  const text = Object.fromEntries(Object.entries(files).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]));
  return {
    list: async (dir) => [...new Set(Object.keys(text).filter((f) => !dir || f.startsWith(`${dir}/`)).map((f) => { const r = dir ? f.slice(dir.length + 1) : f, i = r.indexOf("/"); return i < 0 ? r : r.slice(0, i + 1); }))],
    read: async (p) => text[p] ?? null,
  };
}
const pkg = (deps: string[], scripts: Record<string, string> = {}) => ({ dependencies: Object.fromEntries(deps.map((d) => [d, "^1"])), scripts });
const of = (files: Record<string, string | object>) => projectSigns(folder(files));

describe("the migration script by its name", () => {
  const name = (s: Record<string, string>) => migrationScript(s)?.name ?? null;
  it("finds the common names, in other languages too, and the production one first", () => {
    for (const n of ["db:migrate", "migrate", "db:migral", "migrate:deploy", "dbMigrate", "migration:run", "db-migrate", "migrar", "prisma:migrate"]) expect(name({ dev: "next dev", [n]: "node migrate.js" }), n).toBe(n);
    expect(name({ "db:migrate": "drizzle-kit migrate", "db:migrate:prod": "node scripts/migrate.mjs", "db:push": "drizzle-kit push" })).toBe("db:migrate:prod");
    expect(name({ "db:push": "prisma db push" })).toBe("db:push");
    expect(name({ "db:push": "drizzle-kit push", "db:migrate": "drizzle-kit migrate" })).toBe("db:migrate");
  });
  it("leaves out what makes, undoes or checks migrations, and what is for the developer's machine", () => {
    for (const [n, b] of [["migrate:create", "x"], ["migrate:down", "x"], ["db:migrate:reset", "x"], ["migration:generate", "x"], ["db:migrate:dev", "x"], ["db:migrate", "prisma migrate dev"], ["db:migrate", "dotenv -e .env.local -- prisma migrate deploy"],
      ["db:migrate", "wrangler d1 migrations apply db"], ["db:migrate", "node --env-file=.env migrate.js"], ["db:seed", "node seed.js"], ["emigrate-users", "x"], ["build", "next build"]] as const) expect(name({ [n]: b }), `${n}: ${b}`).toBeNull();
    expect(name({ migrate: "node m.js", premigrate: "echo" })).toBe("migrate");
  });
});

describe("what a repository needs", () => {
  it("the app of the case study: pg, a migration script with a Hungarian name, an own Dockerfile that has the file", async () => {
    const files = { "package.json": pkg(["pg", "next", "drizzle-orm"], { start: "next start", "db:migral": "node scripts/migral.mjs" }), "drizzle/0000_a.sql": "create table termekek ();", "scripts/migral.mjs": "", "src/app/api/egeszseg/route.ts": "" };
    expect(await of(files)).toEqual({ database: { from: "pg in package.json" }, migration: { command: "node scripts/migral.mjs", from: "the db:migral script in package.json", sure: true }, migrates_at_start: null, sql_folder: null, health: { path: "/api/egeszseg", from: "src/app/api/egeszseg/" } });
    // The comment of the Dockerfile says how the other platform migrated: that is not the app migrating at its start.
    const Dockerfile = "FROM node:24 AS build\nCOPY . .\nRUN npm run build\nFROM node:24-slim\nWORKDIR /app\n# the platform runs this after the deployment: node scripts/migral.mjs\nCOPY --from=build /app/.next/standalone ./\nCOPY --from=build /app/scripts ./scripts\nCMD [\"node\", \"server.js\"]\n";
    expect((await of({ ...files, Dockerfile })).migration).toMatchObject({ command: "node scripts/migral.mjs", sure: true });
    // Without the file in the last stage it is only a suggestion.
    expect((await of({ ...files, Dockerfile: Dockerfile.replace("COPY --from=build /app/scripts ./scripts\n", "") })).migration).toMatchObject({ sure: false });
    // npm may be missing from an own image, and the program of the script too.
    expect((await of({ ...files, "package.json": pkg(["pg"], { "db:migrate": "drizzle-kit migrate" }), Dockerfile })).migration).toEqual({ command: "npm run db:migrate", from: "the db:migrate script in package.json", sure: false });
  });
  it("the package manager of the lockfile runs the script", async () => {
    const p = { "package.json": pkg(["postgres"], { "db:migrate": "drizzle-kit migrate" }) };
    expect((await of(p)).migration?.command).toBe("npm run db:migrate");
    expect((await of({ ...p, "pnpm-lock.yaml": "" })).migration?.command).toBe("pnpm db:migrate");
    expect((await of({ ...p, "yarn.lock": "" })).migration?.command).toBe("yarn db:migrate");
    expect((await of({ ...p, "bun.lock": "" })).migration?.command).toBe("bun run db:migrate");
  });
  it("an app that migrates at its start needs no command", async () => {
    const m = async (files: Record<string, string | object>) => { const r = await of(files); return [r.migrates_at_start, r.migration]; };
    expect(await m({ "package.json": pkg(["pg"], { start: "prisma migrate deploy && next start", "db:migrate": "prisma migrate deploy" }) })).toEqual(["the start script", null]);
    expect(await m({ "package.json": pkg(["pg"], { start: "npm run serve", serve: "node migrate.js && node server.js" }) })).toEqual(["the start script", null]);
    expect(await m({ "package.json": pkg(["pg"], { prestart: "npm run db:migrate", start: "node server.js", "db:migrate": "node m.js" }) })).toEqual(["the start script", null]);
    expect(await m({ "package.json": pkg(["pg"], { "db:migrate": "node m.js" }), Dockerfile: "FROM node:24\nCOPY . .\nCMD npx prisma migrate deploy && node server.js\n" })).toEqual(["the Dockerfile", null]);
    expect(await m({ "package.json": pkg(["pg"], { "db:migrate": "node m.js" }), Dockerfile: "FROM node:24\nCOPY . .\nENTRYPOINT [\"./docker-entrypoint.sh\"]\n", "docker-entrypoint.sh": "#!/bin/sh\nnpx prisma migrate deploy\nexec \"$@\"\n" })).toEqual(["docker-entrypoint.sh", null]);
    // The start script counts in an own image only when the image calls it.
    expect((await m({ "package.json": pkg(["pg"], { start: "node m.js migrate && node server.js", migrate: "node m.js" }), Dockerfile: "FROM node:24\nCOPY . .\nCMD [\"node\", \"server.js\"]\n" }))[1]).toMatchObject({ command: "node m.js", sure: true });
    expect(await m({ "composer.json": "{}", artisan: "" })).toEqual(["Laravel's start", null]);
  });
  it("the tools without a script: Prisma, Drizzle, Knex, Alembic, Django, Rails", async () => {
    const schema = (p: string) => `datasource db {\n  provider = "${p}"\n  url = env("DATABASE_URL")\n}\n`;
    expect(await of({ "package.json": pkg(["@prisma/client"]), "prisma/schema.prisma": schema("postgresql"), "prisma/migrations/1_init/migration.sql": "" })).toMatchObject({ database: { from: "prisma/schema.prisma" }, migration: { command: "npx prisma migrate deploy", sure: true } });
    expect((await of({ "package.json": pkg(["@prisma/client"]), "prisma/schema.prisma": schema("postgresql") })).migration?.command).toBe("npx prisma db push");
    expect((await of({ "package.json": pkg(["drizzle-orm", "drizzle-kit", "postgres"]), "drizzle.config.ts": 'export default { dialect: "postgresql", out: "./db/out" }', "db/out/0000_a.sql": "" })).migration?.command).toBe("npx drizzle-kit migrate");
    expect((await of({ "package.json": pkg(["knex", "pg"]), "knexfile.js": "", "migrations/1.js": "" })).migration?.command).toBe("npx knex migrate:latest");
    expect(await of({ "requirements.txt": "fastapi\nasyncpg==0.30\n", "alembic.ini": "" })).toMatchObject({ database: { from: "asyncpg in requirements.txt" }, migration: { command: "alembic upgrade head" } });
    expect(await of({ "requirements.txt": "Django==6.1\npsycopg[binary]\n", "manage.py": "" })).toMatchObject({ database: { from: "psycopg in requirements.txt" }, migration: { command: "python manage.py migrate --noinput" } });
    expect(await of({ "requirements.txt": "Django==6.1\n", "manage.py": "" })).toMatchObject({ database: null, migration: null, migrates_at_start: "Django's start" });
    expect(await of({ Gemfile: 'gem "rails"\ngem "pg"\n', "db/migrate/1.rb": "" })).toMatchObject({ database: { from: "Gemfile" }, migration: { command: "bundle exec rails db:prepare" } });
  });
  it("another database is not Postgres: no database, no command", async () => {
    expect(await of({ "package.json": pkg(["@prisma/client"]), "prisma/schema.prisma": 'datasource db {\n provider = "sqlite"\n url = "file:dev.db"\n}', "prisma/migrations/1/migration.sql": "" })).toMatchObject({ database: null, migration: null });
    expect(await of({ "package.json": pkg(["drizzle-orm", "better-sqlite3"], { "db:migrate": "drizzle-kit migrate" }) })).toMatchObject({ database: null, migration: null });
    expect((await of({ "package.json": pkg(["mongoose", "express"]) })).database).toBeNull();
  });
  it("the release command of the other platform wins", async () => {
    const p = { "package.json": pkg(["pg"], { "db:migrate": "node m.js" }) };
    expect((await of({ ...p, Procfile: "web: npm start\nrelease: npm run migrate:all\n" })).migration).toEqual({ command: "npm run migrate:all", from: "the release line of the Procfile", sure: true });
    expect((await of({ ...p, "fly.toml": '[deploy]\n  release_command = "/app/bin/migrate"\n' })).migration?.command).toBe("/app/bin/migrate");
    expect((await of({ ...p, "railway.json": { deploy: { preDeployCommand: ["npm run db:migrate"] } } })).migration?.command).toBe("npm run db:migrate");
    expect((await of({ ...p, "render.yaml": "services:\n  - type: web\n    preDeployCommand: npm run db:deploy\n" })).migration?.command).toBe("npm run db:deploy");
  });
  it("SQL migrations nobody runs are named; a server in one file gives its health path", async () => {
    expect(await of({ "package.json": pkg(["pg"], { start: "node server.mjs" }), "server.mjs": "if (u.pathname === '/api/health') ok()", "migraciok/001.sql": "" })).toMatchObject({ migration: null, sql_folder: "migraciok/", health: { path: "/api/health", from: "server.mjs" } });
    expect((await of({ "go.mod": "require github.com/jackc/pgx/v5 v5.7", "db/migrations/1.sql": "" }))).toMatchObject({ database: { from: "go.mod" }, sql_folder: "db/migrations/" });
    expect(await of({ "index.html": "" })).toMatchObject({ database: null, migration: null, sql_folder: null, health: null });
  });
});

describe("what is still missing, in the words of the client", () => {
  const app = { "package.json": pkg(["pg"], { "db:migrate": "node m.js" }) };
  it("names the command that fixes it, and nothing when everything is there", async () => {
    const s = await of(app);
    expect(signNotes(s, { database_url: false, predeploy: null }, "cli")).toEqual([
      "The code talks to Postgres (pg in package.json), and the service has no DATABASE_URL: create it with `figala db create`, then `figala redeploy`.",
      'The tables are made by `node m.js` (the db:migrate script in package.json), and nothing runs it here: `figala redeploy --predeploy "node m.js"`.']);
    expect(signNotes(s, { database_url: true, predeploy: null }, "mcp")).toEqual(['The tables are made by `node m.js` (the db:migrate script in package.json), and nothing runs it here: call deploy with redeploy true and predeploy "node m.js".']);
    expect(signNotes(s, { database_url: true, predeploy: "node m.js" }, "cli")).toEqual([]);
    expect(signNotes(NO_SIGNS, { database_url: false, predeploy: null }, "cli")).toEqual([]);
  });
  it("a figala.toml keeps the setting: the change goes into the file", async () => {
    expect(signNotes(await of(app), { database_url: true, predeploy: null, config_file: true }, "cli")[0]).toContain('add predeploy = "node m.js" to the service in figala.toml, then deploy again');
  });
  it("a command the image may not have is a suggestion; SQL files ask for the command", async () => {
    const own = await of({ ...app, "package.json": pkg(["pg"], { "db:migrate": "drizzle-kit migrate" }), Dockerfile: "FROM node:24\nCOPY dist .\nCMD node s.js\n" });
    expect(signNotes(own, { database_url: true, predeploy: null }, "cli")[0]).toMatch(/It was not set, because the app has its own Dockerfile.*if it does, `figala redeploy --predeploy "npm run db:migrate"`/);
    const sql = await of({ "package.json": pkg(["pg"], { start: "node s.js" }), "migrations/1.sql": "" });
    expect(signNotes(sql, { database_url: true, predeploy: null }, "mcp")[0]).toMatch(/^migrations\/ holds SQL migrations, and no command that runs them was found: call deploy with redeploy true and predeploy "<your migration command>"/);
  });
  it("quotes a command for the shell", () => {
    const s = { ...NO_SIGNS, migration: { command: 'sh -c "psql $DATABASE_URL -f a.sql"', from: "x", sure: true } };
    expect(signNotes(s, { database_url: true, predeploy: null }, "cli")[0]).toContain(`figala redeploy --predeploy 'sh -c "psql $DATABASE_URL -f a.sql"'`);
  });
});
