// The CLI against a fake API (a fetch function with routes): exit codes, JSON output, the sandbox path, the signed-in
// path with project creation, a failed deployment with its explanation, the device login for agents, logs, packing.
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { list } from "tar";
import { beforeEach, describe, expect, it } from "vitest";
import { sinceToIso } from "../src/commands/logs.ts";
import { listFiles } from "../src/pack.ts";
import { API, fakeApi, folders, type Handler, json, runIn, sse } from "./helpers.ts";
const VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

let cfg: string;
let dir: string;
beforeEach(() => { ({ cfg, dir } = folders()); });
const run = (args: string[], api: ReturnType<typeof fakeApi>, env: Record<string, string> = {}, more: Parameters<typeof runIn>[5] = {}) =>
  runIn({ cfg, dir }, args, api, env, undefined, more);

async function tarEntries(buf: Buffer) {
  const names: string[] = [];
  await new Promise<void>((ok, bad) => {
    const p = list({ onReadEntry: (e) => { names.push(e.path); } });
    p.on("end", () => ok()).on("error", bad);
    Readable.from([buf]).pipe(p as unknown as NodeJS.WritableStream);
  });
  return names.sort();
}

/** A deployment that goes building → live (or failed) over the polls. */
function deploymentRoute(final: "live" | "failed", extra: Record<string, unknown> = {}) {
  let n = 0;
  return () => {
    n++;
    const status = n < 2 ? "building" : final;
    return json({ data: { id: "dep_1", build_id: "bld_1", status, reason: status === "failed" ? "deploy.crash_loop: the app exits right after start" : null,
      failure: status === "failed" ? { code: "deploy.crash_loop", message: "the app exits right after start" } : null, ...extra } });
  };
}

const sandboxRoutes = (): Record<string, Handler> => ({
  "POST /v1/sandbox/deployments": () => json({ data: { id: "sbx_1", agent_token: "fsb_testtoken", project_id: "prj_1", service_id: "svc_1", environment_id: "env_1",
    url: "https://quiet-fox-1234.figala.app", expires_at: new Date(Date.now() + 3600_000).toISOString() } }, 201),
  "GET /v1/sandbox/deployments/sbx_1": () => json({ data: { id: "sbx_1", status: "active" } }),
  "POST /v1/services/svc_1/uploads": () => json({ data: { id: "upl_1", sha256: "x", size: 1, files: 3 } }, 201),
  "POST /v1/services/svc_1/builds": () => json({ data: { id: "bld_1", deployment_id: "dep_1" } }, 202),
  "GET /v1/deployments/dep_1": deploymentRoute("live"),
});

