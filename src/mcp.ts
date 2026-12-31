// `figala mcp`: the local MCP server on stdio (05. fejezet 5.5). The tools and their rules come from @figala/mcp, the
// handlers that work through the API alone from mcp-tools.ts (the remote server in the panel runs the same ones); here
// the folder (deploy, validate_config) and the sign-in (login) are added. The handlers call the API with the CLI's
// sign-in (FIGALA_TOKEN, the keychain or the file), in the folder the client started the server in. A fresh context per
// call, so a sign-in, a link or a sandbox made by one call is seen by the next. stdout is the JSON-RPC channel.
import { readFileSync } from "node:fs";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { buildServer, type Handler } from "@figala/mcp";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { isAgency } from "./agency.ts";
import { Api } from "./api.ts";
import { type Ctx, type CtxOptions, makeCtx } from "./context.ts";
import { startDeploy } from "./commands/deploy.ts";
import { envTable } from "./env-files.ts";
import { loginStep } from "./login.ts";
import { type A, noSecrets, toolHandlers } from "./mcp-tools.ts";
import { CliError, EXIT, makeOut } from "./output.ts";
import { claimPart } from "./sandbox.ts";

export { noSecrets };

/** The folder argument: inside the server's working folder only (an agent must not upload a home folder). */
function inside(ctx: Ctx, folder: string | undefined) {
  const base = ctx.options.cwd ?? process.cwd();
  const dir = resolve(base, folder ?? ".");
  const rel = relative(base, dir);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new CliError(`the path must be inside ${base}`, EXIT.usage, { code: "mcp.folder_outside", next_step: "Pass a folder relative to the project folder, or run the CLI there." });
  }
  return dir;
}

async function deployFolder(ctx: Ctx, a: A): Promise<A> {
  const s = await startDeploy(ctx, { dir: inside(ctx, a.folder), project: a.project, service: a.service, env: a.environment }, "mcp");
  const out: A = { deployment_id: s.r.deployment_id, build_id: s.r.build_id, ...(s.r.upload ? { files: s.r.upload.files } : {}), ...(s.r.variables_not_set ? { variables_not_set: s.r.variables_not_set } : {}), ...(s.r.also ? { also: s.r.also } : {}), ...s.extra, next_step: "Call deployment_status with deployment_id and wait_seconds 50." };
  const sb = s.extra.sandbox as { id: string; expires_at?: string } | undefined;
  if (sb?.id) {
    // Before sign-in: the claim link is for the user; deployment_status gives it again when the app is live.
    const c = await claimPart(ctx, s.api, sb);
    Object.assign(out, c.data, { next_step: `${c.say} Meanwhile call deployment_status with deployment_id and wait_seconds 50; when the app is live, it returns claim_url again, a new one if this has expired.` });
  }
  if (s.r.also) out.next_step += ` The same folder also deploys ${s.r.also.map((x) => x.service).join(", ")} (also): check their deployment_id the same way.`;
  // What the code asks for and could not be set up by itself (a migration that nobody runs): without it the first page fails.
  if (Array.isArray(s.extra.warnings)) out.next_step += ` ${s.extra.warnings.join(" ")}`;
  if (s.r.variables_not_set) out.next_step += ` The page is built without the variables in variables_not_set: ask the user for their values, ${sb?.id ? `put them in figala.toml under ${envTable((s.extra.service as { name?: string } | undefined)?.name)}` : "set them with set_env"}, and deploy again.`;
  return out;
}

/** figala.toml of a folder. The usual miss is the wrong folder, or a file that was never written: say both, not ENOENT (F-12). */
function readConfigFile(ctx: Ctx, folder: string | undefined) {
  const file = resolve(inside(ctx, folder), "figala.toml");
  try { return readFileSync(file, "utf8"); } catch {
    throw new CliError(`no figala.toml in ${relative(ctx.root, resolve(file, "..")) || "the working folder"}`, EXIT.usage, { code: "config.not_found",
      next_step: "Pass the text as config, or the folder that holds figala.toml as folder (relative to the working folder). figala.toml is optional: deploy works without one." });
  }
}

/** A file to upload (a PDF for a document): from the working folder only. */
function readFile(ctx: Ctx, path: string) {
  const file = inside(ctx, path);
  try { return { name: basename(file), bytes: new Uint8Array(readFileSync(file)) }; }
  catch { throw new CliError(`cannot read ${path}`, EXIT.usage, { code: "mcp.no_such_file", next_step: "Pass a file relative to the working folder." }); }
}

/**
 * The server of one connection. An agency gets its tools too; that takes one call to the API, and when it does not answer in
 * four seconds (or nobody is signed in) the list is the usual one.
 */
export async function localServer(mk: () => Ctx, version: string) {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<boolean>((r) => { timer = setTimeout(() => r(false), 4000); });
  const agency = await Promise.race([isAgency(mk()).catch(() => false), late]);
  clearTimeout(timer);
  return buildServer({ where: "local", version, handlers: localHandlers(mk), agency });
}

export function localHandlers(mk: () => Ctx): Record<string, Handler> {
  const shared = toolHandlers(mk, { side: "local", deployFolder, readConfig: (ctx, a) => readConfigFile(ctx, a.folder), readFile });
  return {
    ...shared,
    login: async () => {
      const ctx = mk();
      return noSecrets(await loginStep({ api: new Api({ base: ctx.apiBase, auth: { kind: "none" }, userAgent: ctx.userAgent, fetch: ctx.fetch }), apiBase: ctx.apiBase,
        env: ctx.env, store: ctx.store, out: ctx.out, interactive: false, fetch: ctx.fetch, userAgent: ctx.userAgent, sleep: ctx.sleep }));
    },
  };
}

/** Starts the stdio server; it ends when the client closes stdin. */
export function runMcp(opts: CtxOptions, version: string) {
  // Messages to stderr only: stdout belongs to JSON-RPC.
  const out = makeOut({ json: true, stdout: () => {}, stderr: (s) => { process.stderr.write(s); } });
  const mk = () => makeCtx({ ...opts, out, interactive: false });
  const handle = serveStdio(() => localServer(mk, version));
  process.stderr.write(`figala mcp ${version}: ready on stdio (${relative(process.cwd(), opts.cwd ?? process.cwd()) || "."})\n`);
  process.on("SIGTERM", () => void handle.close());
  return EXIT.ok;
}
