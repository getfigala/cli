// The commands of the second part against a fake API: variables (secrets from stdin, never echoed), redeploy, rollback and
// the confirmation of destructive steps, jobs with their log, domains, databases, git, templates, previews, export, mail.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { parseDotenv } from "../src/commands/env.ts";
import { fakeApi, folders, type Handler, json, runIn, sse } from "./helpers.ts";

const TOKEN = { FIGALA_TOKEN: "fgl_abcdefghijklmnop" };
let f: { cfg: string; dir: string };
beforeEach(() => { f = folders(); writeFileSync(join(f.dir, "figala.toml"), 'project = "my-app"\n'); });
const run = (args: string[], api: ReturnType<typeof fakeApi>, stdin?: string) => runIn(f, ["--json", ...args], api, TOKEN, stdin);
const runText = (args: string[], api: ReturnType<typeof fakeApi>) => runIn(f, args, api, { ...TOKEN, FIGALA_OUTPUT: "text" });

const project = (extra: Record<string, Handler> = {}) => fakeApi({
  "GET /v1/projects": () => json({ data: [{ id: "prj_9", slug: "my-app", name: "my-app", plan: "pro", url: "https://my-app.figala.app", status: "active" }], next_cursor: null }),
  "GET /v1/projects/prj_9": () => json({ data: { id: "prj_9", slug: "my-app", url: "https://my-app.figala.app",
    environments: [{ id: "env_9", name: "prod", kind: "production" }, { id: "env_12", name: "pr-12", kind: "preview" }],
    services: [{ id: "svc_9", name: "web", type: "web", primary: true, urls: ["https://my-app.figala.app"], environment_id: "env_9", live_deployment_id: "dep_2",
      last_deployment: { id: "dep_2", status: "live", failure: null } }] } }),
  ...extra,
});

describe("env", () => {
  const vars = [{ key: "API_KEY", value: null, secret: true, build: false, runtime: true, updated_at: "t" }, { key: "MODE", value: "prod", secret: false, build: false, runtime: true, updated_at: "t" }];

  it("lists the service's variables; a secret value never comes out", async () => {
    const api = project({ "GET /v1/services/svc_9/variables": () => json({ data: vars }) });
    const r = await run(["env"], api);
    expect(r.out).toMatchObject({ scope: "service", name: "web", variables: vars });
    const t = await runText(["env"], api);
    expect(t.stdout).toBe("API_KEY=(secret)\nMODE=prod\n");
  });

  it("--plain makes a variable readable; --secret and --plain exclude each other", async () => {
    const api = project({ "PUT /v1/services/svc_9/variables": () => json({ data: vars, requires: "redeploy" }) });
    await run(["env", "set", "MODE=prod", "--plain"], api);
    expect(api.of("PUT", "/v1/services/svc_9/variables")[0]!.body).toEqual({ variables: { MODE: { value: "prod", secret: false } } });
    expect((await run(["env", "set", "A=1", "--plain", "--secret"], api)).code).toBe(2);
  });

  it("set: the values are not echoed; a runtime change asks for a redeploy", async () => {
    const api = project({ "PUT /v1/services/svc_9/variables": () => json({ data: vars, requires: "redeploy" }) });
    const r = await run(["env", "set", "MODE=prod", "URL=https://x.test/a=b"], api);
    expect(api.of("PUT", "/v1/services/svc_9/variables")[0]!.body).toEqual({ variables: { MODE: "prod", URL: "https://x.test/a=b" } });
    expect(r.out).toMatchObject({ set: ["MODE", "URL"], requires: "redeploy", next_step: expect.stringMatching(/figala redeploy/) });
    expect(r.stdout).not.toContain("https://x.test");
  });

  it("set --stdin --secret: the value from stdin, marked secret, never in the output", async () => {
    const api = project({ "PUT /v1/services/svc_9/variables": () => json({ data: vars, requires: "redeploy" }) });
    const r = await run(["env", "set", "API_KEY", "--stdin", "--secret"], api, "sk-very-secret\n");
    expect(r.code).toBe(0);
    expect(api.of("PUT", "/v1/services/svc_9/variables")[0]!.body).toEqual({ variables: { API_KEY: { value: "sk-very-secret", secret: true } } });
    expect(r.stdout + r.stderr).not.toContain("sk-very-secret");
  });

  it("unset sends null; the scope flag picks the environment, the project or the organization", async () => {
    const api = project({
      "PUT /v1/environments/env_12/variables": () => json({ data: [], requires: "none" }),
      "PUT /v1/projects/prj_9/variables": () => json({ data: [], requires: "rebuild" }),
      "GET /v1/me": () => json({ data: { organization: { id: "org_1" } } }),
      "GET /v1/orgs/org_1/variables": () => json({ data: [] }),
    });
    await run(["env", "unset", "OLD", "--scope", "environment", "--env", "pr-12"], api);
    expect(api.of("PUT", "/v1/environments/env_12/variables")[0]!.body).toEqual({ variables: { OLD: null } });
    const p = await run(["env", "set", "NEXT_PUBLIC_X=1", "--build", "--scope", "project"], api);
    expect(api.of("PUT", "/v1/projects/prj_9/variables")[0]!.body).toEqual({ variables: { NEXT_PUBLIC_X: { value: "1", build: true } } });
    expect(p.out.next_step).toMatch(/rebuild/);
    expect((await run(["env", "--scope", "org"], api)).code).toBe(0);
    expect((await run(["env", "--scope", "nope"], api)).code).toBe(2);
  });

  it("push reads a dotenv file; pull writes the non-secret values and does not overwrite", async () => {
    const api = project({ "PUT /v1/services/svc_9/variables": () => json({ data: vars, requires: "redeploy" }), "GET /v1/services/svc_9/variables": () => json({ data: vars }) });
    writeFileSync(join(f.dir, "prod.env"), 'export A=1\nB="two words" # c\nC=\'lit $X\'\n# comment\nD=x # trailing\n');
    await run(["env", "push", "prod.env", "--secret"], api);
    expect(api.of("PUT", "/v1/services/svc_9/variables")[0]!.body).toEqual({ variables: {
      A: { value: "1", secret: true }, B: { value: "two words", secret: true }, C: { value: "lit $X", secret: true }, D: { value: "x", secret: true } } });
    const p = await run(["env", "pull"], api);
    expect(p.out).toMatchObject({ written: 1, secret_not_written: ["API_KEY"] });
    expect(readFileSync(join(f.dir, ".env.figala"), "utf8")).toContain("MODE=prod\n");
    expect(readFileSync(join(f.dir, ".env.figala"), "utf8")).toContain("# API_KEY is secret");
    expect((await run(["env", "pull"], api)).code).toBe(2);
  });

  it("push leaves out the names Figala sets itself and says so; a file with nothing else is an error", async () => {
    const api = project({ "PUT /v1/services/svc_9/variables": () => json({ data: vars, requires: "redeploy" }) });
    writeFileSync(join(f.dir, ".env"), "PORT=8080\nHOSTNAME=x\nFIGALA_ENVIRONMENT=dev\nMODE=prod\n");
    const r = await run(["env", "push"], api);
    expect(api.of("PUT", "/v1/services/svc_9/variables")[0]!.body).toEqual({ variables: { MODE: "prod" } });
    expect(r.out).toMatchObject({ set: ["MODE"], skipped: ["PORT", "HOSTNAME", "FIGALA_ENVIRONMENT"] });
    writeFileSync(join(f.dir, "only.env"), "PORT=8080\n");
    expect((await run(["env", "push", "only.env"], api)).code).toBe(2);
    expect(api.of("PUT", "/v1/services/svc_9/variables")).toHaveLength(1);
  });

  it("parseDotenv: escapes and a value over several lines", () => {
    expect(parseDotenv('K="a\\nb \\"q\\""\nM="line1\nline2"\nN=plain')).toEqual({ K: 'a\nb "q"', M: "line1\nline2", N: "plain" });
  });
});