describe("deploy before sign-in (sandbox)", () => {
  it("creates the sandbox, uploads without secrets and ignored files, waits until live, and keeps the token private", async () => {
    const api = fakeApi(sandboxRoutes());
    const r = await run(["deploy", "--json"], api);
    expect(r.code).toBe(0);
    expect(r.out).toMatchObject({ status: "live", url: "https://quiet-fox-1234.figala.app", deployment_id: "dep_1", sandbox: { id: "sbx_1", claimed: false } });
    expect(r.out.next_step).toMatch(/figala claim/);
    const create = api.of("POST", "/v1/sandbox/deployments")[0]!;
    expect(create.auth).toBeNull();
    expect(create.body).toMatchObject({ client_id: "figala-cli", cli_version: VERSION });
    const up = api.of("POST", "/v1/services/svc_1/uploads")[0]!;
    expect(up.auth).toBe("Bearer fsb_testtoken");
    expect(up.type).toBe("application/gzip");
    expect(await tarEntries(up.raw!)).toEqual([".gitignore", "package.json", "server.js"]);
    expect(api.of("POST", "/v1/services/svc_1/builds")[0]!.body).toEqual({ upload_id: "upl_1", deploy: true });
    expect(r.stderr).toMatch(/left out .*\.env/);
    expect(r.stderr).toMatch(/uploading 3 files \(\d+ B\)/);
    const st = join(dir, ".figala", "sandbox.json");
    expect(statSync(st).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(dir, ".figala", ".gitignore"), "utf8")).toBe("*\n");
    expect(r.stdout).not.toContain("fsb_testtoken");
  });

  it("figala.toml applies before sign-in too: the config first, then the upload to the project's service; what is left out is reported", async () => {
    writeFileSync(join(dir, "figala.toml"), '[services.app]\nprimary = true\n[databases.db]\nengine = "postgres"\n');
    const api = fakeApi({ ...sandboxRoutes(),
      "PUT /v1/projects/prj_1/config": () => json({ data: { changes: ["db: new Postgres database"], warnings: ["jobs: the worker service is not available before sign-in"], requires: "redeploy" } }),
      "GET /v1/projects/prj_1": () => json({ data: { id: "prj_1", slug: "sb-1", url: "u", environments: [], services: [{ id: "svc_1", name: "app", type: "web", primary: true, urls: [], environment_id: "env_1" }] } }) });
    const r = await run(["deploy", "--json"], api);
    expect(r.code).toBe(0);
    expect(r.out.config).toEqual({ applied: true, changes: ["db: new Postgres database"], warnings: ["jobs: the worker service is not available before sign-in"] });
    const put = api.of("PUT", "/v1/projects/prj_1/config")[0]!;
    expect(put.auth).toBe("Bearer fsb_testtoken");
    expect(put.type).toBe("application/toml");
    expect(api.of("POST", "/v1/services/svc_1/uploads")).toHaveLength(1);
  });

  it("a service with a ready image: nothing is uploaded; the deployment of the config, or a new one when the image did not change", async () => {
    writeFileSync(join(dir, "figala.toml"), '[services.web]\ntype = "image"\nimage = "docker.io/neosmemo/memos:26.11.3"\n');
    const o = () => json({ data: { id: "prj_1", slug: "sb-1", url: "u", environments: [], services: [{ id: "svc_1", name: "web", type: "image", primary: true, urls: [], environment_id: "env_1" }] } });
    let first = true;
    const api = fakeApi({ ...sandboxRoutes(), "GET /v1/projects/prj_1": o,
      "PUT /v1/projects/prj_1/config": () => { const d = first ? [{ deployment_id: "dep_1", service_id: "svc_1" }] : []; first = false; return json({ data: { changes: [], warnings: [], requires: "none", ...(d.length ? { deployments: d } : {}) } }); },
      "POST /v1/services/svc_1/deployments": () => json({ data: { id: "dep_1" } }, 202) });
    const r = await run(["deploy", "--json"], api);
    expect(r.code).toBe(0);
    expect(r.out).toMatchObject({ status: "live", deployment_id: "dep_1", build_id: null });
    expect(api.of("POST", "/v1/services/svc_1/deployments")).toHaveLength(0);
    expect((await run(["deploy", "--json"], api)).code).toBe(0);
    expect(api.of("POST", "/v1/services/svc_1/deployments")).toHaveLength(1);
    expect(api.of("POST", "/v1/services/svc_1/uploads")).toHaveLength(0);
  });

  it("a ready image under another service name in the file still means no build: before sign-in there is one service", async () => {
    writeFileSync(join(dir, "figala.toml"), '[services.jobs]\ntype = "worker"\n[services.vikunja]\ntype = "image"\nprimary = true\nimage = "docker.io/vikunja/vikunja:2.9.1"\n');
    const api = fakeApi({ ...sandboxRoutes(),
      "GET /v1/projects/prj_1": () => json({ data: { id: "prj_1", slug: "sb-1", url: "u", environments: [], services: [{ id: "svc_1", name: "memos", type: "image", primary: true, urls: [], environment_id: "env_1" }] } }),
      "PUT /v1/projects/prj_1/config": () => json({ data: { changes: [], warnings: [], requires: "none", deployments: [{ deployment_id: "dep_1", service_id: "svc_1" }] } }) });
    const r = await run(["deploy", "--json"], api);
    expect(r.code).toBe(0);
    expect(r.out).toMatchObject({ deployment_id: "dep_1", build_id: null });
    expect(api.of("POST", "/v1/services/svc_1/uploads")).toHaveLength(0);
  });

  it("an image that cannot be pulled stops with the platform's code", async () => {
    writeFileSync(join(dir, "figala.toml"), '[services.web]\ntype = "image"\nimage = "docker.io/x/none:1"\n');
    const api = fakeApi({ ...sandboxRoutes(),
      "GET /v1/projects/prj_1": () => json({ data: { id: "prj_1", slug: "sb-1", url: "u", environments: [], services: [{ id: "svc_1", name: "web", type: "image", primary: true, urls: [], environment_id: "env_1" }] } }),
      "PUT /v1/projects/prj_1/config": () => json({ data: { changes: [], warnings: [], requires: "none", image_errors: [{ service_id: "svc_1", code: "image.not_found", message: "No such image." }] } }) });
    const r = await run(["deploy", "--json"], api);
    expect(r.code).toBe(1);
    expect(r.out.error).toMatchObject({ code: "image.not_found", image: "docker.io/x/none:1" });
  });

  it("a wrong folder stops before anything is created: the home folder, a folder above it, an empty one, a missing one", async () => {
    const api = fakeApi(sandboxRoutes()), home = process.env.HOME, empty = join(dir, "empty");
    mkdirSync(empty);
    try {
      process.env.HOME = dir;
      const r = await run(["deploy", "--json"], api);
      expect(r.code).toBe(2);
      expect(r.out.error).toMatchObject({ code: "deploy.home_folder", exit_code: 2 });
      expect(r.out.error.next_step).toMatch(/app's folder first.*figala\.dev\/templates/);
      process.env.HOME = join(dir, "dist");
      expect((await run(["deploy", "--json"], api)).out.error.code).toBe("deploy.home_folder");
    } finally { process.env.HOME = home; }
    expect((await run(["deploy", empty, "--json"], api)).out.error.code).toBe("deploy.empty_folder");
    expect((await run(["deploy", join(dir, "missing"), "--json"], api)).out.error.code).toBe("deploy.not_a_folder");
    expect(api.calls).toHaveLength(0);
    expect(existsSync(join(dir, ".figala"))).toBe(false);
  });

  it("tells a person that the app is not in an account yet, and how to keep it", async () => {
    const r = await run(["deploy"], fakeApi(sandboxRoutes()), { FIGALA_OUTPUT: "text" });
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/^Live: https:\/\/quiet-fox-1234\.figala\.app\nIt is not in an account yet: .* run: figala claim$/m);
  });

  it("reuses the folder's sandbox on the next deploy", async () => {
    const api = fakeApi(sandboxRoutes());
    await run(["deploy", "--json"], api);
    const r = await run(["deploy", "--json"], api);
    expect(r.code).toBe(0);
    expect(api.of("POST", "/v1/sandbox/deployments")).toHaveLength(1);
    expect(api.of("POST", "/v1/services/svc_1/uploads")).toHaveLength(2);
  });

  it("takes the agent's name as client_id and prints JSON for agents without --json", async () => {
    const api = fakeApi(sandboxRoutes());
    const r = await run(["deploy"], api, { AI_AGENT: "codex" });
    expect(r.code).toBe(0);
    expect(r.out.status).toBe("live");
    expect(api.of("POST", "/v1/sandbox/deployments")[0]!.body).toMatchObject({ client_id: "codex" });
  });

  it("over the daily limit exits with 3 (sign in removes the limit) and keeps next_step", async () => {
    const api = fakeApi({ "POST /v1/sandbox/deployments": () => json({ error: { code: "sandbox.daily_limit", message: "Three deployments a day before sign-in.", next_step: "Sign in: figala login." } }, 429) });
    const r = await run(["deploy", "--json"], api);
    expect(r.code).toBe(3);
    expect(r.out.error).toMatchObject({ code: "sandbox.daily_limit", status: 429, next_step: "Sign in: figala login." });
  });

  it("claim prints the link; after the claim the status drops the token and keeps the project link", async () => {
    let claimed = false;
    const api = fakeApi({
      ...sandboxRoutes(),
      "GET /v1/sandbox/deployments/sbx_1": () => json({ data: { id: "sbx_1", status: claimed ? "claimed" : "active" } }),
      "POST /v1/sandbox/deployments/sbx_1/claim": () => json({ data: { user_code: "BCDF-GHJK", claim_url: "https://figala.dev/atvetel?code=BCDF-GHJK", expires_in: 900, expires_at: "x", interval: 5 } }, 201),
    });
    await run(["deploy", "--json"], api);
    const c = await run(["claim", "--json"], api);
    expect(c.code).toBe(0);
    expect(c.out).toMatchObject({ status: "pending", claim_url: "https://figala.dev/atvetel?code=BCDF-GHJK", user_code: "BCDF-GHJK" });
    claimed = true;
    const s = await run(["claim", "--status", "--json"], api);
    expect(s.out).toMatchObject({ status: "claimed" });
    expect(s.out.next_step).toMatch(/figala login/);
    expect(existsSync(join(dir, ".figala", "sandbox.json"))).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, ".figala", "project.json"), "utf8"))).toMatchObject({ project_id: "prj_1" });
  });

  it("claim --wait returns once the user claimed it", async () => {
    let polls = 0;
    const api = fakeApi({
      ...sandboxRoutes(),
      "GET /v1/sandbox/deployments/sbx_1": () => json({ data: { id: "sbx_1", status: ++polls > 3 ? "claimed" : "active" } }),
      "POST /v1/sandbox/deployments/sbx_1/claim": () => json({ data: { user_code: "BCDF-GHJK", claim_url: "https://figala.dev/atvetel?code=BCDF-GHJK", expires_in: 900, interval: 5 } }, 201),
    });
    await run(["deploy", "--json"], api);
    const r = await run(["claim", "--wait", "--json"], api);
    expect(r.code).toBe(0);
    expect(r.out).toMatchObject({ status: "claimed", project_id: "prj_1" });
  });
});

