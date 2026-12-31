// What the panel's settings pages do, from the CLI and from an agent: pause, transfer, config, notifications, members and
// the files of a bucket; the same calls through the MCP tool manage_project.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { typeOf } from "../src/commands/buckets.ts";
import { type Ctx, makeCtx } from "../src/context.ts";
import { toolHandlers } from "../src/mcp-tools.ts";
import { makeOut } from "../src/output.ts";
import { API, fakeApi, folders, type Handler, json, runIn } from "./helpers.ts";

const TOKEN = { FIGALA_TOKEN: "fgl_test" };
const overview = { id: "prj_9", slug: "my-app", name: "My app", plan: "free", url: "https://my-app.figala.app", environments: [{ id: "env_9", name: "prod", kind: "production" }],
  services: [{ id: "svc_9", name: "web", type: "web", primary: true, environment_id: "env_9", urls: ["https://my-app.figala.app"], status: "live" }] };
const channels = [{ id: "nch_1", kind: "slack", status: "active", label: "#deploys", last_status: 200, disabled_reason: null }];
const nots = { channels, email: { recipients: 2 }, rows: [{ key: "hibas", group: "telepites", events: ["deployment.failed"], email_required: false }, { key: "el", group: "telepites", events: ["deployment.succeeded", "deployment.rolled_back"], email_required: false }],
  rules: { "deployment.failed": ["email", "nch_1"], "deployment.succeeded": ["nch_1"], "deployment.rolled_back": ["nch_1"] } };
const offer = { id: "trf_1", status: "pending", direction: "outgoing", project: { name: "My app", slug: "my-app" }, from: { id: "org_1", slug: "dev" }, to: null, to_email: "maja@client.example", expires_at: "2027-01-10T10:00:00.000Z", accept_url: "https://figala.dev/atadas?id=trf_1" };

const api = (more: Record<string, Handler> = {}) => fakeApi({
  "GET /v1/me": () => json({ data: { user: { email: "dev@example.com" }, organization: { id: "org_1", slug: "dev", plan_kind: "per_project" }, organizations: [{ id: "org_1", slug: "dev" }] } }),
  "GET /v1/projects": () => json({ data: [{ id: "prj_9", slug: "my-app", name: "My app", plan: "free", status: "active", url: overview.url }] }),
  "GET /v1/projects/prj_9": () => json({ data: overview }),
  "POST /v1/projects/prj_9/pause": () => json({ data: { id: "prj_9", status: "paused", deletion_date: "2027-06-27" } }),
  "POST /v1/projects/prj_9/resume": () => json({ data: { id: "prj_9", status: "active", awake: true } }),
  "PATCH /v1/projects/prj_9": (c) => json({ data: { id: "prj_9", ...(c.body as object), url: "https://new.figala.app" } }),
  "GET /v1/projects/prj_9/config": () => json({ data: { toml: "project = \"my-app\"\n", applied_at: null, source: null, error: null } }),
  "PUT /v1/projects/prj_9/config": () => json({ data: { changes: ["web: port"], warnings: [], requires: "redeploy", deployments: [] } }),
  "POST /v1/projects/prj_9/transfer": () => json({ data: { ...offer, notified: 1 } }, 201),
  "GET /v1/orgs/org_1/transfers": () => json({ data: [offer] }),
  "DELETE /v1/transfers/trf_1": () => new Response(null, { status: 204 }),
  "GET /v1/orgs/org_1/notifications": () => json({ data: nots }),
  "PATCH /v1/orgs/org_1/alert-rules": () => json({ data: { rules: { ...nots.rules, "deployment.succeeded": ["nch_1", "email"] } } }),
  "POST /v1/orgs/org_1/notification-channels": (c) => json({ data: { id: "nch_2", kind: (c.body as { kind: string }).kind, status: "pending", label: null, ...((c.body as { kind: string }).kind === "telegram" ? { connect_url: "https://t.me/x?start=1" } : {}) } }, 201),
  "POST /v1/notification-channels/nch_1/test": () => json({ data: { queued: true } }, 202),
  "DELETE /v1/notification-channels/nch_1": () => new Response(null, { status: 204 }),
  "GET /v1/orgs/org_1/members": () => json({ data: { members: [{ id: "m1", name: "Dev", email: "dev@example.com", role: "owner", two_factor: true, last_active_at: "2026-12-27T10:00:00Z" }], invitations: [{ email: "new@example.com", role: "developer", expires_at: "2026-12-29T10:00:00Z" }] } }),
  "GET /v1/projects/prj_9/buckets": () => json({ data: [{ id: "bkt_1", name: "photos", public: true, public_url: "https://files.example", size_bytes: 3 * 1024 ** 2, status: "ready" }] }),
  "GET /v1/buckets/bkt_1/objects": (c) => json({ data: { prefix: c.query.get("prefix") ?? "", folders: ["a/"], objects: [{ key: "logo.png", size: 2048, last_modified: "2026-12-27T10:00:00Z" }], next_cursor: null } }),
  "POST /v1/buckets/bkt_1/objects/link": (c) => json({ data: { url: `https://store.test/${(c.body as { key: string }).key}`, method: (c.body as { upload?: boolean }).upload ? "PUT" : "GET", expires_at: "2026-12-27T10:15:00Z" } }, 201),
  "GET /logo.png": () => new Response("PNG"), "PUT /img/logo.png": () => new Response(null, { status: 200 }), "GET /missing.png": () => new Response("no", { status: 404 }),
  ...more,
});
const run = (args: string[], a: ReturnType<typeof api>, stdin?: string, f = folders()) => runIn(f, [...args, "--json"], a, TOKEN, stdin);

