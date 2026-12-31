// `figala db`: the databases of an environment (default: production; --env <name>). The app reaches them through the
// ${{<name>.DATABASE_URL}} reference; `db shell` and `db connect` (through a tunnel) come with the tunnel service.
//
//   figala db [list]
//   figala db create [--name db] [--engine postgres|mariadb|valkey] [--version n] [--extension x …] [--no-wait]
//   figala db status [name]
//   figala db query [name] "<sql>" [--param v …] [--limit n] [--write | --restore <id>]   read-only by default; --write asks
//                                                      first (admin); --restore looks at the copy of a ready restore
//   figala db backups [name]
//   figala db restore [name] [--to <RFC 3339 time> | --backup <id>]   a new cluster from the backup; the old one lives until the swap
//   figala db restores [name]
//   figala db swap <restore id>                        the restored cluster becomes the database; asks first
//   figala db cancel <restore id>                      drops the restored copy; the database in use does not change
//   figala db ca [name] [--out file]                   the cluster's CA for verify-full
//   figala db pool on|off [name]
//   figala db public on|off [name] [--allow <cidr> …]
//   figala db share [name] --with <project> [--name n]  another project of the organization reads it (paid projects, read only)
//   figala db shares                                   who reads this project's databases, and which ones this project reads
//   figala db unshare [name] --with <project>          asks first; closes the access and removes the variable
//   figala db delete <name>                            asks first; permanent
//   figala db connect [name] [--port n]                a local port tunnelled to the database (until Ctrl-C); for an agent the
//                                                      password is printed only with --show-password
//   figala db shell [name] [-- client arguments]       psql (mariadb, valkey-cli) through the tunnel; the password goes in the
//                                                      environment, never on the command line
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Api } from "../api.ts";
import { type Ctx, confirm, pickEnvironment, projectTarget, signedIn } from "../context.ts";
import { CliError, EXIT, table, UsageError } from "../output.ts";
import { findShare, type Share } from "../shares.ts";
import { listen } from "../tunnel.ts";

export interface DbFlags { project?: string | undefined; service?: string | undefined; env?: string | undefined; name?: string | undefined; engine?: string | undefined;
  version?: string | undefined; extension: string[]; param: string[]; limit?: number | undefined; write: boolean; restore?: string | undefined; to?: string | undefined; backup?: string | undefined; out?: string | undefined;
  allow: string[]; with?: string | undefined; wait: boolean; timeoutSec: number; yes: boolean; port?: number | undefined; showPassword?: boolean }
type Db = { id: string; name: string; engine: string; version: number; status: string; status_reason: string | null; storage_gb: number; reference: string;
  internal_host: string; port: number; backup: Record<string, unknown> | null; pool: { enabled: boolean } | null; public_access: { enabled: boolean; host: string | null } | null };

async function envDatabases(ctx: Ctx, flags: DbFlags) {
  // A database belongs to the environment: a project without a service yet can have one (27th probe, 11-12).
  const { api, o } = await projectTarget(ctx, flags);
  const env = pickEnvironment(o, flags.env);
  const dbs = (await api.request<Db[]>("GET", `/v1/environments/${env.id}/databases`)).data ?? [];
  return { api, env, dbs };
}

async function pick(ctx: Ctx, flags: DbFlags, name: string | undefined) {
  const t = await envDatabases(ctx, flags);
  const d = name ? t.dbs.find((x) => x.name === name || x.id === name) : t.dbs.length === 1 ? t.dbs[0] : undefined;
  if (!d) {
    throw new CliError(name ? `no database ${name} in ${t.env.name}` : t.dbs.length ? "which database? name it" : `${t.env.name} has no database`, EXIT.usage,
      { code: "database.not_found", databases: t.dbs.map((x) => x.name), next_step: t.dbs.length ? `Databases: ${t.dbs.map((x) => x.name).join(", ")}.` : "Create one: `figala db create`." });
  }
  return { ...t, db: d };
}

async function waitReady(ctx: Ctx, api: Api, id: string, timeoutSec: number) {
  const until = Date.now() + timeoutSec * 1000;
  let last = "";
  for (;;) {
    const d = (await api.request<Db>("GET", `/v1/databases/${id}`)).data;
    if (d.status !== last) { last = d.status; ctx.out.info(`database ${d.name}: ${d.status}`); }
    if (d.status !== "creating" || Date.now() > until) return d;
    await ctx.sleep(3000);
  }
}

