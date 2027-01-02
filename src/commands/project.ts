// The project commands: init, link, projects, status, open, whoami, orgs.
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { COMPOSE_FILES, COMPOSE_MAX, ComposeError, type ComposeResult, composeToFigala } from "../compose.ts";
import { readConfig, writeConfig, writeLink } from "../config.ts";
import { type Ctx, confirm, currentProject, held, listProjects, locateProject, needLogin, type Overview, overview, signedIn, stopped, trouble } from "../context.ts";
import { detectProject, projectNameProblems, renderToml, suggestProjectName } from "../detect.ts";
import { signNotes } from "@figala/mcp/signs";
import { openBrowser } from "../login.ts";
import { CliError, EXIT, UsageError } from "../output.ts";
import { hintStep } from "../setup.ts";
import { claimedError, linkClaimed } from "../sandbox.ts";
import { claimStatus } from "./claim.ts";

/** The Compose file of the folder, converted. Without --from a file that only has supporting services (a development
 *  database next to the app) does not describe the app: the folder does. */
function fromCompose(ctx: Ctx, from: string | undefined, project: string): { file: string; compose: ComposeResult } | null {
  // A path the user types is relative to where they stand; the project root (the repository) is only the second guess.
  const typed = from ? [ctx.options.cwd ?? process.cwd(), ctx.root].map((d) => resolve(d, from)) : [];
  const file = from ? typed.find((f) => existsSync(f)) ?? typed[0]! : COMPOSE_FILES.map((f) => join(ctx.root, f)).find((f) => existsSync(f));
  if (!file) return null;
  const refuse = (message: string, next_step: string) => new CliError(message, EXIT.usage, { code: "init.compose_invalid", path: file, next_step });
  if (!existsSync(file) || !statSync(file).isFile()) throw refuse(`no such file: ${from}`, "Pass the path of a Docker Compose file, relative to this folder.");
  if (dirname(file) !== resolve(ctx.root)) ctx.out.info("The paths in the Compose file are relative to its own folder: check `root` and `dockerfile` in figala.toml.");
  try {
    if (statSync(file).size > COMPOSE_MAX) throw new ComposeError(`the file is larger than ${COMPOSE_MAX / 1024} KiB`);
    const compose = composeToFigala(readFileSync(file, "utf8"), { project });
    if (from || compose.web) return { file, compose };
    ctx.out.info(`${basename(file)} has only supporting services, so figala.toml describes the folder. To convert it anyway: figala init --from ${basename(file)}`);
    return null;
  } catch (e) {
    if (!(e instanceof ComposeError)) throw e;
    if (from) throw refuse(`${basename(file)}: ${e.message}`, "Fix the Compose file, or run `figala init` without --from.");
    ctx.out.info(`${basename(file)} was not used: ${e.message}`);
    return null;
  }
}

/** `figala init [--name n] [--from compose.yml] [--force]`: writes figala.toml from the Compose file, or from what the folder looks like. No API call. */
export async function init(ctx: Ctx, flags: { name?: string | undefined; from?: string | undefined; force: boolean }) {
  const file = join(ctx.root, "figala.toml");
  if (existsSync(file) && !flags.force) {
    throw new CliError("figala.toml already exists", EXIT.usage, { code: "init.exists", path: file, next_step: "Edit it, or pass --force to write it again." });
  }
  const d = await detectProject(ctx.root), m = d.signs.migration;
  const names = [d.packageName, basename(ctx.root)].filter((n): n is string => Boolean(n));
  const name = flags.name ?? names.map(suggestProjectName).find(Boolean);
  if (!name) throw new UsageError(`cannot derive a project name from ${ctx.root}: ${names.map((n) => `"${n}" ${projectNameProblems(n).join(", ") || "is not usable"}`).join("; ")}. Pass --name <name>.`);
  const problems = projectNameProblems(name);
  if (problems.length) throw new CliError(`the project name ${name} ${problems.join(", ")}`, EXIT.usage, { code: "init.invalid_name" });
  const c = fromCompose(ctx, flags.from, name);
  if (c) {
    writeFileSync(file, c.compose.toml);
    const { services, set_after, web } = c.compose;
    // The Compose file says nothing about a migration that somebody ran by hand; the code does.
    const notes = [...c.compose.notes, ...(web && !/^predeploy = /m.test(c.compose.toml) ? signNotes(d.signs, { database_url: true, predeploy: null, config_file: true }, "cli").map((message) => ({ level: "warning" as const, service: web, message })) : [])];
    const later = Object.entries(set_after).flatMap(([s, keys]) => keys.map((k) => `figala env set ${k} --service ${s} --stdin`));
    ctx.out.result({ path: file, project: name, source: c.file, web, services, set_after, notes,
      next_step: `Read the notes and check figala.toml, then \`figala deploy\`.${later.length ? " After it, set the variables in set_after, then `figala redeploy`." : ""}` },
      [`Wrote ${file} from ${basename(c.file)}.`, ...notes.map((n) => `${n.level === "warning" ? "! " : "  "}${n.service ? `${n.service}: ` : ""}${n.message}`),
        ...(later.length ? ["Set after the first deploy:", ...later.map((l) => `  ${l}`)] : []), "Next: figala deploy"].join("\n"));
    return EXIT.ok;
  }
  writeFileSync(file, renderToml(name, d));
  const notes = signNotes(d.signs, { database_url: d.wantsPostgres, predeploy: m?.sure ? m.command : null, config_file: true }, "cli");
  ctx.out.result({ path: file, project: name, detected: d, ...(notes.length ? { notes } : {}), next_step: `Check figala.toml${notes.length ? " and read the notes" : ""}, then \`figala deploy\`.` },
    [`Wrote ${file} (${[d.framework ?? d.runtime ?? "unknown", ...(d.wantsPostgres ? ["Postgres"] : []), ...(m?.sure ? [`migration: ${m.command}`] : [])].join(", ")}).`, ...notes.map((n) => `! ${n}`), "Next: figala deploy"].join("\n"));
  return EXIT.ok;
}

