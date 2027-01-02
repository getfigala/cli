// The Figala MCP tools (05. fejezet 5.5): names, descriptions, input schemas and hints, shared by the local server
// (`figala mcp`, stdio, the CLI's sign-in) and the remote one (https://mcp.figala.dev/mcp, OAuth). The handlers are not
// here: the local server calls the API, the remote one the panel's business layer.
//
// Rules for every tool: a title and the hints; no secret in a result (variable values, SMTP passwords, tokens, keys go to
// the model's context and the client's log); money and deletion are not tools (a link to the panel, or the CLI); the
// destructive ones and approving a fork's preview ask a person. The order of this list is the order of tools/list.
import * as z from "zod/v4";

export type Scope = "read" | "deploy" | "admin";
export type Where = "local" | "remote";

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  input: z.ZodObject;
  /** The OAuth scope the remote server asks for (admin ⊇ deploy ⊇ read). */
  scope: Scope;
  readOnly: boolean;
  destructive?: boolean;
  /** It overwrites something that exists (a variable, a setting, the app's own data): destructiveHint too, without our own question. */
  overwrites?: boolean;
  idempotent?: boolean;
  /** It reaches people outside the workspace (an email to a client): openWorldHint. */
  openWorld?: boolean;
  /** Only on one of the servers (login and the local folder only locally). */
  only?: Where;
  /** A person approves every call (Claude Code: `anthropic/requiresUserInteraction`). */
  human?: boolean;
  /** The question for the confirmation; null: no confirmation for these arguments. */
  confirm?: (args: Record<string, unknown>) => string | null;
}

const project = z.string().min(1).optional()
  .describe("Project slug or id (list_projects shows them). Locally it defaults to the project linked to the folder (figala.toml or .figala).");
const service = z.string().min(1).optional().describe("Service name in the project, for example web (default: the primary service)");
const environment = z.string().min(1).optional().describe("Environment name: production (default) or a preview such as pr-12");
const format = z.enum(["concise", "detailed"]).default("concise").describe("concise: the essentials; detailed: every field and the ids");

const t = (d: ToolDef) => d;