describe("deploy signed in", () => {
  const signedRoutes = (final: "live" | "failed"): Record<string, Handler> => {
    let created = false;
    let services = 0;
    return {
      "GET /v1/projects": () => json({ data: created ? [{ id: "prj_9", slug: "my-app", name: "my-app", plan: "free", url: "https://my-app.figala.app", status: "active" }] : [], next_cursor: null }),
      "POST /v1/projects": () => { created = true; return json({ data: { id: "prj_9", slug: "my-app", name: "my-app", plan: "free", url: "https://my-app.figala.app", status: "active" } }, 201); },
      "GET /v1/projects/prj_9": () => json({ data: { id: "prj_9", slug: "my-app", url: "https://my-app.figala.app", environments: [],
        services: services ? [{ id: "svc_9", name: "web", type: "web", primary: true, urls: ["https://my-app.figala.app"], environment_id: "env_9", live_deployment_id: null, last_deployment: null }] : [] } }),
      "POST /v1/projects/prj_9/services": () => { services++; return json({ data: { id: "svc_9" } }, 201); },
      "POST /v1/services/svc_9/uploads": () => json({ data: { id: "upl_9" } }, 201),
      "POST /v1/services/svc_9/builds": () => json({ data: { id: "bld_1", deployment_id: "dep_1" } }, 202),
      "GET /v1/deployments/dep_1": deploymentRoute(final),
      "GET /v1/deployments/dep_1/explanation": () => json({ data: { explanation: { cause: "The app exits right after start.", evidence: ["Error: Cannot find module 'express'"],
        fix: ["Add express to dependencies in package.json, then deploy again."] } } }),
    };
  };

  it("creates the project named after package.json's folder, the web service, and links the folder", async () => {
    const api = fakeApi(signedRoutes("live"));
    const r = await run(["deploy", "--json"], api, { FIGALA_TOKEN: "fgl_abcdefghijklmnop" });
    expect(r.code).toBe(0);
    expect(r.out).toMatchObject({ status: "live", project: { id: "prj_9" }, service: { name: "web" }, url: "https://my-app.figala.app" });
    expect(api.of("POST", "/v1/projects")[0]!.body).toMatchObject({ plan: "free" });
    expect(api.of("POST", "/v1/projects/prj_9/services")[0]!.body).toEqual({ name: "web", type: "web", primary: true });
    expect(api.calls.every((c) => c.auth === "Bearer fgl_abcdefghijklmnop" && c.org === null)).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, ".figala", "project.json"), "utf8"))).toMatchObject({ project_id: "prj_9" });
  });

  it("applies the folder's figala.toml before the upload, so the database and predeploy are in place (27th probe, 11-12)", async () => {
    writeFileSync(join(dir, "figala.toml"), 'project = "my-app"\n\n[services.web]\npredeploy = "npm run db:migrate"\n\n[databases.db]\nengine = "postgres"\n');
    const api = fakeApi({ ...signedRoutes("live"),
      "PUT /v1/projects/prj_9/config": () => json({ data: { dry_run: false, changes: ["web: new web service", "db: new postgres database"], warnings: [], requires: "none", created_services: ["web"] } }) });
    const r = await run(["deploy", "--json"], api, { FIGALA_TOKEN: "fgl_abcdefghijklmnop" });
    expect(r.code).toBe(0);
    expect(r.out).toMatchObject({ status: "live", config: { applied: true, changes: ["web: new web service", "db: new postgres database"] } });
    const put = api.of("PUT", "/v1/projects/prj_9/config")[0]!;
    expect(put.type).toBe("application/toml");
    expect(put.raw?.toString("utf8")).toContain("[databases.db]");
    const sorrend = api.calls.map((c) => `${c.method} ${c.path}`);
    expect(sorrend.indexOf("PUT /v1/projects/prj_9/config")).toBeLessThan(sorrend.indexOf("POST /v1/services/svc_9/uploads"));
  });

  it("an invalid figala.toml stops before the upload with every error", async () => {
    writeFileSync(join(dir, "figala.toml"), '[services.web]\ntype = "lambda"\n');
    const api = fakeApi({ ...signedRoutes("live"),
      "PUT /v1/projects/prj_9/config": () => json({ error: { code: "config.invalid", message: "services.web.type: Invalid option", details: [{ path: "services.web.type", message: "Invalid option", line: 2, column: 8 }] } }, 422) });
    const r = await run(["deploy", "--json"], api, { FIGALA_TOKEN: "fgl_abcdefghijklmnop" });
    expect(r.code).toBe(1);
    expect(r.out.error).toMatchObject({ code: "config.invalid", details: [{ path: "services.web.type", line: 2 }] });
    expect(api.of("POST", "/v1/services/svc_9/uploads")).toHaveLength(0);
  });

  it("in a Business organization the new project runs from the shared pool (the API refuses free there)", async () => {
    const api = fakeApi({ ...signedRoutes("live"),
      "GET /v1/me": () => json({ data: { user: null, organization: { id: "org_1", slug: "atelier", plan_kind: "business" }, organizations: [], auth: { type: "api_token", scopes: ["admin"] } } }) });
    const r = await run(["deploy", "--json"], api, { FIGALA_TOKEN: "fgl_abcdefghijklmnop" });
    expect(r.code).toBe(0);
    expect(api.of("POST", "/v1/projects")[0]!.body).toMatchObject({ plan: "pool" });
  });

  it("a failed deployment exits with 1 and carries the explanation; next_step is the first fix", async () => {
    const api = fakeApi(signedRoutes("failed"));
    const r = await run(["deploy", "--json"], api, { FIGALA_TOKEN: "fgl_abcdefghijklmnop" });
    expect(r.code).toBe(1);
    expect(r.out.error.message).toBe("the deployment failed: the app exits right after start");
    expect(r.out.error).toMatchObject({ code: "deploy.crash_loop", status: "failed", build_id: "bld_1", explanation: { cause: "The app exits right after start." },
      next_step: "Add express to dependencies in package.json, then deploy again." });
  });

  it("sends Figala-Org with an OAuth token; without an organization the API's org.not_selected exits with 2", async () => {
    const api = fakeApi({ ...signedRoutes("live"), "GET /v1/me": () => json({ data: { organizations: [] } }),
      "GET /v1/projects": (c) => c.org ? json({ data: [], next_cursor: null }) : json({ error: { code: "org.not_selected", message: "An OAuth token needs the Figala-Org header." } }, 400),
      "POST /v1/projects": (c) => c.org ? json({ data: { id: "prj_9" } }, 201) : json({ error: { code: "org.not_selected", message: "An OAuth token needs the Figala-Org header." } }, 400) });
    const r = await run(["deploy", "--json"], api, { FIGALA_TOKEN: "eyJhbGciOi.jwt.token" });
    expect(r.code).toBe(2);
    expect(r.out.error.next_step).toMatch(/figala orgs use/);
    const r2 = await run(["deploy", "--json", "--org", "org_1"], api, { FIGALA_TOKEN: "eyJhbGciOi.jwt.token" });
    expect(r2.code).toBe(0);
    expect(api.of("POST", "/v1/projects").at(-1)!.org).toBe("org_1");
  });

  it("--org takes a slug too: it is looked up among the user's organizations, an unknown one exits with 2 before any write", async () => {
    const api = fakeApi({ ...signedRoutes("live"), "GET /v1/me": () => json({ data: { organizations: [{ id: "01ORGA", slug: "nora" }], client_organizations: [{ id: "01ORGB", slug: "anna-bakery" }] } }),
      "GET /v1/projects": () => json({ data: [], next_cursor: null }) });
    const token = { FIGALA_TOKEN: "eyJhbGciOi.jwt.token" };
    expect((await run(["projects", "--json", "--org", "nora"], api, token)).code).toBe(0);
    expect(api.of("GET", "/v1/projects").at(-1)!.org).toBe("01ORGA");
    await run(["projects", "--json", "--org", "anna-bakery"], api, token);
    expect(api.of("GET", "/v1/projects").at(-1)!.org).toBe("01ORGB");
    const r = await run(["projects", "--json", "--org", "nobody"], api, token);
    expect(r.code).toBe(2);
    expect(r.out.error).toMatchObject({ code: "org.not_found" });
  });

  it("without a payment method: exit 1, the checkout link in the JSON and, for people, on stderr", async () => {
    const pay = { error: { code: "billing.payment_required", message: "The organization has no subscription yet.", next_step: "The user adds a payment method: give them the checkout_url, then retry.",
      checkout_url: "https://figala.dev/szamlazas?org=org_1" } };
    const api = fakeApi({ ...signedRoutes("live"), "POST /v1/services/svc_9/uploads": () => json(pay, 402) });
    const r = await run(["deploy", "--json"], api, { FIGALA_TOKEN: "fgl_abcdefghijklmnop" });
    expect(r.code).toBe(1);
    expect(r.out.error).toMatchObject({ code: "billing.payment_required", status: 402, checkout_url: "https://figala.dev/szamlazas?org=org_1" });
    const t = await run(["deploy"], api, { FIGALA_TOKEN: "fgl_abcdefghijklmnop" });
    expect(t.stdout).toBe("");
    expect(t.stderr).toContain("checkout: https://figala.dev/szamlazas?org=org_1");
    expect(t.stderr).toContain("next: The user adds a payment method");
  });

  it("an invalid token exits with 3", async () => {
    const api = fakeApi({ "GET /v1/me": () => json({ error: { code: "auth.invalid_token", message: "The token is invalid." } }, 401) });
    const r = await run(["whoami", "--json"], api, { FIGALA_TOKEN: "fgl_abcdefghijklmnop" });
    expect(r.code).toBe(3);
    expect(r.out.error).toMatchObject({ code: "auth.invalid_token", next_step: expect.stringMatching(/figala login/) });
  });

  it("orgs with an API token: the token has no role in the organization, the list still prints", async () => {
    const api = fakeApi({ "GET /v1/me": () => json({ data: { user: null, organization: { id: "org_1", slug: "acme", name: "Acme", role: null }, organizations: [{ id: "org_1", slug: "acme", name: "Acme", role: null }] } }) });
    const r = await run(["orgs"], api, { FIGALA_TOKEN: "fgl_abcdefghijklmnop" });
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/acme\s+token\s+Acme/);
  });
});