describe("deployments, redeploy, rollback, scale", () => {
  const deps = [
    { id: "dep_2", status: "live", build_id: "bld_2", live_at: "t2", trigger: "push", created_at: "t2" },
    { id: "dep_1", status: "superseded", build_id: "bld_1", live_at: "t1", trigger: "push", created_at: "t1" },
    { id: "dep_0", status: "failed", build_id: "bld_0", live_at: null, trigger: "push", created_at: "t0" },
  ];
  const routes = (): Record<string, Handler> => ({
    "GET /v1/services/svc_9/deployments": () => json({ data: deps }),
    "GET /v1/deployments/dep_2": () => json({ data: { id: "dep_2", status: "live", build_id: "bld_2" } }),
    "POST /v1/services/svc_9/deployments": () => json({ data: { id: "dep_3", status: "queued" } }, 202),
    "GET /v1/deployments/dep_3": () => json({ data: { id: "dep_3", status: "live" } }),
    "POST /v1/deployments/dep_1/rollback": () => json({ data: { id: "dep_4", build_id: "bld_1", status: "queued" }, migration_between: true }, 202),
    "GET /v1/deployments/dep_4": () => json({ data: { id: "dep_4", status: "live" } }),
    "POST /v1/services/svc_9/scale": (c) => json({ data: { id: "svc_9" }, warnings: (c.body as { replicas: number }).replicas > 1 ? ["Next.js: the cache is separate per instance"] : [] }),
  });

  it("redeploy deploys the live build again and waits", async () => {
    const api = project(routes());
    const r = await run(["redeploy"], api);
    expect(api.of("POST", "/v1/services/svc_9/deployments")[0]!.body).toEqual({ build_id: "bld_2" });
    expect(r.out).toMatchObject({ status: "live", deployment_id: "dep_3", redeploy_of: "dep_2" });
  });

  // Live round, 12-30: a bot (worker) went live and the CLI printed the project's address, which answers 404.
  it("a worker has no web address: none is printed", async () => {
    const api = project({
      "GET /v1/projects/prj_9": () => json({ data: { id: "prj_9", slug: "my-app", url: "https://my-app.figala.app", environments: [{ id: "env_9", name: "prod", kind: "production" }],
        services: [{ id: "svc_9", name: "bot", type: "worker", primary: false, urls: [], environment_id: "env_9", live_deployment_id: "dep_2", last_deployment: { id: "dep_2", status: "live", failure: null } }] } }),
      "GET /v1/services/svc_9/deployments": () => json({ data: [{ id: "dep_2", status: "live", build_id: "bld_2" }] }),
      "GET /v1/deployments/dep_2": () => json({ data: { id: "dep_2", status: "live", build_id: "bld_2" } }),
      "POST /v1/services/svc_9/deployments": () => json({ data: { id: "dep_3", status: "queued" } }, 202),
      "GET /v1/deployments/dep_3": () => json({ data: { id: "dep_3", status: "live" } }) });
    const r = await run(["redeploy", "--service", "bot"], api);
    expect(r).toMatchObject({ code: 0, out: { status: "live", url: null } });
    const t = await runText(["redeploy", "--service", "bot"], api);
    expect(t.stdout + t.stderr).toContain("Live: bot is running (it has no web address).");
    expect(t.stdout + t.stderr).not.toContain("my-app.figala.app");
  });

  // Live round, 12-30: after a first deployment that failed for a missing variable, `figala env set` pointed to `figala redeploy`, which answered `deployment.none`.
  describe("redeploy with nothing live yet: the last attempt, like the button in the panel", () => {
    const UP = { upload_id: "upl_1", upload_expires_at: new Date(Date.now() + 3600_000).toISOString() };
    const none = (last: unknown[], source: unknown = null, extra: Record<string, Handler> = {}) => project({
      "GET /v1/projects/prj_9": () => json({ data: { id: "prj_9", slug: "my-app", url: "https://my-app.figala.app", environments: [{ id: "env_9", name: "prod", kind: "production" }],
        services: [{ id: "svc_9", name: "web", type: "web", primary: true, urls: ["https://my-app.figala.app"], environment_id: "env_9", live_deployment_id: null, last_deployment: null }] } }),
      "GET /v1/services/svc_9/deployments": () => json({ data: last }),
      "GET /v1/services/svc_9": () => json({ data: { id: "svc_9", source } }),
      "POST /v1/services/svc_9/deployments": () => json({ data: { id: "dep_3", status: "queued" } }, 202),
      "POST /v1/services/svc_9/builds": () => json({ data: { id: "bld_3", deployment_id: "dep_3" } }, 202),
      "GET /v1/deployments/dep_3": () => json({ data: { id: "dep_3", status: "live" } }), ...extra });
    const failed = (x: Record<string, unknown> = {}) => ({ id: "dep_1", status: "failed", build_id: "bld_1", image_repo: "zot/x", image_digest: "sha256:1", build: { status: "succeeded", ...UP }, ...x });
    const posts = (api: ReturnType<typeof fakeApi>) => api.calls.filter((c) => c.method === "POST").map((c) => [c.path.split("/").pop(), c.body]);

    it("the finished build starts again, without a new build", async () => {
      const api = none([failed()]), r = await run(["redeploy"], api);
      expect(posts(api)).toEqual([["deployments", { build_id: "bld_1" }]]);
      expect(r).toMatchObject({ code: 0, out: { status: "live", deployment_id: "dep_3", redeploy_of: "dep_1" } });
    });
    it("a build that failed is built again: from the repository, or from the folder while it is kept", async () => {
      const git = none([failed({ build: { status: "failed", ...UP } })], { repo: "me/app", image: null });
      expect((await run(["redeploy"], git)).code).toBe(0);
      expect(posts(git)).toEqual([["builds", { source: "git", deploy: true }]]);
      const dir = none([failed({ build: { status: "failed", ...UP } })]);
      expect((await run(["redeploy"], dir)).code).toBe(0);
      expect(posts(dir)).toEqual([["builds", { upload_id: "upl_1", deploy: true }]]);
      const gone = none([failed({ build: { status: "failed", upload_id: "upl_1", upload_expires_at: "2020-01-01T00:00:00Z" } })]), r = await run(["redeploy"], gone);
      expect(r).toMatchObject({ code: 1, out: { error: { code: "deployment.not_redeployable", next_step: expect.stringMatching(/figala deploy/) } } });
      expect(posts(gone)).toEqual([]);
    });
    it("a ready image: the one in the settings is looked up again, a given one is sent as it was", async () => {
      const set = none([failed({ build_id: null, build: null })], { repo: null, image: "docker.io/x/y:1" });
      await run(["redeploy"], set);
      expect(posts(set)).toEqual([["deployments", {}]]);
      const given = none([failed({ build_id: null, build: null })]);
      await run(["redeploy"], given);
      expect(posts(given)).toEqual([["deployments", { image: "zot/x@sha256:1" }]]);
    });
    it("nothing was deployed yet, or the first build still runs: says what to do, sends nothing", async () => {
      const empty = none([]);
      expect((await run(["redeploy"], empty)).out).toMatchObject({ error: { code: "deployment.none", next_step: expect.stringMatching(/figala deploy/) } });
      const busy = none([failed({ status: "building", build: { status: "running", ...UP } })]);
      expect((await run(["redeploy"], busy)).out).toMatchObject({ error: { code: "deployment.in_progress", deployment_id: "dep_1", next_step: expect.stringMatching(/figala status/) } });
      expect([...posts(empty), ...posts(busy)]).toEqual([]);
      const starting = none([failed({ status: "starting" })]);
      expect((await run(["redeploy"], starting)).code).toBe(0);
      expect(posts(starting)).toEqual([["deployments", { build_id: "bld_1" }]]);
    });
  });

  it("rollback: an agent without --yes gets exit 2 and asks the user; with --yes it goes to the previous live one", async () => {
    const api = project(routes());
    const r = await run(["rollback"], api);
    expect(r.code).toBe(2);
    expect(r.out.error).toMatchObject({ code: "confirmation_required", next_step: expect.stringMatching(/Ask the user.*--yes/) });
    expect(api.of("POST", "/v1/deployments/.*/rollback")).toHaveLength(0);
    const y = await run(["rollback", "--yes"], api);
    expect(y.code).toBe(0);
    expect(y.out).toMatchObject({ status: "live", rollback_of: "dep_1", migration_between: true });
    expect(y.stderr).toMatch(/database does not roll back/);
  });

  it("deployments marks the live one; scale 0 asks first, scale 2 passes the warning on", async () => {
    const api = project(routes());
    const d = await run(["deployments"], api);
    expect(d.out.deployments.find((x: { live: boolean }) => x.live).id).toBe("dep_2");
    expect((await run(["scale", "0"], api)).code).toBe(2);
    const s = await run(["scale", "2"], api);
    expect(s.out).toMatchObject({ replicas: 2, warnings: ["Next.js: the cache is separate per instance"] });
    expect((await run(["scale", "11"], api)).code).toBe(2);
  });
});