describe("the settings of a project from the CLI", () => {
  it("pause asks first, then says when the project would be deleted", async () => {
    const a = api();
    const k = await run(["pause", "--project", "my-app"], a);
    expect([k.code, k.out.error.code]).toEqual([2, "confirmation_required"]);
    expect(a.of("POST", "/v1/projects/prj_9/pause")).toHaveLength(0);
    expect((await run(["pause", "--project", "my-app", "--yes"], a)).out).toMatchObject({ project: "my-app", status: "paused", deletion_date: "2027-06-27" });
  });

  it("transfer asks first, sends the note, lists and withdraws", async () => {
    const a = api();
    expect((await run(["transfer", "maja@client.example", "--project", "my-app"], a)).code).toBe(2);
    expect(a.of("POST", "/v1/projects/prj_9/transfer")).toHaveLength(0);
    const r = await run(["transfer", "maja@client.example", "--project", "my-app", "--note", "It is yours", "--yes"], a);
    expect(r.out.transfer).toMatchObject({ id: "trf_1", accept_url: offer.accept_url });
    expect(a.of("POST", "/v1/projects/prj_9/transfer")[0]!.body).toEqual({ to: "maja@client.example", note: "It is yours" });
    expect((await run(["transfer", "list"], a)).out.transfers).toHaveLength(1);
    expect((await run(["transfer", "cancel", "trf_1"], a)).out).toEqual({ canceled: "trf_1" });
  });

  it("config shows the toml, applies a file, and a dry run changes nothing", async () => {
    const a = api(), f = folders();
    expect((await run(["config", "--project", "my-app"], a)).out.toml).toContain("my-app");
    // Redirected into figala.toml under an agent: the file holds TOML, not the JSON the other commands print there.
    const asAgent = await runIn(f, ["config", "show", "--project", "my-app"], a, { ...TOKEN, CLAUDECODE: "1" });
    expect(asAgent.stdout).toMatch(/^project = "my-app"/);
    expect((await run(["config", "apply", "--project", "my-app"], a, undefined, f)).out.error.code).toBe("config.file_missing");
    writeFileSync(join(f.dir, "live.toml"), "project = \"my-app\"\n");
    const d = await run(["config", "apply", "live.toml", "--dry-run", "--project", "my-app"], a, undefined, f);
    expect(d.out).toMatchObject({ dry_run: true, changes: ["web: port"] });
    expect(a.of("PUT", "/v1/projects/prj_9/config")[0]!.query.get("dry_run")).toBe("true");
    const r = await run(["config", "apply", "live.toml", "--project", "my-app"], a, undefined, f);
    expect(r.out.next_step).toContain("figala redeploy");
    expect(a.of("PUT", "/v1/projects/prj_9/config")[1]!.raw!.toString()).toBe("project = \"my-app\"\n");
  });

  it("notifications: the list, a switch moves the whole row, the webhook address only from stdin", async () => {
    const a = api();
    expect((await run(["notifications"], a)).out.channels).toHaveLength(1);
    const on = await run(["notifications", "on", "deployment.rolled_back", "--channel", "email"], a);
    expect(on.out).toMatchObject({ events: ["deployment.succeeded", "deployment.rolled_back"], channel: "email", enabled: true });
    await run(["notifications", "off", "deployment.failed", "--channel", "slack"], a);
    expect(a.of("PATCH", "/v1/orgs/org_1/alert-rules")[1]!.body).toEqual({ events: ["deployment.failed"], channel: "nch_1", enabled: false });
    expect((await run(["notifications", "connect", "slack"], a)).out.error.code).toBe("notification.url_from_stdin");
    await run(["notifications", "connect", "slack", "--stdin"], a, "https://hooks.slack.com/services/x\n");
    expect(a.of("POST", "/v1/orgs/org_1/notification-channels")[0]!.body).toEqual({ kind: "slack", url: "https://hooks.slack.com/services/x" });
    expect((await run(["notifications", "test", "slack"], a)).out).toEqual({ tested: "nch_1" });
    expect((await run(["notifications", "on", "no.such", "--channel", "email"], a)).out.error.code).toBe("notification.unknown_event");
    expect((await run(["notifications", "test", "discord"], a)).out.error.code).toBe("notification.channel_not_found");
  });

  it("members are read only", async () => {
    const r = await run(["members"], api());
    expect(r.out.members[0]).toMatchObject({ email: "dev@example.com", role: "owner" });
    expect(r.out.next_step).toContain("dashboard");
  });
});

