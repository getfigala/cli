// `figala env`: the variables of a scope (05. fejezet 5.2). Scope: org < project < environment < service; the narrower wins.
//
//   figala env [list]                       the service's variables (secret values never come back: shown as secret)
//   figala env set KEY=VALUE … [--plain] [--build]   a new variable is secret by default (its value never comes back),
//                                                   except the public prefixes (NEXT_PUBLIC_, VITE_, …); --plain: readable
//   figala env set KEY --stdin [--secret]   the value from stdin: it stays out of the process list and the shell history
//   figala env unset KEY …
//   figala env pull [file]                  the non-secret values into a file (default .env.figala; --force overwrites)
//   figala env push [file]                  a dotenv file (default .env) as variables, merged; --secret marks all secret;
//                                           the names Figala sets itself (PORT, HOSTNAME, FIGALA_…) are left out, and said so
//   --scope service|environment|project|org (default service), --env <name> for the environment scope
//
// Setting tells what is needed for the change to take effect: nothing, a redeploy (`figala redeploy`) or a rebuild.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Api } from "../api.ts";
import { type Ctx, pickEnvironment, pickService, projectTarget } from "../context.ts";
import { CliError, EXIT, UsageError } from "../output.ts";

export interface EnvFlags { project?: string | undefined; service?: string | undefined; scope?: string | undefined; env?: string | undefined;
  secret: boolean; plain: boolean; build: boolean; stdin: boolean; force: boolean }
type Variable = { key: string; value: string | null; secret: boolean; build: boolean; runtime: boolean; updated_at: string };

const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** The names the platform sets itself; the API refuses the whole request if one of them is in it. */
export const RESERVED = /^(PORT|HOSTNAME|FIGALA_.*)$/;

async function scopePath(ctx: Ctx, flags: EnvFlags): Promise<{ api: Api; path: string; scope: string; name: string }> {
  // Only the service scope needs a service; the others work before the first deployment (27th probe, 11-12).
  const { api, project, o } = await projectTarget(ctx, flags);
  switch (flags.scope ?? "service") {
    case "service": { const svc = pickService(o, flags.service, ctx.link?.service_id, "Before the first deployment set it for the whole project: add --scope project."); return { api, path: `/v1/services/${svc.id}/variables`, scope: "service", name: svc.name }; }
    case "environment": { const e = pickEnvironment(o, flags.env); return { api, path: `/v1/environments/${e.id}/variables`, scope: "environment", name: e.name }; }
    case "project": return { api, path: `/v1/projects/${project.id}/variables`, scope: "project", name: project.slug };
    case "org": {
      const org = api.auth.org ?? (await api.request<any>("GET", "/v1/me")).data?.organization?.id;
      if (!org) throw new CliError("no organization selected", EXIT.usage, { code: "org.not_selected", next_step: "Pass --org or run `figala orgs use <slug>`." });
      return { api, path: `/v1/orgs/${org}/variables`, scope: "org", name: org };
    }
    default: throw new UsageError("--scope is service, environment, project or org");
  }
}

const requiresStep = (r: string | undefined) => r === "redeploy" ? "Run `figala redeploy` so the running app gets the change."
  : r === "rebuild" ? "A build-time variable changed: run `figala deploy` (or push to the connected branch) to rebuild." : null;

export async function envList(ctx: Ctx, flags: EnvFlags) {
  const t = await scopePath(ctx, flags);
  const vars = (await t.api.request<Variable[]>("GET", t.path)).data ?? [];
  ctx.out.result({ scope: t.scope, name: t.name, variables: vars },
    vars.map((v) => `${v.key}=${v.secret ? "(secret)" : v.value ?? ""}${v.build && !v.runtime ? "  (build only)" : v.build ? "  (build and run time)" : ""}`).join("\n") || `No variables on ${t.scope} ${t.name}.`);
  return EXIT.ok;
}

async function put(ctx: Ctx, t: Awaited<ReturnType<typeof scopePath>>, variables: Record<string, unknown>, verb: string, skipped: string[] = []) {
  const r = await t.api.request<Variable[]>("PUT", t.path, { body: { variables } });
  const next = requiresStep(r.body?.requires);
  const keys = Object.keys(variables);
  // The values are not echoed back: secrets must not reach the output.
  ctx.out.result({ scope: t.scope, name: t.name, [verb]: keys, ...(skipped.length ? { skipped } : {}), requires: r.body?.requires ?? "none", ...(next ? { next_step: next } : {}) },
    `${verb === "set" ? "Set" : "Removed"} ${keys.join(", ")} on ${t.scope} ${t.name}.${skipped.length ? `\nSkipped ${skipped.join(", ")}: Figala sets ${skipped.length > 1 ? "them" : "it"} for every app.` : ""}${next ? `\n${next}` : ""}`);
  return EXIT.ok;
}

/** The value as the API takes it: a plain string keeps the platform's default (secret unless a public prefix). */
function wrapper(flags: EnvFlags) {
  if (flags.secret && flags.plain) throw new UsageError("--secret and --plain exclude each other");
  return (value: string) => (flags.secret || flags.plain || flags.build
    ? { value, ...(flags.secret ? { secret: true } : flags.plain ? { secret: false } : {}), ...(flags.build ? { build: true } : {}) } : value);
}

