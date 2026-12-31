// The `figala` command: arguments, output mode, and exit codes (0 ok, 1 error, 2 usage, 3 sign-in needed).
//
// - Output: text for people; JSON on stdout with --json, and by default when an agent runs us (AI_AGENT, CLAUDECODE,
//   CURSOR_AGENT, CODEX_*, …). FIGALA_OUTPUT=text|json overrides the default. Progress and messages go to stderr.
// - Never a prompt without a person at a terminal: under an agent, in CI, without a TTY, or with --no-input.
// - `figala help --json` describes every command and flag for agents.
import { readFileSync } from "node:fs";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { Api } from "./api.ts";
import { type Ctx, makeCtx } from "./context.ts";
import { agency, clients, documents, launch, share, USAGE as AGENCY_USAGE } from "./commands/agency.ts";
import { claim } from "./commands/claim.ts";
import { deploy } from "./commands/deploy.ts";
import { logs } from "./commands/logs.ts";
import { buckets } from "./commands/buckets.ts";
import { db } from "./commands/db.ts";
import { domains } from "./commands/domains.ts";
import { envList, envPull, envPush, envSet, envUnset } from "./commands/env.ts";
import { checkNameCmd, renameCmd } from "./commands/rename.ts";
import { resumeCmd } from "./commands/resume.ts";
import { billingCmd, usageCmd } from "./commands/account.ts";
import { exportCmd } from "./commands/export.ts";
import { jobList, jobLogs, jobRun, jobStatus } from "./commands/job.ts";
import { mail } from "./commands/mail.ts";
import { configCmd, membersCmd, notificationsCmd, pauseCmd, transferCmd } from "./commands/manage.ts";
import { previews } from "./commands/previews.ts";
import { protection } from "./commands/protection.ts";
import { wp } from "./commands/wp.ts";
import { run } from "./commands/run.ts";
import { runMcp } from "./mcp.ts";
import { init, link, open, orgs, projects, status, whoami } from "./commands/project.ts";
import { deployments, redeploy, restart, rollback, scale } from "./commands/service.ts";
import { services } from "./commands/services.ts";
import { gitConnect, templates } from "./commands/source.ts";
import { login, logout } from "./login.ts";
import { CliError, EXIT, interactive, isAgent, makeOut, type Out, reportError, UsageError } from "./output.ts";

declare const __FIGALA_VERSION__: string | undefined;
export const VERSION: string = typeof __FIGALA_VERSION__ === "string" ? __FIGALA_VERSION__
  : (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

type Opt = { type: "string" | "boolean"; short?: string; multiple?: boolean; desc: string };
type Values = Record<string, string | boolean | string[] | undefined>;
/** `tail`: everything after `--` (a command to run, or the arguments of a database client), never parsed as options. */
interface Command {
  summary: string; usage: string; options: Record<string, Opt>;
  /**
   * The most arguments the command reads, or its subcommands read after their name. One more is a usage error: an argument that
   * nobody reads made `figala pause my-app` work on the project linked to the folder (found 12-31). A subcommand that is not
   * listed checks its own arguments.
   */
  args?: number | Record<string, number>;
  /** The one argument is the project, the same as --project. */
  projectArg?: true;
  run(ctx: Ctx, v: Values, args: string[], tail: string[]): Promise<number>;
}

/** What the command gets from the arguments after its name; more than it reads, or a project named twice, is a usage error. */
function commandArgs(name: string, cmd: Command, v: Values, given: string[], tail: string[]): string[] {
  if (cmd.projectArg && given.length === 1) {
    if (typeof v.project === "string" && v.project !== given[0]) throw new UsageError(`two projects: ${given[0]} and --project ${v.project}`);
    v.project = given[0];
    return [];
  }
  const sub = typeof cmd.args === "object" ? given[0] : undefined;
  const max = cmd.projectArg ? 1 : typeof cmd.args === "object" ? (sub !== undefined && Object.hasOwn(cmd.args, sub) ? cmd.args[sub]! + 1 : undefined) : cmd.args;
  // `figala run web -- npm start`: the words before `--` would be lost too.
  const extra = tail.length && (name === "run" || name === "wp") ? given[0] : tail.length && name === "job" && sub === "run" ? given[1] : max !== undefined ? given[max] : undefined;
  if (extra === undefined) return given;
  // After an argument that it does read (services delete a b), the second one is no service or project.
  const hint = given.indexOf(extra) > (sub ? 1 : 0) ? "" : cmd.options.service ? `; for a service write --service ${extra}` : cmd.options.project ? `; for a project write --project ${extra}` : "";
  throw new UsageError(`figala ${name}${sub ? ` ${sub}` : ""} does not take "${extra}"${hint}. Usage: ${cmd.usage}`);
}

const GLOBAL: Record<string, Opt> = {
  json: { type: "boolean", desc: "JSON on stdout (the default for agents)" },
  api: { type: "string", desc: "API address (default https://api.figala.dev, or FIGALA_API_URL)" },
  org: { type: "string", desc: "organization id or slug for this call (or FIGALA_ORG)" },
  "no-input": { type: "boolean", desc: "never prompt or open a browser" },
  yes: { type: "boolean", short: "y", desc: "confirm a destructive step (an agent asks the user first)" },
  help: { type: "boolean", short: "h", desc: "help for the command" },
  version: { type: "boolean", short: "v", desc: "the version" },
};

const num = (v: unknown, name: string, dflt: number) => {
  if (v === undefined) return dflt;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new UsageError(`--${name} takes a positive number`);
  return n;
};
const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : typeof v === "string" ? [v] : []);
const opt = (n: unknown, name: string) => (n === undefined ? undefined : num(n, name, 0));
const TARGET: Record<string, Opt> = {
  project: { type: "string", desc: "project slug or id (default: the linked one)" },
  service: { type: "string", desc: "service name (default: the primary one)" },
};
/** A first build may wait for its turn, take fifteen minutes and then start an app that needs ten: a shorter wait ends with an error while everything goes well. */
const WAIT_SEC = 2400;
const WAIT: Record<string, Opt> = {
  "no-wait": { type: "boolean", desc: "return without waiting" },
  timeout: { type: "string", desc: `seconds to wait (default ${WAIT_SEC})` },
};
const CLIENT: Opt = { type: "string", desc: "the client's name, email or id" };
const PERSON: Record<string, Opt> = {
  email: { type: "string", desc: "the email address" }, website: { type: "string", desc: "the website" }, country: { type: "string", desc: "two-letter country code" },
  "legal-name": { type: "string", desc: "the legal name in documents" }, address: { type: "string", desc: "the postal address in documents" }, "tax-id": { type: "string", desc: "tax or VAT number in documents" },
};
const target = (v: Values) => ({ project: str(v.project), service: str(v.service) });
const wait = (v: Values) => ({ wait: !v["no-wait"], timeoutSec: num(v.timeout, "timeout", WAIT_SEC) });