const meter = (used: number, limit: number | null) => ({ used, limit });
const usage = { month: "2026-12", warning_ratio: 0.8, usage: [{ scope: "project", plan: "pro", project_name: "My app", project_slug: "my-app", build_minutes: meter(850, 1000), served_bytes: meter(2_500_000_000, 100_000_000_000), log_bytes: meter(1, null), mail: meter(0, 2000), database_bytes: meter(1024 ** 3, 5 * 1024 ** 3) }],
  free: { awake_hours: { used_hours: 12.34, limit_hours: 750, exhausted: false, resets_at: "2027-01-01T00:00:00.000Z" }, active_projects: meter(1, 3), paused_projects: 0 } };
const paid = { status: "active", plan_kind: "per_project", pending_start: null, pending_payment: null, overdue: null,
  billing: { name: "Kiss Anna", email: "anna@example.com" },
  subscription: { status: "active", interval: "month", currency: "eur", current_period_end: "2027-01-31T10:00:00.000Z", cancel_at: null, ended_at: null, pending_plan: null, items: [{ item: "pro", quantity: 1, interval: "month" }] },
  invoices: [{ number: "FIG-1", status: "paid", currency: "eur", total_gross: 1524, paid_at: "2026-12-31T10:00:00.000Z", pdf_url: "https://pay.example/secret" }] };