describe("job", () => {
  const routes = (end: { status: string; exit_code: number | null; reason: string | null }): Record<string, Handler> => ({
    "POST /v1/services/svc_9/jobs": () => json({ data: { id: "job_1", status: "queued" } }, 202),
    "GET /v1/jobs/job_1/logs": () => sse([["status", { status: "running" }], ["line", { n: 1, t: "seeding" }], ["line", { n: 2, t: "done" }], ["end", end]]),
  });

  it("runs the command, prints the lines as NDJSON, and ends with the result", async () => {
    const api = project(routes({ status: "succeeded", exit_code: 0, reason: null }));
    const r = await run(["job", "run", "--", "npm", "run", "seed", "--", "--count=10", "two words"], api);
    expect(r.code).toBe(0);
    expect(api.of("POST", "/v1/services/svc_9/jobs")[0]!.body).toEqual({ command: "npm run seed -- --count=10 'two words'" });
    expect(r.lines.map((l) => JSON.parse(l))).toEqual([{ n: 1, t: "seeding" }, { n: 2, t: "done" }, { id: "job_1", status: "succeeded", exit_code: 0 }]);
  });

  it("a failed job exits with 1 with its exit code", async () => {
    const r = await run(["job", "run", "--", "false"], project(routes({ status: "failed", exit_code: 3, reason: "job.failed: the command failed (exit code: 3)" })));
    expect(r.code).toBe(1);
    expect(r.out.error).toMatchObject({ code: "job.failed", exit_code: 3, message: "the job failed: the command failed (exit code: 3)", next_step: "Read the log: figala job logs job_1." });
  });
});

describe("domains", () => {
  const dom = { id: "dom_1", hostname: "www.example.com", service_id: "svc_9", status: "pending_dns", reason_text: null, warnings: [], ssl_status: null,
    records: [{ type: "TXT", name: "_figala.www.example.com", value: "figala-verify=abc", purpose: "ownership", phase: 1 }, { type: "CNAME", name: "www.example.com", value: "x7.figala.app", purpose: "routing", phase: 1 }] };
  let checked = false;
  const routes = (): Record<string, Handler> => ({
    "POST /v1/services/svc_9/domains": () => json({ data: dom }, 201),
    "GET /v1/services/svc_9/domains": () => json({ data: [dom] }),
    "POST /v1/domains/dom_1/check": () => { checked = true; return json({ data: { id: "dom_1", queued: true } }, 202); },
    "GET /v1/domains/dom_1": () => json({ data: checked ? { ...dom, status: "active", records: [], last_checked_at: "t2" } : { ...dom, last_checked_at: "t1" } }),
    "DELETE /v1/domains/dom_1": () => json({ data: { ...dom, status: "removed", delete_records: [{ type: "CNAME", name: "www.example.com" }] } }),
  });

  it("add prints the records to set; verify by hostname; remove asks first and lists the records to delete", async () => {
    const api = project(routes());
    const t = await runText(["domains", "add", "www.example.com"], api);
    expect(t.stdout).toMatch(/_figala\.www\.example\.com\s+figala-verify=abc/);
    expect(t.stdout).toMatch(/figala domains verify www\.example\.com/);
    const v = await run(["domains", "verify", "www.example.com"], api);
    expect(v.out.status).toBe("active");
    expect(api.of("POST", "/v1/domains/dom_1/check")).toHaveLength(1);
    expect((await run(["domains", "remove", "www.example.com"], api)).code).toBe(2);
    const rm = await run(["domains", "remove", "www.example.com", "--yes"], api);
    expect(rm.out).toMatchObject({ removed: "www.example.com", next_step: expect.stringMatching(/Remove these records/) });
  });
});

describe("where the DNS records go (D118)", () => {
  const recs = [{ type: "TXT", name: "_figala.www.example.com", host: "_figala.www", value: "figala-verify=abc", purpose: "ownership", phase: 1 }, { type: "CNAME", name: "www.example.com", host: "www", value: "x7.cname.figala.app", purpose: "routing", phase: 1 }];
  const dom = { id: "dom_1", hostname: "www.example.com", service_id: "svc_9", status: "pending_dns", reason_text: null, warnings: [], ssl_status: null, records: recs };
  const url = "https://dash.cloudflare.com/domainconnect/v2/domainTemplates/providers/figala.dev/services/app-domain/apply?domain=example.com&sig=x";
  const cf = { id: "cloudflare", name: "Cloudflare", dns_url: "https://dash.cloudflare.com/?to=/:account/:zone/dns/records", notes: ["dns_only"] };
  const routes = (connect: Handler): Record<string, Handler> => ({
    "POST /v1/services/svc_9/domains": () => json({ data: dom }, 201), "GET /v1/domains/dom_1/connect": connect,
    "POST /v1/projects/prj_9/mail/domains": () => json({ data: { id: "md_1", name: "example.com", state: "pending_dns", state_reason: "mail.dns_missing", records: [{ type: "CNAME", name: "fgl.example.com", value: "mail.figala.app" }] } }, 201),
    "GET /v1/projects/prj_9/mail/domains/example.com/connect": connect,
  });

  it("one click where the provider supports it: the link comes first, for the app domain and for the sending domain", async () => {
    const api = project(routes(() => json({ data: { zone: "example.com", provider: cf, one_click: { url, provider: "Cloudflare" }, one_click_reason: null } })));
    const r = await run(["domains", "add", "www.example.com"], api);
    expect(r.out).toMatchObject({ dns_provider: "Cloudflare", dns_url: cf.dns_url, one_click_url: url });
    expect(r.out.next_step).toContain(`Open this link, sign in at Cloudflare and approve the records there: ${url}`);
    const m = await run(["mail", "domains", "add", "example.com"], api);
    expect(m.out).toMatchObject({ one_click_url: url, next_step: expect.stringContaining("sign in at Cloudflare") });
  });
  it("by hand otherwise: the provider's DNS page, the relative names and the provider's quirks", async () => {
    const api = project(routes(() => json({ data: { zone: "example.com", provider: { id: "hetzner", name: "Hetzner", dns_url: "https://console.hetzner.com/", notes: ["trailing_dot", "blank_root"] }, one_click: null, one_click_reason: "provider" } })));
    const t = await runText(["domains", "add", "www.example.com"], api);
    expect(t.stdout).toMatch(/_figala\.www\s+figala-verify=abc/);
    expect(t.stdout).toContain("https://console.hetzner.com/");
    expect(t.stdout).toContain("Write a dot at the end of the CNAME target");
    expect(t.stdout).not.toContain("leave the name field empty");
    expect((await run(["domains", "add", "www.example.com"], api)).out).not.toHaveProperty("one_click_url");
  });
  it("an older API without the endpoint: the records are there, nothing fails", async () => {
    const r = await run(["domains", "add", "www.example.com"], project(routes(() => json({ error: { code: "not_found", message: "Not found" } }, 404))));
    expect(r.code).toBe(0);
    expect(r.out.records).toHaveLength(2);
    expect(r.out).not.toHaveProperty("dns_provider");
  });
});

