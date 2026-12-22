// `figala export`: the whole project in one call (03. fejezet 3.17, EU Data Act): database dumps, volumes, file storage,
// variables, figala.toml, logs. Free.
//
//   figala export [--no-wait] [--download <dir>]   starts one (or returns the running one), waits until ready
//   figala export status <id> [--download <dir>]   the parts with one-hour download links
//   figala export list
import { createWriteStream, mkdirSync } from "node:fs";
import { dirname, join, normalize, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Api } from "../api.ts";
import { type Ctx, currentProject, signedIn } from "../context.ts";
import { CliError, EXIT, table, UsageError } from "../output.ts";

type Part = { kind: string; name: string; file: string; status: string; bytes: number | null; error: string | null; download_url?: string | null };
type Export = { id: string; status: string; error: string | null; size_bytes: number | null; parts: Part[]; expires_at: string | null };

async function download(ctx: Ctx, e: Export, dir: string) {
  const root = resolve(ctx.root, dir);
  const saved: string[] = [];
  for (const p of e.parts) {
    if (!p.download_url) continue;
    // The file name comes from the server: it must stay inside the target folder.
    const rel = normalize(p.file).replace(/^(\.\.(\/|\\|$))+/, "");
    const target = join(root, rel);
    if (!target.startsWith(root + sep)) throw new CliError(`unsafe file name in the export: ${p.file}`, EXIT.error, { code: "export.unsafe_name" });
    mkdirSync(dirname(target), { recursive: true });
    const res = await ctx.fetch(p.download_url);
    if (!res.ok || !res.body) throw new CliError(`downloading ${p.file} failed (${res.status})`, EXIT.error, { code: "export.download_failed", retryable: true });
    await pipeline(Readable.fromWeb(res.body as never), createWriteStream(target, { mode: 0o600 }));
    ctx.out.info(`saved ${target}`);
    saved.push(target);
  }
  return saved;
}

const partsText = (e: Export) => table(e.parts.map((p) => ({ ...p, size: p.bytes ?? "" })), ["kind", "name", "status", "size", "file"]);

async function waitExport(ctx: Ctx, api: Api, id: string, timeoutSec: number) {
  const until = Date.now() + timeoutSec * 1000;
  let last = "";
  for (;;) {
    const e = (await api.request<Export>("GET", `/v1/exports/${id}`)).data;
    if (e.status !== last) { last = e.status; ctx.out.info(`export ${id}: ${e.status}`); }
    if (!["queued", "running"].includes(e.status) || Date.now() > until) return e;
    await ctx.sleep(5000);
  }
}

async function report(ctx: Ctx, e: Export, dir: string | undefined) {
  if (e.status === "failed") throw new CliError(`the export failed: ${e.error ?? ""}`, EXIT.error, { code: "export.failed", export: e });
  if (e.status !== "ready") {
    ctx.out.result({ ...e, next_step: `Check again: figala export status ${e.id}.` }, `Export ${e.id}: ${e.status}.`);
    return EXIT.ok;
  }
  const saved = dir ? await download(ctx, e, dir) : [];
  ctx.out.result({ ...e, ...(saved.length ? { saved } : { next_step: `The links live one hour; download them with \`figala export status ${e.id} --download <dir>\`.` }) },
    `Export ${e.id} ready (until ${e.expires_at}):\n${partsText(e)}`);
  return EXIT.ok;
}

export async function exportCmd(ctx: Ctx, sub: string | undefined, args: string[], flags: { project?: string | undefined; wait: boolean; timeoutSec: number; download?: string | undefined }) {
  const { project, api } = await currentProject(ctx, await signedIn(ctx), flags.project);
  if (!sub) {
    const e = (await api.request<Export>("POST", `/v1/projects/${project.id}/export`)).data;
    if (!flags.wait) {
      ctx.out.result({ ...e, next_step: `Check it: figala export status ${e.id}.` }, `Export ${e.id} started.`);
      return EXIT.ok;
    }
    return report(ctx, await waitExport(ctx, api, e.id, flags.timeoutSec), flags.download);
  }
  if (sub === "status") {
    if (!args[0]) throw new UsageError("usage: figala export status <id> [--download <dir>]");
    return report(ctx, (await api.request<Export>("GET", `/v1/exports/${args[0]}`)).data, flags.download);
  }
  if (sub === "list") {
    const list = (await api.request<Export[]>("GET", `/v1/projects/${project.id}/exports`)).data ?? [];
    ctx.out.result({ exports: list }, table(list, ["id", "status", "size_bytes", "expires_at"]) || "No exports yet.");
    return EXIT.ok;
  }
  throw new UsageError("usage: figala export [status <id> | list] [--download <dir>]");
}