const GIT_USAGE = "figala git connect <owner/repo> [--branch <branch>] [--predeploy \"<command>\"] [--database | --no-database] [--no-deploy]";

const COMMANDS: Record<string, Command> = {
  login: { args: 0,
    summary: "Sign in (device code; for an agent it prints a link for the user and exits with 3)",
    usage: "figala login [--continue] [--with-token < token.txt] [--no-browser]",
    options: {
      continue: { type: "boolean", desc: "wait for the approval of the sign-in started before" },
      "with-token": { type: "boolean", desc: "read an fgl_ API token from stdin" },
      "no-browser": { type: "boolean", desc: "do not open the browser" },
      timeout: { type: "string", desc: "seconds to wait for the approval (default 900)" },
    },
    run: (ctx, v) => login({ api: new Api({ base: ctx.apiBase, auth: { kind: "none" }, userAgent: ctx.userAgent, fetch: ctx.fetch }), apiBase: ctx.apiBase, env: ctx.env,
      store: ctx.store, out: ctx.out, interactive: ctx.interactive, fetch: ctx.fetch, userAgent: ctx.userAgent, sleep: ctx.sleep, readStdin: ctx.readStdin },
      { continue: !!v.continue, withToken: !!v["with-token"], noBrowser: !!v["no-browser"], timeoutSec: num(v.timeout, "timeout", 900) }),
  },
  logout: { args: 0, summary: "Sign out and remove the stored credentials", usage: "figala logout", options: {}, run: (ctx) => logout(ctx) },
  whoami: { args: 0, summary: "Who is signed in, in which organization, with which scopes", usage: "figala whoami", options: {}, run: (ctx) => whoami(ctx) },
  orgs: { args: { use: 1 }, summary: "List the organizations, or set the default one", usage: "figala orgs [use <slug|id>]", options: {}, run: (ctx, _v, a) => orgs(ctx, a[0], a[1]) },
  projects: { args: { delete: 1, deleted: 0, restore: 1, erase: 1 }, summary: "List the organization's projects; delete one (asks first; restorable for 7 days), list and restore deleted ones, or erase one permanently",
    usage: "figala projects [delete <project> [--erase-now] --yes | deleted | restore <project> | erase <project> --yes]",
    options: { "erase-now": { type: "boolean", desc: "with delete: erase permanently at once, without the 7-day restore period" } },
    run: (ctx, v, a) => projects(ctx, a, { yes: !!v.yes, eraseNow: !!v["erase-now"] }) },
  services: { args: { list: 0, delete: 1, deleted: 0, restore: 1 }, summary: "The project's services; delete one (asks first; restorable with its volume for 7 days), list and restore deleted ones", usage: "figala services [list | delete <name> --yes | deleted | restore <name>] [--env <environment>]",
    options: { project: TARGET.project!, env: { type: "string", desc: "environment name (default: production)" } },
    run: (ctx, v, a) => services(ctx, a, { project: str(v.project), env: str(v.env), yes: !!v.yes }) },
  buckets: { args: { list: 0, files: 2, get: 2, put: 3, delete: 1 }, summary: "File storage: list it, browse, download and upload files, delete one (asks first, permanent); create it in figala.toml",
    usage: "figala buckets [list | files <name> [<folder>] | get <name> <key> | put <name> <file> [<key>] | delete <name> --yes]",
    options: { project: TARGET.project!, out: { type: "string", desc: "get: the file to write (default: the key's last part)" }, link: { type: "boolean", desc: "get: only a download link, open for 15 minutes" },
      force: { type: "boolean", desc: "get: overwrite the file" }, cursor: { type: "string", desc: "files: next_cursor of the page before" } },
    run: (ctx, v, a) => buckets(ctx, a, { project: str(v.project), yes: !!v.yes, out: str(v.out), link: !!v.link, force: !!v.force, cursor: str(v.cursor) }) },
  init: { args: 0,
    summary: "Write figala.toml from the folder's Docker Compose file, or from what the folder looks like (no API call)",
    usage: "figala init [--name <name>] [--from <compose file>] [--force]",
    options: { name: { type: "string", desc: "project name (default: from package.json or the folder)" },
      from: { type: "string", desc: "the Compose file to convert (default: compose.yaml or docker-compose.yml in the folder)" }, force: { type: "boolean", desc: "overwrite figala.toml" } },
    run: (ctx, v) => init(ctx, { name: str(v.name), from: str(v.from), force: !!v.force }),
  },
  link: { args: 1, summary: "Link this folder to a project", usage: "figala link [<project slug or id>]", options: {}, run: (ctx, _v, a) => link(ctx, a[0]) },
  status: { projectArg: true,
    summary: "The project's services and their deployments (before sign-in: the sandbox)",
    usage: "figala status [<project>]",
    options: { project: { type: "string", desc: "project slug or id (default: the linked one)" } },
    run: (ctx, v) => status(ctx, { project: str(v.project) }),
  },
  deploy: { args: 1,
    summary: "Upload the folder, build and deploy it; waits until it is live (works without an account)",
    usage: "figala deploy [<folder>] [--project <p>] [--service <s>] [--env <environment>] [--plan free|pro] [--no-wait] [--timeout <s>]",
    options: {
      project: { type: "string", desc: "project slug or id (created when missing)" },
      service: { type: "string", desc: "only this service (default: every service of figala.toml that is built from the folder)" },
      plan: { type: "string", desc: "plan of a new project (default free; pool in an organization on the Business plan)" },
      env: { type: "string", desc: "the environment (default production; for example pr-12)" },
      "no-wait": { type: "boolean", desc: "return once the deployment is queued" },
      timeout: { type: "string", desc: `seconds to wait (default ${WAIT_SEC})` },
    },
    run: (ctx, v, a) => deploy(ctx, { dir: a[0], project: str(v.project), service: str(v.service), plan: str(v.plan), env: str(v.env), wait: !v["no-wait"], timeoutSec: num(v.timeout, "timeout", WAIT_SEC) }),
  },
  claim: { args: 0,
    summary: "The link for the user to claim a deployment made before sign-in",
    usage: "figala claim [--status | --wait] [--timeout <s>]",
    options: {
      status: { type: "boolean", desc: "only the state (active, claimed, expired)" },
      wait: { type: "boolean", desc: "wait until the user claimed it" },
      timeout: { type: "string", desc: "seconds to wait with --wait (default 900)" },
      "no-browser": { type: "boolean", desc: "do not open the browser" },
    },
    run: (ctx, v) => claim(ctx, { status: !!v.status, wait: !!v.wait, timeoutSec: num(v.timeout, "timeout", 900), noBrowser: !!v["no-browser"] }),
  },
  logs: { args: 1,
    summary: "The service's log, or the build log with --build",
    usage: "figala logs [--service <s>] [--since 1h] [-q <text>] [--level <l>] [--limit <n>] [-f] | figala logs --build [<build id>] [-f]",
    options: {
      project: { type: "string", desc: "project slug or id" },
      service: { type: "string", desc: "service name (default: the primary one)" },
      since: { type: "string", desc: "30s, 15m, 2h, 7d or a date" },
      query: { type: "string", short: "q", desc: "lines containing this text" },
      level: { type: "string", desc: "one level (error, warn, info, …)" },
      limit: { type: "string", desc: "at most this many lines" },
      follow: { type: "boolean", short: "f", desc: "follow; with --json one JSON object per line" },
      build: { type: "boolean", desc: "the build log (of the given build, or of the last deployment)" },
    },
    run: (ctx, v, a) => {
      if (a[0] && !v.build) throw new UsageError(`figala logs does not take "${a[0]}"; for a service write --service ${a[0]}, for a build log --build ${a[0]}`);
      return logs(ctx, { project: str(v.project), service: str(v.service), since: str(v.since), q: str(v.query), level: str(v.level),
      limit: v.limit === undefined ? undefined : num(v.limit, "limit", 100), follow: !!v.follow, build: v.build ? (a[0] ?? true) : undefined });
    },
  },
  open: { projectArg: true,
    summary: "Open the app in the browser (agents and --print: only print the address)",
    usage: "figala open [<project>] [--print]",
    options: { project: { type: "string", desc: "project slug or id" }, print: { type: "boolean", desc: "only print the address" } },
    run: (ctx, v) => open(ctx, { project: str(v.project), print: !!v.print }),
  },
  env: { args: { list: 0, pull: 1, push: 1 },
    summary: "Variables: list, set (secrets from stdin), unset, pull, push",
    usage: "figala env [list | set KEY=VALUE … | set KEY --stdin | unset KEY … | pull [file] | push [file]] [--plain | --secret] [--build] [--scope service|environment|project|org]",
    options: {
      ...TARGET,
      scope: { type: "string", desc: "service (default), environment, project or org" },
      env: { type: "string", desc: "environment name for --scope environment (default production)" },
      secret: { type: "boolean", desc: "secret (the default, except NEXT_PUBLIC_, VITE_ and other public prefixes): the value never comes back" },
      plain: { type: "boolean", desc: "not secret: the value can be read back and pulled" },
      build: { type: "boolean", desc: "also available at build time" },
      stdin: { type: "boolean", desc: "set: read the value from stdin" },
      force: { type: "boolean", desc: "pull: overwrite the file" },
    },
    run: (ctx, v, a) => {
      const f = { ...target(v), scope: str(v.scope), env: str(v.env), secret: !!v.secret, plain: !!v.plain, build: !!v.build, stdin: !!v.stdin, force: !!v.force };
      const [sub, ...rest] = a;
      if (!sub || sub === "list") return envList(ctx, f);
      if (sub === "set") return envSet(ctx, rest, f, ctx.readStdin);
      if (sub === "unset") return envUnset(ctx, rest, f);
      if (sub === "pull") return envPull(ctx, rest[0], f);
      if (sub === "push") return envPush(ctx, rest[0], f);
      throw new UsageError("usage: figala env [list | set | unset | pull | push]");
    },
  },
  deployments: { args: 0, summary: "The service's deployments, newest first", usage: "figala deployments [--service <s>]", options: { ...TARGET }, run: (ctx, v) => deployments(ctx, target(v)) },
  redeploy: { args: 0,
    summary: "Deploy the live version again, without a build (new variables take effect); with nothing live yet, the last attempt",
    usage: "figala redeploy [--service <s>] [--predeploy \"<command>\"] [--no-wait]",
    options: { ...TARGET, predeploy: { type: "string", desc: "set the command that runs before each new version goes live, for example the migration (none: take it away)" }, ...WAIT },
    run: (ctx, v) => redeploy(ctx, { ...target(v), ...wait(v), predeploy: str(v.predeploy) }),
  },
  rollback: { args: 1,
    summary: "Back to an earlier live deployment (default: the one before); asks first",
    usage: "figala rollback [<deployment id>] [--yes] [--no-wait]", options: { ...TARGET, ...WAIT }, run: (ctx, v, a) => rollback(ctx, a[0], { ...target(v), ...wait(v), yes: !!v.yes }),
  },
  restart: { args: 0, summary: "Restart with the same version, rolling", usage: "figala restart [--service <s>]", options: { ...TARGET }, run: (ctx, v) => restart(ctx, target(v)) },
  scale: { args: 1, summary: "Number of instances 0-10 (0 stops the service; asks first)", usage: "figala scale <n> [--service <s>]", options: { ...TARGET }, run: (ctx, v, a) => scale(ctx, a[0], { ...target(v), yes: !!v.yes }) },
  wp: {
    summary: "WP-CLI on a Figala Sites (WordPress) service, in a one-off job",
    usage: "figala wp [--service <s>] [--timeout <s>] [--yes] -- <WP-CLI arguments>",
    options: { ...TARGET, ...WAIT, yes: { type: "boolean", desc: "confirm installing a plugin from a URL or ZIP" } },
    run: (ctx, v, a, tail) => wp(ctx, tail.length ? tail : a, { ...target(v), timeoutSec: opt(v.timeout, "timeout"), wait: !v["no-wait"], follow: false, yes: !!v.yes }),
  },
  job: { args: { list: 0, logs: 1, status: 1 },
    summary: "One-off jobs with the live version's image and variables",
    usage: "figala job run [--timeout <s>] [--no-wait] -- <command…> | figala job list | figala job logs <id> [-f] | figala job status <id>",
    options: { ...TARGET, ...WAIT, follow: { type: "boolean", short: "f", desc: "logs: follow until the job ends" } },
    run: (ctx, v, a, tail) => {
      const f = { ...target(v), timeoutSec: opt(v.timeout, "timeout"), wait: !v["no-wait"], follow: !!v.follow };
      const [sub, ...rest] = a;
      if (sub === "run") return jobRun(ctx, tail.length ? tail : rest, f);
      if (!sub || sub === "list") return jobList(ctx, f);
      if (sub === "logs") return jobLogs(ctx, rest[0], f);
      if (sub === "status") return jobStatus(ctx, rest[0]);
      throw new UsageError("usage: figala job [run -- <command> | list | logs <id> | status <id>]");
    },
  },
  domains: { args: { list: 0, add: 1, status: 1, verify: 1, mode: 2, remove: 1 },
    summary: "Custom domains: add (prints the records to set), status, verify, mode, remove",
    usage: "figala domains [list | add <hostname> | status <h> | verify <h> | mode <h> redirect|serve | remove <h>] [--apex-mode m] [--migration]",
    options: { ...TARGET, "apex-mode": { type: "string", desc: "apex domain: cloudflare, redirect or serve" }, migration: { type: "boolean", desc: "the domain still lives elsewhere: certificate before the switch" } },
    run: (ctx, v, a) => domains(ctx, a[0], a.slice(1), { ...target(v), apexMode: str(v["apex-mode"]), migration: !!v.migration, yes: !!v.yes }),
  },
  db: { args: { list: 0, create: 1, status: 1, query: 2, connect: 1, shell: 1, backups: 1, restore: 1, restores: 1, swap: 1, cancel: 1, ca: 1, pool: 2, public: 2, share: 1, shares: 1, unshare: 1, delete: 1 },
    summary: "Databases: create, status, query, connect and shell through a tunnel, backups, restore, swap or cancel, CA, pooler, public access, share with another project, delete",
    usage: "figala db [list | create [name] | status [name] | query [name] \"<sql>\" | connect [name] [--port n] | shell [name] [-- client args] | backups | restore [--to <time>] | restores | swap <id> | cancel <id> | ca | pool on|off | public on|off | share --with <project> | shares | unshare --with <project> | delete <name>]",
    options: {
      ...TARGET, ...WAIT,
      env: { type: "string", desc: "environment name (default production)" },
      name: { type: "string", desc: "create: the name (default db); share: the name the other project uses for it (default: this project's)" },
      engine: { type: "string", desc: "create: postgres (default), mariadb or valkey" },
      version: { type: "string", desc: "create: the major version" },
      extension: { type: "string", multiple: true, desc: "create: an extension (repeatable)" },
      param: { type: "string", multiple: true, desc: "query: the value of $1, $2, … (repeatable)" },
      limit: { type: "string", desc: "query: at most this many rows" },
      write: { type: "boolean", desc: "query: a writing statement (admin; asks first)" },
      restore: { type: "string", desc: "query: run it on the copy of a ready restore, before the swap" },
      to: { type: "string", desc: "restore: the point in time (RFC 3339; Pro and up)" },
      backup: { type: "string", desc: "restore: the id of a base backup (figala db backups); on the free plan this or the latest state" },
      out: { type: "string", desc: "ca: the file (default <name>-ca.pem)" },
      allow: { type: "string", multiple: true, desc: "public on: an allowed CIDR (repeatable)" },
      with: { type: "string", desc: "share, unshare: the project that reads it (Postgres, read only; both projects on a paid plan)" },
      port: { type: "string", desc: "connect: the local port (default: a free one)" },
      "show-password": { type: "boolean", desc: "connect: print the password (always for a person at a terminal)" },
    },
    run: (ctx, v, a, tail) => db(ctx, a[0], a.slice(1), { ...target(v), ...wait(v), env: str(v.env), name: str(v.name), engine: str(v.engine), version: str(v.version),
      extension: list(v.extension), param: list(v.param), limit: opt(v.limit, "limit"), write: !!v.write, restore: str(v.restore), to: str(v.to), backup: str(v.backup), out: str(v.out), allow: list(v.allow), with: str(v.with), yes: !!v.yes,
      port: opt(v.port, "port"), showPassword: !!v["show-password"] }, tail),
  },
  git: { args: { connect: 1 },
    summary: "Connect a GitHub repository and build it; after that a push deploys. Without a project it creates one",
    usage: GIT_USAGE,
    options: { ...TARGET, branch: { type: "string", desc: "the branch (default: the repository's default)" },
      predeploy: { type: "string", desc: "the command that runs before each new version goes live, for example the migration (default for a new service: what the code shows; none: no command)" },
      database: { type: "boolean", desc: "create a Postgres database for it (default for a new service: when the code asks for one)" }, "no-database": { type: "boolean", desc: "no database, whatever the code shows" },
      "no-deploy": { type: "boolean", desc: "only connect: the next push deploys" } },
    run: (ctx, v, a) => {
      if (a[0] !== "connect") throw new UsageError(`usage: ${GIT_USAGE}`);
      return gitConnect(ctx, a[1], { ...target(v), branch: str(v.branch), noDeploy: !!v["no-deploy"], predeploy: str(v.predeploy), database: v["no-database"] ? false : v.database ? true : undefined });
    },
  },
  templates: { args: { list: 0, deploy: 1 },
    summary: "Templates: list, or deploy one (direct templates at once; repository templates as a new GitHub repository); without a project it creates one",
    usage: "figala templates [list | deploy <id> [--repo <name> [--owner <account>] [--public]]]",
    options: { project: TARGET.project!, repo: { type: "string", desc: "deploy, repository templates: the new repository's name" }, owner: { type: "string", desc: "deploy: the GitHub account" },
      public: { type: "boolean", desc: "deploy: a public repository (default private)" }, "service-name": { type: "string", desc: "deploy: the service name (default web)" } },
    run: (ctx, v, a) => templates(ctx, a[0], a.slice(1), { project: str(v.project), repo: str(v.repo), owner: str(v.owner), public: !!v.public, serviceName: str(v["service-name"]) }),
  },
  protection: { args: 1,
    summary: "Who can open the app: private to the organization (on) or public (off)",
    usage: "figala protection [status | on | off] [--env <name>]",
    options: { project: TARGET.project!, env: { type: "string", desc: "environment name (default: production)" } },
    run: (ctx, v, a) => protection(ctx, a[0], { project: str(v.project), env: str(v.env) }),
  },
  previews: { args: { list: 0, approve: 1, sleep: 1, wake: 1, protect: 2 },
    summary: "Pull request previews: list, approve a fork's, sleep, wake, protect",
    usage: "figala previews [list | approve <pr> | sleep <pr> | wake <pr> | protect [<pr>] none|password|figala_login [--stdin]]",
    options: { project: TARGET.project!, stdin: { type: "boolean", desc: "protect password: read the password from stdin" } },
    run: (ctx, v, a) => previews(ctx, a[0], a.slice(1), { project: str(v.project), stdin: !!v.stdin }, ctx.readStdin),
  },
  agency: {
    summary: "Figala for Agencies: register, what needs doing, settings, your own site, revenue, tasks, reports, lead forms, files, export",
    usage: AGENCY_USAGE.agency,
    options: {
      ...PERSON, name: { type: "string", desc: "settings, forms: the name" }, signer: { type: "string", desc: "settings: who signs for the agency" }, "signer-title": { type: "string", desc: "settings: the signer's position" },
      "auto-reports": { type: "string", desc: "settings: on or off, the monthly reports go out without approval" }, client: CLIENT, project: TARGET.project!,
      status: { type: "string", desc: "tasks: open, in_progress, done or declined; reports: draft, approved or skipped" }, title: { type: "string", desc: "tasks, forms: the title" }, body: { type: "string", desc: "tasks: details" }, reply: { type: "string", desc: "tasks: the answer the client reads" },
      due: { type: "string", desc: "tasks: the deadline (YYYY-MM-DD)" }, visible: { type: "string", desc: "tasks: yes or no, the client sees it in the room" }, request: { type: "boolean", desc: "tasks add: the client asked for it" }, all: { type: "boolean", desc: "tasks: the finished ones too" },
      month: { type: "string", desc: "reports: the month (YYYY-MM; default: the last one)" }, note: { type: "string", desc: "reports edit: your sentence at the top" },
      intro: { type: "string", desc: "forms: the text under the title" }, button: { type: "string", desc: "forms: the button" }, thanks: { type: "string", desc: "forms: the message after sending" },
      field: { type: "string", multiple: true, desc: "forms: phone|company|website|budget=off|optional|required (repeatable)" }, enable: { type: "boolean", desc: "forms edit: open the form" }, disable: { type: "boolean", desc: "forms edit: close the form" },
      limit: { type: "string", desc: "timeline: how many" }, cursor: { type: "string", desc: "timeline: next_cursor of the page before" }, out: { type: "string", desc: "export, files get: the file to write" }, force: { type: "boolean", desc: "overwrite the file" },
    },
    run: (ctx, v, a) => agency(ctx, a[0], a.slice(1), v),
  },
  clients: {
    summary: "Agencies: the clients, their client rooms and their projects",
    usage: AGENCY_USAGE.clients,
    options: {
      ...PERSON, name: { type: "string", desc: "edit: the client's name" }, contact: { type: "string", desc: "the person" }, phone: { type: "string", desc: "phone" }, stage: { type: "string", desc: "new, talking, proposal, contract, client or lost" }, "lost-reason": { type: "string", desc: "with --stage lost: why" },
      value: { type: "string", desc: "expected one-time value, net (1200)" }, monthly: { type: "string", desc: "expected monthly value, net (49.90)" }, currency: { type: "string", desc: "default EUR" }, "next-step": { type: "string", desc: "what comes next" }, "next-step-on": { type: "string", desc: "when (YYYY-MM-DD)" },
      query: { type: "string", short: "q", desc: "list: part of the name, the contact or the email" }, deleted: { type: "boolean", desc: "list: the deleted ones" }, new: { type: "boolean", desc: "room: a new link, the old one stops working" }, open: { type: "boolean", desc: "room: open it" }, close: { type: "boolean", desc: "room: close it" },
      client: CLIENT, slug: { type: "string", desc: "new-project: <slug>.figala.app (default: from the name)" }, due: { type: "string", desc: "the project's deadline (YYYY-MM-DD)" }, phase: { type: "string", desc: "projects: filter; set-project: building, review or approved" },
      "in-client-organization": { type: "boolean", desc: "new-project: in the connected client's own organization" },
    },
    run: (ctx, v, a) => clients(ctx, a[0], a.slice(1), v),
  },
  share: {
    summary: "Agencies: name what is live as a version for the client, put an earlier one live, answer the comments",
    usage: "figala share \"<name of the version>\" [--note <text>] | list | present <number> | comments [--all] | comment <text> [--page /about] | reply <comment id> <text> | resolve <comment id> | reopen <comment id>",
    options: { project: TARGET.project!, note: { type: "string", desc: "what changed; the client reads it" }, all: { type: "boolean", desc: "comments: the resolved ones too" }, page: { type: "string", desc: "comment: the page it is about" }, version: { type: "string", desc: "comment, reply: the version's number" } },
    run: (ctx, v, a) => share(ctx, a, v),
  },
  launch: { args: 1,
    summary: "Agencies: the checklist before the launch, and the invitation that hands the project over to the client (asks first)",
    usage: "figala launch [check | send [--email <address>] [--message <text>] [--link-only] | cancel] [--project <p>]",
    options: { project: TARGET.project!, email: { type: "string", desc: "send: who takes it over (default: the client's address)" }, message: { type: "string", desc: "send: a short message in the email" }, "link-only": { type: "boolean", desc: "send: no email, only the link" } },
    run: (ctx, v, a) => launch(ctx, a[0], v),
  },
  documents: {
    summary: "Agencies: proposals and contracts from templates, sent for signature (asks first), with their PDF",
    usage: AGENCY_USAGE.documents,
    options: {
      client: CLIENT, project: { type: "string", desc: "the client's project it is about" }, template: { type: "string", desc: "create: the template's name or id" }, file: { type: "string", desc: "the text, a Markdown file" }, pdf: { type: "string", desc: "a PDF instead of a text" },
      kind: { type: "string", desc: "proposal, contract or other" }, status: { type: "string", desc: "list: draft, sent, viewed, signed, accepted, declined, expired, void or open" }, title: { type: "string", desc: "the title" },
      item: { type: "string", multiple: true, desc: "\"Website=4500\", \"Care plan=120/month\", \"Page=300 x 4\" (net; repeatable, replaces the items)" }, currency: { type: "string", desc: "default EUR" }, "valid-until": { type: "string", desc: "the last day to sign (YYYY-MM-DD)" }, "ends-on": { type: "string", desc: "when the contract ends (YYYY-MM-DD)" },
      message: { type: "string", desc: "a short message in the email" }, signer: { type: "string", multiple: true, desc: "\"Name <address>\" (repeatable; default: the client's contact)" }, "agency-signs": { type: "boolean", desc: "the agency signs too" }, "client-only": { type: "boolean", desc: "only the client signs" },
      "link-only": { type: "boolean", desc: "send: no email, only the link" }, out: { type: "string", desc: "pdf: the file to write" }, force: { type: "boolean", desc: "pdf: overwrite the file" },
    },
    run: (ctx, v, a) => documents(ctx, a[0], a.slice(1), v),
  },
  config: { args: { show: 0, apply: 1 },
    summary: "The project's live settings as figala.toml, or change them from a file (secret values are never in it)",
    usage: "figala config [show | apply [<file>] [--dry-run]] [--project <p>]",
    options: { project: TARGET.project!, "dry-run": { type: "boolean", desc: "apply: only say what would change" } },
    run: (ctx, v, a) => configCmd(ctx, a, { project: str(v.project), dryRun: !!v["dry-run"], json: !!v.json }),
  },
  transfer: { args: { list: 0, cancel: 1 },
    summary: "Hand the project over to another organization or person (asks first): they get an email, and after they accept it is theirs, without downtime",
    usage: "figala transfer <organization|email> [--note <text>] --yes | figala transfer list | figala transfer cancel <id>",
    options: { project: TARGET.project!, note: { type: "string", desc: "a short message in the email" } },
    run: (ctx, v, a) => transferCmd(ctx, a, { project: str(v.project), note: str(v.note), yes: !!v.yes }),
  },
  notifications: { args: { list: 0, connect: 1, test: 1, remove: 1, on: 1, off: 1 },
    summary: "Who hears about what: the channels (Slack, Discord, Telegram, email) and which event goes where",
    usage: "figala notifications [list | connect slack|discord --stdin | connect telegram [--group] | test <id> | remove <id> | on|off <event> --channel <id|email>]",
    options: { channel: { type: "string", desc: "on, off: a channel's id, its kind if there is one of it, or email" }, stdin: { type: "boolean", desc: "connect: the webhook address from stdin" }, group: { type: "boolean", desc: "connect telegram: a group instead of a private chat" } },
    run: (ctx, v, a) => notificationsCmd(ctx, a, { channel: str(v.channel), stdin: !!v.stdin, group: !!v.group }),
  },
  usage: { args: 0, summary: "This month's build minutes, traffic, logs and app email against the limits, and the free plan's awake hours", usage: "figala usage", options: {}, run: (ctx) => usageCmd(ctx) },
  billing: { args: 0, summary: "What the organization pays for, when it renews or ends, an unpaid invoice, and the page to pay, change or cancel (read only)", usage: "figala billing", options: {}, run: (ctx) => billingCmd(ctx) },
  members: { args: 0, summary: "Who is in the organization with which role, and the open invitations (changing them: in the dashboard)", usage: "figala members", options: {}, run: (ctx) => membersCmd(ctx) },
  pause: { projectArg: true,
    summary: "Pause a free project (asks first): the app and its database stop, the data stays, and one of the three free places is open again",
    usage: "figala pause [<project>] --yes",
    options: { project: TARGET.project! },
    run: (ctx, v) => pauseCmd(ctx, { project: str(v.project), yes: !!v.yes }),
  },
  resume: { projectArg: true,
    summary: "Resume a paused free project (7 days without real traffic pause it): it runs again, and the command waits until its address answers",
    usage: "figala resume [<project>] [--no-wait]",
    options: { project: TARGET.project!, "no-wait": { type: "boolean", desc: "return at once, while the app is still starting" } },
    run: (ctx, v) => resumeCmd(ctx, { project: str(v.project), noWait: !!v["no-wait"] }),
  },
  rename: { args: 1,
    summary: "Change a free project's address (<name>.figala.app): the old one redirects for 30 days; once every 30 days",
    usage: "figala rename <name> [--project <p>]",
    options: { project: TARGET.project! },
    run: (ctx, v, a) => renameCmd(ctx, a[0], { project: str(v.project) }),
  },
  "check-name": { args: 1,
    summary: "Whether a name is free for a project and its address (<name>.figala.app)",
    usage: "figala check-name <name>",
    options: {},
    run: (ctx, _v, a) => checkNameCmd(ctx, a[0]),
  },
  export: { args: { status: 1, list: 0 },
    summary: "Export the whole project (EU Data Act): databases, volumes, files, variables",
    usage: "figala export [--download <dir>] [--no-wait] | figala export status <id> [--download <dir>] | figala export list",
    options: { project: TARGET.project!, ...WAIT, download: { type: "string", desc: "save the parts into this folder" } },
    run: (ctx, v, a) => exportCmd(ctx, a[0], a.slice(1), { project: str(v.project), ...wait(v), download: str(v.download) }),
  },
  mcp: { args: 0,
    summary: "The local MCP server on stdio, for Claude Code, Codex, Cursor and VS Code (the tools of figala.dev/docs/mcp)",
    usage: "figala mcp   (in the client's settings: command figala, args [\"mcp\"])",
    options: {},
    run: async (ctx) => runMcp(ctx.options, VERSION),
  },
  run: {
    summary: "Run a local command with the service's variables; the databases through local tunnels",
    usage: "figala run [--service <s>] [--no-tunnel] -- <command…>",
    options: { ...TARGET, "no-tunnel": { type: "boolean", desc: "keep the database addresses as they are (no tunnels)" } },
    run: (ctx, v, a, tail) => run(ctx, tail.length ? tail : a, { ...target(v), tunnel: !v["no-tunnel"] }),
  },
  mail: { args: { status: 0, enable: 0, disable: 0, domains: 2, smtp: 2, log: 0, stats: 0, suppressions: 2 },
    summary: "App email: status, enable, sending domains, SMTP credentials, log, stats, suppressions",
    usage: "figala mail [status | enable | disable | domains [add|status|remove <name>] | smtp [create|revoke <id>] | log | stats | suppressions [remove <address>]]",
    options: { ...TARGET, recipient: { type: "string", desc: "log: one recipient" }, status: { type: "string", desc: "log: one status" },
      limit: { type: "string", desc: "log, suppressions: at most this many" }, days: { type: "string", desc: "stats: this many days" } },
    run: (ctx, v, a) => mail(ctx, a[0], a.slice(1), { ...target(v), recipient: str(v.recipient), status: str(v.status), limit: opt(v.limit, "limit"), days: opt(v.days, "days"), yes: !!v.yes }),
  },
};

