// The CLI against a fake API (a fetch function with routes): exit codes, JSON output, the sandbox path, the signed-in
// path with project creation, a failed deployment with its explanation, the device login for agents, logs, packing.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { list } from "tar";
import { beforeEach, describe, expect, it, vi } from "vitest";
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
  "POST /v1/sandbox/deployments/sbx_1/claim": claimRoute(),
});
/** A new claim link on every call, as the server gives them: each cancels the one before. */
function claimRoute(expiresIn = 900) {
  let n = 0;
  return () => json({ data: { user_code: `CODE-${++n}`, claim_url: `https://figala.dev/atvetel?code=CODE-${n}`, expires_in: expiresIn, interval: 5 } }, 201);
}

describe("deploy before sign-in (sandbox)", () => {
  it("creates the sandbox, uploads without secrets and ignored files, waits until live, and keeps the token private", async () => {
    const api = fakeApi(sandboxRoutes());
    const r = await run(["deploy", "--json"], api);
    expect(r.code).toBe(0);
    expect(r.out).toMatchObject({ status: "live", url: "https://quiet-fox-1234.figala.app", deployment_id: "dep_1", sandbox: { id: "sbx_1", claimed: false } });
    // The claim link is there from the start of the build (stderr): a command that is cut off leaves it behind.
    expect(r.out).toMatchObject({ claim_url: "https://figala.dev/atvetel?code=CODE-1", claim_expires_at: expect.any(String) });
    expect(Date.parse(r.out.claim_expires_at) - Date.now()).toBeGreaterThan(890_000);
    expect(r.out.next_step).toMatch(/^Give the user claim_url .*sign in to keep the app.*deleted at \d\d:\d\d UTC \(in \d+ minutes\)\..*figala claim/);
    const order = api.calls.map((c) => `${c.method} ${c.path}`);
    expect(order.indexOf("POST /v1/sandbox/deployments/sbx_1/claim")).toBeLessThan(order.indexOf("GET /v1/deployments/dep_1"));
    expect(api.of("POST", "/v1/sandbox/deployments/sbx_1/claim")).toHaveLength(1);
    expect(r.stderr).toContain("for the user, to keep the app: open https://figala.dev/atvetel?code=CODE-1 and sign in, now or when it is live");
    expect(r.stderr.indexOf("CODE-1")).toBeLessThan(r.stderr.indexOf("deployment dep_1: live"));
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

  it("names the public variables of the left-out .env files that are not on Figala, never their values; what is set in any scope is not named", async () => {
    writeFileSync(join(dir, ".env"), "VITE_API_URL=https://ertek.test\nVITE_SET=abc\nVITE_PROJECT=x\nVITE_EMPTY=\nSTRIPE_KEY=sk_live_ertek\n");
    writeFileSync(join(dir, ".env.example"), "VITE_EXAMPLE=1\n");
    writeFileSync(join(dir, ".env.development"), "VITE_DEV=1\n");
    const list = (...keys: string[]) => () => json({ data: keys.map((key) => ({ key, value: null })) });
    const api = fakeApi({ ...sandboxRoutes(), "GET /v1/services/svc_1/variables": list("VITE_SET", "VITE_PROJECT"), "GET /v1/environments/env_1/variables": list(),
      // the platform refuses the project scope to an app without an account; the command must not depend on it (2026-12-29: the warning never came)
      "GET /v1/projects/prj_1/variables": () => json({ error: { code: "auth.token_not_allowed", message: "no" } }, 403) });
    const r = await run(["deploy", "--json"], api);
    expect(r.code).toBe(0);
    expect(r.out.variables_not_set).toEqual(["VITE_API_URL"]);
    expect(r.out.next_step).toMatch(/^The page was built without VITE_API_URL\. Put it in figala\.toml under \[services\.web\.env\] \(VITE_API_URL = "<value>"\), then deploy again\. Give the user claim_url .*figala claim`\.$/);
    expect(r.stderr).toMatch(/not set on Figala, so this build has no value for them: VITE_API_URL\n/);
    expect((await run(["deploy"], api)).stdout).toMatch(/figala\.toml under \[services\.web\.env\]/);
    // The service of figala.toml may have another name: the advice names its table, not [services.web.env].
    writeFileSync(join(dir, "figala.toml"), '[project]\nname = "x"\n\n[services.site]\ntype = "web"\n');
    const named = fakeApi({ ...sandboxRoutes(), "GET /v1/services/svc_1/variables": list("VITE_SET", "VITE_PROJECT"), "GET /v1/environments/env_1/variables": list(), "PUT /v1/projects/prj_1/config": () => json({ data: { requires: "none", changes: [], warnings: [] } }),
      "GET /v1/projects/prj_1": () => json({ data: { id: "prj_1", slug: "quiet-fox-1234", url: "https://quiet-fox-1234.figala.app", environments: [{ id: "env_1", name: "production", kind: "production" }], services: [{ id: "svc_1", name: "site", type: "web", primary: true, urls: [], environment_id: "env_1", live_deployment_id: null, last_deployment: null }] } }) });
    expect((await run(["deploy", "--json"], named)).out.next_step).toMatch(/under \[services\.site\.env\] /);
    rmSync(join(dir, "figala.toml"));
    // What the whole environment has is set too, also without a figala.toml (2026-12-29).
    expect((await run(["deploy", "--json"], fakeApi({ ...sandboxRoutes(), "GET /v1/services/svc_1/variables": list("VITE_SET", "VITE_PROJECT"), "GET /v1/environments/env_1/variables": list("VITE_API_URL") }))).out.variables_not_set).toBeUndefined();
    expect(`${r.stdout}${r.stderr}${JSON.stringify(api.calls.map((c) => c.body))}`).not.toMatch(/ertek|sk_live/);
    // A scope that cannot be read: nothing is claimed.
    expect((await run(["deploy", "--json"], fakeApi(sandboxRoutes()))).out.variables_not_set).toBeUndefined();
  });

  // Live round, 12-30: an app that listens on localhost only was waited for ten minutes.
  describe("the app starts but does not answer: the platform's hint while waiting", () => {
    const hint = (code: string) => ({ code, message: "The app has not answered yet on port 3000. It listens on localhost.", fix: ["Listen on 0.0.0.0."] });
    /** `answers`: the state of the deployment at the n-th read; the clock moves with every wait. */
    const go = async (state: (n: number) => Record<string, unknown>, env: Record<string, string> = {}) => {
      let n = 0;
      vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-30T12:00:00Z") });
      try {
        const api = fakeApi({ ...sandboxRoutes(), "GET /v1/deployments/dep_1": () => json({ data: { id: "dep_1", ...state(n++) } }) });
        const r = await run(["--json", "deploy"], api, env, { sleep: async (ms) => { vi.setSystemTime(Date.now() + ms); } });
        return { ...r, reads: n };
      } finally { vi.useRealTimers(); }
    };
    it("an agent stops waiting when the app cannot be reached, with the fix; the hint is said once", async () => {
      const r = await go((n) => ({ status: "starting", hint: n < 3 ? null : hint("start.not_reachable") }));
      expect(r.code).toBe(1);
      expect(r.out.error).toMatchObject({ code: "deploy.not_answering", status: "starting", deployment_id: "dep_1", hint: { code: "start.not_reachable" }, next_step: expect.stringMatching(/^Listen on 0\.0\.0\.0\. Then deploy again/) });
      expect(r.reads).toBeLessThan(15);
      expect(r.stderr.split("\n").filter((l) => /warning/i.test(l) && l.includes("It listens on localhost"))).toHaveLength(1);
    });
    it("what the health check sees from outside can still be a slow start: an agent waits two minutes for it, then acts on it", async () => {
      const r = await go((n) => ({ status: "starting", hint: hint("start.refused") }));
      expect(r.out.error).toMatchObject({ code: "deploy.not_answering", hint: { code: "start.refused" }, next_step: expect.stringMatching(/^Listen on 0\.0\.0\.0\./) });
      expect([r.reads > 40, r.reads < 45]).toEqual([true, true]);
      expect((await go((n) => (n < 35 ? { status: "starting", hint: hint("start.status") } : { status: "live" }))).code).toBe(0);
    });
    it("waits on when the hint goes away, when it is only a known error in the log, and in CI", async () => {
      const live = (n: number, h: unknown) => (n < 20 ? { status: "starting", hint: h } : { status: "live" });
      expect((await go((n) => live(n, n > 2 && n < 6 ? hint("start.not_reachable") : null))).code).toBe(0);
      expect((await go((n) => live(n, hint("start.log")))).code).toBe(0);
      expect((await go((n) => live(n, hint("start.not_reachable")), { CI: "true" })).code).toBe(0);
    });
  });

  it("says which part of the build runs, that a first build is slower, and at the end where the time went", async () => {
    const st = (...x: Array<[string, number]>) => x.map(([name, seconds], i) => ({ name, seconds, running: i === x.length - 1 }));
    const states = [{ status: "queued", stages: st(["queued", 2]) }, { status: "building", cold_build: true, stages: st(["queued", 3], ["source", 1]) }, { status: "building", cold_build: true, stages: st(["queued", 3], ["source", 2], ["build", 40]) },
      { status: "live", cold_build: true, stages: [{ name: "queued", seconds: 3.2, running: false }, { name: "source", seconds: 0.4, running: false }, { name: "build", seconds: 82, running: false }, { name: "start", seconds: 11, running: false }] }];
    let n = 0;
    const api = fakeApi({ ...sandboxRoutes(), "GET /v1/deployments/dep_1": () => json({ data: { id: "dep_1", ...states[Math.min(n++, states.length - 1)] } }) });
    const r = await run(["deploy", "--json"], api);
    expect(r.stderr).toContain("deployment dep_1: queued\n");
    expect(r.stderr).toContain("deployment dep_1: building: fetching the source\n");
    expect(r.stderr).toContain("deployment dep_1: building: installing and building\n");
    expect(r.stderr.match(/has no cache yet/g)).toHaveLength(1);
    expect(r.out.stages.map((s: { name: string }) => s.name)).toEqual(["queued", "source", "build", "start"]);
    n = 3;
    expect((await run(["deploy"], api)).stdout).toContain("It took 1 min 37 s: waiting 3 s, build 82 s, start 11 s.");
    expect(r.out.cold).toBe(true);
  });
  it("the ready image waits: only the platform's reason names a migration, and the summary says what the wait was", async () => {
    const st = (...x: string[]) => x.map((name, i) => ({ name, seconds: 5, running: i === x.length - 1 }));
    const held = 'the image is ready; it starts after the pre-deploy command of "web", which runs first for this commit';
    const states = [{ status: "building", stages: st("queued", "build", "wait") }, { status: "building", reason: held, stages: st("queued", "build", "wait") },
      { status: "live", cold_build: false, stages: st("queued", "build", "wait", "start") }];
    let n = 0;
    const api = fakeApi({ ...sandboxRoutes(), "GET /v1/deployments/dep_1": () => json({ data: { id: "dep_1", ...states[Math.min(n++, states.length - 1)] } }) });
    const r = await run(["deploy", "--json"], api);
    expect(r.stderr).toContain("deployment dep_1: building: the image is ready\n");
    expect(r.stderr).toContain(`deployment dep_1: building: ${held}\n`);
    expect(r.out.cold).toBe(false);
    n = 2;
    expect((await run(["deploy"], api)).stdout).toContain("waiting to start 5 s");
  });
  it("a live address that answers with an error: the platform's hint is in the result, and the deployment is still a success", async () => {
    const hint = { url: "https://x.figala.app/", status: 502, message: "Right after going live, https://x.figala.app/ answered 502.", fix: ["Check the port."] };
    const api = fakeApi({ ...sandboxRoutes(), "GET /v1/deployments/dep_1": () => json({ data: { id: "dep_1", status: "live", hint } }) });
    const r = await run(["deploy", "--json"], api);
    expect([r.code, r.out.status, r.out.hint]).toEqual([0, "live", hint]);
    expect((await run(["deploy"], api)).stdout).toContain("answered 502. Check the port.");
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
    expect(r.stdout.trim()).toMatch(/^Live: https:\/\/quiet-fox-1234\.figala\.app\nIt is not in an account yet: nobody can open it, and it is deleted at \d\d:\d\d UTC \(in \d+ minutes\)\.\nTo keep it, open https:\/\/figala\.dev\/atvetel\?code=CODE-1 and sign in\. .*$/);
    // Without a link (the server gives none now) the last line is still what to do.
    ({ cfg, dir } = folders());
    const none = await run(["deploy"], fakeApi({ ...sandboxRoutes(), "POST /v1/sandbox/deployments/sbx_1/claim": () => json({ error: { code: "rate_limited", message: "Later." } }, 429) }), { FIGALA_OUTPUT: "text" });
    expect(none.code).toBe(0);
    expect(none.lines.at(-1)).toBe("To keep it, run: figala claim");
  });

  it("claimed while it is being built: it says so and asks for sign-in, instead of a token error", async () => {
    let polls = 0;
    const gone = () => json({ error: { code: "auth.invalid_token", message: "The sandbox token is invalid, expired, or revoked because the deployment was claimed." } }, 401);
    const r = await run(["deploy", "--json"], fakeApi({ ...sandboxRoutes(),
      "GET /v1/deployments/dep_1": () => (polls++ ? gone() : json({ data: { id: "dep_1", status: "building" } })),
      "GET /v1/sandbox/deployments/sbx_1": () => json({ data: { id: "sbx_1", status: polls > 1 ? "claimed" : "active" } }) }));
    expect(r.code).toBe(3);
    expect(r.out.error).toMatchObject({ code: "sandbox.claimed", deployment_id: "dep_1", url: "https://quiet-fox-1234.figala.app", message: expect.stringMatching(/in their account now, and the build goes on/), next_step: expect.stringMatching(/figala login/) });
    expect(JSON.parse(readFileSync(join(dir, ".figala", "project.json"), "utf8"))).toMatchObject({ project_id: "prj_1", claimed: true });
  });

  it("a folder over the upload limit leaves no empty app behind", async () => {
    const api = fakeApi(sandboxRoutes());
    writeFileSync(join(dir, "big.bin"), randomBytes(101 * 1024 * 1024));
    const r = await run(["deploy", "--json"], api);
    expect(r.code).toBe(2);
    expect(r.out.error.message).toMatch(/more than 100 MB/);
    expect(api.of("POST", "/v1/sandbox/deployments")).toHaveLength(0);
  }, 30_000);

  it("--no-wait gives the claim link too", async () => {
    const r = await run(["deploy", "--no-wait", "--json"], fakeApi(sandboxRoutes()));
    expect(r.out).toMatchObject({ status: "queued", claim_url: "https://figala.dev/atvetel?code=CODE-1", claim_expires_at: expect.any(String) });
    expect(r.out.next_step).toMatch(/figala status.*claim_url/);
  });

  it("the next deploy gives the same claim link, because a new one cancels the one the user is opening; close to its end a new one", async () => {
    const api = fakeApi(sandboxRoutes());
    await run(["deploy", "--json"], api);
    expect((await run(["deploy", "--json"], api)).out.claim_url).toBe("https://figala.dev/atvetel?code=CODE-1");
    expect(api.of("POST", "/v1/sandbox/deployments/sbx_1/claim")).toHaveLength(1);
    const file = join(dir, ".figala", "sandbox.json");
    const st = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...st, claim: { ...st.claim, expires_at: new Date(Date.now() + 60_000).toISOString() } }));
    expect((await run(["deploy", "--json"], api)).out.claim_url).toBe("https://figala.dev/atvetel?code=CODE-2");
    // `figala claim` is the way to ask for a new one, and the next deploy gives that.
    expect((await run(["claim", "--json"], api)).out.claim_url).toBe("https://figala.dev/atvetel?code=CODE-3");
    expect((await run(["deploy", "--json"], api)).out.claim_url).toBe("https://figala.dev/atvetel?code=CODE-3");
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
    ({ cfg, dir } = folders());
    expect((await run(["deploy"], api, { GOOSE_TERMINAL: "1", AGENT: "goose" })).out.status).toBe("live");
    expect(api.of("POST", "/v1/sandbox/deployments")[1]!.body).toMatchObject({ client_id: "goose" });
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

  it("nobody claimed it in time: claim says that it was deleted and to deploy again, not to sign in", async () => {
    let status = "active";
    const api = fakeApi({ ...sandboxRoutes(),
      "GET /v1/sandbox/deployments/sbx_1": () => json({ data: { id: "sbx_1", status } }),
      "POST /v1/sandbox/deployments/sbx_1/claim": () => json({ error: { code: "auth.required", message: "Sign in." } }, 401) });
    const expired = { code: "sandbox.expired", next_step: expect.stringMatching(/figala deploy.*claim_url/) };
    for (const args of [["claim", "--json"], ["claim", "--wait", "--json"]]) {
      status = "active";
      await run(["deploy", "--json"], api);
      status = "expired";
      const c = await run(args, api);
      expect(c.code).toBe(1);
      expect(c.out.error).toMatchObject(expired);
      expect(existsSync(join(dir, ".figala", "sandbox.json"))).toBe(false);
    }
    status = "active";
    await run(["deploy", "--json"], api);
    status = "expired";
    expect((await run(["claim", "--status", "--json"], api)).out).toMatchObject({ status: "expired", next_step: expired.next_step });
  });
});

describe("deploy after the claim: the same project, never a second one", () => {
  const TOKEN = { FIGALA_TOKEN: "fgl_abcdefghijklmnop" };
  /** The claimed app is prj_1 in the user's account; `mine` false: it was claimed into an account this token does not see. */
  const world = (mine = true) => {
    const st = { claimed: false, projects: mine ? [{ id: "prj_1", slug: "quiet-fox-1234", name: "quiet-fox-1234", plan: "free", url: "https://quiet-fox-1234.figala.app", status: "active" }] : [] as Array<Record<string, string>> };
    const over = (id: string, svc: string) => () => json({ data: { id, slug: id === "prj_1" ? "quiet-fox-1234" : "shop", url: "https://quiet-fox-1234.figala.app", environments: [],
      services: [{ id: svc, name: "web", type: "web", primary: true, urls: ["https://quiet-fox-1234.figala.app"], environment_id: "env_1", live_deployment_id: null, last_deployment: null }] } });
    const api = fakeApi({ ...sandboxRoutes(),
      "GET /v1/sandbox/deployments/sbx_1": () => json({ data: { id: "sbx_1", status: st.claimed ? "claimed" : "active" } }),
      "GET /v1/me": () => json({ data: { user: { email: "dev@example.com" }, organizations: [{ id: "org_1", slug: "dev", name: "Dev", role: "owner" }], organization: { id: "org_1", slug: "dev" }, auth: { type: "api_token" } } }),
      "GET /v1/projects": () => json({ data: st.projects, next_cursor: null }),
      "POST /v1/projects": (c) => { const p = { id: "prj_2", slug: (c.body as { slug: string }).slug, name: "x", plan: "free", url: "u", status: "active" }; st.projects.push(p); return json({ data: p }, 201); },
      "GET /v1/projects/prj_1": over("prj_1", "svc_1"), "GET /v1/projects/prj_2": over("prj_2", "svc_1"),
      "PUT /v1/projects/prj_1/config": () => json({ data: { changes: [], warnings: [], requires: "none" } }) });
    return { st, api, link: () => JSON.parse(readFileSync(join(dir, ".figala", "project.json"), "utf8")) as Record<string, unknown> };
  };

  it("claim, sign in, deploy: it goes to the claimed project, also under another name in figala.toml and after the time was up", async () => {
    for (const change of [() => {}, () => writeFileSync(join(dir, "figala.toml"), 'project = "my-shop"\n'), () => {
      const file = join(dir, ".figala", "sandbox.json");
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), expires_at: new Date(Date.now() - 3600_000).toISOString() }));
    }]) {
      ({ cfg, dir } = folders());
      const { st, api, link } = world();
      await run(["deploy", "--json"], api);
      st.claimed = true;
      change();
      const r = await run(["deploy", "--json"], api, TOKEN);
      expect(r.code).toBe(0);
      expect(r.out).toMatchObject({ status: "live", project: { id: "prj_1", slug: "quiet-fox-1234" } });
      expect(r.out.claim_url).toBeUndefined();
      expect(api.of("POST", "/v1/projects")).toHaveLength(0);
      expect(api.of("POST", "/v1/services/svc_1/builds").at(-1)!.auth).toBe("Bearer fgl_abcdefghijklmnop");
      expect(existsSync(join(dir, ".figala", "sandbox.json"))).toBe(false);
      expect(link()).toMatchObject({ project_id: "prj_1" });
    }
  });

  it("claim, deploy signed out: it asks for sign-in every time and starts no other app; then the same project", async () => {
    const { st, api } = world();
    await run(["deploy", "--json"], api);
    st.claimed = true;
    for (let i = 0; i < 2; i++) {
      const r = await run(["deploy", "--json"], api);
      expect(r.code).toBe(3);
      expect(r.out.error).toMatchObject({ code: "sandbox.claimed", next_step: expect.stringMatching(/figala login.*same project/) });
    }
    expect((await run(["status", "--json"], api)).out.error.code).toBe("sandbox.claimed");
    expect((await run(["logs", "--json"], api)).out.error.code).toBe("sandbox.claimed");
    expect(api.of("POST", "/v1/sandbox/deployments")).toHaveLength(1);
    expect((await run(["deploy", "--json"], api, TOKEN)).out).toMatchObject({ status: "live", project: { id: "prj_1" } });
    expect(api.of("POST", "/v1/projects")).toHaveLength(0);
    // Signed out again: the folder belongs to that project, so no throwaway app next to it.
    const out = await run(["deploy", "--json"], api);
    expect(out.code).toBe(3);
    expect(out.out.error.code).toBe("auth.required");
    expect(api.of("POST", "/v1/sandbox/deployments")).toHaveLength(1);
  });

  it("the other commands find the claimed project too", async () => {
    const { st, api, link } = world();
    await run(["deploy", "--json"], api);
    st.claimed = true;
    expect((await run(["status", "--json"], api, TOKEN)).code).toBe(0);
    expect(link()).toMatchObject({ project_id: "prj_1" });
  });

  it("--project with a new name asks once: rename it, or the same command again for a separate project", async () => {
    const { st, api } = world();
    await run(["deploy", "--json"], api);
    st.claimed = true;
    const r = await run(["deploy", "--project", "shop", "--json"], api, TOKEN);
    expect(r.code).toBe(2);
    expect(r.out.error).toMatchObject({ code: "project.already_claimed", project: "quiet-fox-1234", next_step: expect.stringMatching(/without --project.*figala rename shop.*same command again/) });
    expect(api.of("POST", "/v1/projects")).toHaveLength(0);
    expect((await run(["deploy", "--project", "shop", "--json"], api, TOKEN)).code).toBe(0);
    expect(api.of("POST", "/v1/projects")).toHaveLength(1);
  });

  it("claimed into another account: it says so and makes no project here", async () => {
    const { st, api } = world(false);
    await run(["deploy", "--json"], api);
    st.claimed = true;
    const r = await run(["deploy", "--json"], api, TOKEN);
    expect(r.code).toBe(1);
    expect(r.out.error).toMatchObject({ code: "project.not_found", message: expect.stringMatching(/another account/), next_step: expect.stringMatching(/figala login.*--project/) });
    expect(api.of("POST", "/v1/projects")).toHaveLength(0);
  });

  it("signed in while the app still waits for its claim: it says that the new project is a separate copy", async () => {
    const { api } = world();
    await run(["deploy", "--json"], api);
    const r = await run(["deploy", "--json"], api, TOKEN);
    expect(r.code).toBe(0);
    expect(r.out.note).toMatch(/quiet-fox-1234\.figala\.app was deployed before sign-in and stays a separate app: it is deleted at .*another project/);
    expect(r.stderr).toContain(r.out.note);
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

  describe("a folder with several services in figala.toml", () => {
    const TOML = '[services.web]\nprimary = true\n\n[services.nightly]\ntype = "cron"\nschedule = "0 3 * * *"\ncommand = "node nightly.js"\n\n[services.cache]\ntype = "image"\nimage = "valkey:9"\n';
    const svc = (id: string, name: string, type: string, env = "env_9") => ({ id, name, type, primary: name === "web", urls: name === "web" ? ["https://my-app.figala.app"] : [], environment_id: env, live_deployment_id: null, last_deployment: null });
    const routes = (nightly: "live" | "failed"): Record<string, Handler> => ({ ...signedRoutes("live"),
      "GET /v1/projects": () => json({ data: [{ id: "prj_9", slug: "my-app", name: "my-app", plan: "free", url: "https://my-app.figala.app", status: "active" }], next_cursor: null }),
      "PUT /v1/projects/prj_9/config": () => json({ data: { requires: "rebuild", changes: [], warnings: [], deployments: [], image_errors: [] } }),
      // The preview's own nightly and a service that the file does not have are not part of it.
      "GET /v1/projects/prj_9": () => json({ data: { id: "prj_9", slug: "my-app", url: "https://my-app.figala.app", environments: [], services: [svc("svc_9", "web", "web"), svc("svc_n", "nightly", "cron"), svc("svc_c", "cache", "image"), svc("svc_p", "nightly", "cron", "env_pr"), svc("svc_o", "old", "worker")] } }),
      "POST /v1/services/svc_9/builds": (c) => json({ data: { id: "bld_1", deployment_id: "dep_1", ...((c.body as { with_services?: string[] }).with_services ? { also: [{ service_id: "svc_n", service: "nightly", build_id: "bld_n", deployment_id: "dep_n" }] } : {}) } }, 202),
      "GET /v1/deployments/dep_n": () => json({ data: { id: "dep_n", status: nightly, reason: null, failure: nightly === "failed" ? { code: "deploy.crash_loop", message: "the command exits" } : null } }) });
    const go = (api: ReturnType<typeof fakeApi>, args: string[] = []) => { writeFileSync(join(dir, "figala.toml"), TOML); return run(["deploy", "--project", "my-app", ...args, "--json"], api, { FIGALA_TOKEN: "fgl_abcdefghijklmnop" }); };

    it("one upload deploys all that are built from the folder; the result says how each ended", async () => {
      const api = fakeApi(routes("live")), r = await go(api);
      expect(r.code, r.stderr).toBe(0);
      expect(api.of("POST", "/v1/services/svc_9/builds")[0]!.body).toEqual({ upload_id: "upl_9", deploy: true, with_services: ["svc_n"] });
      expect(r.out).toMatchObject({ status: "live", also: [{ service: "nightly", status: "live", deployment_id: "dep_n" }] });
      expect(api.of("POST", "/v1/services/svc_9/uploads")).toHaveLength(1);
    });
    it("--service deploys only that one", async () => {
      const api = fakeApi(routes("live")), r = await go(api, ["--service", "web"]);
      expect(api.of("POST", "/v1/services/svc_9/builds")[0]!.body).toEqual({ upload_id: "upl_9", deploy: true });
      expect(r.out.also).toBeUndefined();
    });
    it("the site is live and the cron failed: exit code 1, and the next step names the cron", async () => {
      const r = await go(fakeApi(routes("failed")));
      expect([r.code, r.out.status]).toEqual([1, "live"]);
      expect(r.out.next_step).toMatch(/^nightly is not live \(failed: the command exits\)\. Read why with `figala logs --service nightly`/);
    });
  });

  it("live and answering an error: the output says what it answers and what to do; a page that works, a redirect, a sign-in or nobody there say nothing", async () => {
    const live = async (r: () => Response) => {
      f2();
      const api = fakeApi({ ...signedRoutes("live"), "GET /": r });
      const out = await run(["deploy", "--json"], api, { FIGALA_TOKEN: "fgl_abcdefghijklmnop" });
      return { ...out, asked: api.of("GET", "/") };
    };
    const f2 = () => rmSync(join(dir, ".figala"), { recursive: true, force: true });
    const django = await live(() => new Response("<!doctype html><title>Bad Request (400)</title><h1>Bad Request (400)</h1>", { status: 400 }));
    expect(django.code).toBe(0);
    expect(django.out).toMatchObject({ status: "live", first_answer: { status: 400, fix: expect.stringMatching(/ALLOWED_HOSTS in Django.*FIGALA_PUBLIC_URL/) }, next_step: expect.stringMatching(/ALLOWED_HOSTS/) });
    expect(django.asked).toHaveLength(3);
    // The token of the account never goes to the app.
    expect(django.asked.every((c) => c.auth === null)).toBe(true);
    expect((await live(() => new Response("Blocked hosts: my-app.figala.app", { status: 403 }))).out.first_answer).toMatchObject({ status: 403, fix: expect.stringMatching(/config\.hosts in Rails/) });
    expect((await live(() => new Response("Host not permitted", { status: 403 }))).out.first_answer).toMatchObject({ status: 403 });
    expect((await live(() => new Response("Internal Server Error", { status: 500 }))).out).toMatchObject({ first_answer: { status: 500, fix: expect.stringMatching(/figala logs/) }, next_step: expect.stringMatching(/figala logs/) });
    const api404 = await live(() => new Response("Not Found", { status: 404 }));
    expect(api404.out).toMatchObject({ first_answer: { status: 404, fix: expect.stringMatching(/fine for an API/) } });
    expect(api404.out).not.toHaveProperty("next_step");
    let n = 0;
    for (const r of [() => new Response("ok"), () => new Response(null, { status: 302, headers: { location: "/login" } }), () => new Response("Sign in", { status: 401 }),
      () => new Response("Forbidden", { status: 403 }), () => new Response("No app at this address.", { status: 404 }), () => { throw new TypeError("fetch failed"); },
      () => (n++ ? new Response("ok") : new Response("starting", { status: 503 }))]) {
      const x = await live(r);
      expect(x.out).toMatchObject({ status: "live" });
      expect(x.out).not.toHaveProperty("first_answer");
    }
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

  // The case study of 2026-12-30: an app with a migration went live without its tables, and the first page answered 500 (F-01, F-08).
  it("without a figala.toml the first deployment gets the database and the migration its code asks for; the file is not written", async () => {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { pg: "^8" }, scripts: { start: "node server.js", "db:migrate": "node migrate.js" } }));
    let config = "";
    const base = signedRoutes("live"), api = fakeApi({ ...base, "PUT /v1/projects/prj_9/config": (c, u) => { config = `${u.search}\n${c.raw!.toString("utf8")}`; void base["POST /v1/projects/prj_9/services"]!(c, u); return json({ data: { changes: ["web: new web service", "db: new postgres database"], warnings: [], requires: "none" } }); } });
    const r = await run(["deploy", "--json"], api, { FIGALA_TOKEN: "fgl_abcdefghijklmnop" });
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(config).toBe('?with_deploy=true\n[services.web]\ntype = "web"\nprimary = true\npredeploy = "node migrate.js"\n\n[databases.db]\nengine = "postgres"\n');
    expect(r.out).toMatchObject({ status: "live", set_up: { database: "pg in package.json", predeploy: "node migrate.js" } });
    expect(r.out).not.toHaveProperty("config");
    expect(api.of("POST", "/v1/projects/prj_9/services")).toHaveLength(0);
    expect(existsSync(join(dir, "figala.toml"))).toBe(false);
    // The next deployment sets nothing up again: the service is there, its settings are the user's.
    expect((await run(["deploy", "--json"], api, { FIGALA_TOKEN: "fgl_abcdefghijklmnop" })).out).not.toHaveProperty("set_up");
    expect(api.of("PUT", "/v1/projects/prj_9/config")).toHaveLength(1);
  });

  it("a database the platform refuses does not stop the deployment; it says why", async () => {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { pg: "^8" }, scripts: { start: "node server.js" } }));
    const api = fakeApi({ ...signedRoutes("live"), "PUT /v1/projects/prj_9/config": () => json({ error: { code: "database.quota", message: "The project has no room for a database." } }, 422) });
    const r = await run(["deploy", "--json"], api, { FIGALA_TOKEN: "fgl_abcdefghijklmnop" });
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("the app asks for Postgres (pg in package.json), and it could not be created: The project has no room for a database.");
    expect(api.of("POST", "/v1/projects/prj_9/services")).toHaveLength(1);
  });

  it("the first page answers 500 and nothing runs the migration: next_step is the exact command", async () => {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { pg: "^8" }, scripts: { start: "node server.js", "db:migrate": "node migrate.js" } }));
    const base = signedRoutes("live");
    const api = fakeApi({ ...base, "GET /": () => new Response("Internal Server Error", { status: 500 }), "GET /v1/services/svc_9": () => json({ data: { id: "svc_9", predeploy_cmd: null } }),
      "GET /v1/environments/env_9/variables": () => json({ data: [{ key: "DATABASE_URL" }] }) });
    await base["POST /v1/projects"]!({} as never, new URL(API)); await base["POST /v1/projects/prj_9/services"]!({} as never, new URL(API));
    const r = await run(["deploy", "--project", "my-app", "--json"], api, { FIGALA_TOKEN: "fgl_abcdefghijklmnop" });
    expect(r.out).toMatchObject({ status: "live", first_answer: { status: 500 }, next_step: 'The tables are made by `node migrate.js` (the db:migrate script in package.json), and nothing runs it here: `figala redeploy --predeploy "node migrate.js"`.' });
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

  it("a deployment replaced by a newer one points at the newer one, not at the build log", async () => {
    const api = fakeApi({ ...signedRoutes("failed"), "GET /v1/deployments/dep_1": () => json({ data: { id: "dep_1", status: "superseded", reason: "a newer deployment started" } }),
      "GET /v1/deployments/dep_1/explanation": () => json({ data: { explanation: null } }) });
    const r = await run(["deploy", "--json"], api, { FIGALA_TOKEN: "fgl_abcdefghijklmnop" });
    expect(r.code).toBe(1);
    expect(r.out.error).toMatchObject({ code: "deploy.superseded", status: "superseded", message: "the deployment was replaced: a newer deployment started" });
    expect(r.out.error.next_step).toMatch(/newer deployment .*figala status/);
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
  const oauth = (polls: string[], expiresIn = 900) => {
    let i = 0;
    return fakeApi({
      "GET /v1/cli": () => json({ client_id: "figala-cli", device_authorization_endpoint: `${API}/api/auth/device/code`, token_endpoint: `${API}/api/auth/oauth2/token`, resource: API, scopes: ["read", "deploy", "admin"] }),
      "POST /api/auth/device/code": () => json({ device_code: "dev-secret", user_code: "WXYZ-BCDF", verification_uri: "https://figala.dev/device", verification_uri_complete: "https://figala.dev/device?user_code=WXYZ-BCDF", interval: 5, expires_in: expiresIn }),
      "POST /api/auth/oauth2/token": () => {
        const p = polls[Math.min(i++, polls.length - 1)];
        if (p === "x429") return new Response("", { status: 429, headers: { "x-retry-after": "40" } }); // the auth library's own header
        if (p === "502") return new Response("bad gateway", { status: 502 });
        if (p === "down") throw new TypeError("fetch failed");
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

  it("reads X-Retry-After too, and a dropped connection or a 502 does not end the wait", async () => {
    const api = oauth(["x429", "down", "502", "ok"]);
    await run(["login", "--json"], api);
    const waits: number[] = [];
    const c = await run(["login", "--continue", "--json"], api, {}, { sleep: async (ms: number) => { waits.push(ms); } });
    expect(c.out).toMatchObject({ status: "signed_in" });
    expect(waits[0]).toBeGreaterThanOrEqual(40_000);
  });

  it("when the wait ends, it says whether the approval is missing or could not be checked", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const sleep = async (ms: number) => { now += ms; };
    for (const [poll, code, says] of [["x429", "login.rate_limited", /already approved, nothing is lost: run `figala login --continue` in 40 seconds/], ["down", "login.unreachable", /already approved, nothing is lost/],
      ["authorization_pending", "login.pending", /Not approved yet: .*user_code=WXYZ-BCDF.*code WXYZ-BCDF/]] as const) {
      const api = oauth([poll], 3600);
      await run(["login", "--json"], api);
      const start = now, c = await run(["login", "--continue", "--json"], api, {}, { sleep });
      expect(c.code, poll).toBe(3);
      expect(c.out.error, poll).toMatchObject({ code, next_step: expect.stringMatching(says) });
      expect(now - start, poll).toBe(900_000);
      if (poll !== "authorization_pending") expect(JSON.stringify(c.out), poll).not.toMatch(/not approved/i);
    }
    vi.restoreAllMocks();
  });

  it("a denied sign-in exits with 3 and asks for a new link", async () => {
    const api = oauth(["access_denied"]);
    await run(["login", "--json"], api);
    const c = await run(["login", "--continue", "--json"], api);
    expect(c.code).toBe(3);
    expect(c.out.error).toMatchObject({ code: "login.denied" });
  });

  it("a second login keeps the link the user is opening; approved meanwhile, it signs in", async () => {
    const api = oauth(["authorization_pending", "ok"]);
    const first = await run(["login", "--json"], api);
    const second = await run(["login", "--json"], api);
    expect(second.code).toBe(3);
    expect(second.out).toMatchObject({ status: "pending", user_code: first.out.user_code, verification_uri_complete: first.out.verification_uri_complete });
    expect((await run(["login", "--json"], api)).out).toMatchObject({ status: "signed_in", user: { email: "dev@example.com" } });
    expect(api.of("POST", "/api/auth/device/code")).toHaveLength(1);
    expect(existsSync(join(cfg, "device.json"))).toBe(false);
  });

  describe("a deploy while a sign-in waits (30 December: the user approved it, and the agent's deploy went outside the account)", () => {
    /** The sign-in answers `polls`; the rest is the account's own project and the app before sign-in. */
    const world = (polls: string[]) => {
      const auth = oauth(polls), made = { n: 0 };
      const project = { id: "prj_9", slug: "my-app", name: "my-app", plan: "free", url: "https://my-app.figala.app", status: "active" };
      const own = fakeApi({ ...sandboxRoutes(),
        "GET /v1/projects": () => json({ data: made.n ? [project] : [], next_cursor: null }),
        "POST /v1/projects": () => { made.n++; return json({ data: project }, 201); },
        "GET /v1/projects/prj_9": () => json({ data: { ...project, environments: [], services: [{ id: "svc_1", name: "web", type: "web", primary: true, urls: [project.url], environment_id: "env_9", live_deployment_id: null, last_deployment: null }] } }) });
      const f = (async (i: any, init: any) => { const u = new URL(String(i)); return /^\/(api\/auth|v1\/(cli|me)$)/.test(u.pathname) ? auth.f(i, init) : own.f(i, init); }) as typeof fetch;
      return { api: { ...own, f } as ReturnType<typeof fakeApi>, auth, sandboxes: () => own.of("POST", "/v1/sandbox/deployments").length, own };
    };

    it("approved: the deploy takes it over and goes into the account; no throwaway app", async () => {
      const w = world(["ok"]);
      expect((await run(["login", "--json"], w.api)).code).toBe(3);
      const r = await run(["deploy", "--json"], w.api);
      expect(r.code, r.stderr).toBe(0);
      expect(r.out).toMatchObject({ status: "live", project: { id: "prj_9" } });
      expect(r.out.claim_url).toBeUndefined();
      expect(r.stderr).toContain("the sign-in was approved: signed in as dev@example.com, organization dev");
      expect(r.stdout + r.stderr).not.toMatch(/at-secret|rt-secret|dev-secret/);
      expect(w.sandboxes()).toBe(0);
      expect(w.own.of("POST", "/v1/projects")[0]).toMatchObject({ auth: "Bearer at-secret", org: "org_1" });
      expect(existsSync(join(cfg, "device.json"))).toBe(false);
      // `login --continue` after that has nothing to wait for, and says so as a success.
      const c = await run(["login", "--continue", "--json"], w.api);
      expect([c.code, c.out.status, c.out.user.email]).toEqual([0, "signed_in", "dev@example.com"]);
    });

    it("not approved yet: nothing is deployed, and the answer has the link and the way without an account", async () => {
      const w = world(["authorization_pending"]);
      await run(["login", "--json"], w.api);
      const r = await run(["deploy", "--json"], w.api);
      expect(r.code).toBe(3);
      expect(r.out.error).toMatchObject({ code: "login.pending", user_code: "WXYZ-BCDF", verification_uri_complete: "https://figala.dev/device?user_code=WXYZ-BCDF",
        message: expect.stringMatching(/^nothing was deployed: a sign-in is open/), next_step: expect.stringMatching(/approve; then run `figala deploy` again\. To deploy without an account instead: `figala logout`, then `figala deploy`\./) });
      expect(w.sandboxes()).toBe(0);
      await run(["logout"], w.api);
      expect((await run(["deploy", "--json"], w.api)).out).toMatchObject({ status: "live", claim_url: expect.any(String) });
      expect(w.sandboxes()).toBe(1);
    });

    it("another process asked just before: it asks once more after the interval", async () => {
      const w = world(["slow_down", "ok"]), slept: number[] = [];
      await run(["login", "--json"], w.api);
      const r = await run(["deploy", "--json"], w.api, {}, { sleep: async (ms: number) => { slept.push(ms); } });
      expect([r.code, r.out.project.id, slept[0]]).toEqual([0, "prj_9", 6000]);
    });

    it("the platform did not answer: it does not say that the user has not approved", async () => {
      const w = world(["502"]);
      await run(["login", "--json"], w.api);
      const r = await run(["deploy", "--json"], w.api);
      expect(r.out.error).toMatchObject({ code: "login.unreachable", next_step: expect.stringMatching(/already approved, nothing is lost: run `figala deploy` again/) });
      expect(JSON.stringify(r.out)).not.toMatch(/not approved/i);
    });

    it("denied or expired: the app goes online without an account, as before", async () => {
      for (const p of ["access_denied", "expired_token"]) {
        rmSync(join(dir, ".figala"), { recursive: true, force: true });
        const w = world([p]);
        await run(["login", "--json"], w.api);
        expect((await run(["deploy", "--json"], w.api)).out, p).toMatchObject({ status: "live", sandbox: { id: "sbx_1" } });
        expect(existsSync(join(cfg, "device.json"))).toBe(false);
      }
    });

    it("an app that was deployed before is updated while the sign-in waits", async () => {
      const w = world(["authorization_pending"]);
      await run(["deploy", "--json"], w.api);
      await run(["login", "--json"], w.api);
      expect((await run(["deploy", "--json"], w.api)).out).toMatchObject({ status: "live", sandbox: { id: "sbx_1" } });
      expect(w.sandboxes()).toBe(1);
    });

    it("whoami takes the approval over too", async () => {
      const w = world(["ok"]);
      await run(["login", "--json"], w.api);
      expect((await run(["whoami", "--json"], w.api)).out).toMatchObject({ user: { email: "dev@example.com" } });
    });
  });

  it("login --continue: a deploy took the approval over while it waited, so it ends as signed in", async () => {
    const api = oauth(["authorization_pending", "invalid_grant"]);
    await run(["login", "--json"], api);
    const c = await run(["login", "--continue", "--json"], api, {}, { sleep: async () => {
      rmSync(join(cfg, "device.json"), { force: true });
      writeFileSync(join(cfg, "credentials.json"), JSON.stringify({ [new URL(API).host]: { type: "oauth", access_token: "at-secret", expires_at: Date.now() + 3600_000, client_id: "figala-cli", resource: API, token_endpoint: `${API}/api/auth/oauth2/token` } }));
    } });
    expect([c.code, c.out.status]).toEqual([0, "signed_in"]);
  });

  it("a new link when the waiting one was denied, is close to its end, or belongs to another API address", async () => {
    const denied = oauth(["access_denied"]);
    await run(["login", "--json"], denied);
    expect((await run(["login", "--json"], denied)).out.status).toBe("pending");
    expect(denied.of("POST", "/api/auth/device/code")).toHaveLength(2);
    const file = join(cfg, "device.json");
    for (const change of [{ expires_at: Date.now() + 60_000 }, { api: "https://other.test" }]) {
      const api = oauth(["authorization_pending"]);
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), api: API, expires_at: Date.now() + 900_000, ...change }));
      expect((await run(["login", "--json"], api)).out.expires_in).toBeGreaterThan(890);
      expect(api.of("POST", "/api/auth/device/code")).toHaveLength(1);
    }
  });

  it("a config folder that cannot be written stops before a link is made, and names the two ways on", async () => {
    const api = oauth(["ok"]);
    const r = await run(["login", "--json"], api, { FIGALA_CONFIG_DIR: join(dir, "package.json", "figala") });
    expect(r.code).toBe(1);
    expect(r.out.error).toMatchObject({ code: "config.not_writable", path: join(dir, "package.json", "figala"), next_step: expect.stringMatching(/FIGALA_CONFIG_DIR.*outside the project.*FIGALA_TOKEN/) });
    expect(api.calls).toHaveLength(0);
    await run(["login", "--json"], api);
    expect(readdirSync(cfg)).toEqual(["device.json"]);
  });

  it("no network: the error names the proxy switch of Node.js behind a proxy, else the two hosts to allow", async () => {
    const down = (host: string) => {
      const api = oauth(["ok"]);
      const f = (async (u: string | URL | Request, i?: RequestInit) => {
        if (new URL(String(u)).pathname === host) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
        return api.f(u, i);
      }) as typeof fetch;
      return { ...api, f };
    };
    const names = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NODE_USE_ENV_PROXY"], saved = names.map((k) => process.env[k]);
    try {
      for (const k of names) delete process.env[k];
      for (const path of ["/v1/cli", "/api/auth/device/code"]) {
        const r = await run(["login", "--json"], down(path));
        expect(r.code).toBe(1);
        expect(r.out.error).toMatchObject({ code: "network.unreachable", message: "cannot reach api.test: fetch failed (ENOTFOUND)", next_step: expect.stringMatching(/outgoing HTTPS to api\.figala\.dev and figala\.dev/) });
      }
      process.env.HTTPS_PROXY = "http://127.0.0.1:9";
      expect((await run(["login", "--json"], down("/v1/cli"))).out.error.next_step).toMatch(/^HTTPS_PROXY is set.*NODE_USE_ENV_PROXY=1/);
      process.env.NODE_USE_ENV_PROXY = "1";
      expect((await run(["login", "--json"], down("/v1/cli"))).out.error.next_step).toMatch(/outgoing HTTPS/);
    } finally { names.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; }); }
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
    "GET /v1/builds/bld_7/logs": (_c, url) => sse([["status", { status: "failed" }], ["line", { container: "build", n: 1, t: "npm ci", time: "2026-12-31T12:44:28.123Z" }], ["line", { container: "build", n: 2, t: "npm ERR! missing" }],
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
    expect(r.out).toMatchObject({ build_id: "bld_7", status: "failed", lines: [{ t: "npm ci", time: "2026-12-31T12:44:28.123Z" }, { t: "npm ERR! missing" }] });
    // As text the time of day (UTC) is in front; an older log has none.
    expect((await run(["logs", "--build"], fakeApi(routes()), { FIGALA_TOKEN: "fgl_abcdefghijklmnop" })).stdout).toBe("12:44:28 npm ci\nnpm ERR! missing\n");
    const f = await run(["logs", "--build", "-f", "--json"], fakeApi(routes()), { FIGALA_TOKEN: "fgl_abcdefghijklmnop" });
    expect(f.code).toBe(1);
    expect(f.lines.map((l) => JSON.parse(l))).toEqual([{ container: "build", n: 1, t: "npm ci", time: "2026-12-31T12:44:28.123Z" }, { container: "build", n: 2, t: "npm ERR! missing" }, { event: "end", build_id: "bld_7", status: "failed" }]);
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

  it("status and projects: a live app whose address answers with an error, with the exact command, and what the scan of the build found", async () => {
    const hint = { code: "live.address", url: "https://my-app.figala.app/", status: 500, message: "The app is live, and https://my-app.figala.app/ answers 500. The app starts and fails on the first page.", fix: ["Read the runtime log.", "Second."] };
    const security = { secrets: 1, critical_vulnerabilities: 0, files: ["src/config.ts"], more_files: 0, message: "The build scan found 1 possible secret in the code.", url: "https://figala.dev/dashboard/dev/my-app/web/biztonsag" };
    const proj = { id: "prj_9", slug: "my-app", name: "my-app", plan: "pro", url: "https://my-app.figala.app", status: "active" };
    const api = fakeApi({
      "GET /v1/me": () => json({ data: { user: { email: "dev@example.com", name: "Dev" }, organization: { id: "org_1", slug: "dev" }, organizations: [{ id: "org_1", slug: "dev", role: "owner" }], auth: { type: "api_token", scopes: ["admin", "deploy", "read"] } } }),
      "GET /v1/projects": () => json({ data: [{ ...proj, hint: { ...hint, service: "web" } }, { ...proj, id: "prj_8", slug: "other", hint: null }], next_cursor: null }),
      "GET /v1/projects/prj_9": () => json({ data: { ...proj, environments: [{ id: "env_9", name: "prod", kind: "production" }], services: [{ id: "svc_9", name: "web", type: "web", primary: true, urls: [proj.url], environment_id: "env_9", live_deployment_id: "dep_2",
        last_deployment: { id: "dep_2", status: "live", failure: null }, hint, security }] } }),
      "GET /v1/services/svc_9/detect": () => json({ data: { detected: { database: { from: "package.json" }, migration: { command: "npm run db:migrate", from: "package.json", sure: true }, migrates_at_start: null, sql_folder: null, health: null }, config_file: false, database_url: true, predeploy: null } }),
    });
    const r = await run(["status", "--project", "my-app", "--json"], api, { FIGALA_TOKEN: "fgl_abcdefghijklmnop" });
    expect(r.code).toBe(0);
    expect(r.out.services[0]).toMatchObject({ hint: { status: 500 }, security: { secrets: 1 } });
    expect(r.out.next_step).toMatch(/^web: .*figala redeploy.*--predeploy "npm run db:migrate"/);
    const l = await run(["projects", "--json"], api, { FIGALA_TOKEN: "fgl_abcdefghijklmnop" });
    expect(l.out.projects[0].hint).toMatchObject({ service: "web", status: 500 });
    expect(l.out.projects[1]).not.toHaveProperty("hint");
  });

  it("status and services: a process that stopped and a failed scheduled run are said next to the state, with what to do", async () => {
    const proj = { id: "prj_9", slug: "my-app", name: "my-app", plan: "pro", url: "https://my-app.figala.app", status: "active" };
    const svc = { type: "web", primary: true, urls: [proj.url], environment_id: "env_9", live_deployment_id: "dep_2", last_deployment: { id: "dep_2", status: "live", failure: null } };
    const api = fakeApi({
      "GET /v1/me": () => json({ data: { user: { email: "dev@example.com", name: "Dev" }, organization: { id: "org_1", slug: "dev" }, organizations: [{ id: "org_1", slug: "dev", role: "owner" }], auth: { type: "api_token", scopes: ["admin", "deploy", "read"] } } }),
      "GET /v1/projects": () => json({ data: [proj], next_cursor: null }),
      "GET /v1/projects/prj_9": () => json({ data: { ...proj, environments: [{ id: "env_9", name: "prod", kind: "production" }], services: [
        { ...svc, id: "svc_9", name: "web", last_restart: { at: "2026-12-31T13:24:12.000Z", reason: "exited", exit_code: 1, memory_limit_mb: null, count_24h: 2, message: "The process stopped and was started again 2 times in the last 24 hours. The last time it stopped with exit code 1.", fix: "The log shows the last lines before the stop." } },
        { ...svc, id: "svc_8", name: "nightly", type: "cron", primary: false, urls: [], last_run: { status: "failed", started_at: null, finished_at: "2026-12-31T03:00:05.000Z", exit_code: 3, message: "The last scheduled run failed: exit code 3." } }] } }),
    });
    const T = { FIGALA_TOKEN: "fgl_abcdefghijklmnop" };
    const j = await run(["status", "--project", "my-app", "--json"], api, T);
    expect(j.out.services).toMatchObject([{ last_restart: { count_24h: 2 } }, { last_run: { status: "failed" } }]);
    const h = await run(["status", "--project", "my-app"], api, T);
    expect(h.stdout).toMatch(/2 times in the last 24 hours.*\n\s+The log shows the last lines/);
    expect(h.stdout).toMatch(/The last scheduled run failed: exit code 3\. \(2026-12-31 03:00/);
    const l = await run(["services", "--project", "my-app", "--json"], api, T);
    expect(l.out.services).toMatchObject([{ name: "web", problem: expect.stringContaining("2 times"), next_step: "The log shows the last lines before the stop." }, { name: "nightly", problem: expect.stringContaining("exit code 3") }]);
    expect((await run(["services", "--project", "my-app"], api, T)).stdout).toMatch(/\nweb \(prod\): The process stopped/);
  });

  it("the version, and help as JSON for agents", async () => {
    expect((await run(["--version", "--json"], fakeApi({}))).out).toEqual({ version: VERSION });
    const h = await run(["help", "--json"], fakeApi({}));
    expect(h.out.commands.map((c: { name: string }) => c.name)).toContain("deploy");
    expect(h.out.exit_codes["3"]).toMatch(/sign-in/);
  });
});