describe("usage and billing (read only)", () => {
  const more = { "GET /v1/orgs/org_1/usage": () => json({ data: usage }), "GET /v1/orgs/org_1/subscription": () => json({ data: paid }) };

  it("usage: the month against the limits, what is close to its limit, when it resets", async () => {
    const r = await run(["usage"], api(more));
    expect(r.code, JSON.stringify(r.out)).toBe(0);
    expect(r.out).toMatchObject({ month: "2026-12", resets_at: "2027-01-01T00:00:00.000Z", near_limit: ["my-app: build minutes at 85%"] });
    const t = (await runIn(folders(), ["usage"], api(more), TOKEN)).stdout;
    expect(t).toMatch(/850 of 1000/);
    expect(t).toMatch(/2\.5 GB of 100 GB/);
    expect(t).toMatch(/12\.3 of 750 awake hours/);
  });

  it("billing: what is paid for, the renewal, the page to cancel on; no personal data", async () => {
    const r = await run(["billing"], api(more));
    expect(r.out).toMatchObject({ plan: "pro", subscription: { renews_at: "2027-01-31T10:00:00.000Z", ends_at: null, items: [{ item: "pro", quantity: 1, interval: "month" }] }, last_invoice: { total: 15.24, currency: "EUR", status: "paid" } });
    expect(r.out.manage_url).toMatch(/\/szamlazas\?org=org_1&lap=szamlazas$/);
    expect(JSON.stringify(r.out)).not.toMatch(/Kiss|anna@|pay\.example/);
    const free = await run(["billing"], api({ ...more, "GET /v1/orgs/org_1/subscription": () => json({ data: { ...paid, status: "nincs", subscription: null, invoices: [] } }) }));
    expect(free.out).toMatchObject({ plan: "free", subscription: null, last_invoice: null });
  });

  it("billing with a token that may not read it: the page for the user, not a dead end", async () => {
    const r = await run(["billing"], api({ ...more, "GET /v1/orgs/org_1/subscription": () => json({ error: { code: "auth.token_not_allowed", message: "Billing cannot be reached with an API token." } }, 403) }));
    expect(r.code).not.toBe(0);
    expect(r.out.error).toMatchObject({ code: "auth.token_not_allowed", manage_url: expect.stringContaining("/szamlazas?org=org_1"), next_step: expect.stringContaining("figala login") });
  });
});

describe("no argument is dropped without a word", () => {
  it("pause, resume, status and open take the project's name; two different names are an error", async () => {
    const a = api();
    expect((await run(["pause", "my-app", "--yes"], a)).out).toMatchObject({ project: "my-app", status: "paused" });
    expect(a.of("POST", "/v1/projects/prj_9/pause")).toHaveLength(1);
    expect((await run(["resume", "my-app", "--no-wait"], a)).code).toBe(0);
    const k = await run(["pause", "my-app", "--project", "other", "--yes"], a);
    expect([k.code, k.stderr]).toEqual([2, expect.stringContaining("two projects: my-app and --project other")]);
    expect((await run(["pause", "nincs-ilyen", "--yes"], a)).code).not.toBe(0);
    expect(a.of("POST", "/v1/projects/prj_9/pause")).toHaveLength(1);
  });

  it("an argument that the command does not read is a usage error before anything is called", async () => {
    for (const [args, says] of [
      [["restart", "web"], /figala restart does not take "web"; for a service write --service web/],
      [["redeploy", "web"], /--service web/],
      [["logs", "web"], /for a service write --service web, for a build log --build web/],
      [["whoami", "x"], /does not take "x"\. Usage: figala whoami/],
      [["pause", "a", "b", "--yes"], /does not take "b"\. Usage/],
      [["services", "delete", "a", "b", "--yes"], /figala services delete does not take "b"\. Usage/],
      [["db", "delete", "a", "b", "--yes"], /figala db delete does not take "b"\. Usage/],
      [["domains", "remove", "a.com", "b.com", "--yes"], /does not take "b.com"/],
      [["job", "run", "web", "--", "node", "x.js"], /figala job run does not take "web"; for a service write --service web/],
      [["run", "web", "--", "npm", "start"], /figala run does not take "web"; for a service write --service web/],
      [["transfer", "my-app", "anna@example.com", "--yes"], /one receiver/],
    ] as const) {
      const a = api(), r = await run([...args], a);
      expect([args.join(" "), r.code]).toEqual([args.join(" "), 2]);
      expect(r.stderr).toMatch(says);
      expect(a.calls).toHaveLength(0);
    }
  });
});

