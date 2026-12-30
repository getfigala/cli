// Shared by the tests: a fake API (a fetch function with routes) and running the CLI in a temporary folder.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/main.ts";

export const API = "https://api.test";
export type Call = { method: string; path: string; query: URLSearchParams; auth: string | null; org: string | null; type: string | null; body: unknown; raw?: Buffer };
export type Handler = (c: Call, url: URL) => Response | Promise<Response>;

export const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
export const sse = (events: Array<[string, unknown]>) => new Response(events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });

export function fakeApi(routes: Record<string, Handler>) {
  const calls: Call[] = [];
  const f = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const h = new Headers(init.headers);
    const method = (init.method ?? "GET").toUpperCase();
    let body: unknown;
    let raw: Buffer | undefined;
    if (init.body instanceof Uint8Array) raw = Buffer.from(init.body);
    else if (typeof init.body === "string") { try { body = JSON.parse(init.body); } catch { body = init.body; } }
    else if (init.body instanceof URLSearchParams) body = Object.fromEntries(init.body);
    const c: Call = { method, path: url.pathname, query: url.searchParams, auth: h.get("authorization"), org: h.get("figala-org"), type: h.get("content-type"), body, ...(raw ? { raw } : {}) };
    // The deployed app itself, asked once it is live: it answers, unless the test has a route for "/".
    if (url.origin !== API && c.path === "/" && !routes["GET /"]) return new Response("ok");
    calls.push(c);
    const key = Object.keys(routes).find((k) => { const [m, p] = k.split(" "); return m === method && new RegExp(`^${p}$`).test(url.pathname); });
    if (!key) return json({ error: { code: "test.no_route", message: `${method} ${url.pathname}` } }, 404);
    return routes[key]!(c, url);
  }) as typeof fetch;
  return { f, calls, of: (m: string, p: string) => calls.filter((c) => c.method === m && new RegExp(`^${p}$`).test(c.path)) };
}

/** A temporary config folder and an app folder (a git repository with a small Node app, a .env and ignored files). */
export function folders() {
  const cfg = mkdtempSync(join(tmpdir(), "figala-cfg-"));
  const dir = mkdtempSync(join(tmpdir(), "figala-app-"));
  mkdirSync(join(dir, ".git"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "my-app", scripts: { start: "node server.js" }, dependencies: { express: "5" } }));
  writeFileSync(join(dir, "server.js"), "require('http').createServer((q,s)=>s.end('ok')).listen(process.env.PORT)\n");
  writeFileSync(join(dir, ".env"), "SECRET=1\n");
  writeFileSync(join(dir, ".gitignore"), "dist/\n*.log\n");
  mkdirSync(join(dir, "node_modules", "x"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "x", "i.js"), "");
  mkdirSync(join(dir, "dist"));
  writeFileSync(join(dir, "dist", "out.js"), "");
  writeFileSync(join(dir, "debug.log"), "");
  return { cfg, dir };
}

export async function runIn(f: { cfg: string; dir: string }, args: string[], api: ReturnType<typeof fakeApi>, env: Record<string, string> = {}, stdin?: string,
  more: { cwd?: string; stdout?: (s: string) => void; stopped?: () => Promise<void>; sleep?: (ms: number) => Promise<void> } = {}) {
  let stdout = "";
  let stderr = "";
  const code = await main(args, { FIGALA_CONFIG_DIR: f.cfg, FIGALA_NO_KEYCHAIN: "1", FIGALA_API_URL: API, ...env }, {
    stdout: (s) => { stdout += s; more.stdout?.(s); }, stderr: (s) => { stderr += s; }, fetch: api.f, sleep: more.sleep ?? (async () => {}), cwd: more.cwd ?? f.dir, tty: { in: false, out: false },
    ...(stdin !== undefined ? { readStdin: async () => stdin } : {}), ...(more.stopped ? { stopped: more.stopped } : {}),
  });
  const lines = stdout.trim().split("\n").filter(Boolean);
  let out: any = null;
  try { out = lines.length ? JSON.parse(lines[lines.length - 1]!) : null; } catch { out = null; }
  return { code, stdout, stderr, out, lines };
}