export async function envSet(ctx: Ctx, args: string[], flags: EnvFlags, readStdin: () => Promise<string>) {
  if (!args.length) throw new UsageError("usage: figala env set KEY=VALUE … | figala env set KEY --stdin");
  const variables: Record<string, unknown> = {};
  const wrap = wrapper(flags);
  if (flags.stdin) {
    if (args.length !== 1 || args[0]!.includes("=")) throw new UsageError("with --stdin give one KEY (without =VALUE)");
    const value = (await readStdin()).replace(/\r?\n$/, "");
    variables[args[0]!] = wrap(value);
  } else {
    for (const a of args) {
      const i = a.indexOf("=");
      if (i < 1) throw new UsageError(`${a}: use KEY=VALUE (or KEY --stdin)`);
      variables[a.slice(0, i)] = wrap(a.slice(i + 1));
    }
    if (flags.secret) ctx.out.info("tip: `figala env set KEY --stdin --secret` keeps a secret out of the process list and the shell history");
  }
  for (const k of Object.keys(variables)) if (!KEY.test(k)) throw new UsageError(`${k} is not a valid variable name`);
  return put(ctx, await scopePath(ctx, flags), variables, "set");
}

export async function envUnset(ctx: Ctx, keys: string[], flags: EnvFlags) {
  if (!keys.length) throw new UsageError("usage: figala env unset KEY …");
  return put(ctx, await scopePath(ctx, flags), Object.fromEntries(keys.map((k) => [k, null])), "removed");
}

const quote = (v: string) => (/^[A-Za-z0-9_./:@,+-]*$/.test(v) ? v : `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\$/g, "\\$")}"`);

export async function envPull(ctx: Ctx, file: string | undefined, flags: EnvFlags) {
  const path = resolve(ctx.root, file ?? ".env.figala");
  if (existsSync(path) && !flags.force) throw new CliError(`${path} exists`, EXIT.usage, { code: "env.file_exists", next_step: "Pass --force to overwrite it, or name another file." });
  const t = await scopePath(ctx, flags);
  const vars = (await t.api.request<Variable[]>("GET", t.path)).data ?? [];
  const lines = [`# figala env pull: ${t.scope} ${t.name}. Secret values are not downloaded.`,
    ...vars.map((v) => (v.secret || v.value === null ? `# ${v.key} is secret` : `${v.key}=${quote(v.value)}`))];
  writeFileSync(path, `${lines.join("\n")}\n`, { mode: 0o600 });
  const secrets = vars.filter((v) => v.secret).map((v) => v.key);
  ctx.out.result({ path, written: vars.length - secrets.length, secret_not_written: secrets }, `Wrote ${vars.length - secrets.length} variables to ${path}${secrets.length ? ` (secret, not written: ${secrets.join(", ")})` : ""}.`);
  return EXIT.ok;
}

/** A dotenv file: KEY=VALUE lines, `export ` allowed, "…" with escapes, '…' literal, # comments. */
export function parseDotenv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(lines[i]!);
    if (!m) continue;
    let v = m[2]!;
    if (v.startsWith('"')) {
      // Character by character: \n is a newline, \x is x; the value may run over several lines until the closing quote.
      let s = v.slice(1);
      let res = "";
      for (let j = 0; ;) {
        if (j >= s.length) { if (i + 1 < lines.length) { s += `\n${lines[++i]}`; continue; } break; }
        const c = s[j]!;
        if (c === "\\" && j + 1 < s.length) { res += s[j + 1] === "n" ? "\n" : s[j + 1]; j += 2; continue; }
        if (c === '"') break;
        res += c;
        j++;
      }
      v = res;
    } else if (v.startsWith("'")) {
      const end = v.indexOf("'", 1);
      v = end < 0 ? v.slice(1) : v.slice(1, end);
    } else v = v.replace(/\s+#.*$/, "").trim();
    out[m[1]!] = v;
  }
  return out;
}

export async function envPush(ctx: Ctx, file: string | undefined, flags: EnvFlags) {
  const path = resolve(ctx.root, file ?? ".env");
  if (!existsSync(path)) throw new CliError(`no file ${path}`, EXIT.usage, { code: "env.file_missing" });
  const vars = parseDotenv(readFileSync(path, "utf8"));
  if (!Object.keys(vars).length) throw new CliError(`${path} has no KEY=VALUE lines`, EXIT.usage, { code: "env.file_empty" });
  const skipped = Object.keys(vars).filter((k) => RESERVED.test(k)), rest = Object.entries(vars).filter(([k]) => !RESERVED.test(k));
  if (!rest.length) throw new CliError(`${path} has only ${skipped.join(", ")}, which Figala sets for every app`, EXIT.usage, { code: "env.file_empty" });
  const wrap = wrapper(flags);
  return put(ctx, await scopePath(ctx, flags), Object.fromEntries(rest.map(([k, v]) => [k, wrap(v)])), "set", skipped);
}