function helpData() {
  return {
    name: "figala", version: VERSION,
    commands: Object.entries(COMMANDS).map(([name, c]) => ({ name, summary: c.summary, usage: c.usage,
      options: Object.entries(c.options).map(([k, o]) => ({ flag: `--${k}`, ...(o.short ? { short: `-${o.short}` } : {}), takes_value: o.type === "string", description: o.desc })) })),
    global_options: Object.entries(GLOBAL).map(([k, o]) => ({ flag: `--${k}`, ...(o.short ? { short: `-${o.short}` } : {}), takes_value: o.type === "string", description: o.desc })),
    exit_codes: { "0": "success", "1": "error (the JSON error has code, next_step, retryable)", "2": "usage error", "3": "sign-in needed (next_step says how)" },
    environment: {
      FIGALA_TOKEN: "an fgl_ API token (CI), an OAuth access token, or an fsb_ sandbox token; never stored",
      FIGALA_API_URL: "the API address", FIGALA_ORG: "the organization", FIGALA_OUTPUT: "text or json",
      FIGALA_CONFIG_DIR: "where config.json and, without a keychain, credentials.json live", FIGALA_NO_INPUT: "1: never prompt",
    },
  };
}

function helpText(cmd?: string) {
  if (cmd && COMMANDS[cmd]) {
    const c = COMMANDS[cmd]!;
    const opts = Object.entries(c.options).map(([k, o]) => `  ${o.short ? `-${o.short}, ` : "    "}--${k}${o.type === "string" ? " <value>" : ""}`.padEnd(30) + o.desc);
    return [c.summary, "", `usage: ${c.usage}`, ...(opts.length ? ["", "options:", ...opts] : [])].join("\n");
  }
  const w = Math.max(...Object.keys(COMMANDS).map((k) => k.length)) + 2;
  return [
    `figala ${VERSION}: deploy apps with databases and domains on Figala, the European app platform.`, "",
    "usage: figala <command> [options]", "",
    "commands:", ...Object.entries(COMMANDS).map(([k, c]) => `  ${k.padEnd(w)}${c.summary}`), "",
    "global options:", ...Object.entries(GLOBAL).map(([k, o]) => `  ${o.short ? `-${o.short}, ` : "    "}--${k}${o.type === "string" ? " <value>" : ""}`.padEnd(30) + o.desc), "",
    "exit codes: 0 ok, 1 error, 2 usage, 3 sign-in needed. Agents: `figala help --json`.",
  ].join("\n");
}