const view = (d: Db) => ({ id: d.id, name: d.name, engine: d.engine, version: d.version, status: d.status, storage_gb: d.storage_gb, reference: d.reference,
  pool: d.pool?.enabled ?? null, public: d.public_access?.enabled ?? null });

/** What the reader does once the share is ready. */
export const shareNext = (s: Share) => `${s.variable ? `${s.project.slug} has it in ${s.variable}` : `${s.project.slug} reads it from ${s.reference} (set a variable to that)`}; redeploy it: figala redeploy --project ${s.project.slug}.`;

type Cred = { user: string; password: string; database: string };

/** The local connection string through the tunnel. */
function localUrl(engine: string, c: Cred, port: number, withPassword: boolean) {
  const auth = `${encodeURIComponent(c.user)}${withPassword ? `:${encodeURIComponent(c.password)}` : ""}`;
  if (engine === "mariadb") return `mysql://${auth}@127.0.0.1:${port}/${c.database}`;
  if (engine === "valkey") return `redis://${auth}@127.0.0.1:${port}`;
  return `postgresql://${auth}@127.0.0.1:${port}/${c.database}?sslmode=require`;
}

/** The database client: the first one found; the password in the environment. */
function clientCommand(engine: string, c: Cred, port: number, extra: string[]): Array<{ cmd: string; args: string[]; env: Record<string, string> }> {
  if (engine === "mariadb") {
    const args = ["--host=127.0.0.1", `--port=${port}`, `--user=${c.user}`, c.database, ...extra];
    return [{ cmd: "mariadb", args, env: { MYSQL_PWD: c.password } }, { cmd: "mysql", args, env: { MYSQL_PWD: c.password } }];
  }
  if (engine === "valkey") {
    const args = ["-h", "127.0.0.1", "-p", String(port), "--user", c.user, ...extra];
    return [{ cmd: "valkey-cli", args, env: { REDISCLI_AUTH: c.password } }, { cmd: "redis-cli", args, env: { REDISCLI_AUTH: c.password } }];
  }
  return [{ cmd: "psql", args: extra, env: { PGHOST: "127.0.0.1", PGPORT: String(port), PGUSER: c.user, PGPASSWORD: c.password, PGDATABASE: c.database,
    PGSSLMODE: "require", PGAPPNAME: "figala-cli" } }];
}

/** Runs the first client that exists; its exit code. */
async function runClient(base: NodeJS.ProcessEnv, choices: ReturnType<typeof clientCommand>): Promise<number> {
  for (const c of choices) {
    const code = await new Promise<number | "missing">((resolve) => {
      const child = spawn(c.cmd, c.args, { stdio: "inherit", env: { ...base, ...c.env } });
      child.on("error", (e: NodeJS.ErrnoException) => resolve(e.code === "ENOENT" ? "missing" : 1));
      child.on("exit", (code, signal) => resolve(code ?? (signal ? 128 : 1)));
    });
    if (code !== "missing") return code;
  }
  throw new CliError(`no database client found (${choices.map((c) => c.cmd).join(" or ")})`, EXIT.usage,
    { code: "db.client_missing", next_step: `Install ${choices[0]!.cmd}, or query with \`figala db query\` (no client needed).` });
}

