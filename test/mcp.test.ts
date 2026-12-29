// The local MCP server (figala mcp) against a fake API: in process with a real MCP client (both eras), and once as a real
// stdio process. Signed out and in, login in two calls, deploy (folder, sandbox with claim_url, repo), the folder rule,
// logs with a cursor, no secret in any result, run_job's log and exit code, rollback with a confirmation.
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { buildServer } from "@figala/mcp";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { beforeEach, describe, expect, it } from "vitest";
import { makeCtx } from "../src/context.ts";
import { localHandlers } from "../src/mcp.ts";
import { toolHandlers } from "../src/mcp-tools.ts";
import { makeOut } from "../src/output.ts";
import { API, fakeApi, folders, type Handler, json, sse } from "./helpers.ts";

let f: { cfg: string; dir: string };
beforeEach(() => { f = folders(); });

const proj = { id: "prj_9", slug: "my-app", name: "my-app", plan: "pro", url: "https://my-app.figala.app", status: "active" };
const overview = { id: "prj_9", slug: "my-app", url: "https://my-app.figala.app", environments: [{ id: "env_9", name: "prod", kind: "production" }],
  services: [{ id: "svc_9", name: "web", type: "web", primary: true, urls: ["https://my-app.figala.app"], environment_id: "env_9", live_deployment_id: "dep_2",
    last_deployment: { id: "dep_2", status: "live", failure: null } }] };
const routes = (extra: Record<string, Handler> = {}): Record<string, Handler> => ({
  "GET /v1/me": () => json({ data: { user: { email: "dev@example.com", name: "Dev" }, organization: { id: "org_1", slug: "dev" }, organizations: [{ id: "org_1", slug: "dev", role: "owner" }],
    auth: { type: "api_token", scopes: ["admin", "deploy", "read"] } } }),
  "GET /v1/projects": () => json({ data: [proj], next_cursor: null }),
  "GET /v1/projects/prj_9": () => json({ data: overview }),
  "PUT /v1/projects/prj_9/config": () => json({ data: { dry_run: false, changes: [], warnings: [], requires: "none", created_services: [] } }),
  "POST /v1/services/svc_9/uploads": () => json({ data: { id: "upl_1" } }, 201),
  "POST /v1/services/svc_9/builds": () => json({ data: { id: "bld_3", deployment_id: "dep_3" } }, 202),
  "GET /v1/deployments/dep_3": () => json({ data: { id: "dep_3", status: "building", build_id: "bld_3", service_id: "svc_9", failure: null, events: [] } }),
  ...extra,
});

function connect(api: ReturnType<typeof fakeApi>, env: Record<string, string>, era: "modern" | "legacy" = "modern", elicit = false) {
  const out = makeOut({ json: true, stdout: () => {}, stderr: () => {} });
  const mk = () => makeCtx({ env: { FIGALA_CONFIG_DIR: f.cfg, FIGALA_NO_KEYCHAIN: "1", FIGALA_API_URL: API, ...env }, out, interactive: false, cwd: f.dir, version: "0.2.0",
    fetch: api.f, sleep: async () => {} });
  const handler = createMcpHandler(() => buildServer({ where: "local", version: "0.2.0", handlers: localHandlers(mk) }));
  const c = new Client({ name: "t", version: "0" }, { ...(elicit ? { capabilities: { elicitation: { form: {} } } } : {}),
    versionNegotiation: { mode: era === "modern" ? { pin: "2026-07-28" } : "legacy" } });
  if (elicit) c.setRequestHandler("elicitation/create", (async () => ({ action: "accept", content: { confirm: true } })) as never);
  const transport = new StreamableHTTPClientTransport(new URL("http://local.test/mcp"), { fetch: (u, i) => handler.fetch(new Request(u, i)) });
  return { c, ready: c.connect(transport) };
}
const TOKEN = { FIGALA_TOKEN: "fgl_abcdefghijklmnop" };
const call = async (c: Client, name: string, args: Record<string, unknown> = {}) => {
  const r = await c.callTool({ name, arguments: args });
  const body = JSON.parse((r.content as Array<{ text: string }>)[0]!.text);
  return { error: r.isError === true, body, raw: JSON.stringify(r) };
};