describe("db", () => {
  let status = "creating";
  const one = (s: string) => ({ id: "db_1", name: "db", engine: "postgres", version: 18, status: s, status_reason: null, storage_gb: 1, reference: "${{db.DATABASE_URL}}",
    internal_host: "pg-db-rw", port: 5432, backup: null, pool: { enabled: false }, public_access: { enabled: false, host: null } });
  const routes = (dbs = [one("ready")]): Record<string, Handler> => ({
    "GET /v1/environments/env_9/databases": () => json({ data: dbs }),
    "POST /v1/environments/env_9/databases": () => json({ data: one("creating") }, 202),
    "GET /v1/databases/db_1": () => { const s = status; status = "ready"; return json({ data: one(s) }); },
    "POST /v1/databases/db_1/query": () => json({ data: { mode: "read", command: "SELECT", columns: [{ name: "id" }, { name: "email" }], rows: [["1", "a@x.test"]], row_count: 1, truncated: false, duration_ms: 4 } }),
    "DELETE /v1/databases/db_1": () => json({ data: {} }),
    "GET /v1/databases/db_1/ca": () => new Response("-----BEGIN CERTIFICATE-----\nAAA\n-----END CERTIFICATE-----\n", { headers: { "content-type": "application/x-pem-file" } }),
  });

  it("create waits until ready and points to the reference", async () => {
    status = "creating";
    const api = project(routes([]));
    const r = await run(["db", "create", "--extension", "pgvector", "--extension", "pg_trgm"], api);
    expect(api.of("POST", "/v1/environments/env_9/databases")[0]!.body).toEqual({ extensions: ["pgvector", "pg_trgm"] });
    expect(r.out).toMatchObject({ status: "ready", reference: "${{db.DATABASE_URL}}" });
  });

  it("create <name> names the database (12-31: the name was dropped, and it came to life as db)", async () => {
    status = "creating";
    const api = project(routes([]));
    expect((await run(["db", "create", "analytics"], api)).code).toBe(0);
    expect(api.of("POST", "/v1/environments/env_9/databases")[0]!.body).toMatchObject({ name: "analytics" });
    expect((await run(["db", "create", "analytics", "--name", "other"], api)).code).toBe(2);
  });

  it("create --version 17 is the database version, not the CLI's version (27th probe, 11-12)", async () => {
    status = "creating";
    const api = project(routes([]));
    const r = await run(["db", "create", "--version", "17"], api);
    expect(r.out).toMatchObject({ status: "ready" });
    expect(api.of("POST", "/v1/environments/env_9/databases")[0]!.body).toMatchObject({ version: 17 });
  });

  it("create works before the first deployment (no service yet), and so does env set on the environment (27th probe, 11-12)", async () => {
    status = "creating";
    const noService = (extra: Record<string, Handler>) => fakeApi({ ...routes([]),
      "GET /v1/projects": () => json({ data: [{ id: "prj_9", slug: "my-app", name: "my-app", plan: "pro", url: "https://my-app.figala.app", status: "active" }], next_cursor: null }),
      "GET /v1/projects/prj_9": () => json({ data: { id: "prj_9", slug: "my-app", url: "https://my-app.figala.app", environments: [{ id: "env_9", name: "prod", kind: "production" }], services: [] } }),
      ...extra });
    const api = noService({ "PUT /v1/environments/env_9/variables": () => json({ data: [], requires: "none" }) });
    const r = await run(["db", "create"], api);
    expect(r.code).toBe(0);
    expect(r.out).toMatchObject({ status: "ready" });
    const e = await run(["env", "set", "MODE=prod", "--scope", "environment"], api);
    expect(e.code).toBe(0);
    expect(api.of("PUT", "/v1/environments/env_9/variables")).toHaveLength(1);
    const s = await run(["env", "set", "MODE=prod"], api);
    expect(s.out.error).toMatchObject({ code: "service.not_found", next_step: expect.stringContaining("--scope project") });
  });

  it("create: still creating after the timeout is exit 1, retryable, with the next step", async () => {
    const stuck = project({ ...routes([]), "GET /v1/databases/db_1": () => json({ data: one("creating") }) });
    const r = await run(["db", "create", "--timeout", "1"], stuck);
    expect(r.code).toBe(1);
    expect(r.out.error).toMatchObject({ code: "database.timeout", retryable: true, next_step: expect.stringMatching(/figala db status db/) });
  });

  it("query reads by default; --write asks first; delete asks first and confirms with the name", async () => {
    const api = project(routes());
    const t = await runText(["db", "query", "select id, email from users where id = $1", "--param", "1"], api);
    expect(api.of("POST", "/v1/databases/db_1/query")[0]!.body).toEqual({ sql: "select id, email from users where id = $1", params: ["1"], mode: "read" });
    expect(t.stdout).toMatch(/ID\s+EMAIL\n1\s+a@x\.test\nSELECT 1, 4 ms/);
    expect((await run(["db", "query", "delete from users", "--write"], api)).code).toBe(2);
    expect((await run(["db", "delete", "db"], api)).code).toBe(2);
    expect((await run(["db", "delete", "db", "--yes"], api)).code).toBe(0);
    expect(api.of("DELETE", "/v1/databases/db_1")[0]!.query.get("confirm")).toBe("db");
  });

  it("query --restore looks at the copy of a ready restore, read-only; cancel drops the copy", async () => {
    const api = project({ ...routes(), "DELETE /v1/restores/rst_1": () => json({ data: { id: "rst_1", status: "cancelled" } }) });
    const r = await run(["db", "query", "db", "select count(*) from users", "--restore", "rst_1"], api);
    expect(r.code).toBe(0);
    expect(api.of("POST", "/v1/databases/db_1/query")[0]!.body).toEqual({ sql: "select count(*) from users", restore_id: "rst_1", mode: "read" });
    expect((await run(["db", "query", "delete from users", "--restore", "rst_1", "--write", "--yes"], api)).code).toBe(2);
    expect(api.of("POST", "/v1/databases/db_1/query")).toHaveLength(1);
    const c = await run(["db", "cancel", "rst_1"], api);
    expect(c.out).toMatchObject({ id: "rst_1", status: "cancelled" });
    expect((await run(["db", "cancel"], api)).code).toBe(2);
  });

  it("share waits until the login exists; shares lists both directions; unshare asks first and picks the share by project (D138)", async () => {
    let status = "creating";
    const sh = () => ({ id: "sh_1", database: { id: "db_1", name: "db", project: { id: "prj_9", slug: "my-app", name: "My app" } }, project: { id: "prj_2", slug: "reports", name: "Reports" }, name: "my-app", access: "read",
  reference: "${{my-app.DATABASE_URL}}", variable: "MY_APP_DATABASE_URL", status, status_reason: null });
    const api = project({ ...routes(),
      "POST /v1/databases/db_1/shares": () => json({ data: sh(), requires: "redeploy" }, 202),
      "GET /v1/databases/db_1/shares/sh_1": () => { status = "ready"; return json({ data: sh() }); },
      "GET /v1/databases/db_1/shares": () => json({ data: [sh()] }),
      "GET /v1/projects/prj_9/shared-databases": () => json({ data: [] }),
      "DELETE /v1/databases/db_1/shares/sh_1": () => json({ data: { ...sh(), status: "ended" }, requires: "redeploy" }) });
    expect((await run(["db", "share"], api)).code).toBe(2);
    const r = await run(["db", "share", "--with", "reports", "--name", "shop"], api);
    expect(api.of("POST", "/v1/databases/db_1/shares")[0]!.body).toEqual({ project: "reports", name: "shop" });
    expect(r.out).toMatchObject({ status: "ready", variable: "MY_APP_DATABASE_URL", next_step: "reports has it in MY_APP_DATABASE_URL; redeploy it: figala redeploy --project reports." });
    const l = await run(["db", "shares"], api);
    expect([l.out.shared_with.map((x: { project: { slug: string } }) => x.project.slug), l.out.reads]).toEqual([["reports"], []]);
    const ask = await run(["db", "unshare", "--with", "reports"], api);
    expect([ask.code, ask.out.error.code]).toEqual([2, "confirmation_required"]);
    expect((await run(["db", "unshare", "--with", "nobody", "--yes"], api)).out.error).toMatchObject({ code: "database.not_found", next_step: "Shared with: reports." });
    expect(api.of("DELETE", "/v1/databases/db_1/shares/sh_1")).toHaveLength(0);
    expect((await run(["db", "unshare", "--with", "reports", "--yes"], api)).out).toMatchObject({ stopped: "reports", next_step: expect.stringContaining("figala redeploy --project reports") });
  });

  it("ca writes the PEM; with two databases a name is required", async () => {
    const api = project(routes());
    const c = await run(["db", "ca"], api);
    expect(readFileSync(c.out.path, "utf8")).toMatch(/BEGIN CERTIFICATE/);
    const two = project(routes([one("ready"), { ...one("ready"), id: "db_2", name: "cache" }]));
    const r = await run(["db", "status"], two);
    expect(r.code).toBe(2);
    expect(r.out.error.databases).toEqual(["db", "cache"]);
  });
});