export async function db(ctx: Ctx, sub: string | undefined, args: string[], flags: DbFlags, tail: string[] = []) {
  switch (sub ?? "list") {
    case "connect": case "shell": {
      const { api, db: d } = await pick(ctx, flags, args[0]);
      if (d.status !== "ready") throw new CliError(`the database ${d.name} is ${d.status}`, EXIT.error, { code: "database.not_ready", next_step: `Check it: figala db status ${d.name}.` });
      const cred = (await api.request<Cred>("GET", `/v1/databases/${d.id}/credentials`)).data;
      const l = await listen({ api, dbId: d.id, env: ctx.env, out: ctx.out, ...(sub === "connect" && flags.port ? { port: flags.port } : {}) });
      try {
        if (sub === "shell") {
          const base = { ...ctx.env };
          delete base.FIGALA_TOKEN;
          return await runClient(base, clientCommand(d.engine, cred, l.port, tail));
        }
        // An agent gets the password only when it asks; a person at a terminal always.
        const show = !!flags.showPassword || ctx.interactive;
        ctx.out.result({ database: d.name, engine: d.engine, host: "127.0.0.1", port: l.port, user: cred.user, name: cred.database,
          url: localUrl(d.engine, cred, l.port, show), ...(show ? { password: cred.password } : {}),
          next_step: show ? "Connect with url; the tunnel stays open until this command stops (Ctrl-C)."
            : "The password is not printed: pass --show-password, or use `figala db shell` or `figala run`, which pass it on without printing it." },
          `Tunnel open: ${localUrl(d.engine, cred, l.port, show)}`);
        ctx.out.info("The tunnel stays open until you stop it (Ctrl-C).");
        await ctx.stopped();
        return EXIT.ok;
      } finally {
        await l.close();
      }
    }
    case "list": {
      const { env, dbs } = await envDatabases(ctx, flags);
      ctx.out.result({ environment: { id: env.id, name: env.name }, databases: dbs }, table(dbs.map(view), ["name", "engine", "version", "status", "storage_gb", "reference"]) || `No databases in ${env.name}. Create one: figala db create`);
      return EXIT.ok;
    }
    case "create": {
      // `figala db create analytics`: the name; dropped without a word, the database came to life as `db`.
      if (args[0] && flags.name && args[0] !== flags.name) throw new UsageError(`two names: ${args[0]} and --name ${flags.name}`);
      const name = args[0] ?? flags.name;
      const { api, env } = await envDatabases(ctx, flags);
      const version = flags.version === undefined ? undefined : Number(flags.version);
      let d = (await api.request<Db>("POST", `/v1/environments/${env.id}/databases`, { body: { ...(name ? { name } : {}),
        ...(flags.engine ? { engine: flags.engine } : {}), ...(version ? { version } : {}), ...(flags.extension.length ? { extensions: flags.extension } : {}) } })).data;
      if (flags.wait) d = await waitReady(ctx, api, d.id, flags.timeoutSec);
      if (d.status === "failed") throw new CliError(`the database failed: ${d.status_reason ?? ""}`, EXIT.error, { code: "database.failed", database: view(d) });
      if (flags.wait && d.status === "creating") {
        throw new CliError(`the database ${d.name} is still being created after ${flags.timeoutSec} s`, EXIT.error, { code: "database.timeout", retryable: true, database: view(d),
          next_step: `It keeps going: check with \`figala db status ${d.name}\`; if it stays creating, the platform may have no free storage right now.` });
      }
      ctx.out.result({ ...d, next_step: `The app gets it through ${d.reference} (already set on the environment); run \`figala redeploy\` if the app is running.` },
        `Database ${d.name} (${d.engine} ${d.version}): ${d.status}. The app reads it from ${d.reference}.`);
      return EXIT.ok;
    }
    case "status": {
      const { db: d } = await pick(ctx, flags, args[0]);
      ctx.out.result(d, `${d.name}: ${d.status}${d.status_reason ? ` (${d.status_reason})` : ""}, ${d.engine} ${d.version}, ${d.storage_gb} GB, ${d.internal_host}:${d.port}`);
      return EXIT.ok;
    }
    case "query": {
      const [a, b] = args;
      const sql = b ?? a;
      if (!sql) throw new UsageError('usage: figala db query [name] "<sql>" [--param v …] [--write | --restore <id>]');
      if (flags.write && flags.restore) throw new UsageError("a restored copy is read-only until the swap: leave out --write");
      const { api, db: d } = await pick(ctx, flags, b ? a : undefined);
      if (flags.write) await confirm(ctx, { yes: flags.yes, action: `run a writing statement on ${d.name}`, name: d.name });
      const r = (await api.request<any>("POST", `/v1/databases/${d.id}/query`, { body: { sql, ...(flags.param.length ? { params: flags.param } : {}),
        ...(flags.limit ? { limit: flags.limit } : {}), ...(flags.restore ? { restore_id: flags.restore } : {}), mode: flags.write ? "write" : "read" } })).data;
      const cols = (r.columns ?? []).map((c: { name: string }) => c.name) as string[];
      const rows = (r.rows ?? []).map((row: unknown[]) => Object.fromEntries(cols.map((c, i) => [c, row[i]])));
      ctx.out.result(r, `${cols.length ? table(rows, cols) : ""}${cols.length ? "\n" : ""}${r.command}${r.row_count !== null ? ` ${r.row_count}` : ""}${r.truncated ? " (truncated)" : ""}, ${r.duration_ms} ms`);
      return EXIT.ok;
    }
    case "backups": {
      const { api, db: d } = await pick(ctx, flags, args[0]);
      const b = (await api.request<any>("GET", `/v1/databases/${d.id}/backups`)).data;
      ctx.out.result({ database: d.name, ...b }, `${d.name}: backups ${b.enabled ? "on" : "off"}${b.status ? `, ${b.status}` : ""}${b.first_recoverability_point ? `, restorable from ${b.first_recoverability_point}` : ""}\n${table(b.backups ?? [], Object.keys((b.backups ?? [])[0] ?? {}).slice(0, 5))}`.trim());
      return EXIT.ok;
    }
    case "restore": {
      const { api, db: d } = await pick(ctx, flags, args[0]);
      if (flags.to && Number.isNaN(Date.parse(flags.to))) throw new UsageError("--to takes an RFC 3339 time, for example 2026-11-11T09:30:00Z");
      if (flags.to && flags.backup) throw new UsageError("give either --to or --backup");
      const r = (await api.request<any>("POST", `/v1/databases/${d.id}/restore`, { body: flags.backup ? { backup_id: flags.backup } : flags.to ? { target_time: new Date(flags.to).toISOString() } : {} })).data;
      ctx.out.result({ ...r, next_step: `When it is ready (figala db restores ${d.name}), look at the copy (figala db query ${d.name} "select …" --restore ${r.id}), then swap: figala db swap ${r.id}.` },
        `Restoring ${d.name}${flags.backup ? ` to backup ${flags.backup}` : flags.to ? ` to ${flags.to}` : ""} into a new cluster (${r.id}); the database keeps running until the swap.`);
      return EXIT.ok;
    }
    case "restores": {
      const { api, db: d } = await pick(ctx, flags, args[0]);
      const list = (await api.request<any[]>("GET", `/v1/databases/${d.id}/restores`)).data ?? [];
      ctx.out.result({ database: d.name, restores: list }, table(list, ["id", "status", "target_time", "actual_time", "created_at"]) || "No restores.");
      return EXIT.ok;
    }
    case "swap": {
      const id = args[0];
      if (!id) throw new UsageError("usage: figala db swap <restore id>");
      const api = await signedIn(ctx);
      const r0 = (await api.request<any>("GET", `/v1/restores/${id}`)).data;
      await confirm(ctx, { yes: flags.yes, action: "swap the restored cluster in (the current one is deleted, its backup stays restorable within the plan's window; the services that connect to it restart)", name: id });
      const r = (await api.request<any>("POST", `/v1/restores/${id}/swap`)).data;
      ctx.out.result(r, `Swapping restore ${id} (from ${r0.status}); the address and DATABASE_URL stay the same, and the services that connect to it restart by themselves. The status is in: figala db restores`);
      return EXIT.ok;
    }
    case "cancel": {
      const id = args[0];
      if (!id) throw new UsageError("usage: figala db cancel <restore id>");
      const api = await signedIn(ctx);
      const r = (await api.request<any>("DELETE", `/v1/restores/${id}`)).data;
      ctx.out.result(r, `The restored copy ${id} is dropped; the database in use did not change.`);
      return EXIT.ok;
    }
    case "ca": {
      const { api, db: d } = await pick(ctx, flags, args[0]);
      const pem = (await api.request<string>("GET", `/v1/databases/${d.id}/ca`)).body as string;
      const path = resolve(ctx.root, flags.out ?? `${d.name}-ca.pem`);
      writeFileSync(path, pem);
      ctx.out.result({ database: d.name, path }, `Wrote ${path} (sslmode=verify-full, sslrootcert=${path}).`);
      return EXIT.ok;
    }
    case "pool": case "public": {
      const [state, name] = args;
      if (state !== "on" && state !== "off") throw new UsageError(`usage: figala db ${sub} on|off [name]`);
      const { api, db: d } = await pick(ctx, flags, name);
      const r = sub === "pool"
        ? await api.request<any>("PATCH", `/v1/databases/${d.id}`, { body: { pool: state === "on" } })
        : await api.request<any>("PATCH", `/v1/databases/${d.id}/public-access`, { body: { enabled: state === "on", ...(flags.allow.length ? { allowed_cidrs: flags.allow } : {}) } });
      const next = r.data?.redeploy_required ? "Run `figala redeploy` so the app uses the new address." : null;
      ctx.out.result({ ...r.data, ...(next ? { next_step: next } : {}) }, `${d.name}: ${sub === "pool" ? "connection pooler" : "public access"} ${state}.${next ? `\n${next}` : ""}`);
      return EXIT.ok;
    }
    case "share": {
      if (!flags.with) throw new UsageError("usage: figala db share [name] --with <project> [--name <name there>]");
      const { api, db: d } = await pick(ctx, flags, args[0]);
      let s = (await api.request<Share>("POST", `/v1/databases/${d.id}/shares`, { body: { project: flags.with, ...(flags.name ? { name: flags.name } : {}) } })).data;
      if (flags.wait) {
        const until = Date.now() + flags.timeoutSec * 1000;
        ctx.out.info(`share with ${s.project.slug}: ${s.status}`);
        while (s.status === "creating" && Date.now() < until) { await ctx.sleep(3000); s = (await api.request<Share>("GET", `/v1/databases/${d.id}/shares/${s.id}`)).data; }
        if (s.status === "ended") throw new CliError("the share ended before it was ready", EXIT.error, { code: "database.not_found", next_step: "See who reads it: figala db shares." });
      }
      const next = s.status === "ready" ? shareNext(s) : `It is being prepared, about a minute (figala db shares). Then: ${shareNext(s)}`;
      ctx.out.result({ ...s, next_step: next }, `${s.project.slug} reads ${d.name}, read only: ${s.status}.\n${next}`);
      return EXIT.ok;
    }
    case "shares": {
      const { api, env, dbs } = await envDatabases(ctx, flags);
      const project = (await projectTarget(ctx, flags)).project;
      const readers = (await Promise.all(dbs.filter((d) => d.engine === "postgres").map(async (d) => (await api.request<Share[]>("GET", `/v1/databases/${d.id}/shares`)).data ?? []))).flat();
      const reads = (await api.request<Share[]>("GET", `/v1/projects/${project.id}/shared-databases`)).data ?? [];
      ctx.out.result({ project: project.slug, environment: env.name, shared_with: readers, reads },
        [readers.length ? `Projects that read a database of ${project.slug}:\n${table(readers.map((s) => ({ database: s.database.name, project: s.project.slug, variable: s.variable ?? s.reference, status: s.status })), ["database", "project", "variable", "status"])}` : `No other project reads a database of ${project.slug}. Share one: figala db share --with <project>`,
          reads.length ? `Databases ${project.slug} reads:\n${table(reads.map((s) => ({ project: s.database.project.slug, database: s.database.name, variable: s.variable ?? s.reference, status: s.status })), ["project", "database", "variable", "status"])}` : ""].filter(Boolean).join("\n\n"));
      return EXIT.ok;
    }
    case "unshare": {
      const reader = flags.with;
      if (!reader) throw new UsageError("usage: figala db unshare [name] --with <project>");
      const { api, db: d } = await pick(ctx, flags, args[0]);
      const s = await findShare(api, d.id, reader);
      await confirm(ctx, { yes: flags.yes, action: `stop ${s.project.slug} from reading ${d.name}`, name: s.project.slug });
      const r = await api.request<Share>("DELETE", `/v1/databases/${d.id}/shares/${s.id}`);
      const next = r.body?.requires === "redeploy" ? `${s.variable} is removed from ${s.project.slug}; redeploy it so the app stops using it: figala redeploy --project ${s.project.slug}.` : null;
      ctx.out.result({ stopped: s.project.slug, database: d.name, id: s.id, ...(next ? { next_step: next } : {}) }, `${s.project.slug} no longer reads ${d.name}: the access closes within a minute, a query already running about two minutes later.${next ? `\n${next}` : ""}`);
      return EXIT.ok;
    }
    case "delete": {
      const name = args[0];
      if (!name) throw new UsageError("usage: figala db delete <name>");
      const { api, db: d } = await pick(ctx, flags, name);
      await confirm(ctx, { yes: flags.yes, action: `delete the database ${d.name} permanently`, name: d.name });
      await api.request("DELETE", `/v1/databases/${d.id}`, { query: { confirm: d.name } });
      ctx.out.result({ deleted: d.name, id: d.id }, `Database ${d.name} deleted.`);
      return EXIT.ok;
    }
    default: throw new UsageError("usage: figala db [list | create | status | query | connect | shell | backups | restore | restores | swap | cancel | ca | pool | public | share | shares | unshare | delete]");
  }
}