describe("local MCP", () => {
  it("lists the 40 local tools; whoami signed out points to login, signed in gives the account", async () => {
    const out = connect(fakeApi(routes()), {});
    await out.ready;
    expect((await out.c.listTools()).tools).toHaveLength(40);
    const w = await call(out.c, "whoami");
    expect(w.body).toMatchObject({ signed_in: false, next_step: expect.stringMatching(/login/) });
    const inn = connect(fakeApi(routes()), TOKEN);
    await inn.ready;
    expect((await call(inn.c, "whoami")).body).toMatchObject({ signed_in: true, user: { email: "dev@example.com" }, organization: { slug: "dev" } });
    const p = await call(inn.c, "project_status", { project: "my-app" });
    expect(p.body.services[0]).toEqual({ name: "web", type: "web", primary: true, url: "https://my-app.figala.app", live_deployment_id: "dep_2",
      last_deployment: { id: "dep_2", status: "live", failure_code: null } });
  });

  it("login: the first call gives the link, the next one waits for the approval and signs in", async () => {
    let polls = 0;
    const api = fakeApi(routes({
      "GET /v1/cli": () => json({ client_id: "figala-cli", device_authorization_endpoint: `${API}/api/auth/device/code`, token_endpoint: `${API}/api/auth/oauth2/token`, resource: API, scopes: ["read"] }),
      "POST /api/auth/device/code": () => json({ device_code: "dc-secret", user_code: "ABCD-EFGH", verification_uri: "https://figala.dev/device", verification_uri_complete: "https://figala.dev/device?user_code=ABCD-EFGH", interval: 1, expires_in: 900 }),
      "POST /api/auth/oauth2/token": () => (++polls < 2 ? json({ error: "authorization_pending" }, 400) : json({ access_token: "at-secret", refresh_token: "rt-secret", expires_in: 3600 })),
    }));
    const { c, ready } = connect(api, {});
    await ready;
    const a = await call(c, "login");
    expect(a.body).toMatchObject({ status: "pending", user_code: "ABCD-EFGH", verification_uri_complete: "https://figala.dev/device?user_code=ABCD-EFGH" });
    expect(a.raw).not.toContain("dc-secret");
    const b = await call(c, "login");
    expect(b.body).toMatchObject({ status: "signed_in", user: { email: "dev@example.com" } });
    expect(b.raw).not.toMatch(/at-secret|rt-secret/);
    expect((await call(c, "whoami")).body.signed_in).toBe(true);
  });

  it("deploy: the folder (inside the working folder only), and a repo builds the connected branch", async () => {
    writeToml();
    const api = fakeApi(routes());
    const { c, ready } = connect(api, TOKEN);
    await ready;
    const d = await call(c, "deploy", {});
    expect(d.body).toMatchObject({ deployment_id: "dep_3", build_id: "bld_3", files: 4, url: "https://my-app.figala.app", next_step: expect.stringMatching(/deployment_status/) });
    const out = await call(c, "deploy", { folder: "../.." });
    expect(out.error).toBe(true);
    expect(out.body.error.code).toBe("mcp.folder_outside");
    const r = await call(c, "deploy", { repo: true, ref: "next" });
    expect(api.of("POST", "/v1/services/svc_9/builds").at(-1)!.body).toEqual({ source: "git", deploy: true, ref: "next" });
    expect(r.body.deployment_id).toBe("dep_3");
    expect((await call(c, "deployment_status", { deployment_id: "dep_3" })).body).toMatchObject({ status: "building", next_step: expect.stringMatching(/wait_seconds 50/) });
  });

  it("deploy redeploy: the live build again without a new build (changed variables take effect); environment picks the service (8. lépés, 11-13)", async () => {
    writeToml();
    const api = fakeApi(routes({
      "GET /v1/deployments/dep_2": () => json({ data: { id: "dep_2", status: "live", build_id: "bld_2", service_id: "svc_9" } }),
      "POST /v1/services/svc_9/deployments": () => json({ data: { id: "dep_4", status: "queued" } }, 202),
    }));
    const { c, ready } = connect(api, TOKEN);
    await ready;
    const r = await call(c, "deploy", { redeploy: true, environment: "production" });
    expect(r.body).toMatchObject({ deployment_id: "dep_4", redeploy_of: "dep_2", service: "web" });
    expect(api.of("POST", "/v1/services/svc_9/deployments")[0]!.body).toEqual({ build_id: "bld_2" });
    expect(api.of("POST", "/v1/services/svc_9/builds")).toHaveLength(0);
    const ketto = await call(c, "deploy", { redeploy: true, repo: true });
    expect(ketto.body.error.code).toBe("deploy.one_source");
    const nincs = await call(c, "deploy", { redeploy: true, environment: "pr-99" });
    expect(nincs.body.error.code).toBe("environment.not_found");
    await c.close();
  });

  it("deploy before sign-in: the sandbox, claim_url for the user, no token in the result; status with the sandbox token", async () => {
    const api = fakeApi({
      "POST /v1/sandbox/deployments": () => json({ data: { id: "sbx_1", agent_token: "fsb_secret", project_id: "prj_s", service_id: "svc_s", environment_id: "env_s",
        url: "https://quiet-fox.figala.app", expires_at: new Date(Date.now() + 3600_000).toISOString() } }, 201),
      "POST /v1/services/svc_s/uploads": () => json({ data: { id: "upl_s" } }, 201),
      "POST /v1/services/svc_s/builds": () => json({ data: { id: "bld_s", deployment_id: "dep_s" } }, 202),
      "POST /v1/sandbox/deployments/sbx_1/claim": () => json({ data: { claim_url: "https://figala.dev/atvetel?code=BCDF-GHJK", user_code: "BCDF-GHJK", expires_in: 900 } }, 201),
      "GET /v1/deployments/dep_s": (call) => json({ data: { id: "dep_s", status: call.auth === "Bearer fsb_secret" ? "live" : "unauthorized" } }),
    });
    const { c, ready } = connect(api, {});
    await ready;
    const d = await call(c, "deploy", {});
    expect(d.body).toMatchObject({ deployment_id: "dep_s", url: "https://quiet-fox.figala.app", claim_url: "https://figala.dev/atvetel?code=BCDF-GHJK" });
    expect(d.raw).not.toContain("fsb_secret");
    expect((await call(c, "deployment_status", { deployment_id: "dep_s" })).body.status).toBe("live");
  });

  it("no secret in any result: set_env does not echo, get_env hides secret values, the SMTP password is dropped", async () => {
    const api = fakeApi(routes({
      "PUT /v1/services/svc_9/variables": () => json({ data: [], requires: "redeploy" }),
      "GET /v1/services/svc_9/variables": () => json({ data: [{ key: "API_KEY", value: null, secret: true, build: false, runtime: true }, { key: "MODE", value: "prod", secret: false }] }),
      "POST /v1/projects/prj_9/mail/smtp-credentials": () => json({ data: { id: "smtp_1", username: "u1", password: "pw-secret", smtp_url: "smtps://u1:pw-secret@x" } }, 201),
    }));
    const { c, ready } = connect(api, TOKEN, "legacy");
    await ready;
    const s = await call(c, "set_env", { project: "my-app", variables: { API_KEY: "sk-live-secret" } });
    expect(s.body).toMatchObject({ set: ["API_KEY"], requires: "redeploy" });
    expect(s.raw).not.toContain("sk-live-secret");
    expect(api.of("PUT", "/v1/services/svc_9/variables")[0]!.body).toEqual({ variables: { API_KEY: "sk-live-secret" } });
    const g = await call(c, "get_env", { project: "my-app" });
    expect(g.body.variables).toEqual([{ key: "API_KEY", value: null, secret: true, build: false, runtime: true }, { key: "MODE", value: "prod", secret: false }]);
    const m = await call(c, "create_smtp_credential", { project: "my-app" });
    expect(m.body).toMatchObject({ id: "smtp_1", username: "u1" });
    expect(m.raw).not.toContain("pw-secret");
  });

  it("logs: oldest first with a cursor for older lines; run_job returns the lines and the exit code", async () => {
    const api = fakeApi(routes({
      "GET /v1/services/svc_9/logs": (cl) => json({ data: cl.query.get("until") ? [] : [{ time: "t2", pod: "p", message: "b" }, { time: "t1", pod: "p", message: "a" }] }),
      "POST /v1/services/svc_9/jobs": () => json({ data: { id: "job_1" } }, 202),
      "GET /v1/jobs/job_1/logs": () => sse([["line", { n: 1, t: "seeding" }], ["end", { status: "failed", exit_code: 2, reason: "job.failed: exit 2" }]]),
    }));
    const { c, ready } = connect(api, TOKEN);
    await ready;
    const l = await call(c, "logs", { project: "my-app", limit: 2 });
    expect(l.body).toEqual({ service: "web", lines: ["t1 p a", "t2 p b"], next_cursor: "t1" });
    await call(c, "logs", { project: "my-app", cursor: "t1" });
    expect(api.of("GET", "/v1/services/svc_9/logs").at(-1)!.query.get("until")).toBe("t1");
    const j = await call(c, "run_job", { project: "my-app", command: "npm run seed" });
    expect(j.body).toMatchObject({ job_id: "job_1", status: "failed", exit_code: 2, lines: ["seeding"] });
  });

  it("rollback asks the user (modern client with elicitation) and then rolls back to the previous live one", async () => {
    const api = fakeApi(routes({
      "GET /v1/services/svc_9/deployments": () => json({ data: [{ id: "dep_2", live_at: "t2" }, { id: "dep_1", live_at: "t1" }] }),
      "POST /v1/deployments/dep_1/rollback": () => json({ data: { id: "dep_4" }, migration_between: false }, 202),
    }));
    const { c, ready } = connect(api, TOKEN, "modern", true);
    await ready;
    const r = await call(c, "rollback", { project: "my-app" });
    expect(r.body).toMatchObject({ deployment_id: "dep_4", rollback_of: "dep_1" });
  });

  it("a sign-in error points to the login tool", async () => {
    const { c, ready } = connect(fakeApi(routes()), {});
    await ready;
    const r = await call(c, "list_projects");
    expect(r.error).toBe(true);
    expect(r.body.error).toMatchObject({ code: "auth.required", next_step: expect.stringMatching(/login tool/) });
  });

  it("deployment_status and database_status wait with wait_seconds (an agent cannot sleep between calls); at most 50", async () => {
    let reads = 0;
    let dbReads = 0;
    const api = fakeApi(routes({
      "GET /v1/deployments/dep_7": () => json({ data: { id: "dep_7", status: ++reads < 4 ? "building" : "live", build_id: "bld_7", service_id: "svc_9", failure: null } }),
      "GET /v1/environments/env_9/databases": () => json({ data: [{ id: "db_1", name: "db", engine: "postgres", status: "creating" }] }),
      "GET /v1/databases/db_1": () => json({ data: { id: "db_1", name: "db", engine: "postgres", status: ++dbReads < 3 ? "creating" : "ready" } }),
      "GET /v1/databases/db_1/backups": () => json({ data: { enabled: true, status: "ok" } }),
    }));
    const { c, ready } = connect(api, TOKEN);
    await ready;
    const now = await call(c, "deployment_status", { deployment_id: "dep_7" });
    expect(now.body).toMatchObject({ status: "building", next_step: expect.stringContaining("wait_seconds 50") });
    expect(reads).toBe(1);
    const waited = await call(c, "deployment_status", { deployment_id: "dep_7", wait_seconds: 50 });
    expect(waited.body.status).toBe("live");
    expect(waited.body.next_step).toBeUndefined();
    expect(reads).toBe(4);
    const d = await call(c, "database_status", { project: "my-app", wait_seconds: 50 });
    expect(d.body).toMatchObject({ status: "ready", backups: { enabled: true } });
    expect(dbReads).toBe(3);
    const tooLong = await c.callTool({ name: "deployment_status", arguments: { deployment_id: "dep_7", wait_seconds: 120 } });
    expect(tooLong.isError).toBe(true);
    expect((tooLong.content as Array<{ text: string }>)[0]!.text).toMatch(/wait_seconds/);
  });

  it("the remote side (the panel runs these): 39 tools, no folder and no config file; a missing project points to list_projects", async () => {
    const api = fakeApi(routes());
    const mk = () => makeCtx({ env: { FIGALA_CONFIG_DIR: f.cfg, FIGALA_NO_KEYCHAIN: "1", FIGALA_API_URL: API, ...TOKEN }, out: makeOut({ json: true, stdout: () => {}, stderr: () => {} }),
      interactive: false, cwd: "/nonexistent/figala-remote", version: "0.2.0", fetch: api.f, sleep: async () => {} });
    const handler = createMcpHandler(() => buildServer({ where: "remote", version: "0.2.0", handlers: toolHandlers(mk, { side: "remote" }) }));
    const c = new Client({ name: "t", version: "0" }, { versionNegotiation: { mode: "legacy" } });
    await c.connect(new StreamableHTTPClientTransport(new URL("http://remote.test/mcp"), { fetch: (u, i) => handler.fetch(new Request(u, i)) }));
    const tools = (await c.listTools()).tools;
    expect(tools).toHaveLength(39);
    expect(tools.some((t) => t.name === "login")).toBe(false);
    const d = await call(c, "deploy", { project: "my-app" });
    expect(d.body.error).toMatchObject({ code: "deploy.source_required", next_step: expect.stringMatching(/repo true.*figala mcp/) });
    expect(api.of("POST", "/v1/services/svc_9/uploads")).toHaveLength(0);
    const v = await call(c, "validate_config", {});
    expect(v.body.error).toMatchObject({ code: "config.text_required" });
    const ps = await call(c, "project_status", {});
    expect(ps.body.error).toMatchObject({ code: "project.unknown", next_step: expect.stringMatching(/list_projects/) });
    expect(ps.body.error.next_step).not.toMatch(/folder|figala link/);
    const r = await call(c, "deploy", { project: "my-app", repo: true });
    expect(r.error).toBe(false);
    expect(api.of("POST", "/v1/services/svc_9/builds").at(-1)!.body).toEqual({ source: "git", deploy: true });
    await c.close();
  });

  it("create_project without a plan: free in a per-project organization, the shared pool in a Business one; a given plan stays", async () => {
    for (const [kind, want, given] of [["per_project", "free", undefined], ["business", "pool", undefined], ["per_project", "pro", "pro"]] as const) {
      const api = fakeApi(routes({
        "GET /v1/me": () => json({ data: { user: null, organization: { id: "org_1", slug: "dev", plan_kind: kind }, organizations: [], auth: { type: "api_token", scopes: ["admin"] } } }),
        "POST /v1/projects": (c) => json({ data: { id: "prj_new", slug: "shop", plan: (c.body as { plan: string }).plan } }, 201),
      }));
      const { c, ready } = connect(api, TOKEN);
      await ready;
      if (given === "pro") {
        // A Pro projekt a következő számlára kerülhet: megerősítés nélkül nem jön létre semmi.
        const elso = await call(c, "create_project", { name: "Shop", plan: given });
        expect(elso.body).toMatchObject({ needs_confirmation: true, will: { slug: "shop", plan: "pro" } });
        expect(api.of("POST", "/v1/projects")).toHaveLength(0);
      }
      const r = await call(c, "create_project", { name: "Shop", ...(given ? { plan: given, confirm: true } : {}) });
      expect(r.error, kind).toBe(false);
      expect(api.of("POST", "/v1/projects")[0]!.body, kind).toMatchObject({ name: "Shop", slug: "shop", plan: want });
    }
  });

  it("add_domain with a <name>.figala.app hostname renames the free project's address (D97); a custom domain stays a domain", async () => {
    const api = fakeApi(routes({
      "PATCH /v1/projects/prj_9": (c) => json({ data: { id: "prj_9", address: (c.body as { address: string }).address, url: `https://${(c.body as { address: string }).address}.figala.app`,
        previous_url: "https://my-app.figala.app", redirect_until: "2026-12-26T10:00:00.000Z", next_step: "The old address redirects to the new one until 2026-12-26." } }),
      "POST /v1/services/svc_9/domains": () => json({ data: { id: "dom_1", hostname: "shop.example.com", status: "pending", records: [], warnings: [] } }, 201),
    }));
    const { c, ready } = connect(api, TOKEN);
    await ready;
    const r = await call(c, "add_domain", { project: "my-app", hostname: "Uj-Bolt.figala.app" });
    expect(r.error).toBe(false);
    expect(api.of("PATCH", "/v1/projects/prj_9")[0]!.body).toEqual({ address: "uj-bolt" });
    expect(r.body).toMatchObject({ address: "uj-bolt", url: "https://uj-bolt.figala.app", previous_url: "https://my-app.figala.app" });
    expect(api.of("POST", "/v1/services/svc_9/domains")).toHaveLength(0);
    const d = await call(c, "add_domain", { project: "my-app", hostname: "shop.example.com" });
    expect([d.error, api.of("POST", "/v1/services/svc_9/domains").length, api.of("PATCH", "/v1/projects/prj_9").length]).toEqual([false, 1, 1]);
    await c.close();
  });

  it("add_domain and mail_dns_status hand over the one-click link or the provider's DNS page (D118)", async () => {
    const one = "https://dash.cloudflare.com/domainconnect/v2/x/apply?sig=y";
    const provider = { id: "cloudflare", name: "Cloudflare", dns_url: "https://dash.cloudflare.com/", notes: ["dns_only"] };
    const api = fakeApi(routes({
      "POST /v1/services/svc_9/domains": () => json({ data: { id: "dom_1", hostname: "shop.example.com", status: "pending_dns", warnings: [], records: [{ type: "CNAME", name: "shop.example.com", value: "x.cname.figala.app" }] } }, 201),
      "GET /v1/domains/dom_1/connect": () => json({ data: { zone: "example.com", provider, one_click: { url: one, provider: "Cloudflare" }, one_click_reason: null } }),
      "GET /v1/projects/prj_9/mail/domains/example.com": () => json({ data: { name: "example.com", state: "pending_dns", records: [{ type: "CNAME", name: "ahasend._domainkey.example.com", value: "k1-1.dk.figala.app" }] } }),
      "GET /v1/projects/prj_9/mail/domains/example.com/connect": () => json({ data: { zone: "example.com", provider, one_click: null, one_click_reason: "template" } }),
    }));
    const { c, ready } = connect(api, TOKEN);
    await ready;
    const d = await call(c, "add_domain", { project: "my-app", hostname: "shop.example.com" });
    expect(d.body).toMatchObject({ one_click_url: one, dns_provider: "Cloudflare", records: [{ host: "shop" }] });
    expect(d.body.next_step).toContain("Give the user one_click_url");
    expect(d.body).not.toHaveProperty("dns_notes");
    const m = await call(c, "mail_dns_status", { project: "my-app", domain: "example.com" });
    expect(m.body).toMatchObject({ dns_url: provider.dns_url, dns_notes: [expect.stringContaining("grey cloud")], records: [{ host: "ahasend._domainkey" }] });
    expect(m.body).not.toHaveProperty("one_click_url");
    await c.close();
  });

  for (const [label, command, args] of [["node src/bin.ts", process.execPath, [join(import.meta.dirname, "..", "src", "bin.ts"), "mcp"]],
    ...(process.env.FIGALA_BIN ? [["the compiled binary", process.env.FIGALA_BIN, ["mcp"]]] : [])] as Array<[string, string, string[]]>) {
  it(`as a real stdio process (${label} mcp): tools/list and a call, nothing else on stdout`, async () => {
    const server = createServer((req, res) => {
      if (req.url === "/v1/me") { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: { user: { email: "stdio@example.com" }, organization: { slug: "s" }, organizations: [], auth: { type: "api_token", scopes: ["read"] } } })); return; }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const c = new Client({ name: "t", version: "0" }, { versionNegotiation: { mode: "legacy" } });
    await c.connect(new StdioClientTransport({ command, args, cwd: f.dir, stderr: "ignore",
      env: { PATH: process.env.PATH ?? "", FIGALA_CONFIG_DIR: f.cfg, FIGALA_NO_KEYCHAIN: "1", FIGALA_API_URL: base, FIGALA_TOKEN: "fgl_abcdefghijklmnop" } }));
    expect((await c.listTools()).tools).toHaveLength(40);
    const w = await call(c, "whoami");
    expect(w.body).toMatchObject({ signed_in: true, user: { email: "stdio@example.com" } });
    await c.close();
    server.close();
  });
  }
});

/** The folder from folders() is a small Node app; figala.toml names the project. */
function writeToml() { writeFileSync(join(f.dir, "figala.toml"), 'project = "my-app"\n'); }
