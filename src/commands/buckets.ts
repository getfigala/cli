// `figala buckets`: the project's file storage (S3-compatible, R2 in the EU; 03. fejezet, D63). A bucket is created in
// figala.toml (`[buckets.<name>]`, the deploy applies it) or with the MCP add_bucket tool. The files move through signed
// addresses, straight to and from the storage. Deleting a bucket asks first and is permanent; deleting a single file needs a
// signed-in person in the panel (D115).
//
//   figala buckets [list]
//   figala buckets files <name> [<folder/>]          one folder: its subfolders and files
//   figala buckets get <name> <key> [--out <file>] [--link]
//   figala buckets put <name> <file> [<key>]
//   figala buckets delete <name> --yes
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, resolve } from "node:path";
import type { Api } from "../api.ts";
import { type Ctx, confirm, projectTarget } from "../context.ts";
import { CliError, EXIT, table, UsageError } from "../output.ts";

type Bucket = { id: string; name: string; public?: boolean; size_bytes?: number | null; status?: string; public_url?: string | null };
export interface Folder { prefix: string; folders: string[]; objects: Array<{ key: string; size: number; last_modified: string }>; next_cursor: string | null }

export const listBuckets = async (api: Api, projectId: string) => (await api.request<Bucket[]>("GET", `/v1/projects/${projectId}/buckets`)).data ?? [];
export function pickBucket(list: Bucket[], name: string | undefined, project: string): Bucket {
  const b = name ? list.find((x) => x.name === name || x.id === name) : list.length === 1 ? list[0] : undefined;
  if (!b) throw new CliError(name ? `no file storage ${name} in project ${project}` : list.length ? "which file storage? pass its name" : `project ${project} has no file storage`, EXIT.error,
    { code: "bucket.not_found", buckets: list.map((x) => x.name), next_step: list.length ? `File storage: ${list.map((x) => x.name).join(", ")}.` : "Add [buckets.<name>] to figala.toml and deploy." });
  return b;
}
/** A folder path ends with a slash; the root is empty. */
export const folderOf = (s: string | undefined) => { const p = (s ?? "").replace(/^\/+/, ""); return p && !p.endsWith("/") ? `${p}/` : p; };
export const readFolder = async (api: Api, bucketId: string, prefix?: string, cursor?: string) => (await api.request<Folder>("GET", `/v1/buckets/${bucketId}/objects`, { query: { prefix: folderOf(prefix), cursor } })).data;
export const fileLink = async (api: Api, bucketId: string, key: string, upload: boolean) =>
  (await api.request<{ url: string; method: string; expires_at: string }>("POST", `/v1/buckets/${bucketId}/objects/link`, { body: { key, ...(upload ? { upload: true } : {}) } })).data;

const size = (n: number | null | undefined) => {
  if (n === null || n === undefined) return "not measured yet";
  if (n < 1024) return `${n} B`;
  const i = Math.min(4, Math.floor(Math.log2(n) / 10));
  return `${(n / 1024 ** i).toFixed(n / 1024 ** i < 10 ? 1 : 0)} ${["B", "KB", "MB", "GB", "TB"][i]}`;
};
/** The type a browser needs from a public file: the storage serves what the upload said, and nothing if it said nothing
 *  (an SVG or a stylesheet without a type does not work on a page). */
const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8", css: "text/css; charset=utf-8", js: "text/javascript; charset=utf-8", mjs: "text/javascript; charset=utf-8",
  txt: "text/plain; charset=utf-8", md: "text/markdown; charset=utf-8", csv: "text/csv; charset=utf-8", xml: "application/xml", json: "application/json", webmanifest: "application/manifest+json", wasm: "application/wasm",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", svg: "image/svg+xml", ico: "image/x-icon",
  woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", otf: "font/otf",
  mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime", mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav", ogg: "audio/ogg",
  pdf: "application/pdf", zip: "application/zip", gz: "application/gzip",
};
export const typeOf = (key: string) => TYPES[extname(key).slice(1).toLowerCase()] ?? "application/octet-stream";

/** 5 GB is the limit of one upload to S3-compatible storage; the CLI reads the file into memory, so it stops earlier. */
const PUT_MAX = 1024 ** 3;