describe("login", () => {
  const oauth = (polls: string[]) => {
    let i = 0;
    return fakeApi({
      "GET /v1/cli": () => json({ client_id: "figala-cli", device_authorization_endpoint: `${API}/api/auth/device/code`, token_endpoint: `${API}/api/auth/oauth2/token`, resource: API, scopes: ["read", "deploy", "admin"] }),
      "POST /api/auth/device/code": () => json({ device_code: "dev-secret", user_code: "WXYZ-BCDF", verification_uri: "https://figala.dev/device", verification_uri_complete: "https://figala.dev/device?user_code=WXYZ-BCDF", interval: 5, expires_in: 900 }),
      "POST /api/auth/oauth2/token": () => {
        const p = polls[Math.min(i++, polls.length - 1)];
        if (p === "429") return new Response("", { status: 429, headers: { "retry-after": "12" } });
        return p === "ok" ? json({ access_token: "at-secret", refresh_token: "rt-secret", expires_in: 3600 }) : json({ error: p }, 400);
      },
      "GET /v1/me": (c) => json({ data: { user: { email: "dev@example.com" }, organizations: [{ id: "org_1", slug: "dev", name: "Dev", role: "owner" }], auth: { type: "oauth", via: c.auth } } }),
    });
  };

  it("an agent gets the link and exit 3 without waiting; --continue finishes and stores the token privately", async () => {
    const api = oauth(["authorization_pending", "slow_down", "ok"]);
    const r = await run(["login"], api, { AI_AGENT: "claude-code" });
    expect(r.code).toBe(3);
    expect(r.out).toMatchObject({ status: "pending", user_code: "WXYZ-BCDF", verification_uri_complete: "https://figala.dev/device?user_code=WXYZ-BCDF" });
    expect(r.out.next_step).toMatch(/login --continue/);
    expect(r.stdout).not.toContain("dev-secret");
    expect(api.of("POST", "/api/auth/device/code")[0]!.body).toMatchObject({ client_id: "figala-cli", scope: "read deploy admin", resource: API });
    const c = await run(["login", "--continue"], api, { AI_AGENT: "claude-code" });
    expect(c.code).toBe(0);
    expect(c.out).toMatchObject({ status: "signed_in", user: { email: "dev@example.com" }, organization: { slug: "dev" }, stored_in: "file" });
    expect(c.stdout).not.toMatch(/at-secret|rt-secret/);
    const cred = join(cfg, "credentials.json");
    expect(statSync(cred).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(join(cfg, "config.json"), "utf8"))).toEqual({ org: "org_1" });
    expect(existsSync(join(cfg, "device.json"))).toBe(false);
    // The stored OAuth token is used with the default organization.
    const w = await run(["whoami", "--json"], api);
    expect(w.code).toBe(0);
    expect(api.of("GET", "/v1/me").at(-1)).toMatchObject({ auth: "Bearer at-secret", org: "org_1" });
  });

  it("a 429 while waiting is a slow_down: it waits at least Retry-After and keeps polling (27th probe, 11-12)", async () => {
    const api = oauth(["429", "authorization_pending", "ok"]);
    await run(["login", "--json"], api);
    const varakozas: number[] = [];
    const c = await run(["login", "--continue", "--json"], api, {}, { sleep: async (ms: number) => { varakozas.push(ms); } });
    expect(c.code).toBe(0);
    expect(c.out).toMatchObject({ status: "signed_in" });
    expect(varakozas[0]).toBeGreaterThanOrEqual(12_000);
  });

  it("a denied sign-in exits with 3 and asks for a new link", async () => {
    const api = oauth(["access_denied"]);
    await run(["login", "--json"], api);
    const c = await run(["login", "--continue", "--json"], api);
    expect(c.code).toBe(3);
    expect(c.out.error).toMatchObject({ code: "login.denied" });
  });

  it("--continue without a pending sign-in is a clear exit 3", async () => {
    const c = await run(["login", "--continue", "--json"], oauth(["ok"]));
    expect(c.code).toBe(3);
    expect(c.out.error.code).toBe("login.no_pending");
  });
});