/** `figala link [project]`: links this folder to a project (by slug or id) in the organization. */
export async function link(ctx: Ctx, key: string | undefined) {
  const api = await signedIn(ctx);
  if (!key) {
    const all = await listProjects(api);
    if (all.length !== 1) {
      throw new CliError(all.length ? "which project? pass its slug" : "the organization has no project yet", EXIT.usage,
        { code: "link.choose", projects: all.map((p) => p.slug), next_step: all.length ? "Run `figala link <slug>`." : "Run `figala deploy`; it creates the project." });
    }
    key = all[0]!.slug;
  }
  const found = await locateProject(api, key);
  if (!found) throw new CliError(`no project ${key} in your organizations`, EXIT.error, { code: "project.not_found", next_step: "List them with `figala projects`." });
  writeLink(ctx.root, { project_id: found.project.id, ...(found.api.auth.org ? { org_id: found.api.auth.org } : {}), api: ctx.apiBase });
  ctx.out.result({ linked: { id: found.project.id, slug: found.project.slug }, folder: ctx.root }, `Linked ${ctx.root} to ${found.project.slug}.`);
  return EXIT.ok;
}

export async function projects(ctx: Ctx, args: string[] = [], flags: { yes: boolean; eraseNow?: boolean } = { yes: false }) {
  const api = await signedIn(ctx);
  // A törlés (05. fejezet 5.4): kérdez, ügynöknél 2-es kóddal áll meg, amíg a felhasználó nem dönt (--yes). Ügynöki eszköz
  // nincs rá (5.5); a számlázás a törlés előtt fut (az utolsó fizetős projekt a felmondás nélkül 409). A törölt projekt 7 napig
  // visszaállítható (`restore`); `--erase-now` és `erase`: azonnal, végleg (adatfeldolgozói szerződés 9.2).
  if (args[0] === "delete") {
    const key = args[1];
    if (!key) throw new UsageError("usage: figala projects delete <project> [--erase-now] [--yes]");
    const found = await locateProject(api, key);
    if (!found) throw new CliError(`no project ${key} in your organizations`, EXIT.error, { code: "project.not_found", next_step: "List them with `figala projects`." });
    const p = found.project;
    await confirm(ctx, { yes: flags.yes, action: flags.eraseNow ? `erase the project ${p.slug} with its apps, databases, files and backups at once and permanently (no restore)`
      : `delete the project ${p.slug} with its apps, databases and files (restorable for 7 days)`, name: p.slug });
    const r = (await found.api.request<{ deleted_at?: string; restorable_until?: string | null }>("DELETE", `/v1/projects/${p.id}${flags.eraseNow ? "?erase=now" : ""}`)).data;
    ctx.out.result({ deleted: p.slug, id: p.id, ...(r ?? {}) }, flags.eraseNow ? `Project ${p.slug} erased permanently.`
      : `Project ${p.slug} deleted. It can be restored until ${r?.restorable_until ?? "7 days from now"}: figala projects restore ${p.slug}`);
    return EXIT.ok;
  }
  if (args[0] === "deleted" || args[0] === "restore" || args[0] === "erase") {
    const torolt = (await api.request<Array<{ id: string; name: string; slug: string; plan: string; deleted_at: string; restorable_until: string }>>("GET", "/v1/deleted-projects")).data ?? [];
    if (args[0] === "deleted") {
      ctx.out.result({ deleted_projects: torolt }, torolt.length ? torolt.map((p) => `${p.slug.padEnd(26)} ${p.plan.padEnd(9)} restorable until ${p.restorable_until}`).join("\n") : "No restorable deleted projects.");
      return EXIT.ok;
    }
    const key = args[1];
    if (!key) throw new UsageError(`usage: figala projects ${args[0]} <project>${args[0] === "erase" ? " [--yes]" : ""}`);
    const p = torolt.find((x) => x.slug === key || x.id === key);
    if (!p) throw new CliError(`no restorable deleted project ${key}`, EXIT.error, { code: "project.not_found", next_step: "List them with `figala projects deleted` (a project can be restored for 7 days)." });
    if (args[0] === "restore") {
      const r = (await api.request<{ status: string; plan: string; domains_to_reattach: string[] }>("POST", `/v1/deleted-projects/${p.id}/restore`)).data;
      const domainek = r?.domains_to_reattach ?? [];
      ctx.out.result({ restored: p.slug, id: p.id, ...(r ?? {}) }, `Project ${p.slug} restored (${r?.plan ?? p.plan}, ${r?.status ?? "active"}).`
        + (domainek.length ? ` Add its custom domains again: ${domainek.join(", ")} (figala domains add <host>).` : ""));
      return EXIT.ok;
    }
    await confirm(ctx, { yes: flags.yes, action: `erase the deleted project ${p.slug} at once and permanently, with its backups (no restore)`, name: p.slug });
    const r = (await api.request<{ erase_requested_at?: string }>("POST", `/v1/deleted-projects/${p.id}/erase`)).data;
    ctx.out.result({ erased: p.slug, id: p.id, ...(r ?? {}) }, `Project ${p.slug} will be erased permanently within minutes; its backups within a day.`);
    return EXIT.ok;
  }
  if (args[0]) throw new UsageError("usage: figala projects [delete <project> | deleted | restore <project> | erase <project>]");
  const all = await listProjects(api);
  ctx.out.result({ projects: all }, all.length ? all.map((p) => `${p.slug.padEnd(26)} ${p.plan.padEnd(9)} ${p.status.padEnd(10)} ${p.url}${p.hint ? `\n    ${p.hint.service}: ${p.hint.message}` : ""}`).join("\n") : "No projects yet.");
  return EXIT.ok;
}