const USAGE = "usage: figala buckets [list | files <name> [<folder>] | get <name> <key> [--out <file>] [--link] | put <name> <file> [<key>] | delete <name> --yes]";
export async function buckets(ctx: Ctx, args: string[], flags: { project?: string | undefined; yes: boolean; out?: string | undefined; link?: boolean; cursor?: string | undefined; force?: boolean }) {
  const { api, project } = await projectTarget(ctx, flags);
  const list = await listBuckets(api, project.id);
  const [sub, name, a, b] = args;
  switch (sub ?? "list") {
    case "list":
      ctx.out.result({ buckets: list }, table(list.map((x) => ({ name: x.name, status: x.status, public: x.public ? "yes" : "no", size: size(x.size_bytes) })), ["name", "status", "public", "size"])
        || "No file storage: add [buckets.<name>] to figala.toml and deploy.");
      return EXIT.ok;
    case "files": {
      const s = pickBucket(list, name, project.slug), f = await readFolder(api, s.id, a, flags.cursor);
      ctx.out.result({ bucket: s.name, ...f }, [table([...f.folders.map((x) => ({ name: x, size: "folder", modified: "" })), ...f.objects.map((x) => ({ name: x.key, size: size(x.size), modified: x.last_modified.slice(0, 16).replace("T", " ") }))], ["name", "size", "modified"]) || "Nothing here.",
        ...(f.next_cursor ? [`More: figala buckets files ${s.name}${f.prefix ? ` ${f.prefix}` : ""} --cursor ${f.next_cursor}`] : [])].join("\n"));
      return EXIT.ok;
    }
    case "get": {
      if (!name || !a) throw new UsageError(USAGE);
      const s = pickBucket(list, name, project.slug), l = await fileLink(api, s.id, a, false);
      if (flags.link) { ctx.out.result({ bucket: s.name, key: a, ...l }, `${l.url}\n(open for 15 minutes)`); return EXIT.ok; }
      const file = resolve(ctx.options.cwd ?? process.cwd(), flags.out ?? basename(a));
      if (existsSync(file) && !flags.force) throw new CliError(`${flags.out ?? basename(a)} already exists`, EXIT.usage, { code: "file.exists", next_step: "Pass --out <file> for another name, or --force to overwrite." });
      const res = await ctx.fetch(l.url);
      if (!res.ok) throw new CliError(res.status === 404 ? `no file ${a} in ${s.name}` : `the file storage answered ${res.status}`, EXIT.error, { code: res.status === 404 ? "bucket.object_not_found" : "bucket.storage_unavailable", next_step: `List the files: \`figala buckets files ${s.name}\`.` });
      const bytes = new Uint8Array(await res.arrayBuffer());
      writeFileSync(file, bytes);
      ctx.out.result({ bucket: s.name, key: a, file, bytes: bytes.length }, `${a} (${size(bytes.length)}) saved to ${file}`);
      return EXIT.ok;
    }
    case "put": {
      if (!name || !a) throw new UsageError(USAGE);
      const s = pickBucket(list, name, project.slug), file = resolve(ctx.options.cwd ?? process.cwd(), a);
      if (!existsSync(file) || !statSync(file).isFile()) throw new CliError(`no such file: ${a}`, EXIT.usage, { code: "file.missing" });
      if (statSync(file).size > PUT_MAX) throw new CliError("one file is at most 1 GB here", EXIT.usage, { code: "file.too_large", next_step: "Use an S3 client with the bucket's credentials for larger files." });
      const key = !b ? basename(file) : b.endsWith("/") ? `${b.replace(/^\/+/, "")}${basename(file)}` : b.replace(/^\/+/, "");
      const l = await fileLink(api, s.id, key, true), bytes = readFileSync(file);
      const res = await ctx.fetch(l.url, { method: "PUT", headers: { "content-type": typeOf(key) }, body: bytes as NonNullable<RequestInit["body"]> });
      if (!res.ok) throw new CliError(`the file storage answered ${res.status}`, EXIT.error, { code: "bucket.storage_unavailable", retryable: true, next_step: "Try again." });
      ctx.out.result({ bucket: s.name, key, bytes: bytes.length, ...(s.public_url ? { url: `${s.public_url.replace(/\/$/, "")}/${key.split("/").map(encodeURIComponent).join("/")}` } : {}) }, `${key} (${size(bytes.length)}) uploaded to ${s.name}.`);
      return EXIT.ok;
    }
    case "delete": {
      if (!name) throw new UsageError("usage: figala buckets delete <name> [--yes]");
      const s = pickBucket(list, name, project.slug);
      await confirm(ctx, { yes: flags.yes, action: `delete the file storage ${s.name} and every file in it permanently`, name: s.name });
      await api.request("DELETE", `/v1/buckets/${s.id}`, { query: { confirm: s.name } });
      ctx.out.result({ deleted: s.name, id: s.id }, `File storage ${s.name} deleted.`);
      return EXIT.ok;
    }
    default: throw new UsageError(USAGE);
  }
}