export const TOOLS: ToolDef[] = [
  t({ name: "whoami", title: "Who am I", scope: "read", readOnly: true, idempotent: true,
    description: "The signed-in account, the organization and the scopes. Call it first: if nobody is signed in, the local server says so and login gives the user a link. With include it also answers what this month has used up (build minutes, traffic, logs, email, awake hours, against the limits) and what the organization pays for, when that renews or ends, and where to cancel.",
    input: z.object({ include: z.array(z.enum(["usage", "billing"])).max(2).optional().describe("usage: this month against the plan's limits; billing: the subscription, read only (owner, admin or billing role)") }) }),
  t({ name: "login", title: "Sign in", scope: "read", readOnly: false, idempotent: true, only: "local",
    description: "Sign in this computer's Figala CLI with a device code. The first call returns a link and a code: show the link to the user and ask them to approve. Call login again after they did; it waits up to 30 seconds for the approval and then says signed_in or still pending.",
    input: z.object({}) }),
  t({ name: "list_projects", title: "List projects", scope: "read", readOnly: true, idempotent: true,
    description: "The organization's projects with their address, plan and status; hint is there when a live app answers with an error on its address.",
    input: z.object({ response_format: format }) }),
  t({ name: "project_status", title: "Project status", scope: "read", readOnly: true, idempotent: true,
    description: "One project: its environments and services with their addresses, the live deployment and the last deployment (with the failure code if it failed); stopped says why nothing runs when the whole project is paused or stopped. A live service whose address answers with an error has hint (what fails and the fix); last_restart says when and why the process stopped by itself (out of memory, an exit code) and how often in 24 hours; last_run is the last scheduled run of a cron service; security lists what the build scan found in the code.",
    input: z.object({ project, response_format: format }) }),
  t({ name: "create_project", title: "Create a project", scope: "admin", readOnly: false,
    description: "A new project with its production environment; the address is <slug>.figala.app. The default plan is free: no card, deploy right away. A paid plan needs a live subscription: without one the project is created on the free plan and the result has payment_required and checkout_url (the checkout moves this project to the requested plan): give that link to the user, no payment is taken here. With a live subscription a new Pro project goes on the next invoice, prorated: call it first without confirm, tell the user, then call again with confirm: true.",
    input: z.object({
      name: z.string().min(1).max(100).describe("Display name"),
      slug: z.string().optional().describe("3-24 characters [a-z0-9-], starts with a letter, no --; default: derived from the name"),
      plan: z.enum(["free", "pro", "pool"]).optional().describe("Default: free (forever free, on <name>.figala.app), or pool in an organization on the Business plan (its projects share one pool)"),
      confirm: z.boolean().optional().describe("plan pro: true after the user agreed to the paid plan"),
    }) }),
  t({ name: "validate_config", title: "Validate figala.toml, or make one from Docker Compose", scope: "read", readOnly: true, idempotent: true,
    description: "Check a figala.toml without deploying: every error at once, with the key path, line and column. Pass the text, or locally the folder that holds figala.toml. With compose (the text of a docker-compose.yml) it returns the matching figala.toml: containers as services, Postgres, MariaDB or Redis as the managed database, addresses and passwords as references, plus notes and the variables to set after the first deploy (set_after). Nothing is created.",
    input: z.object({
      config: z.string().max(65_536).optional().describe("The figala.toml text"),
      compose: z.string().max(65_536).optional().describe("Instead of config: the text of a Docker Compose file to convert to figala.toml"),
      project: z.string().optional().describe("With compose: the project name to write into figala.toml"),
      folder: z.string().optional().describe("Local server only: the folder with figala.toml, relative to the working folder (default .)"),
    }) }),
  t({ name: "deploy", title: "Deploy", scope: "deploy", readOnly: false,
    description: "Start a deployment and return at once with deployment_id; then poll deployment_status until live or failed (on failure, explain_failure). Sources: folder (local server only: the folder is packed without .env*, .git, node_modules and what .gitignore excludes; without service, every service that its figala.toml builds goes with it, listed in also), repo (the connected GitHub branch, built now; connect_git first), or template (from list_templates: a direct template deploys at once; a repository template creates a new GitHub repository). Locally without sign-in the folder deploys before sign-in: only the user can see it, and the result has claim_url for them.",
    input: z.object({
      project, service,
      folder: z.string().optional().describe("Local server only: the folder to deploy, relative to the working folder (default .)"),
      repo: z.boolean().optional().describe("true: build the head of the service's connected GitHub branch"),
      ref: z.string().optional().describe("With repo: another branch"),
      template: z.string().optional().describe("A template id from list_templates: into an existing project (create_project makes one). A direct template deploys at once (no repository); a repository template creates a GitHub repository named repo_name"),
      repo_name: z.string().optional().describe("With a repository template: the new repository's name"),
      redeploy: z.boolean().optional().describe("true: deploy the live version again without a build, so changed variables take effect; with nothing live yet, the last attempt"),
      predeploy: z.string().max(2000).optional().describe("With redeploy or repo: set the command that runs before each new version goes live, for example the migration that makes the tables (none: take it away). For a folder it goes into figala.toml"),
      environment: z.string().optional().describe("The environment of the service (default production; for example pr-12)"),
    }) }),
  t({ name: "list_deployments", title: "List deployments", scope: "read", readOnly: true, idempotent: true,
    description: "The service's deployments, newest first, with status, trigger and failure code; live marks the one serving now, with hint when its address answers with an error.",
    input: z.object({ project, service, limit: z.int().min(1).max(50).default(10).describe("At most this many") }) }),
  t({ name: "deployment_status", title: "Deployment status", scope: "read", readOnly: true, idempotent: true,
    description: "One deployment: queued, building, migrating, starting, live, failed, cancelled, superseded or rolled_back; with failure.code when it failed, and with response_format detailed its transitions. While it is underway, pass wait_seconds 50: the call waits for the outcome, so there is no need to poll quickly. When the log shows that the app cannot be reached (it listens on localhost or on another port), hint says so within a minute: fix it and deploy again. When a new live app answers an error on its own address, first_answer has the status and what to fix.",
    input: z.object({ deployment_id: z.string().describe("The id deploy or list_deployments returned"), response_format: format,
      wait_seconds: z.int().min(0).max(50).optional().describe("Wait up to this long while the deployment is queued, building, migrating or starting (default 0)") }) }),
  t({ name: "logs", title: "Read logs", scope: "read", readOnly: true, idempotent: true,
    description: "The service's runtime log (oldest line first), or with deployment_id the build log of that deployment. Narrow with since, query and level; for older lines pass next_cursor as cursor.",
    input: z.object({
      project, service,
      deployment_id: z.string().optional().describe("The build log of this deployment instead of the runtime log"),
      since: z.string().optional().describe("30s, 15m, 2h, 7d or an RFC 3339 time (default 1h)"),
      query: z.string().max(200).optional().describe("Lines containing this text (case-insensitive)"),
      level: z.string().max(20).optional().describe("One level, for example error"),
      limit: z.int().min(1).max(500).default(100),
      cursor: z.string().optional().describe("next_cursor of the previous call (older lines)"),
    }) }),
  t({ name: "explain_failure", title: "Explain a failure", scope: "read", readOnly: true, idempotent: true,
    description: "Why a deployment failed, or why a live one answers with an error (it has a hint), and how to fix it: the code, the cause found in the build or runtime log, up to five evidence lines, and the fix steps.",
    input: z.object({ deployment_id: z.string() }) }),
  t({ name: "add_service", title: "Add a service", scope: "deploy", readOnly: false,
    description: "A new service in the project: web, worker, cron (with schedule and start_command), static, or image (a ready image from a public registry, deployed at once).",
    input: z.object({
      project, environment,
      name: z.string().describe("1-20 characters [a-z0-9-], starts with a letter"),
      type: z.enum(["web", "worker", "cron", "static", "image"]).default("web"),
      start_command: z.string().max(2000).optional().describe("The start command (cron: the command it runs)"),
      cron_schedule: z.string().max(200).optional().describe("For cron: 5-field schedule in UTC, for example 0 3 * * *"),
      image: z.string().optional().describe("For image: the image reference, for example nginx:1.29"),
      port: z.int().min(1).max(65535).optional(),
    }) }),
  t({ name: "restart_service", title: "Restart a service", scope: "deploy", readOnly: false, idempotent: true,
    description: "Restart the service with the same version, rolling: the old instances stop after the new ones are ready.",
    input: z.object({ project, service }) }),
  t({ name: "scale_service", title: "Scale a service", scope: "deploy", readOnly: false, destructive: true, idempotent: true, human: true,
    description: "Set the number of instances (0-10) without a new deployment. 0 stops the service. The plan's limit applies.",
    input: z.object({ project, service, replicas: z.int().min(0).max(10) }),
    confirm: (a) => (a.replicas === 0 ? "Stop the service (0 instances)? It will not answer until scaled up again." : null) }),
  t({ name: "sleep_environment", title: "Put an environment to sleep", scope: "deploy", readOnly: false, destructive: true, idempotent: true, human: true,
    description: "Put a preview, or the production environment of a free project, to sleep: its apps go to 0 instances and its database hibernates; the first real request wakes it. A free app also sleeps by itself after 15 minutes without real traffic. Production on a paid plan is always awake.",
    input: z.object({ project, environment: z.string().describe("The preview (for example pr-12) or production") }),
    confirm: (a) => `Put the environment ${String(a.environment)} to sleep?` }),
  t({ name: "wake_environment", title: "Wake an environment", scope: "deploy", readOnly: false, idempotent: true,
    description: "Wake a sleeping preview or free production environment, as its first request would. A paused free project (7 days without real traffic) is resumed by this too. A free app cannot stay awake: always_awake true gets the checkout link of the Pro plan (402); so does waking after the account's 750 awake hours of the month are used up. The app needs some seconds to start; answers says whether its address already responds.",
    input: z.object({ project, environment: z.string().describe("The preview (for example pr-12) or production"),
      always_awake: z.boolean().optional().describe("keep it always awake: the Pro plan (on a free project the answer is the checkout link)") }) }),
  t({ name: "set_env", title: "Set variables", scope: "deploy", readOnly: false, overwrites: true, idempotent: true,
    description: "Set variables (merged; the others stay). A new variable is secret unless plain is true or it has a public prefix (NEXT_PUBLIC_, VITE_, …); values never come back. References: ${{db.DATABASE_URL}}, ${{<service>.PUBLIC_URL}}. The result says whether a redeploy or a rebuild is needed. Deleting a variable is not here (CLI or panel).",
    input: z.object({
      project, service, environment,
      scope: z.enum(["service", "environment", "project"]).default("service"),
      variables: z.record(z.string(), z.string()).describe("KEY → value"),
      plain: z.boolean().optional().describe("Not secret: the value can be read back"),
      build: z.boolean().optional().describe("Also available at build time"),
    }) }),
  t({ name: "get_env", title: "Read variables", scope: "read", readOnly: true, idempotent: true,
    description: "The variables of a scope: the keys, the flags, and the values of the non-secret ones (a secret value never comes back).",
    input: z.object({ project, service, environment, scope: z.enum(["service", "environment", "project"]).default("service") }) }),
  t({ name: "add_database", title: "Add a database", scope: "deploy", readOnly: false,
    description: "A new database in the environment, with the plan's size and daily backups: Postgres (default), or MariaDB or Valkey on Pro. The environment gets DATABASE_URL (Valkey: REDIS_URL) as a reference; redeploy the app. Returns at once; database_status shows when it is ready.",
    input: z.object({
      project, environment,
      name: z.string().optional().describe("Default db; the reference is ${{<name>.DATABASE_URL}}"),
      engine: z.enum(["postgres", "mariadb", "valkey"]).default("postgres"),
      version: z.int().optional().describe("postgres 17 or 18 (default 18), mariadb 12, valkey 9"),
      extensions: z.array(z.string()).max(20).optional().describe("Postgres: pgvector, pg_trgm, citext, postgis and others"),
    }) }),
  t({ name: "database_status", title: "Database status", scope: "read", readOnly: true, idempotent: true,
    description: "A database: status, engine, size, the reference variable, the pooler and the backups (the earliest restorable time). Never the password. While it is being created, pass wait_seconds 50: the call waits until it is ready.",
    input: z.object({ project, environment, database: z.string().optional().describe("Name or id (default: the only one)"),
      wait_seconds: z.int().min(0).max(50).optional().describe("Wait up to this long while the database is being created (default 0)") }) }),
  t({ name: "restore_database", title: "Restore a database", scope: "admin", readOnly: false,
    description: "Restore into a NEW cluster; the database keeps running until the user swaps in the panel or the CLI (figala db swap). Postgres on Pro and up: any minute since the first backup. On the free plan: the latest state or one of the daily backups of the last 3 days (backup_id from database_status); a point in time there gets 402 with the checkout link.",
    input: z.object({ project, environment, database: z.string().optional(),
      target_time: z.string().optional().describe("RFC 3339 time (default: the latest state)"),
      backup_id: z.string().optional().describe("instead of target_time: the state at the end of this base backup (database_status lists the recent ones)") }) }),
  t({ name: "query_database", title: "Query a database", scope: "deploy", readOnly: true, idempotent: true,
    description: "Run one read-only SQL statement on a Postgres database with parameters ($1, $2…): a read-only role in a read-only transaction, at most limit rows, 15 seconds. Writing is not possible here (the CLI's db query --write).",
    input: z.object({ project, environment, database: z.string().optional(), sql: z.string().min(1).max(100_000),
      params: z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).max(100).optional(),
      limit: z.int().min(1).max(500).default(50),
      restore_id: z.string().optional().describe("Look at the copy of a ready restore before the swap (the id from restore_database)") }) }),
  t({ name: "add_bucket", title: "Add file storage", scope: "deploy", readOnly: false,
    description: "A file storage bucket (S3-compatible, in the EU) for the project; the production environment gets the S3_* variables (names only here, never the key).",
    input: z.object({ project, name: z.string().min(1).max(20), public: z.boolean().optional().describe("Public read (default private)") }) }),
  t({ name: "run_job", title: "Run a one-off job", scope: "deploy", readOnly: false, overwrites: true,
    description: "Run a command once with the image and variables of the service's live version (a seed, a migration): it waits up to wait_seconds and returns the log lines (secrets masked) and the exit code; if it is still running, call again with job_id.",
    input: z.object({ project, service,
      command: z.string().min(1).max(64_000).optional().describe("The command (/bin/sh -c)"),
      job_id: z.string().optional().describe("Keep waiting for this job instead of starting one"),
      timeout_seconds: z.int().min(10).max(3600).optional().describe("The job's own limit (default 900)"),
      wait_seconds: z.int().min(1).max(50).default(45).describe("How long this call waits (clients give up on a call after 60 seconds)") }) }),
  t({ name: "wordpress", title: "Run WP-CLI on a WordPress site", scope: "deploy", readOnly: false, overwrites: true,
    description: "Run a WP-CLI command (developer.wordpress.org/cli/commands) in a Figala Sites (WordPress) service's container, with its database and files: content (post, term, menu, comment, media), plugins and themes, options, users, search-replace, export, cache, cron, core updates. args are the words after `wp`, for example [\"post\",\"list\",\"--post_type=page\",\"--format=json\"]. Plugins' own commands work too (wp redis, wp wc, …). Not available: eval, shell, db, config, cli, package and password hashes (the site's secrets stay inside). It runs as a one-off job (usually 10-40 s) and returns the output with secrets masked; if it is still running, call again with job_id. A plugin from wordpress.org is checked first: a closed one is refused, a long unmaintained one is flagged. Installing a plugin from a URL or ZIP needs the user's confirmation. Before every change the site is backed up automatically (the database and the plugins and themes, the newest 10 kept): [\"figala\",\"backups\"] lists them, [\"figala\",\"restore\",\"--last\"] or [\"figala\",\"restore\",\"<id>\"] undoes (it saves the current state first; it needs the user's confirmation, because changes since the backup, comments and orders too, are replaced). After a content change the edge cache of the site is purged by the site itself.",
    input: z.object({
      project, service,
      args: z.array(z.string().max(32_000)).min(1).max(64).optional().describe("The WP-CLI arguments after `wp` (a page's content fits in one: at most 32 000 characters each)"),
      job_id: z.string().optional().describe("Keep waiting for an earlier call that was still running"),
      timeout_seconds: z.int().min(10).max(900).default(300).describe("The job's time limit"),
      wait_seconds: z.int().min(5).max(50).default(45).describe("How long this call waits for the output (clients give up on a call after 60 seconds)"),
    }),
    confirm: (a) => {
      const args = (a.args as string[] | undefined) ?? [];
      const kulso = args[0] === "plugin" && args[1] === "install" ? args.slice(2).filter((x) => !x.startsWith("--") && (/^https?:\/\//i.test(x) || /\.zip$/i.test(x))) : [];
      if (args[0] === "figala" && args[1] === "restore") return `Restore the site to backup ${args[2] ?? "(the newest)"}? Changes since then (posts, comments, orders) are replaced; the current state is backed up first.`;
      return kulso.length ? `Install a plugin from outside the wordpress.org directory (${kulso.join(", ")})? Its code runs on the site with full access.` : null;
    } }),
  t({ name: "add_domain", title: "Add a custom domain", scope: "deploy", readOnly: false,
    description: "Attach a custom domain to a service: returns the DNS records the user sets at their DNS provider (the _figala TXT and a CNAME; for an apex domain the way that fits the provider), dns_url (the provider's DNS page) and, where the provider supports it, one_click_url: the user signs in there and approves the records. Then domain_status with check true. A <name>.figala.app hostname instead renames the free project's address (the old one redirects for 30 days; once every 30 days).",
    input: z.object({ project, service, hostname: z.string().min(3).max(253),
      apex_mode: z.enum(["cloudflare", "redirect", "serve"]).optional().describe("Only for an apex domain"),
      migration: z.boolean().optional().describe("The domain still serves elsewhere: certificate first, then the switch") }) }),
  t({ name: "domain_status", title: "Domain status", scope: "read", readOnly: true, idempotent: true,
    description: "A domain's status with the reason and the records still to set; check true runs the DNS check now and waits up to 20 seconds for it.",
    input: z.object({ project, hostname: z.string().describe("The hostname or the domain id"), check: z.boolean().optional() }) }),
  t({ name: "connect_git", title: "Connect a GitHub repository", scope: "deploy", readOnly: false, overwrites: true, idempotent: true,
    description: "Connect a GitHub repository: from then on a push to the branch deploys. In a project without a service it creates the service with the Postgres database and the migration command the code asks for, and starts the first build (deployment_id): no add_service before it. A service that never ran gets the same (then deploy with repo true); one that ran keeps its settings, and missing says what its code asks for and it does not have. If the Figala Deploy app cannot see the repository, the result has github_connect_url: the user installs the app there, then call again.",
    input: z.object({ project, service, repo: z.string().describe("owner/name"), branch: z.string().optional(),
      predeploy: z.string().max(2000).optional().describe("The command that runs before each new version goes live, for example the migration (default for a new service: what the code shows; none: no command)"),
      database: z.boolean().optional().describe("true: create a Postgres database, false: none (default for a new service: when the code asks for one)") }) }),
  t({ name: "list_previews", title: "List previews", scope: "read", readOnly: true, idempotent: true,
    description: "The project's pull request previews: status (awaiting_approval for a fork), sleeping, protection, title.",
    input: z.object({ project }) }),
  t({ name: "set_protection", title: "Make an app private or public", scope: "deploy", readOnly: false, overwrites: true, idempotent: true,
    description: "Who can open an environment's addresses: private (figala_login: only members of the project's organization, after Figala sign-in) or public (none). Templates whose first visitor becomes the admin (WordPress, Ghost, n8n, …) start private: when the user has finished the app's setup in the browser, make it public. A private production also works for an internal tool. Password protection for previews is in the CLI or the panel.",
    input: z.object({ project, environment, protection: z.enum(["figala_login", "none"]).describe("figala_login: private to the organization; none: public") }),
    confirm: (a) => (a.protection === "none" ? `Make ${a.environment ? String(a.environment) : "production"} public? Anyone with the address can open it; finish the app's setup first.` : null) }),
  t({ name: "approve_preview", title: "Approve a fork's preview", scope: "deploy", readOnly: false, human: true,
    description: "Approve the preview of a pull request from a fork: then its code builds and runs (without secrets). A person decides; it needs a signed-in user, not an API token.",
    input: z.object({ project, preview: z.string().describe("The pull request number or the preview name, for example 12 or pr-12") }),
    confirm: (a) => `Run the code of pull request ${String(a.preview)} from a fork?` }),
  t({ name: "rollback", title: "Roll back", scope: "deploy", readOnly: false, destructive: true, idempotent: true, human: true,
    description: "Roll the service back to an earlier live deployment (default: the one before the live one): image, settings and variables together, without a rebuild. The database does not roll back.",
    input: z.object({ project, service, deployment_id: z.string().optional().describe("The earlier deployment (list_deployments)") }),
    confirm: (a) => `Roll back ${a.service ? String(a.service) : "the service"}${a.deployment_id ? ` to ${String(a.deployment_id)}` : " to the previous version"}?` }),
  t({ name: "list_templates", title: "List templates", scope: "read", readOnly: true, idempotent: true,
    description: "The templates deploy can start from (template: <id>).", input: z.object({}) }),
  t({ name: "export_project", title: "Export a project", scope: "admin", readOnly: false,
    description: "Export the whole project (EU Data Act, free): database dumps, volumes, file list, variables with secrets, figala.toml. Returns export_id; call again with export_id for the status and, when ready, one-hour download links.",
    input: z.object({ project, export_id: z.string().optional().describe("An earlier export: its status and parts instead of a new export") }) }),
  t({ name: "mail_setup", title: "Set up app email", scope: "deploy", readOnly: false, overwrites: true, idempotent: true,
    description: "Turn app email on or off for the project (each service gets SMTP_URL), and optionally add a sending domain: the result has the domain's three CNAMEs for the user's DNS. Until a domain is active, mail goes from <name>@apps.figala.app to anyone (50 a day, 200 a month). Returns the status and the monthly limit.",
    input: z.object({ project, enabled: z.boolean().optional(), domain: z.string().optional().describe("The sending domain's root, for example shop.example") }) }),
  t({ name: "create_smtp_credential", title: "Create an SMTP credential", scope: "admin", readOnly: false,
    description: "A manual SMTP credential for a service. The password is not returned: services get ${{mail.SMTP_URL}} automatically; for outside use the user sees it once in the panel or the CLI (figala mail smtp create).",
    input: z.object({ project, service }) }),
  t({ name: "mail_log", title: "App email log", scope: "read", readOnly: true, idempotent: true,
    description: "The sending log of the last 30 days, newest first: recipient, Message-ID, status (without subject and content).",
    input: z.object({ project, recipient: z.string().optional(), status: z.string().optional(), limit: z.int().min(1).max(200).default(50) }) }),
  t({ name: "mail_suppressions", title: "Suppressed addresses", scope: "read", readOnly: true, idempotent: true,
    description: "Addresses the gate refuses (bounced, complained). Removing one is not here (CLI or panel).",
    input: z.object({ project, limit: z.int().min(1).max(200).default(50) }) }),
  t({ name: "mail_dns_status", title: "Sending domain records", scope: "read", readOnly: true, idempotent: true,
    description: "A sending domain's state and its records (three CNAMEs and DMARC), each with what DNS shows now; while it is not active, dns_url and one_click_url for the user where available.",
    input: z.object({ project, domain: z.string().describe("The sending domain's root") }) }),
  t({ name: "manage_project", title: "Manage a project", scope: "deploy", readOnly: false, overwrites: true, openWorld: true,
    description: "What has no tool of its own. Settings: read_config (the live figala.toml, no secret values), apply_config (toml; dry_run true only says what would change). Free project: pause (the app and database stop, the data stays), resume, rename (address; the old one redirects for 30 days). Handover: transfer (an organization's slug or an email gets an offer by email; after they accept, the project is theirs), transfers, cancel_transfer. Shared database: share_database (another project of the organization reads this project's Postgres, read only, both on a paid plan), shared_databases (who reads it, and what this project reads), unshare_database. File storage: files (one folder), file_link (download or upload address, 15 minutes). Notifications of the organization: notifications (channels, events), set_notification, connect_channel (telegram: a link for the user; Slack and Discord addresses are secret, so with the CLI or the panel), test_channel, remove_channel. members lists the people; changing them is for a signed-in person in the panel.",
    input: z.object({
      action: z.enum(["read_config", "apply_config", "pause", "resume", "rename", "transfer", "transfers", "cancel_transfer", "share_database", "shared_databases", "unshare_database", "files", "file_link", "notifications", "set_notification", "connect_channel", "test_channel", "remove_channel", "members"]),
      project,
      toml: z.string().max(65_536).optional().describe("apply_config: the whole figala.toml"), dry_run: z.boolean().optional().describe("apply_config: only say what would change"),
      address: z.string().max(80).optional().describe("rename: the new name; gives <name>.figala.app"),
      to: z.string().max(254).optional().describe("transfer: the receiver's organization slug or email"), note: z.string().max(500).optional().describe("transfer: a short message in the email, without links"),
      transfer_id: z.string().max(60).optional().describe("cancel_transfer: the id from transfers"),
      reader: z.string().max(60).optional().describe("share_database, unshare_database: the project that reads it (slug or id)"), share_name: z.string().max(20).optional().describe("share_database: the name it gets there (default: this project's)"),
      bucket: z.string().max(60).optional().describe("files, file_link: the storage's name (default: the only one)"), folder: z.string().max(1024).optional().describe("files: the folder; default the root"),
      key: z.string().max(1024).optional().describe("file_link: the file's path"), upload: z.boolean().optional().describe("file_link: an address to PUT the file to"), cursor: z.string().max(2048).optional().describe("files: next_cursor of the page before"),
      event: z.string().max(64).optional().describe("set_notification: an event, for example deployment.failed"), channel: z.string().max(60).optional().describe("email, a channel's id, or its kind if there is one of it"), enabled: z.boolean().optional().describe("set_notification: true sends it there"),
      group: z.boolean().optional().describe("connect_channel: a Telegram group instead of a private chat"),
    }),
    confirm: (a) => a.action === "pause" ? `Pause ${a.project ? String(a.project) : "the project"}? The app and its database stop until it is resumed; the data stays.`
      : a.action === "transfer" ? `Offer ${a.project ? String(a.project) : "the project"} to ${String(a.to ?? "")}? They get an email; after they accept, the project is theirs.`
      : a.action === "rename" ? `Change the address to ${String(a.address ?? "")}.figala.app? The old one redirects for 30 days, and the next change is possible in 30 days.`
      : a.action === "share_database" ? `Let ${String(a.reader ?? "")} read the whole database of ${a.project ? String(a.project) : "the project"}? It cannot write; unshare_database ends it.`
      : a.action === "unshare_database" ? `Stop ${String(a.reader ?? "")} from reading the database of ${a.project ? String(a.project) : "the project"}? Its app loses the connection.`
      : a.action === "remove_channel" ? `Remove the notification channel ${String(a.channel ?? "")}?` : null }),
];

export const INSTRUCTIONS = [
  "Figala is a European app platform: these tools deploy apps with databases, domains and email, read logs and roll back.",
  "Start with whoami. Locally, if nobody is signed in: when the user has a Figala account, call login and give them its link before you deploy; without an account, deploy works for a folder before sign-in and the user claims the app with a link.",
  "Deployments are asynchronous: deploy returns deployment_id, then call deployment_status with wait_seconds 50 until it is live or failed; on failure call explain_failure and fix the code.",
  "Results never contain secrets. Paying, changing a plan and deleting a project, service or database are not tools: the result gives the user a link to the panel, deletion is in the CLI or the panel. A new project on the Pro plan needs the user's agreement (confirm).",
  "Errors carry next_step: follow it before asking the user.",
].join(" ");
