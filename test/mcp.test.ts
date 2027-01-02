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

  it("project_status: a project the platform keeps stopped, or a paused one, says so and what starts it again, although its last deployment is live", async () => {
    for (const [extra, reason, say] of [
      [{ status: "suspended", suspended: { reason: "payment_overdue", not_free: null } }, "payment_overdue", /is stopped: an invoice .* is still open\. The user pays it on the Billing page/],
      // Ordered already: choosing a plan again would be refused (409), so the way on is its start or its payment.
      [{ status: "suspended", suspended: { reason: "plan_ended", not_free: null }, pending_plan: { plan: "pro", starts_at: "2027-01-09T10:00:00.000Z" }, pending_payment: null }, "plan_ended", /^The project is stopped until its new plan starts: the plan is ordered and starts on 2027-01-09; the user can start it now on the Billing page/],
      [{ status: "suspended", suspended: { reason: "plan_ended", not_free: null }, pending_plan: null, pending_payment: { plan: "pro", pay_by: null } }, "plan_ended", /first payment did not go through\. The user pays it on the Billing page/],
      [{ status: "suspended", suspended: { reason: "payment_overdue", not_free: null }, pending_plan: null, pending_payment: { plan: "pro", pay_by: null } }, "payment_overdue", /an invoice .* is still open/],
      [{ status: "paused", suspended: null }, "paused", /paused.*figala resume.*next deployment starts it again/]] as const) {
      const { c, ready } = connect(fakeApi(routes({ "GET /v1/projects/prj_9": () => json({ data: { ...overview, ...extra } }) })), TOKEN);
      await ready;
      for (const response_format of ["concise", "detailed"]) expect((await call(c, "project_status", { project: "my-app", response_format })).body).toMatchObject({ stopped: reason, next_step: expect.stringMatching(say) });
    }
    const { c, ready } = connect(fakeApi(routes()), TOKEN);
    await ready;
    expect((await call(c, "project_status", { project: "my-app" })).body.stopped).toBeUndefined();
  });

  // 2026-12-31: a new app was held back before it became public; its state said live, and nothing told its user that visitors could not open it.
  it("project_status: an app held back before it became public says so, why, and what helps", async () => {
    const review = { since: "2026-12-31T16:55:22.000Z", decided_at: null, page_answered: true, reasons: ["a password field next to a brand name (paypal)"] };
    for (const [r, say] of [
      [review, /visitors cannot open it: .* found a password field next to a brand name \(paypal\)\. A person looks at it.*writes to legal@figala\.dev what the page is for/],
      [{ ...review, page_answered: false, reasons: [] }, /its start page gave no answer for 10 minutes\..*Make the start page answer/],
      [{ ...review, decided_at: "2027-01-02T10:00:00.000Z" }, /did not clear it\. Change the page, deploy again/]] as const) {
      const { c, ready } = connect(fakeApi(routes({ "GET /v1/projects/prj_9": () => json({ data: { ...overview, sandbox: { id: "sbx_1", status: "review", expires_at: null, review: r } } }) })), TOKEN);
      await ready;
      for (const response_format of ["concise", "detailed"]) expect((await call(c, "project_status", { project: "my-app", response_format })).body).toMatchObject({ in_review_since: review.since, next_step: expect.stringMatching(say) });
    }
    const { c, ready } = connect(fakeApi(routes({ "GET /v1/projects/prj_9": () => json({ data: { ...overview, sandbox: { id: "sbx_1", status: "publishing", expires_at: null, review: null } } }) })), TOKEN);
    await ready;
    expect((await call(c, "project_status", { project: "my-app" })).body).not.toHaveProperty("in_review_since");
  });

  it("live, and its address answers with an error: project_status and list_projects say it, with the call that fixes it", async () => {
    const hint = { code: "live.address", url: "https://my-app.figala.app/", status: 500, message: "The app is live, and https://my-app.figala.app/ answers 500. The app starts and fails on the first page.", fix: ["Read the runtime log.", "Second."] };
    const security = { secrets: 1, critical_vulnerabilities: 0, files: ["src/config.ts"], more_files: 0, message: "The build scan found 1 possible secret in the code.", url: "https://figala.dev/dashboard/dev/my-app/web/biztonsag" };
    const hibas = { ...overview, services: [{ ...overview.services[0], hint, security }] };
    let detected: unknown = { database: { from: "package.json" }, migration: { command: "npm run db:migrate", from: "package.json", sure: true }, migrates_at_start: null, sql_folder: null, health: null };
    const api = fakeApi(routes({ "GET /v1/projects/prj_9": () => json({ data: hibas }), "GET /v1/projects": () => json({ data: [{ ...proj, hint: { ...hint, service: "web" } }], next_cursor: null }),
      "GET /v1/services/svc_9/detect": () => json({ data: { detected, config_file: false, database_url: true, predeploy: null } }) }));
    const { c, ready } = connect(api, TOKEN);
    await ready;
    for (const response_format of ["concise", "detailed"]) {
      const b = (await call(c, "project_status", { project: "my-app", response_format })).body;
      expect(b.next_step).toMatch(/^web: .*npm run db:migrate/);
      expect(b.next_step).not.toMatch(/figala redeploy/);
    }
    expect((await call(c, "project_status", { project: "my-app" })).body.services[0]).toMatchObject({ hint: { status: 500 }, security: { secrets: 1, files: ["src/config.ts"] } });
    expect((await call(c, "list_projects")).body.projects[0].hint).toMatchObject({ service: "web", status: 500 });
    // Nothing to find in the code (a folder, an image): the platform's own advice.
    detected = null;
    expect((await call(c, "project_status", { project: "my-app" })).body.next_step).toBe("web: Read the runtime log.");
  });

  it("a process that stopped and a scheduled run that failed: project_status says it with the next step, although the state is live", async () => {
    const last_restart = { at: "2026-12-31T13:24:12.000Z", reason: "out_of_memory", exit_code: 137, memory_limit_mb: 256, count_24h: 1, message: "The process stopped and was started again: it had used all of its memory (256 MB).", fix: "Give the service more memory." };
    const last_run = { status: "failed", started_at: "2026-12-31T03:00:00.000Z", finished_at: "2026-12-31T03:00:05.000Z", exit_code: 3, message: "The last scheduled run failed: exit code 3." };
    const look = async (services: unknown[]) => {
      const { c, ready } = connect(fakeApi(routes({ "GET /v1/projects/prj_9": () => json({ data: { ...overview, services } }) })), TOKEN);
      await ready;
      return (await call(c, "project_status", { project: "my-app" })).body;
    };
    const web = overview.services[0]!;
    const a = await look([{ ...web, last_restart }, { ...web, id: "svc_10", name: "nightly", type: "cron", urls: [], last_run }]);
    expect(a.services[0]).toMatchObject({ last_restart: { reason: "out_of_memory" } });
    expect(a.services[1]).toMatchObject({ last_run: { status: "failed", exit_code: 3 } });
    expect(a.next_step).toMatch(/^web: The process stopped and was started again.*Give the service more memory\. Call logs with service "web"\./);
    expect((await look([web, { ...web, id: "svc_10", name: "nightly", type: "cron", urls: [], last_run }])).next_step).toMatch(/^nightly: The last scheduled run failed: exit code 3\..*Call logs with service "nightly"\./);
    // Long ago, or a run that went well: nothing to do.
    expect((await look([{ ...web, last_restart: { ...last_restart, count_24h: 0 } }, { ...web, id: "svc_10", name: "nightly", type: "cron", urls: [], last_run: { ...last_run, status: "succeeded", message: null } }])).next_step).toBeUndefined();
  });

  it("deployment_status: nothing answers on the port from outside: the fix, and the way on for an app with a slow start", async () => {
    const hint = { code: "start.refused", message: "The app has not answered yet on port 3000.", fix: ["Listen on 0.0.0.0.", "Set the port."] };
    const { c, ready } = connect(fakeApi(routes({ "GET /v1/deployments/dep_7": () => json({ data: { id: "dep_7", status: "starting", hint } }) })), TOKEN);
    await ready;
    expect((await call(c, "deployment_status", { deployment_id: "dep_7" })).body.next_step).toMatch(/^Listen on 0\.0\.0\.0\. Then deploy again.*Only if the app does long work at its start.*wait_seconds 50/);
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

  it("deploy while the sign-in is open: nothing is deployed outside the account; once the user approved, deploy signs in by itself (01-02)", async () => {
    let approved = false;
    const { api } = beforeSignIn({
      "GET /v1/projects": () => json({ data: [], next_cursor: null }),
      "POST /v1/projects": () => json({ data: proj }, 201),
      "GET /v1/cli": () => json({ client_id: "figala-cli", device_authorization_endpoint: `${API}/api/auth/device/code`, token_endpoint: `${API}/api/auth/oauth2/token`, resource: API, scopes: ["read"] }),
      "POST /api/auth/device/code": () => json({ device_code: "dc-secret", user_code: "ABCD-EFGH", verification_uri: "https://figala.dev/device", verification_uri_complete: "https://figala.dev/device?user_code=ABCD-EFGH", interval: 1, expires_in: 900 }),
      "POST /api/auth/oauth2/token": () => (approved ? json({ access_token: "at-secret", refresh_token: "rt-secret", expires_in: 3600 }) : json({ error: "authorization_pending" }, 400)),
    });
    const { c, ready } = connect(api, {});
    await ready;
    await call(c, "login");
    const open = await call(c, "deploy", {});
    expect(open.error).toBe(true);
    expect(open.body.error).toMatchObject({ code: "login.pending", verification_uri_complete: "https://figala.dev/device?user_code=ABCD-EFGH", next_step: expect.stringMatching(/^Call the login tool, .*Then repeat this call\.$/) });
    expect(api.of("POST", "/v1/sandbox/deployments")).toHaveLength(0);
    approved = true;
    const done = await call(c, "deploy", {});
    expect(done.body.error).toBeUndefined();
    expect(done.body.claim_url).toBeUndefined();
    expect(api.of("POST", "/v1/projects")).toMatchObject([{ auth: "Bearer at-secret" }]);
    expect(api.of("POST", "/v1/sandbox/deployments")).toHaveLength(0);
    expect(done.raw + open.raw).not.toMatch(/at-secret|rt-secret|dc-secret/);
  });

  it("login with a config folder that cannot be written: no link is made, the server's env is named", async () => {
    const api = fakeApi(routes());
    const { c, ready } = connect(api, { FIGALA_CONFIG_DIR: join(f.dir, "package.json", "figala") });
    await ready;
    const r = await call(c, "login");
    expect(r.error).toBe(true);
    expect(r.body.error).toMatchObject({ code: "config.not_writable", next_step: expect.stringMatching(/`figala mcp`: in the server's env/) });
    expect(api.calls).toHaveLength(0);
  });

  it("login: under a rate limit it returns at once, and says the approval is not lost", async () => {
    let polls = 0;
    const api = fakeApi(routes({
      "GET /v1/cli": () => json({ client_id: "figala-cli", device_authorization_endpoint: `${API}/api/auth/device/code`, token_endpoint: `${API}/api/auth/oauth2/token`, resource: API, scopes: ["read"] }),
      "POST /api/auth/device/code": () => json({ device_code: "dc-secret", user_code: "ABCD-EFGH", verification_uri: "https://figala.dev/device", verification_uri_complete: "https://figala.dev/device?user_code=ABCD-EFGH", interval: 1, expires_in: 900 }),
      "POST /api/auth/oauth2/token": () => (++polls < 2 ? new Response("", { status: 429, headers: { "x-retry-after": "45" } }) : json({ access_token: "at-secret", expires_in: 3600 })),
    }));
    const { c, ready } = connect(api, {});
    await ready;
    await call(c, "login");
    const b = (await call(c, "login")).body;
    expect(b).toMatchObject({ status: "pending", user_code: "ABCD-EFGH", reason: expect.stringMatching(/too many sign-in checks/), next_step: expect.stringMatching(/already approved, nothing is lost: call login again in 45 seconds/) });
    expect(JSON.stringify(b)).not.toMatch(/not approved/i);
    expect((await call(c, "login")).body).toMatchObject({ status: "signed_in" });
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

  it("deployment_status: a live app that answers an error says so while the deployment is new; an old one and a replaced one are not asked", async () => {
    writeToml();
    let live_at = new Date().toISOString(), live_deployment_id = "dep_3", status = 500;
    const api = fakeApi(routes({
      "GET /v1/deployments/dep_3": () => json({ data: { id: "dep_3", status: "live", build_id: "bld_3", service_id: "svc_9", live_at, failure: null, events: [] } }),
      "GET /v1/services/svc_9": () => json({ data: { id: "svc_9", urls: ["https://shop.example.com", "https://my-app.figala.app"], live_deployment_id } }),
      "GET /": () => new Response("x", { status }) }));
    const { c, ready } = connect(api, TOKEN);
    await ready;
    const ask = async () => (await call(c, "deployment_status", { deployment_id: "dep_3" })).body;
    expect(await ask()).toMatchObject({ status: "live", first_answer: { status: 500, message: expect.stringMatching(/500 on https:\/\/my-app\.figala\.app/) }, next_step: expect.stringMatching(/logs tool/) });
    status = 200;
    expect(await ask()).not.toHaveProperty("first_answer");
    status = 500; live_deployment_id = "dep_4";
    expect(await ask()).not.toHaveProperty("first_answer");
    live_deployment_id = "dep_3"; live_at = new Date(Date.now() - 3600_000).toISOString();
    expect(await ask()).not.toHaveProperty("first_answer");
    expect(api.of("GET", "/")).toHaveLength(2);
    expect(api.of("GET", "/").every((x) => x.auth === null)).toBe(true);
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

  it("connect_git: an empty project gets the service, the database and the migration in one call; deploy sets a missing migration (case study F-01)", async () => {
    const SIGNS = { database: { from: "pg in package.json" }, migration: { command: "node m.js", from: "the db:migrate script in package.json", sure: true }, migrates_at_start: null, sql_folder: null, health: null };
    const empty = fakeApi(routes({ "GET /v1/projects/prj_9": () => json({ data: { ...overview, services: [] } }),
      "POST /v1/projects/prj_9/repository": () => json({ data: { repository: "acme/shop", branch: "main", builds: [{ build_id: "bld_1", service_id: "svc_1", deployment_id: "dep_1" }], database_id: "db_1", database_url: true, predeploy: "node m.js", detected: SIGNS, config: null } }, 202) }));
    const e = connect(empty, TOKEN); await e.ready;
    const r = await call(e.c, "connect_git", { project: "my-app", repo: "acme/shop" });
    expect(empty.of("POST", "/v1/projects/prj_9/repository")[0]!.body).toEqual({ repository: "acme/shop" });
    expect(r.body).toMatchObject({ deployment_id: "dep_1", set_up: [expect.stringContaining("A Postgres database is created"), expect.stringContaining("`node m.js` runs")], next_step: expect.stringMatching(/^The first build runs: call deployment_status/) });

    const seen = { detected: SIGNS, config_file: false, database_url: true, predeploy: null };
    const api = fakeApi(routes({ "PUT /v1/services/svc_9/source": () => json({ data: { provider: "github", repo: "acme/shop", branch: "main", ...seen } }), "GET /v1/services/svc_9/detect": () => json({ data: seen }),
      "PATCH /v1/services/svc_9": () => json({ data: {}, requires: "redeploy" }), "GET /v1/deployments/dep_2": () => json({ data: { id: "dep_2", status: "live", build_id: "bld_2", service_id: "svc_9", live_at: new Date().toISOString() } }),
      "GET /v1/services/svc_9": () => json({ data: { id: "svc_9", urls: ["https://my-app.figala.app"], live_deployment_id: "dep_2" } }), "GET /": () => new Response("x", { status: 500 }),
      "POST /v1/services/svc_9/deployments": () => json({ data: { id: "dep_4", status: "queued" } }, 202) }));
    const { c, ready } = connect(api, TOKEN); await ready;
    const fix = 'call deploy with redeploy true and predeploy "node m.js"';
    expect((await call(c, "connect_git", { project: "my-app", repo: "acme/shop" })).body).toMatchObject({ missing: [expect.stringContaining(fix)], next_step: expect.stringContaining(fix) });
    // The live app answers 500, and the platform knows why the tables are missing: the call that makes them.
    expect((await call(c, "deployment_status", { deployment_id: "dep_2" })).body).toMatchObject({ first_answer: { status: 500 }, next_step: expect.stringContaining(fix) });
    const d = await call(c, "deploy", { project: "my-app", redeploy: true, predeploy: "node m.js" });
    expect(api.of("PATCH", "/v1/services/svc_9")[0]!.body).toEqual({ predeploy_cmd: "node m.js" });
    expect(d.body).toMatchObject({ deployment_id: "dep_4", predeploy: "node m.js" });
    expect((await call(c, "deploy", { folder: ".", predeploy: "node m.js" })).body.error).toMatchObject({ code: "deploy.predeploy_source", next_step: expect.stringContaining('predeploy = "node m.js"') });
  });

  /** The API as a signed-out agent sees it: the app of the sandbox, whose state the test moves. */
  const beforeSignIn = (extra: Record<string, Handler> = {}) => {
    const st = { status: "active", links: 0 };
    return { st, api: fakeApi({ ...routes(),
      "POST /v1/sandbox/deployments": () => json({ data: { id: "sbx_1", agent_token: "fsb_secret", project_id: "prj_9", service_id: "svc_9", environment_id: "env_9",
        url: "https://quiet-fox.figala.app", expires_at: new Date(Date.now() + 3600_000).toISOString() } }, 201),
      "GET /v1/sandbox/deployments/sbx_1": () => json({ data: { id: "sbx_1", status: st.status } }),
      "POST /v1/sandbox/deployments/sbx_1/claim": () => json({ data: { claim_url: `https://figala.dev/atvetel?code=CODE-${++st.links}`, user_code: "BCDF-GHJK", expires_in: 900 } }, 201),
      "GET /v1/deployments/dep_3": (call) => json({ data: { id: "dep_3", status: call.auth === "Bearer fsb_secret" ? "live" : "unauthorized" } }),
      ...extra }) };
  };

  it("deploy before sign-in: claim_url and its end for the user, the same link from deployment_status and whoami; no token in the result", async () => {
    const { api } = beforeSignIn();
    const { c, ready } = connect(api, {});
    await ready;
    const claim = { claim_url: "https://figala.dev/atvetel?code=CODE-1", claim_expires_at: expect.any(String) };
    const d = await call(c, "deploy", {});
    expect(d.body).toMatchObject({ deployment_id: "dep_3", url: "https://quiet-fox.figala.app", ...claim, next_step: expect.stringMatching(/^Give the user claim_url .*deleted at .*deployment_status/) });
    expect(d.raw).not.toContain("fsb_secret");
    expect((await call(c, "deployment_status", { deployment_id: "dep_3" })).body).toMatchObject({ status: "live", url: "https://quiet-fox.figala.app", ...claim, next_step: expect.stringMatching(/^Give the user claim_url/) });
    const w = await call(c, "whoami");
    expect(w.body).toMatchObject({ signed_in: false, sandbox: { url: "https://quiet-fox.figala.app", ...claim }, next_step: expect.stringMatching(/^Give the user claim_url/) });
    expect(w.raw).not.toContain("fsb_secret");
    expect(api.of("POST", "/v1/sandbox/deployments/sbx_1/claim")).toHaveLength(1);
  });

  it("the user claimed it: every tool asks for login, never for another deploy before sign-in; signed in, deploy updates the same project", async () => {
    const { st, api } = beforeSignIn();
    const out = connect(api, {});
    await out.ready;
    await call(out.c, "deploy", {});
    st.status = "claimed";
    for (const [tool, args] of [["deployment_status", { deployment_id: "dep_3" }], ["deploy", {}], ["logs", {}]] as const) {
      const r = await call(out.c, tool, args);
      expect(r.error).toBe(true);
      expect(r.body.error).toMatchObject({ code: "sandbox.claimed", next_step: expect.stringMatching(/^Call the login tool.*updates the same project/) });
    }
    expect((await call(out.c, "whoami")).body).toMatchObject({ signed_in: false, sandbox: { status: "claimed" }, next_step: expect.stringMatching(/^Call the login tool.*same project/) });
    expect(api.of("POST", "/v1/sandbox/deployments")).toHaveLength(1);
    const inn = connect(api, TOKEN);
    await inn.ready;
    expect((await call(inn.c, "deploy", {})).body).toMatchObject({ deployment_id: "dep_3", project: { id: "prj_9" } });
    expect(api.of("POST", "/v1/projects")).toHaveLength(0);
    // Signed out again, the folder belongs to that project: login, and no app before sign-in next to it.
    for (const step of [(await call(out.c, "deploy", {})).body.error.next_step, (await call(out.c, "whoami")).body.next_step]) {
      expect(step).toMatch(/^Call the login tool/);
      expect(step).not.toMatch(/before sign-in|deploy a folder/);
    }
    expect(api.of("POST", "/v1/sandbox/deployments")).toHaveLength(1);
  });

  it("claimed while the agent signed in: the first signed-in deploy goes to the claimed project; another name asks once", async () => {
    const { st, api } = beforeSignIn();
    const out = connect(api, {});
    await out.ready;
    await call(out.c, "deploy", {});
    st.status = "claimed";
    const inn = connect(api, TOKEN);
    await inn.ready;
    const other = await call(inn.c, "deploy", { project: "shop" });
    expect(other.body.error).toMatchObject({ code: "project.already_claimed", project: "my-app", next_step: expect.stringMatching(/^Call deploy again without project .*rename/) });
    expect((await call(inn.c, "deploy", {})).body).toMatchObject({ project: { id: "prj_9" } });
    expect(api.of("POST", "/v1/projects")).toHaveLength(0);
  });

  it("nobody claimed it in time: the tools say so and point to a new deploy", async () => {
    const { st, api } = beforeSignIn();
    const { c, ready } = connect(api, {});
    await ready;
    await call(c, "deploy", {});
    st.status = "expired";
    expect((await call(c, "deployment_status", { deployment_id: "dep_3" })).body.error).toMatchObject({ code: "sandbox.expired", next_step: expect.stringMatching(/^Call deploy again.*claim_url/) });
  });

  it("at the limit of deploys before sign-in the next step is login alone, not one more deploy", async () => {
    for (const code of ["sandbox.daily_limit", "sandbox.no_capacity"]) {
      const { c, ready } = connect(beforeSignIn({ "POST /v1/sandbox/deployments": () => json({ error: { code, message: "Not now." } }, 429) }).api, {});
      await ready;
      const r = await call(c, "deploy", {});
      expect(r.body.error).toMatchObject({ code, next_step: expect.stringMatching(/^Do not deploy again before sign-in\. Call the login tool/) });
      expect(r.body.error.next_step).not.toMatch(/deploy a folder/);
    }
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

  it("a template or a repository in an account without a project points to create_project, a folder does not need it", async () => {
    const { c, ready } = connect(fakeApi(routes({ "GET /v1/projects": () => json({ data: [], next_cursor: null }) })), TOKEN);
    await ready;
    for (const args of [{ template: "metabase" }, { repo: true }]) {
      const r = await call(c, "deploy", args);
      expect(r.body.error).toMatchObject({ code: "project.unknown", next_step: expect.stringMatching(/call create_project first, then repeat this call with it\.$/) });
    }
    expect((await call(c, "project_status")).body.error.next_step).toMatch(/create_project first.*or deploy the folder/);
    expect((await call(c, "deploy", { template: "metabase", project: "shop" })).body.error).toMatchObject({ code: "project.not_found", next_step: expect.stringMatching(/create_project/) });
  });

  it("a sign-in error points to the login tool", async () => {
    const { c, ready } = connect(fakeApi(routes()), {});
    await ready;
    const r = await call(c, "list_projects");
    expect(r.error).toBe(true);
    expect(r.body.error).toMatchObject({ code: "auth.required", next_step: expect.stringMatching(/login tool/) });
  });

  it("deployment_status: an app that cannot be reached is not waited for; the next step is the fix, then deploy again (12-30)", async () => {
    let reads = 0;
    const hint = { code: "start.not_reachable", message: "The app has not answered yet on port 3000. It listens on localhost.", fix: ["Listen on 0.0.0.0."] };
    const api = fakeApi(routes({ "GET /v1/deployments/dep_7": () => json({ data: { id: "dep_7", status: "starting", hint: ++reads > 2 ? hint : null } }) }));
    const { c, ready } = connect(api, TOKEN);
    await ready;
    expect((await call(c, "deployment_status", { deployment_id: "dep_7", wait_seconds: 50 })).body).toMatchObject({ status: "starting", hint, next_step: "Do not wait for it. Listen on 0.0.0.0. Then deploy again: the new deployment replaces this one." });
    expect(reads).toBe(3);
  });

  it("deploy redeploy with nothing live yet: the last attempt starts again, and the result says so (12-30)", async () => {
    const api = fakeApi(routes({ "GET /v1/projects/prj_9": () => json({ data: { ...overview, services: [{ ...overview.services[0], live_deployment_id: null }] } }),
      "GET /v1/services/svc_9/deployments": () => json({ data: [{ id: "dep_1", status: "failed", build_id: "bld_1", build: { status: "succeeded" } }] }),
      "POST /v1/services/svc_9/deployments": () => json({ data: { id: "dep_3", status: "queued" } }, 202) }));
    const { c, ready } = connect(api, TOKEN);
    await ready;
    expect((await call(c, "deploy", { redeploy: true, project: "my-app" })).body).toMatchObject({ deployment_id: "dep_3", redeploy_of: "dep_1", note: expect.stringMatching(/Nothing was live yet/), next_step: expect.stringMatching(/deployment_status/) });
    expect(api.of("POST", "/v1/services/svc_9/deployments")[0]!.body).toEqual({ build_id: "bld_1" });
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