export interface MainIo { stdout?: (s: string) => void; stderr?: (s: string) => void; fetch?: typeof fetch; sleep?: (ms: number) => Promise<void>; cwd?: string;
  tty?: { in: boolean; out: boolean }; readStdin?: () => Promise<string>; stopped?: () => Promise<void> }

export async function main(fullArgv: string[], env: NodeJS.ProcessEnv = process.env, io: MainIo = {}): Promise<number> {
  const dd = fullArgv.indexOf("--");
  const argv = dd >= 0 ? fullArgv.slice(0, dd) : fullArgv;
  const tail = dd >= 0 ? fullArgv.slice(dd + 1) : [];
  // The command is the first positional argument; the global options (--org x, --api x) may come before it.
  let name: string | undefined;
  try {
    const globals = Object.fromEntries(Object.entries(GLOBAL).map(([k, o]) => [k, { type: o.type, ...(o.short ? { short: o.short } : {}) }])) as ParseArgsConfig["options"];
    name = parseArgs({ args: argv, options: globals, allowPositionals: true, strict: false }).positionals[0];
  } catch { name = argv.find((a) => !a.startsWith("-")); }
  const cmd = name ? COMMANDS[name] : undefined;
  const jsonDefault = env.FIGALA_OUTPUT === "json" || (env.FIGALA_OUTPUT !== "text" && isAgent(env));
  let out: Out = makeOut({ json: jsonDefault || argv.includes("--json"), ...(io.stdout ? { stdout: io.stdout } : {}), ...(io.stderr ? { stderr: io.stderr } : {}) });
  try {
    const options = Object.fromEntries(Object.entries({ ...GLOBAL, ...(cmd?.options ?? {}) }).map(([k, o]) => [k, { type: o.type, ...(o.short ? { short: o.short } : {}), ...(o.multiple ? { multiple: true } : {}) }])) as ParseArgsConfig["options"];
    let parsed;
    try {
      parsed = parseArgs({ args: argv, options, allowPositionals: true, strict: true });
    } catch (e) {
      throw new UsageError(`${(e as Error).message.split("\n")[0]}${name ? `; see \`figala ${name} --help\`` : ""}`);
    }
    const v = parsed.values as Values;
    const pos = parsed.positionals;
    out = makeOut({ json: jsonDefault || !!v.json, ...(io.stdout ? { stdout: io.stdout } : {}), ...(io.stderr ? { stderr: io.stderr } : {}) });
    // A command's own --version (db create --version 17) is its option, not the CLI's version (27th probe, 11-12).
    if ((v.version && !cmd?.options?.version) || name === "version") { out.result({ version: VERSION }, VERSION); return EXIT.ok; }
    if (!name || name === "help" || v.help) {
      const which = name === "help" ? pos[1] : name;
      if (which && !COMMANDS[which]) throw new UsageError(`unknown command ${which}`);
      out.result(which ? helpData().commands.find((c) => c.name === which) : helpData(), helpText(which));
      return EXIT.ok;
    }
    if (!cmd) throw new CliError(`unknown command ${name}`, EXIT.usage, { code: "usage.unknown_command", commands: Object.keys(COMMANDS), next_step: "Run `figala help`." });
    const ctx = makeCtx({ env, out, interactive: !v["no-input"] && interactive(env, io.tty), apiFlag: str(v.api), orgFlag: str(v.org), version: VERSION,
      ...(io.cwd ? { cwd: io.cwd } : {}), ...(io.fetch ? { fetch: io.fetch } : {}), ...(io.sleep ? { sleep: io.sleep } : {}), ...(io.readStdin ? { readStdin: io.readStdin } : {}), ...(io.stopped ? { stopped: io.stopped } : {}) });
    return await cmd.run(ctx, v, commandArgs(name, cmd, v, pos.slice(1), tail), tail);
  } catch (e) {
    const err = e instanceof CliError ? e : new CliError((e as Error)?.message ?? String(e), EXIT.error, { code: "internal" });
    reportError(out, err);
    return err.exit;
  }
}