/** `figala status`: the project, its services with their live and last deployment; before sign-in the sandbox. */
export async function status(ctx: Ctx, flags: { project?: string | undefined }) {
  const api0 = await ctx.api();
  if (api0.auth.kind === "none" || api0.auth.kind === "sandbox") {
    if (!ctx.sandbox && api0.auth.kind === "none" && ctx.link) throw ctx.link.claimed ? claimedError() : needLogin();
    if (!ctx.sandbox && api0.auth.kind === "none") throw new CliError("not signed in, and no deployment in this folder", EXIT.login,
      { code: "auth.required", next_step: "Run `figala deploy` (works without an account) or `figala login`." });
    const s = await claimStatus(ctx);
    const out: Record<string, unknown> = { sandbox: { id: s.id, status: s.status, url: ctx.sandbox?.url ?? null, expires_at: ctx.sandbox?.expires_at ?? null } };
    if (s.status === "active" && ctx.sandbox) {
      const o = await overview(ctx.sandboxApi()!, ctx.sandbox.project_id).catch(() => null);
      if (o) out.services = o.services.map(svcView);
      out.next_step = "Nobody can see the app until it is claimed: `figala claim` gives the link for the user.";
    } else if (s.status === "claimed") out.next_step = claimedError().data!.next_step;
    const text = `Before sign-in: ${s.status}${ctx.sandbox ? `, ${ctx.sandbox.url}, until ${ctx.sandbox.expires_at}` : ""}`;
    if (s.status === "claimed") linkClaimed(ctx, s.projectId);
    ctx.out.result(out, text);
    return EXIT.ok;
  }
  const { project, api } = await currentProject(ctx, api0, flags.project);
  const o = await overview(api, project.id);
  const services = o.services.map(svcView), stop = stopped(o), wait = stop ? null : held(o);
  // Live, and its address answers with an error: the state alone would hide it.
  const bad = o.services.find((s) => s.hint), step = bad ? await hintStep(api, bad.id, bad.hint!, "cli") : null;
  const lines = [`${o.slug}  ${project.plan}  ${o.url}`, ...(stop ? [stop.say] : wait ? [wait.say] : []), ...o.services.map((s) =>
    `  ${s.name.padEnd(16)} ${String(s.last_deployment?.status ?? "never deployed").padEnd(12)} ${s.urls[0] ?? ""}${s.last_deployment?.failure ? `\n    ${s.last_deployment.failure.code}: ${s.last_deployment.failure.message ?? ""}` : ""}${s.hint ? `\n    ${s.hint.message}${s.id === bad?.id ? `\n    ${step}` : ""}` : ""}${baj(s)}${s.security ? `\n    ${s.security.message} ${s.security.url}` : ""}`)];
  ctx.out.result({ project: { id: o.id, slug: o.slug, plan: project.plan, status: o.status ?? project.status, url: o.url }, ...(stop ? { stopped: stop.reason, next_step: stop.say } : wait ? { in_review_since: wait.since, next_step: wait.say } : step ? { next_step: `${bad!.name}: ${step}` } : {}), services, environments: o.environments }, lines.join("\n"));
  return EXIT.ok;
}