describe("logs", () => {
  const routes = (): Record<string, Handler> => ({
    "GET /v1/projects": () => json({ data: [{ id: "prj_9", slug: "my-app", name: "my-app", plan: "free", url: "u", status: "active" }], next_cursor: null }),
    "GET /v1/projects/prj_9": () => json({ data: { id: "prj_9", slug: "my-app", url: "u", environments: [],
      services: [{ id: "svc_9", name: "web", type: "web", primary: true, urls: [], environment_id: "e", live_deployment_id: null, last_deployment: { id: "dep_1", status: "failed", failure: null } }] } }),
    "GET /v1/services/svc_9/logs": () => json({ data: [{ time: "t2", pod: "p", container: "c", message: "second" }, { time: "t1", pod: "p", container: "c", message: "first" }], since: "s", until: "u" }),
    "GET /v1/deployments/dep_1": () => json({ data: { id: "dep_1", build_id: "bld_7" } }),
    "GET /v1/builds/bld_7/logs": (_c, url) => sse([["status", { status: "failed" }], ["line", { container: "build", n: 1, t: "npm ci" }], ["line", { container: "build", n: 2, t: "npm ERR! missing" }],
      ["end", { status: url.searchParams.get("follow") === "true" ? "failed" : "failed" }]]),
    "GET /v1/services/svc_9/logs/stream": () => sse([["line", { time: "t3", pod: "p", container: "c", message: "live" }], ["end", {}]]),
  });

  it("prints the lines oldest first", async () => {
    writeFileSync(join(dir, "figala.toml"), 'project = "my-app"\n');
    const r = await run(["logs", "--json", "--since", "1h"], fakeApi(routes()), { FIGALA_TOKEN: "fgl_abcdefghijklmnop" });
    expect(r.code).toBe(0);
    expect(r.out.lines.map((l: { message: string }) => l.message)).toEqual(["first", "second"]);
  });

  it("--build reads the last deployment's build log; -f prints NDJSON and exits 1 for a failed build", async () => {
    writeFileSync(join(dir, "figala.toml"), 'project = "my-app"\n');
    const r = await run(["logs", "--build", "--json"], fakeApi(routes()), { FIGALA_TOKEN: "fgl_abcdefghijklmnop" });
    expect(r.out).toMatchObject({ build_id: "bld_7", status: "failed", lines: [{ t: "npm ci" }, { t: "npm ERR! missing" }] });
    const f = await run(["logs", "--build", "-f", "--json"], fakeApi(routes()), { FIGALA_TOKEN: "fgl_abcdefghijklmnop" });
    expect(f.code).toBe(1);
    expect(f.lines.map((l) => JSON.parse(l))).toEqual([{ container: "build", n: 1, t: "npm ci" }, { container: "build", n: 2, t: "npm ERR! missing" }, { event: "end", build_id: "bld_7", status: "failed" }]);
  });

  it("-f follows the runtime log", async () => {
    writeFileSync(join(dir, "figala.toml"), 'project = "my-app"\n');
    const r = await run(["logs", "-f", "--json"], fakeApi(routes()), { FIGALA_TOKEN: "fgl_abcdefghijklmnop" });
    expect(r.code).toBe(0);
    expect(r.out).toMatchObject({ message: "live" });
  });

  it("--since accepts 30s, 15m, 2h, 7d and dates", () => {
    const now = Date.parse("2026-11-11T12:00:00Z");
    expect(sinceToIso("2h", now)).toBe("2026-11-11T10:00:00.000Z");
    expect(sinceToIso("7d", now)).toBe("2026-11-04T12:00:00.000Z");
    expect(sinceToIso("2026-11-10T00:00:00Z")).toBe("2026-11-10T00:00:00.000Z");
    expect(() => sinceToIso("yesterday")).toThrow(/--since/);
  });
});