describe("git, templates, previews, export, mail", () => {
  // Our template pages give this command to people without a project (found 12-29: it stopped with project.unknown).
  const LIST = { "GET /v1/templates": () => json({ data: [{ id: "umami", deploy: "direct" }, { id: "nextjs", deploy: "repository" }] }) };
  const none = (extra: Record<string, Handler> = {}) => fakeApi({ "GET /v1/projects": () => json({ data: [], next_cursor: null }), "GET /v1/me": () => json({ data: { organization: { id: "org_1", plan_kind: "per_project" } } }), ...LIST,
    "POST /v1/projects": (c) => json({ data: { id: "prj_n", slug: (c.body as { slug: string }).slug, name: "x", plan: "free" } }, 201),
    "POST /v1/templates/umami/deploy": () => json({ data: { template: "umami", mode: "direct", deployments: [{ deployment_id: "dep_1", service_id: "svc_1" }] } }, 202), ...extra });
  const LINK = () => join(f.dir, ".figala", "project.json");

  it("git connect: a repository outside the installation gives the install link", async () => {
    const api = project({ "PUT /v1/services/svc_9/source": () => json({ error: { code: "source.repo_not_found", message: "Not in the installation.",
      github_connect_url: "https://figala.dev/api/github/setup?org=org_1", next_step: "The user installs the app: give them github_connect_url." } }, 404) });
    const r = await runText(["git", "connect", "acme/shop"], api);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("github connect: https://figala.dev/api/github/setup?org=org_1");
    expect(api.calls.at(-1)!.body).toEqual({ provider: "github", repo: "acme/shop" });
  });
  it("git connect: connects the service and builds it right away; --no-deploy only connects", async () => {
    const ok = { "PUT /v1/services/svc_9/source": () => json({ data: { provider: "github", repo: "acme/shop", branch: "main", private: true } }), "POST /v1/services/svc_9/builds": () => json({ data: { id: "bld_1", deployment_id: "dep_9" } }, 202) };
    const api = project(ok), r = await run(["git", "connect", "acme/shop", "--branch", "main"], api);
    expect(r.code).toBe(0);
    expect(api.of("PUT", "/v1/services/svc_9/source")[0]!.body).toEqual({ provider: "github", repo: "acme/shop", branch: "main" });
    expect(api.of("POST", "/v1/services/svc_9/builds")[0]!.body).toEqual({ source: "git", deploy: true });
    expect(r.out).toMatchObject({ service: { name: "web" }, repo: "acme/shop", build_id: "bld_1", deployment_id: "dep_9", next_step: expect.stringContaining("`figala status`") });
    const csak = project(ok), n = await run(["git", "connect", "acme/shop", "--no-deploy"], csak);
    expect([n.code, csak.of("POST", "/v1/services/svc_9/builds").length]).toEqual([0, 0]);
    const bukott = project({ ...ok, "POST /v1/services/svc_9/builds": () => json({ error: { code: "payment_required", message: "The invoice is open", checkout_url: "https://figala.dev/x" } }, 402) }), b = await run(["git", "connect", "acme/shop"], bukott);
    expect(b.code).not.toBe(0);
    expect(b.out.error).toMatchObject({ checkout_url: "https://figala.dev/x", connected: { repo: "acme/shop" }, message: expect.stringContaining("is connected to acme/shop, but the build did not start") });
  });

  const SIGNS = { database: { from: "pg in package.json" }, migration: { command: "node m.js", from: "the db:migrate script in package.json", sure: true }, migrates_at_start: null, sql_folder: null, health: null };
  it("git connect: what the code asks for and a running service does not have is said, with the command; --predeploy sets it before the build", async () => {
    const seen = { detected: SIGNS, config_file: false, database_url: true, predeploy: null };
    const ok = { "PUT /v1/services/svc_9/source": () => json({ data: { provider: "github", repo: "acme/shop", branch: "main", private: true, ...seen } }), "POST /v1/services/svc_9/builds": () => json({ data: { id: "bld_1", deployment_id: "dep_9" } }, 202),
      "PATCH /v1/services/svc_9": () => json({ data: {}, requires: "redeploy" }), "GET /v1/services/svc_9/detect": () => json({ data: seen }) };
    const api = project(ok), r = await run(["git", "connect", "acme/shop"], api);
    expect(r.out.missing).toEqual(['The tables are made by `node m.js` (the db:migrate script in package.json), and nothing runs it here: `figala redeploy --predeploy "node m.js"`.']);
    expect(r.out.next_step).toMatch(/figala redeploy --predeploy "node m\.js"`\. The build runs/);
    expect(api.of("PATCH", "/v1/services/svc_9")).toHaveLength(0);
    const set = project(ok), s = await run(["git", "connect", "acme/shop", "--predeploy", "npm run m"], set);
    expect(set.of("PATCH", "/v1/services/svc_9")[0]!.body).toEqual({ predeploy_cmd: "npm run m" });
    expect(set.calls.findIndex((c) => c.method === "PATCH")).toBeLessThan(set.calls.findIndex((c) => c.path.endsWith("/builds")));
    expect(s.out).toMatchObject({ predeploy: "npm run m", set_up: ["Before each new version goes live, `npm run m` runs."] }); expect(s.out).not.toHaveProperty("missing");
  });
  it("git connect: a service that never ran gets the database and the migration of its code, as the agents' add_service, connect_git way does", async () => {
    const ures = { "GET /v1/projects/prj_9": () => json({ data: { id: "prj_9", slug: "my-app", url: "x", environments: [{ id: "env_9", name: "prod", kind: "production" }], services: [{ id: "svc_9", name: "web", type: "web", primary: true, urls: [], environment_id: "env_9", live_deployment_id: null, last_deployment: null }] } }),
      "PUT /v1/services/svc_9/source": () => json({ data: { provider: "github", repo: "acme/shop", branch: "main", detected: SIGNS, config_file: false, database_url: false, predeploy: null } }), "POST /v1/services/svc_9/builds": () => json({ data: { id: "bld_1", deployment_id: "dep_9" } }, 202),
      "POST /v1/environments/env_9/databases": () => json({ data: { id: "db_1", name: "db" } }, 201), "PATCH /v1/services/svc_9": () => json({ data: {}, requires: "redeploy" }) };
    const api = project(ures), r = await run(["git", "connect", "acme/shop"], api);
    expect(r.out).toMatchObject({ database_id: "db_1", predeploy: "node m.js", set_up: ["A Postgres database is created for it (pg in package.json); its address is in DATABASE_URL.", "Before each new version goes live, `node m.js` runs (the db:migrate script in package.json)."] });
    expect(r.out).not.toHaveProperty("missing");
    // No room for it: connected without it, and no migration that could only fail.
    const tele = project({ ...ures, "POST /v1/environments/env_9/databases": () => json({ error: { code: "database.quota", message: "No room." } }, 422) }), t = await run(["git", "connect", "acme/shop"], tele);
    expect([t.code, tele.of("PATCH", "/v1/services/svc_9").length, t.out.missing[0]]).toEqual([0, 0, "The database could not be created: No room."]);
    const nem = project(ures); await run(["git", "connect", "acme/shop", "--no-database", "--predeploy", "none"], nem);
    expect([nem.of("POST", "/v1/environments/env_9/databases").length, nem.of("PATCH", "/v1/services/svc_9")[0]!.body]).toEqual([0, { predeploy_cmd: null }]);
  });
  it("redeploy --predeploy: saves the command, then deploys; a figala.toml in the folder keeps its own value, and that is said", async () => {
    const ok = { "PATCH /v1/services/svc_9": () => json({ data: {}, requires: "redeploy" }), "GET /v1/deployments/dep_2": () => json({ data: { id: "dep_2", status: "live", build_id: "bld_2" } }), "POST /v1/services/svc_9/deployments": () => json({ data: { id: "dep_3" } }, 202) };
    const api = project(ok), r = await run(["redeploy", "--predeploy", "node m.js", "--no-wait"], api);
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(api.of("PATCH", "/v1/services/svc_9")[0]!.body).toEqual({ predeploy_cmd: "node m.js" });
    expect(api.calls.findIndex((c) => c.method === "PATCH")).toBeLessThan(api.calls.findIndex((c) => c.method === "POST"));
    expect(r.out).toMatchObject({ deployment_id: "dep_3", predeploy: "node m.js" });
    expect(r.stderr).toContain('write predeploy = "node m.js" into the service there too');
    rmSync(join(f.dir, "figala.toml"));
    const csak = project(ok), n = await run(["redeploy", "--project", "my-app", "--predeploy", "none", "--no-wait"], csak);
    expect(csak.of("PATCH", "/v1/services/svc_9")[0]!.body).toEqual({ predeploy_cmd: null }); expect(n.stderr).not.toContain("figala.toml");
    const nem = await run(["redeploy", "--project", "my-app", "--predeploy", "x", "--no-wait"], project({ ...ok, "POST /v1/services/svc_9/deployments": () => json({ error: { code: "payment_required", message: "The invoice is open" } }, 402) }));
    expect(nem.out.error).toMatchObject({ predeploy: "x", message: "The invoice is open (the pre-deploy command is saved)" });
  });

  // 2026-12-29: a new user's first command stopped with "no project for this folder", or "no service yet".
  const REPOS = (repok: string[]) => ({ "GET /v1/orgs/org_1/repositories": () => json({ data: { repositories: repok.map((full_name) => ({ full_name })), installations: [{ account: "acme", reachable: true }], github_connect_url: "https://figala.dev/api/github/setup?org=org_1" } }) });
  const BE = { "POST /v1/projects/prj_n/repository": () => json({ data: { repository: "acme/shop", branch: "main", builds: [{ build_id: "bld_1", service_id: "svc_1", deployment_id: "dep_1" }] } }, 202) };
  it("git connect without a project creates it from the repository; in a clone of it the folder is linked", async () => {
    rmSync(join(f.dir, "figala.toml")); mkdirSync(join(f.dir, ".git"), { recursive: true }); writeFileSync(join(f.dir, ".git", "config"), '[remote "origin"]\n\turl = git@github.com:Acme/shop.git\n'); writeFileSync(join(f.dir, "index.js"), "");
    const api = none({ ...REPOS(["acme/shop"]), ...BE }), r = await run(["git", "connect", "acme/shop"], api);
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(api.of("POST", "/v1/projects")[0]!.body).toEqual({ name: "shop", slug: "shop", plan: "free" });
    expect(api.of("POST", "/v1/projects/prj_n/repository")[0]!.body).toEqual({ repository: "acme/shop" });
    expect(r.out).toMatchObject({ created_project: { slug: "shop" }, next_step: expect.stringContaining("`figala status`") });
    expect(JSON.parse(readFileSync(LINK(), "utf8")).project_id).toBe("prj_n");
  });
  it("git connect without a project: nothing is created until Figala sees the repository; a folder of other code is not linked", async () => {
    rmSync(join(f.dir, "figala.toml")); writeFileSync(join(f.dir, "index.js"), "");
    const api = none({ ...REPOS([]), ...BE }), r = await run(["git", "connect", "acme/shop"], api);
    expect(r.out.error).toMatchObject({ code: "source.repo_not_found", github_connect_url: "https://figala.dev/api/github/setup?org=org_1" });
    expect(api.of("POST", "/v1/projects")).toHaveLength(0);
    const jo = await run(["git", "connect", "acme/shop"], none({ ...REPOS(["Acme/Shop"]), ...BE }));
    expect(jo.out.next_step).toContain("`figala status --project shop`");
    expect(existsSync(LINK())).toBe(false);
  });
  // 2026-12-30, live: the suffix did not help, because the address still had the brand in it.
  it("git connect without a project: a repository named after a brand gets a neutral project name", async () => {
    const api = none({ ...REPOS(["acme/netflix-clone"]), ...BE, "POST /v1/projects": (c) => (c.body as { slug: string }).slug.includes("netflix") ? json({ error: { code: "project.name_invalid", message: "looks like a brand" } }, 422)
      : json({ data: { id: "prj_n", slug: (c.body as { slug: string }).slug, plan: "free" } }, 201) });
    rmSync(join(f.dir, "figala.toml"));
    const r = await run(["git", "connect", "acme/netflix-clone"], api);
    expect(r.code, r.stdout + r.stderr).toBe(0);
    const kert = api.of("POST", "/v1/projects").map((c) => c.body as { name: string; slug: string });
    expect(kert.map((k) => k.slug)).toEqual(["netflix-clone", expect.stringMatching(/^app-[a-z0-9]{4}$/)]); expect(kert[1]!.name).toBe(kert[1]!.slug);
  });
  it("git connect in a new project: the choices go along, and what was set up and what is missing is said for the right project", async () => {
    rmSync(join(f.dir, "figala.toml")); writeFileSync(join(f.dir, "index.js"), "");
    const be = (extra: Record<string, unknown>) => ({ "POST /v1/projects/prj_n/repository": () => json({ data: { repository: "acme/shop", branch: "main", builds: [], config: null, detected: SIGNS, ...extra } }, 202) });
    const api = none({ ...REPOS(["acme/shop"]), ...be({ database_id: "db_1", database_url: true, predeploy: "node m.js" }) }), r = await run(["git", "connect", "acme/shop", "--database", "--predeploy", "node m.js"], api);
    expect(api.of("POST", "/v1/projects/prj_n/repository")[0]!.body).toEqual({ repository: "acme/shop", predeploy: "node m.js", database: true });
    expect(r.out.set_up).toHaveLength(2); expect(r.out).not.toHaveProperty("missing");
    const b = await run(["git", "connect", "acme/shop", "--no-database"], none({ ...REPOS(["acme/shop"]), ...be({ database_id: null, database_url: false, predeploy: null }) }));
    expect(b.out.missing).toEqual([expect.stringContaining("`figala db create --project shop`, then `figala redeploy --project shop`"), expect.stringContaining('`figala redeploy --project shop --predeploy "node m.js"`')]);
  });
  it("git connect in a project without a service: the repository brings it; an unknown --project is an error, not a new project", async () => {
    const ures = { "GET /v1/projects/prj_9": () => json({ data: { id: "prj_9", slug: "my-app", url: "x", environments: [], services: [] } }), "POST /v1/projects/prj_9/repository": () => json({ data: { repository: "acme/shop", branch: "main", builds: [] } }, 202) };
    const api = project(ures), r = await run(["git", "connect", "acme/shop", "--branch", "main"], api);
    expect([r.code, api.of("POST", "/v1/projects/prj_9/repository")[0]!.body]).toEqual([0, { repository: "acme/shop", branch: "main" }]);
    expect((await run(["git", "connect", "acme/shop", "--no-deploy"], project(ures))).out.error.next_step).toContain("Leave out --no-deploy");
    const elirt = none(BE), e = await run(["git", "connect", "acme/shop", "--project", "elirt"], elirt);
    expect([e.out.error.code, elirt.of("POST", "/v1/projects").length]).toEqual(["project.not_found", 0]);
  });

  it("templates deploy creates a private repository in the project", async () => {
    const api = project({ "POST /v1/templates/next-postgres/deploy": () => json({ data: { service_id: "svc_10", build_id: "bld_10", repo: "dev/shop", private: true } }, 202) });
    const r = await run(["templates", "deploy", "next-postgres", "--repo", "shop"], api);
    expect(api.calls.at(-1)!.body).toEqual({ project_id: "prj_9", repo_name: "shop", private: true });
    expect(r.out.next_step).toMatch(/logs --build bld_10/);
  });

  it("templates deploy without --repo: a direct template deploys into the project at once", async () => {
    const api = project({ "POST /v1/templates/umami/deploy": () => json({ data: { template: "umami", mode: "direct", changes: ["umami: new image service"], warnings: [],
      deployments: [{ deployment_id: "dep_1", service_id: "svc_1" }], notes: ["The first sign-in is admin / umami: change the password right after the first sign-in."] } }, 202) });
    const r = await run(["templates", "deploy", "umami"], api);
    expect(r.code).toBe(0);
    expect(api.calls.at(-1)!.body).toEqual({ project_id: "prj_9" });
    expect(r.out.deployments).toEqual([{ deployment_id: "dep_1", service_id: "svc_1" }]);
    expect(r.out.next_step).toMatch(/figala status/);
  });

  it("templates deploy in an empty folder: creates the project, links the folder, deploys", async () => {
    for (const n of readdirSync(f.dir)) rmSync(join(f.dir, n), { recursive: true });
    const api = none();
    const r = await run(["templates", "deploy", "umami"], api);
    expect(r.code).toBe(0);
    expect(api.of("POST", "/v1/projects")[0]!.body).toEqual({ name: "umami", slug: "umami", plan: "free" });
    expect(api.calls.at(-1)!.body).toEqual({ project_id: "prj_n" });
    expect(r.out).toMatchObject({ created_project: { id: "prj_n", slug: "umami" }, next_step: expect.stringContaining("`figala status`") });
    expect(JSON.parse(readFileSync(LINK(), "utf8")).project_id).toBe("prj_n");
  });

  it("templates deploy: a taken name gets a suffix and never lands in an existing project of that name", async () => {
    rmSync(join(f.dir, "figala.toml"));
    const api = none({ "GET /v1/projects": () => json({ data: [{ id: "prj_old", slug: "umami", name: "umami", plan: "pro" }], next_cursor: null }),
      "POST /v1/projects": (c) => (c.body as { slug: string }).slug === "umami" ? json({ error: { code: "project.name_taken", message: "umami is taken" } }, 409)
        : json({ data: { id: "prj_n", slug: (c.body as { slug: string }).slug, plan: "free" } }, 201) });
    const r = await run(["templates", "deploy", "umami"], api);
    expect(r.code).toBe(0);
    expect(r.out.created_project.slug).toMatch(/^umami-[a-z0-9]{4}$/);
    expect(api.calls.at(-1)!.body).toEqual({ project_id: "prj_n" });
  });

  it("templates deploy in a folder with code: the folder is not linked, the next step names the project", async () => {
    rmSync(join(f.dir, "figala.toml"));
    const r = await run(["templates", "deploy", "umami"], none());
    expect(r.code).toBe(0);
    expect(existsSync(LINK())).toBe(false);
    expect(r.out.next_step).toContain("`figala status --project umami`");
  });

  it("templates deploy --project with a new name creates it; a taken given name is an error, not a suffix", async () => {
    const api = none();
    expect((await run(["templates", "deploy", "umami", "--project", "stats"], api)).out.created_project.slug).toBe("stats");
    const taken = none({ "POST /v1/projects": () => json({ error: { code: "project.name_taken", message: "stats is taken" } }, 409) });
    const r = await run(["templates", "deploy", "umami", "--project", "stats"], taken);
    expect(r.code).toBe(1);
    expect(taken.of("POST", "/v1/projects")).toHaveLength(1);
  });

  it("templates deploy: nothing is created for an unknown template or a repository template without --repo", async () => {
    rmSync(join(f.dir, "figala.toml"));
    const api = none();
    expect((await run(["templates", "deploy", "nope"], api)).out.error).toMatchObject({ code: "template.not_found" });
    const r = await run(["templates", "deploy", "nextjs"], api);
    expect(r.code).toBe(2);
    expect(r.out.error.next_step).toContain("--repo <name>");
    expect(api.of("POST", "/v1/projects")).toHaveLength(0);
  });

  it("templates deploy that needs a paid plan: the error keeps the checkout link and names the new project", async () => {
    rmSync(join(f.dir, "figala.toml"));
    const r = await run(["templates", "deploy", "umami"], none({ "POST /v1/templates/umami/deploy": () => json({ error: { code: "payment_required", message: "Needs the Business plan", checkout_url: "https://figala.dev/x" } }, 402) }));
    expect(r.code).not.toBe(0);
    expect(r.out.error).toMatchObject({ checkout_url: "https://figala.dev/x", created_project: { slug: "umami" }, next_step: "Then run `figala templates deploy umami --project umami` again." });
  });

  it("previews: by PR number; the password only from stdin", async () => {
    const api = project({
      "GET /v1/projects/prj_9/environments": () => json({ data: [{ id: "env_9", name: "prod", kind: "production" },
        { id: "env_12", name: "pr-12", kind: "preview", preview: { pr_number: 12, status: "awaiting_approval", from_fork: true, title: "Fix", sleeping: false, protection: "none" } }] }),
      // A valódi API tokennel nem hagy jóvá: a jóváhagyó lap címét adja (8. lépés, 11-13; a régi teszt 202-t színlelt).
      "POST /v1/environments/env_12/approve": () => json({ error: { code: "preview.needs_person", message: "A fork's code runs only after a person approves it in the browser.",
        approve_url: "https://figala.dev/elonezet?env=env_12", next_step: "Give the user approve_url." } }, 403),
      "PATCH /v1/projects/prj_9/preview-protection": () => json({ data: { updated_previews: 1 } }),
    });
    expect((await run(["previews"], api)).out.previews).toHaveLength(1);
    const ap = await run(["previews", "approve", "#12"], api);
    expect(ap.code).toBe(0);
    expect(ap.out).toMatchObject({ preview: "pr-12", status: "needs_person", approve_url: "https://figala.dev/elonezet?env=env_12" });
    expect((await run(["previews", "protect", "password"], api)).code).toBe(2);
    const p = await run(["previews", "protect", "password", "--stdin"], api, "hunter2-long\n");
    expect(api.calls.at(-1)!.body).toEqual({ protection: "password", password: "hunter2-long" });
    expect(p.stdout).not.toContain("hunter2");
  });

  it("previews: a pull request whose figala.toml production would refuse is named with the reason and the next step (F-30)", async () => {
    const api = project({ "GET /v1/projects/prj_9/environments": () => json({ data: [{ id: "env_9", name: "prod", kind: "production" },
      { id: "env_12", name: "pr-12", kind: "preview", preview: { pr_number: 12, status: "building", from_fork: false, title: "DB", sleeping: false, protection: "none", config: { error: "databases.b: one database per environment", left_out: [], changes_on_merge: [] } } },
      { id: "env_13", name: "pr-13", kind: "preview", preview: { pr_number: 13, status: "awake", from_fork: false, title: "Files", sleeping: false, protection: "none", config: { error: null, left_out: ["files: file storage"], changes_on_merge: ["files: new bucket"] } } }] }) });
    const r = await run(["previews"], api);
    expect(r.code).toBe(0);
    expect(r.out.next_step).toContain("Fix figala.toml on the branch of pr-12 and push");
    const t = (await runText(["previews"], api)).stdout;
    expect(t).toContain("pr-12: not built. databases.b: one database per environment");
    expect(t).toContain("pr-13: not in the preview: files: file storage");
  });

  it("protection: on and off on production by default, another environment with --env; status lists every environment (D92)", async () => {
    const api = project({
      "PATCH /v1/environments/env_9/protection": (q) => json({ data: { id: "env_9", protection: (q.body as { protection: string }).protection } }),
      "PATCH /v1/environments/env_12/protection": () => json({ data: { id: "env_12", protection: "figala_login" } }),
    });
    const off = await run(["protection", "off"], api);
    expect(off.code).toBe(0);
    expect(api.calls.at(-1)).toMatchObject({ method: "PATCH", path: "/v1/environments/env_9/protection", body: { protection: "none" } });
    expect(off.out).toMatchObject({ environment: "prod", protection: "none" });
    expect((await run(["protection", "on", "--env", "pr-12"], api)).out).toMatchObject({ environment: "pr-12", protection: "figala_login" });
    // The API calls it "prod"; "production" works too (the tool descriptions say that).
    expect((await run(["protection", "off", "--env", "production"], api)).out).toMatchObject({ environment: "prod", protection: "none" });
    expect((await run(["protection", "off", "--env", "staging"], api)).out.error).toMatchObject({ code: "environment.not_found" });
    expect((await run(["protection", "status"], api)).out.environments).toHaveLength(2);
    expect((await run(["protection", "nyitva"], api)).code).toBe(2);
  });

  it("wp: the WP-CLI command as a one-off job (www-data, checked download); eval refused; a plugin from a URL needs --yes (F14)", async () => {
    const api = project({
      "POST /v1/services/svc_9/jobs": () => json({ data: { id: "job_1", status: "queued" } }, 202),
      "GET /v1/jobs/job_1/logs": () => sse([["line", { n: 1, t: "Success: Created post 5." }], ["end", { status: "succeeded", exit_code: 0 }]]),
      "GET /v1/jobs/job_1": () => json({ data: { id: "job_1", status: "succeeded", exit_code: 0 } }),
    });
    const r = await run(["wp", "--", "post", "create", "--post_title=Hello", "--post_status=publish"], api);
    expect(r.code).toBe(0);
    const cmd = (api.of("POST", "/v1/services/svc_9/jobs")[0]!.body as { command: string }).command;
    expect(cmd).toContain("runuser -u www-data -- php");
    expect(cmd).toContain("'post' 'create' '--post_title=Hello'");
    expect((await run(["wp", "--", "eval", "phpinfo();"], api)).code).toBe(2);
    expect((await run(["wp", "--", "plugin", "install", "https://x.test/p.zip"], api)).code).toBe(2);
    expect((await run(["wp", "--", "figala", "restore", "--last"], api)).code).toBe(2);
    expect(cmd).toContain("figala backup --label=");
  });

  it("projects delete and buckets delete ask first (exit 2 for an agent), then delete with --yes (8. lépés, 11-13)", async () => {
    const api = project({
      "DELETE /v1/projects/prj_9": () => json({ data: { id: "prj_9", status: "deleted", deleted_at: "2026-11-13T10:00:00Z" } }),
      "GET /v1/projects/prj_9/buckets": () => json({ data: [{ id: "bkt_1", name: "kepek", public: false, size_bytes: 3, status: "ready" }] }),
      "DELETE /v1/buckets/bkt_1": () => json({ data: { id: "bkt_1", name: "kepek", status: "deleting" } }, 202),
    });
    const k = await run(["projects", "delete", "my-app"], api);
    expect(k.code).toBe(2);
    expect(k.out.error).toMatchObject({ code: "confirmation_required" });
    expect(api.of("DELETE", "/v1/projects/prj_9")).toHaveLength(0);
    const d = await run(["projects", "delete", "my-app", "--yes"], api);
    expect(d.out).toMatchObject({ deleted: "my-app", id: "prj_9" });
    expect((await run(["buckets"], api)).out.buckets).toHaveLength(1);
    expect((await run(["buckets", "delete", "kepek"], api)).code).toBe(2);
    const b = await run(["buckets", "delete", "kepek", "--yes"], api);
    expect(b.out).toMatchObject({ deleted: "kepek" });
    expect(api.of("DELETE", "/v1/buckets/bkt_1")[0]!.query.get("confirm")).toBe("kepek");
  });

  it("services delete asks first, picks the service in the given environment, and passes the API's errors on (D87)", async () => {
    const api = project({
      "DELETE /v1/services/svc_9": () => json({ data: { id: "svc_9", name: "web", deleted_at: "2026-11-13T10:00:00Z", volume_deleted_after: "2026-11-20T10:00:00Z" } }, 202),
    });
    const l = await run(["services"], api);
    expect(l.out.services).toEqual([{ name: "web", environment: "prod", type: "web", status: "live", url: "https://my-app.figala.app", id: "svc_9" }]);
    const k = await run(["services", "delete", "web"], api);
    expect(k.code).toBe(2);
    expect(k.out.error).toMatchObject({ code: "confirmation_required" });
    expect(api.of("DELETE", "/v1/services/svc_9")).toHaveLength(0);
    expect((await run(["services", "delete", "web", "--env", "pr-12", "--yes"], api)).out.error).toMatchObject({ code: "service.not_found" });
    const d = await run(["services", "delete", "web", "--yes"], api);
    expect(d.out).toMatchObject({ deleted: "web", id: "svc_9", environment: "prod", volume_deleted_after: "2026-11-20T10:00:00Z" });
    expect(api.of("DELETE", "/v1/services/svc_9")[0]!.query.get("confirm")).toBe("web");
    const dom = project({ "DELETE /v1/services/svc_9": () => json({ error: { code: "service.has_domains", message: "The service still has the domain www.example.com: remove its domains first",
      next_step: "Remove the service's custom domains first (`figala domains remove <hostname>`, or DELETE /v1/domains/{id}), then retry.", retryable: false } }, 409) });
    const h = await run(["services", "delete", "web", "--yes"], dom);
    expect(h.code).not.toBe(0);
    expect(h.out.error).toMatchObject({ code: "service.has_domains" });
    expect(h.out.error.next_step).toContain("figala domains remove");
  });

  it("export waits until ready and downloads the parts inside the folder only", async () => {
    let polls = 0;
    const part = (file: string) => ({ kind: "database", name: "db", file, status: "ready", bytes: 3, error: null, download_url: `https://r2.test/${encodeURIComponent(file)}` });
    const mk = (file: string) => project({
      "POST /v1/projects/prj_9/export": () => json({ data: { id: "exp_1", status: "queued", parts: [] } }, 202),
      "GET /v1/exports/exp_1": () => json({ data: { id: "exp_1", status: ++polls > 1 ? "ready" : "running", error: null, size_bytes: 3, parts: [part(file)], expires_at: "t" } }),
      "GET /.*": () => new Response("abc"),
    });
    const r = await run(["export", "--download", "out"], mk("db/dump.sql.gz"));
    expect(r.code).toBe(0);
    expect(readFileSync(join(f.dir, "out", "db", "dump.sql.gz"), "utf8")).toBe("abc");
    polls = 0;
    // A name from the server that climbs out of the folder lands inside it.
    const bad = await run(["export", "--download", "out2"], mk("../../evil.sh"));
    expect(bad.code).toBe(0);
    expect(existsSync(join(f.dir, "..", "evil.sh"))).toBe(false);
    expect(readFileSync(join(f.dir, "out2", "evil.sh"), "utf8")).toBe("abc");
    polls = 0;
    await run(["export", "--download", "out3"], mk("/etc/evil.conf"));
    expect(readFileSync(join(f.dir, "out3", "etc", "evil.conf"), "utf8")).toBe("abc");
  });

  it("mail: enable asks for a redeploy; an SMTP credential is shown once with a warning", async () => {
    const api = project({
      "PATCH /v1/projects/prj_9/mail": () => json({ data: { smtp: true, tier: "trial" }, warnings: [], requires: "redeploy" }),
      "POST /v1/projects/prj_9/mail/smtp-credentials": () => json({ data: { id: "smtp_1", username: "u1", password: "pw", smtp_url: "smtps://u1:pw@smtp.figala.app:465" } }, 201),
      "GET /v1/projects/prj_9/mail": () => json({ data: { smtp: true, tier: "trial", quota: { used: 3, limit: 2500 }, domains: { total: 0, active: 0 }, sandbox: true } }),
    });
    expect((await run(["mail", "enable"], api)).out.next_step).toMatch(/figala redeploy/);
    expect(api.calls.at(-1)!.body).toEqual({ smtp: true });
    const c = await run(["mail", "smtp", "create"], api);
    expect(api.calls.at(-1)!.body).toEqual({ service_id: "svc_9" });
    expect(c.stderr).toMatch(/shown only now/);
    expect((await runText(["mail"], api)).stdout).toMatch(/App email: on, tier trial, 3\/2500 this month/);
  });

  it("a global option before the command", async () => {
    const api = project();
    const r = await runIn(f, ["--org", "org_1", "projects", "--json"], api, { FIGALA_TOKEN: "eyJ.jwt.x" });
    expect(r.code).toBe(0);
    expect(api.calls[0]!.org).toBe("org_1");
  });
});

describe("rename and check-name (D97, F15 7. lépés)", () => {
  it("rename sends the new address without the .figala.app suffix; check-name exits 1 when the name is not free", async () => {
    const api = project({
      "PATCH /v1/projects/prj_9": (c) => json({ data: { id: "prj_9", address: (c.body as { address: string }).address, url: "https://uj-bolt.figala.app",
        previous_url: "https://my-app.figala.app", redirect_until: "2026-12-26T10:00:00.000Z" } }),
      "GET /v1/names/check": (c) => json({ data: c.query.get("project") === "szabad" ? { name: "szabad", available: true, url: "https://szabad.figala.app" }
        : { name: "paypal", available: false, reason: "brand", message: "paypal: the address would look like a brand" } }),
    });
    const r = await run(["rename", "Uj-Bolt.figala.app"], api);
    expect(r.code, JSON.stringify(r.out)).toBe(0);
    expect(api.of("PATCH", "/v1/projects/prj_9")[0]!.body).toEqual({ address: "uj-bolt" });
    expect(r.out).toMatchObject({ project: "my-app", address: "uj-bolt", previous_url: "https://my-app.figala.app" });
    expect((await run(["check-name", "szabad"], api)).code).toBe(0);
    const foglalt = await run(["check-name", "paypal"], api);
    expect([foglalt.code, foglalt.out.reason]).toEqual([1, "brand"]);
  });
});