const baj = (s: Overview["services"][number]) => { const b = trouble(s); return b ? `\n    ${b.what}\n    ${b.next}` : ""; };
const svcView = (s: Overview["services"][number]) => ({
  id: s.id, name: s.name, type: s.type, primary: s.primary, urls: s.urls, live_deployment_id: s.live_deployment_id, last_deployment: s.last_deployment,
  ...(s.hint ? { hint: s.hint } : {}), ...(s.security ? { security: s.security } : {}), ...(s.last_restart ? { last_restart: s.last_restart } : {}), ...(s.last_run ? { last_run: s.last_run } : {}),
});

/** `figala open [--print]`: the app's address in the browser (for agents and with --print only printed). */
export async function open(ctx: Ctx, flags: { project?: string | undefined; print: boolean }) {
  const api0 = await ctx.api();
  let url: string;
  if ((api0.auth.kind === "none" || api0.auth.kind === "sandbox") && ctx.sandbox) url = ctx.sandbox.url;
  else {
    const { project, api } = await currentProject(ctx, await signedIn(ctx), flags.project);
    const o = await overview(api, project.id);
    url = o.services.find((s) => s.primary)?.urls[0] ?? o.url;
  }
  const opened = !flags.print && ctx.interactive && openBrowser(url);
  ctx.out.result({ url, opened }, url);
  return EXIT.ok;
}

export async function whoami(ctx: Ctx) {
  const api = await ctx.api();
  if (api.auth.kind === "none") throw new CliError("not signed in", EXIT.login, { code: "auth.required", next_step: "Run `figala login` (or set FIGALA_TOKEN)." });
  const me = (await api.request<any>("GET", "/v1/me")).data;
  const who = me?.user?.email ?? (me?.auth?.type === "sandbox" ? "a deployment before sign-in" : `an API token of ${me?.organization?.slug ?? "?"}`);
  ctx.out.result(me, `${who}${me?.organization ? `, organization ${me.organization.slug}` : ""} (${me?.auth?.type}; ${(me?.auth?.scopes ?? []).join(", ")})`);
  return EXIT.ok;
}

/** `figala orgs` lists the organizations, `figala orgs use <slug|id>` sets the default. */
export async function orgs(ctx: Ctx, sub: string | undefined, arg: string | undefined) {
  const api = await signedIn(ctx);
  const me = (await api.request<any>("GET", "/v1/me", { noOrg: true })).data;
  const list = (me?.organizations ?? []) as Array<{ id: string; slug: string; name: string; role: string | null }>;
  const current = readConfig(ctx.env).org ?? null;
  if (!sub) {
    ctx.out.result({ organizations: list.map((o) => ({ ...o, default: o.id === current })) },
      list.map((o) => `${o.id === current ? "*" : " "} ${o.slug.padEnd(24)} ${(o.role ?? "token").padEnd(10)} ${o.name}`).join("\n") || "No organizations.");
    return EXIT.ok;
  }
  if (sub !== "use" || !arg) throw new UsageError("usage: figala orgs [use <slug|id>]");
  const o = list.find((x) => x.slug === arg || x.id === arg);
  if (!o) throw new CliError(`no organization ${arg}`, EXIT.usage, { code: "org.not_found", organizations: list.map((x) => x.slug) });
  writeConfig({ ...readConfig(ctx.env), org: o.id }, ctx.env);
  ctx.out.result({ default: o }, `Default organization: ${o.slug}.`);
  return EXIT.ok;
}