describe("packing and the rest", () => {
  it("never packs symbolic links, .env files, .git, node_modules, or what .gitignore and .figalaignore exclude", () => {
    symlinkSync("/etc/passwd", join(dir, "leak"));
    writeFileSync(join(dir, ".figalaignore"), "secret-notes.txt\n");
    writeFileSync(join(dir, "secret-notes.txt"), "");
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "sub", ".gitignore"), "local.txt\n");
    writeFileSync(join(dir, "sub", "local.txt"), "");
    writeFileSync(join(dir, "sub", "kept.txt"), "");
    writeFileSync(join(dir, "sub", ".env.production"), "");
    const r = listFiles(dir);
    expect(r.files).toEqual([".figalaignore", ".gitignore", "package.json", "server.js", "sub/.gitignore", "sub/kept.txt"]);
    expect(r.skipped.symlinks).toEqual(["leak"]);
    expect(r.skipped.env.sort()).toEqual([".env", "sub/.env.production"]);
  });

  it("init writes figala.toml from the folder and refuses to overwrite it", async () => {
    const api = fakeApi({});
    const r = await run(["init", "--json"], api);
    expect(r.code).toBe(0);
    expect(r.out).toMatchObject({ project: "my-app", detected: { framework: "express" } });
    expect(readFileSync(join(dir, "figala.toml"), "utf8")).toMatch(/project = "my-app"/);
    expect((await run(["init", "--json"], api)).code).toBe(2);
    expect(api.calls).toHaveLength(0);
  });

  it("init with a Dockerfile: the key and the exposed port, without the detected build and start commands", async () => {
    writeFileSync(join(dir, "Dockerfile"), "FROM node:22-slim\nEXPOSE 3000\nEXPOSE 8080/tcp\nCMD [\"node\", \"server.js\"]\n");
    const r = await run(["init", "--name", "minta", "--json"], fakeApi({}));
    expect(r.code).toBe(0);
    const t = readFileSync(join(dir, "figala.toml"), "utf8");
    expect(t).toContain('dockerfile = "Dockerfile"\nport = 8080\n');
    expect(t).not.toMatch(/^(build|start) =/m);
  });

  it("init converts the folder's Compose file; a development database alone does not replace the folder; --from takes any file", async () => {
    const api = fakeApi({});
    writeFileSync(join(dir, "compose.yml"), "services:\n  db: { image: 'postgres:18' }\n");
    const dev = await run(["init", "--json"], api);
    expect(dev.out).toMatchObject({ detected: { framework: "express" } });
    expect(dev.stderr).toMatch(/only supporting services/);
    writeFileSync(join(dir, "docker-compose.prod.yml"), "services:\n  app: { build: ., ports: ['80:3000'], environment: { DATABASE_URL: 'postgres://u:p@db/x', STRIPE_SECRET_KEY: 'sk_x' } }\n  db: { image: 'postgres:18' }\n");
    const r = await run(["init", "--force", "--from", "docker-compose.prod.yml", "--json"], api);
    expect(r.code).toBe(0);
    expect(r.out).toMatchObject({ project: "my-app", web: "app", services: { app: "app", db: "db" }, set_after: { app: ["STRIPE_SECRET_KEY"] } });
    const toml = readFileSync(join(dir, "figala.toml"), "utf8");
    expect(toml).toMatch(/project = "my-app"/);
    expect(toml).toContain('DATABASE_URL = "${{db.DATABASE_URL}}"');
    expect(toml).not.toContain("sk_x");
    expect((await run(["init", "--force", "--from", "nincs.yml", "--json"], api)).out.error.code).toBe("init.compose_invalid");
    expect(api.calls).toHaveLength(0);
  });

  it("init --from in a subfolder of a repository reads the file where the user stands; a reserved package name gives way to the folder's", async () => {
    const api = fakeApi({});
    const repo = join(dir, "webshop"), sub = join(repo, "deploy");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(sub);
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "app" }));
    writeFileSync(join(sub, "stack.yml"), "services: { web: { image: 'nginx:1.29', ports: ['80:80'] } }\n");
    const r = await run(["init", "--from", "stack.yml", "--json"], api, {}, { cwd: sub });
    expect(r.out).toMatchObject({ path: join(repo, "figala.toml"), project: "webshop", source: join(sub, "stack.yml") });
    // Still found from the repository's root when the current folder does not have it.
    expect((await run(["init", "--force", "--from", "deploy/stack.yml", "--json"], api, {}, { cwd: sub })).code).toBe(0);
    const own = join(dir, "api");
    mkdirSync(join(own, ".git"), { recursive: true });
    const bad = await run(["init", "--json"], api, {}, { cwd: own });
    expect(bad.code).toBe(2);
    expect(bad.out.error.message).toMatch(/"api" is a reserved name\. Pass --name/);
  });

  it("status without sign-in and without a sandbox exits with 3", async () => {
    const r = await run(["status", "--json"], fakeApi({}));
    expect(r.code).toBe(3);
    expect(r.out.error.next_step).toMatch(/figala deploy/);
  });

  it("the version, and help as JSON for agents", async () => {
    expect((await run(["--version", "--json"], fakeApi({}))).out).toEqual({ version: VERSION });
    const h = await run(["help", "--json"], fakeApi({}));
    expect(h.out.commands.map((c: { name: string }) => c.name)).toContain("deploy");
    expect(h.out.exit_codes["3"]).toMatch(/sign-in/);
  });
});