describe("resume waits for the answer", () => {
  it("the platform's 503 is still starting, the app's own answer ends the wait; --no-wait returns at once", async () => {
    let n = 0;
    const a = api({ "GET /": () => (++n < 3 ? new Response("starting", { status: 503 }) : new Response("no such page", { status: 404 })) });
    const r = await run(["resume", "--project", "my-app"], a);
    expect(r.out).toMatchObject({ project: "my-app", awake: true, answers: true, status: 404, url: "https://my-app.figala.app" });
    expect([n, r.out.next_step]).toEqual([3, undefined]);
    const b = await run(["resume", "--project", "my-app", "--no-wait"], api());
    expect(b.out.answers).toBeUndefined();
    expect(b.out.next_step).toMatch(/still starting.*figala logs/);
  });
  it("an app that never answers: the command ends and says where to look", async () => {
    const r = await run(["resume", "--project", "my-app"], api({ "GET /": () => new Response("starting", { status: 503 }) }));
    expect([r.code, r.out.answers]).toEqual([0, false]);
    expect(r.out.next_step).toMatch(/figala status --project my-app/);
  });
});

describe("the files of a bucket", () => {
  it("lists a folder, downloads without overwriting, uploads into a folder", async () => {
    const a = api(), f = folders();
    expect((await run(["buckets", "files", "photos", "/img", "--project", "my-app"], a, undefined, f)).out).toMatchObject({ bucket: "photos", prefix: "img/", folders: ["a/"] });
    const g = await run(["buckets", "get", "photos", "logo.png", "--project", "my-app"], a, undefined, f);
    expect(g.code, JSON.stringify(g.out)).toBe(0);
    expect(readFileSync(join(f.dir, "logo.png"), "utf8")).toBe("PNG");
    expect((await run(["buckets", "get", "photos", "logo.png", "--project", "my-app"], a, undefined, f)).out.error.code).toBe("file.exists");
    expect((await run(["buckets", "get", "photos", "missing.png", "--project", "my-app"], a, undefined, f)).out.error.code).toBe("bucket.object_not_found");
    const p = await run(["buckets", "put", "photos", "logo.png", "img/", "--project", "my-app"], a, undefined, f);
    expect(p.out).toMatchObject({ bucket: "photos", key: "img/logo.png", bytes: 3, url: "https://files.example/img/logo.png" });
    const put = a.of("PUT", "/img/logo.png")[0]!;
    // The signed address goes to the storage: our token must not travel with it.
    expect([put.raw!.toString(), put.auth]).toEqual(["PNG", null]);
    // A public file is served with the type of the upload: without it an SVG or a stylesheet does not work on a page.
    expect(put.type).toBe("image/png");
    expect(["a/b.SVG", "site.css", "adat", "x.tar.gz"].map(typeOf)).toEqual(["image/svg+xml", "text/css; charset=utf-8", "application/octet-stream", "application/gzip"]);
  });
});

