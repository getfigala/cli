// The database tunnel on the CLI side against a real WebSocket server that checks the ticket and echoes: a ticket per
// connection, the ticket in the subprotocol, bytes both ways; db connect (the password only on request for agents),
// db shell (the password in the environment, the client's exit code), run (variables, the tunnel rewrite, no FIGALA_TOKEN).
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { rewriteForTunnels } from "../src/tunnel.ts";
import { fakeApi, folders, type Handler, json, runIn } from "./helpers.ts";

let wss: WebSocketServer;
let wsUrl: string;
const seenTickets: string[] = [];

beforeAll(async () => {
  wss = new WebSocketServer({ port: 0, host: "127.0.0.1", handleProtocols: (p) => (p.has("figala-tunnel.v1") ? "figala-tunnel.v1" : false) });
  await new Promise<void>((r) => wss.once("listening", () => r()));
  wsUrl = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/v1/tunnel`;
  wss.on("connection", (ws, req) => {
    seenTickets.push(String(req.headers["sec-websocket-protocol"]));
    ws.on("message", (d, binary) => { if (binary) ws.send(d, { binary: true }); });
  });
});
afterAll(() => new Promise<void>((r) => wss.close(() => r())));

let f: { cfg: string; dir: string };
let n = 0;
beforeEach(() => { f = folders(); writeFileSync(join(f.dir, "figala.toml"), 'project = "my-app"\n'); seenTickets.length = 0; n = 0; });

const cred = { user: "app_user", password: "pw-Secret_123", database: "app", internal_url: "x" };
const project = (extra: Record<string, Handler> = {}) => fakeApi({
  "GET /v1/projects": () => json({ data: [{ id: "prj_9", slug: "my-app", name: "my-app", plan: "pro", url: "u", status: "active" }], next_cursor: null }),
  "GET /v1/projects/prj_9": () => json({ data: { id: "prj_9", slug: "my-app", url: "u", environments: [{ id: "env_9", name: "production", kind: "production" }],
    services: [{ id: "svc_9", name: "web", type: "web", primary: true, urls: [], environment_id: "env_9", live_deployment_id: "dep_1", last_deployment: null }] } }),
  "GET /v1/environments/env_9/databases": () => json({ data: [{ id: "db_1", name: "db", engine: "postgres", status: "ready", internal_host: "pg-db-rw", port: 5432,
    pool: { enabled: true, host: "pg-db-pool", mode: "transaction" } }] }),
  "GET /v1/databases/db_1/credentials": () => json({ data: cred }),
  "POST /v1/databases/db_1/tunnel": () => json({ data: { url: "wss://api.figala.dev/v1/tunnel", protocol: "figala-tunnel.v1", ticket: `t${++n}.sig`, expires_at: "x",
    database: { id: "db_1", name: "db", engine: "postgres", port: 5432 } } }, 201),
  ...extra,
});
const ENV = { FIGALA_TOKEN: "fgl_abcdefghijklmnop", FIGALA_TUNNEL_URL: "" };

function roundtrip(port: number, payload: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const s = connect(port, "127.0.0.1");
    const got: Buffer[] = [];
    let len = 0;
    s.on("data", (d) => { got.push(d); len += d.length; if (len >= payload.length) { s.end(); resolve(Buffer.concat(got)); } });
    s.on("error", reject);
    s.write(payload);
  });
}

describe("tunnel", () => {
  it("rewrites the database addresses of the variables to the local ports", () => {
    const vars = { DATABASE_URL: "postgresql://u:p@pg-db-pool:5432/app", DATABASE_URL_DIRECT: "postgresql://u:p@pg-db-rw:5432/app", PGHOST: "pg-db-pool", PGPORT: "5432",
      REDIS_URL: "redis://u:p@valkey-cache:6379", REDIS_HOST: "valkey-cache", REDIS_PORT: "6379", OTHER: "pg-db-rw-not-a-host", PLAIN: "x" };
    expect(rewriteForTunnels(vars, [{ hosts: ["pg-db-rw", "pg-db-pool"], port: 5432, localPort: 41000 }, { hosts: ["valkey-cache"], port: 6379, localPort: 41001 }])).toEqual({
      DATABASE_URL: "postgresql://u:p@127.0.0.1:41000/app", DATABASE_URL_DIRECT: "postgresql://u:p@127.0.0.1:41000/app", PGHOST: "127.0.0.1", PGPORT: "41000",
      REDIS_URL: "redis://u:p@127.0.0.1:41001", REDIS_HOST: "127.0.0.1", REDIS_PORT: "41001", OTHER: "pg-db-rw-not-a-host", PLAIN: "x" });
  });

  it("db connect: a local port, a new ticket per connection in the subprotocol, bytes both ways; no password for an agent", async () => {
    let stop!: () => void;
    const stopped = new Promise<void>((r) => { stop = r; });
    let port = 0;
    const ready = new Promise<void>((r) => {
      const t = setInterval(() => { if (port) { clearInterval(t); r(); } }, 10);
    });
    const api = project();
    const running = runIn(f, ["--json", "db", "connect"], api, { ...ENV, FIGALA_TUNNEL_URL: wsUrl }, undefined, {
      stdout: (s) => { try { port = JSON.parse(s).port; } catch { /* not the result */ } }, stopped: () => stopped });
    await ready;
    const big = Buffer.alloc(2 * 1024 * 1024, 7);
    expect((await roundtrip(port, big)).equals(big)).toBe(true);
    expect((await roundtrip(port, Buffer.from("second"))).toString()).toBe("second");
    stop();
    const r = await running;
    expect(r.code).toBe(0);
    expect(r.out).toMatchObject({ host: "127.0.0.1", user: "app_user", url: `postgresql://app_user@127.0.0.1:${port}/app?sslmode=require` });
    expect(r.out.password).toBeUndefined();
    expect(r.stdout).not.toContain("pw-Secret_123");
    expect(seenTickets).toEqual(["figala-tunnel.v1, ticket.t1.sig", "figala-tunnel.v1, ticket.t2.sig"]);
    expect(api.of("POST", "/v1/databases/db_1/tunnel")).toHaveLength(2);
  });

  it("db shell: the client gets the tunnel through PG* variables, the password never on its command line; its exit code passes through", async () => {
    const bin = mkdtempSync(join(tmpdir(), "figala-bin-"));
    const outFile = join(bin, "out.txt");
    writeFileSync(join(bin, "psql"), `#!/bin/sh\necho "args:$*|host:$PGHOST|port:$PGPORT|user:$PGUSER|db:$PGDATABASE|ssl:$PGSSLMODE|pass:$PGPASSWORD|token:\${FIGALA_TOKEN:-none}" > ${outFile}\nexit 7\n`);
    chmodSync(join(bin, "psql"), 0o755);
    const r = await runIn(f, ["db", "shell", "--", "-c", "select 1"], project(), { ...ENV, FIGALA_TUNNEL_URL: wsUrl, PATH: `${bin}:${process.env.PATH}` });
    expect(r.code).toBe(7);
    const line = readFileSync(outFile, "utf8");
    expect(line).toMatch(/^args:-c select 1\|host:127\.0\.0\.1\|port:\d+\|user:app_user\|db:app\|ssl:require\|pass:pw-Secret_123\|token:none/);
  });

  it("db shell without a client: exit 2 with the next step", async () => {
    const r = await runIn(f, ["--json", "db", "shell"], project(), { ...ENV, FIGALA_TUNNEL_URL: wsUrl, PATH: mkdtempSync(join(tmpdir(), "figala-empty-")) });
    expect(r.code).toBe(2);
    expect(r.out.error).toMatchObject({ code: "db.client_missing", next_step: expect.stringMatching(/figala db query/) });
  });

  it("run: the command gets the variables with the database through a local tunnel, without FIGALA_TOKEN; its exit code passes through", async () => {
    const out = join(mkdtempSync(join(tmpdir(), "figala-run-")), "r.json");
    const api = project({ "GET /v1/services/svc_9/variables/resolved": () => json({ data: {
      variables: { DATABASE_URL: "postgresql://app_user:pw@pg-db-pool:5432/app", PGHOST: "pg-db-pool", PGPORT: "5432", API_KEY: "sk-1" }, secret_keys: ["API_KEY", "DATABASE_URL"] } }) });
    const script = `const net=require("net");const u=new URL(process.env.DATABASE_URL);const s=net.connect(Number(u.port),u.hostname);s.on("data",d=>{require("fs").writeFileSync(${JSON.stringify(out)},JSON.stringify({url:process.env.DATABASE_URL,host:process.env.PGHOST,port:process.env.PGPORT,key:process.env.API_KEY,token:process.env.FIGALA_TOKEN??null,echo:d.toString()}));s.end();process.exit(5)});s.write("ping")`;
    const r = await runIn(f, ["run", "--", process.execPath, "-e", script], api, { ...ENV, FIGALA_TUNNEL_URL: wsUrl, PATH: process.env.PATH ?? "" });
    expect(r.code).toBe(5);
    expect(existsSync(out)).toBe(true);
    const got = JSON.parse(readFileSync(out, "utf8"));
    expect(got).toMatchObject({ host: "127.0.0.1", key: "sk-1", token: null, echo: "ping" });
    expect(got.url).toMatch(/^postgresql:\/\/app_user:pw@127\.0\.0\.1:\d+\/app$/);
    expect(got.port).toBe(new URL(got.url).port);
    expect(r.stderr).toMatch(/tunnel: db → 127\.0\.0\.1:\d+/);
  });
});