describe("manage_project (MCP)", () => {
  const tool = (a: ReturnType<typeof api>) => {
    const f = folders();
    const mk = (): Ctx => makeCtx({ env: { ...TOKEN, FIGALA_API_URL: API, FIGALA_CONFIG_DIR: f.cfg, FIGALA_NO_KEYCHAIN: "1" } as never, out: makeOut({ json: true, stdout: () => {}, stderr: () => {} }), interactive: false, cwd: f.dir, version: "0", fetch: a.f, sleep: async () => {} } as never);
    return (args: Record<string, unknown>) => toolHandlers(mk, { side: "remote" }).manage_project!({ project: "my-app", ...args }, {}) as Promise<Record<string, any>>;
  };

  it("every action reaches its endpoint", async () => {
    const a = api(), m = tool(a);
    expect((await m({ action: "read_config" })).toml).toContain("my-app");
    expect((await m({ action: "apply_config", toml: "project = \"my-app\"", dry_run: true })).next_step).toContain("Nothing was changed");
    expect(await m({ action: "pause" })).toMatchObject({ status: "paused" });
    expect(await m({ action: "resume" })).toMatchObject({ awake: true });
    expect(await m({ action: "rename", address: "New.figala.app" })).toMatchObject({ address: "new" });
    expect((await m({ action: "transfer", to: "maja@client.example" })).transfer.accept_url).toBe(offer.accept_url);
    expect((await m({ action: "transfers" })).transfers).toHaveLength(1);
    expect(await m({ action: "cancel_transfer", transfer_id: "trf_1" })).toEqual({ canceled: "trf_1" });
    expect((await m({ action: "files" })).objects).toHaveLength(1);
    expect(await m({ action: "file_link", key: "/logo.png" })).toMatchObject({ key: "logo.png", method: "GET" });
    expect((await m({ action: "notifications" })).email).toEqual({ recipients: 2 });
    expect((await m({ action: "set_notification", event: "deployment.succeeded", channel: "email", enabled: true })).goes_to).toContain("email");
    expect((await m({ action: "connect_channel" })).channel.connect_url).toContain("t.me");
    expect(await m({ action: "test_channel", channel: "slack" })).toMatchObject({ tested: "nch_1" });
    expect(await m({ action: "remove_channel", channel: "slack" })).toEqual({ removed: "nch_1" });
    expect((await m({ action: "members" })).members).toHaveLength(1);
  });

  it("sharing a database: the whole path, no password in any answer (D138)", async () => {
    const status = "ready", sh = { id: "sh_1", database: { id: "db_1", name: "db", project: { id: "prj_9", slug: "my-app", name: "My app" } }, project: { id: "prj_2", slug: "reports", name: "Reports" }, name: "my-app", access: "read",
  reference: "${{my-app.DATABASE_URL}}", variable: "MY_APP_DATABASE_URL", status, status_reason: null };
    const a = api({ "GET /v1/environments/env_9/databases": () => json({ data: [{ id: "db_1", name: "db", engine: "postgres", status: "ready" }] }),
      "POST /v1/databases/db_1/shares": () => json({ data: { ...sh, status: "creating" }, requires: "redeploy" }, 202), "GET /v1/databases/db_1/shares": () => json({ data: [sh] }),
      "GET /v1/projects/prj_9/shared-databases": () => json({ data: [] }), "DELETE /v1/databases/db_1/shares/sh_1": () => json({ data: sh, requires: "redeploy" }) }), m = tool(a);
    const r = await m({ action: "share_database", reader: "reports", share_name: "shop" });
    expect(a.of("POST", "/v1/databases/db_1/shares")[0]!.body).toEqual({ project: "reports", name: "shop" });
    expect(r.next_step).toContain("MY_APP_DATABASE_URL");
    const l = await m({ action: "shared_databases" });
    expect([l.shared_with, l.reads]).toEqual([[sh], []]);
    expect(await m({ action: "unshare_database", reader: "reports" })).toMatchObject({ stopped: "reports", database: "db" });
    expect(a.of("GET", "/v1/databases/db_1/shares/.*credentials")).toHaveLength(0);
    await expect(m({ action: "share_database" })).rejects.toMatchObject({ message: "share_database needs reader" });
  });

  it("a missing argument says which one", async () => {
    const m = tool(api());
    await expect(m({ action: "rename" })).rejects.toMatchObject({ message: "rename needs address" });
    await expect(m({ action: "set_notification", event: "deployment.failed", channel: "email" })).rejects.toMatchObject({ message: "set_notification needs enabled" });
  });
});
