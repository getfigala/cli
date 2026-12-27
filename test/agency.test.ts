// Figala for Agencies in the CLI and the local MCP server against a fake API: which organization the calls go to, the tools
// of an agency in the list, registering, and that a name is enough to find things. (The commands and the tools on the real
// routes: apps/panel/test/ugynokseg-eszkozok.test.ts.)
import { beforeEach, describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeCtx } from "../src/context.ts";
import { localServer } from "../src/mcp.ts";
import { makeOut } from "../src/output.ts";
import { API, fakeApi, folders, type Handler, json, runIn } from "./helpers.ts";

const OAUTH = { FIGALA_TOKEN: "eyJ.jwt.x" }, TOKEN = { FIGALA_TOKEN: "fgl_abcdefghijklmnop" };
let f: { cfg: string; dir: string };
beforeEach(() => { f = folders(); });

const own = { id: "org_me", slug: "nora", role: "owner", agency: false }, studio = { id: "org_a", slug: "northlight", role: "owner", agency: true }, second = { id: "org_b", slug: "second", role: "developer", agency: true };
const me = (organizations: object[], client_organizations: object[] = []): Handler => () => json({ data: { user: { email: "n@x.eu" }, organization: null, organizations, client_organizations, auth: { type: "oauth", scopes: ["admin"] } } });
const client = (id: string, name: string, more: object = {}) => ({ id, name, email: `${id}@x.eu`, contact_name: null, stage: "client", currency: "EUR", projects: [], room: { enabled: true, url: `https://agencies.figala.dev/c/${id}` }, organization: null, ...more });
const agencyRoutes = (extra: Record<string, Handler> = {}) => fakeApi({ "GET /v1/me": me([own, studio]), "GET /v1/agency/clients": () => json({ data: [client("c1", "Anna's Bakery"), client("c2", "Anna Design"), client("c3", "Bolt")] }), "GET /v1/agency/projects": () => json({ data: [] }), ...extra });
const run = (args: string[], api: ReturnType<typeof fakeApi>, env: Record<string, string> = OAUTH) => runIn(f, ["--json", ...args], api, env);

describe("the organization of the call", () => {
  it("the only agency of the user is chosen by itself; a token needs no lookup and sends no header", async () => {
    const api = agencyRoutes();
    expect((await run(["clients"], api)).code).toBe(0);
    expect(api.of("GET", "/v1/agency/clients")[0]!.org).toBe("org_a");
    const t = agencyRoutes();
    await run(["clients"], t, TOKEN);
    expect(t.of("GET", "/v1/me")).toHaveLength(0);
    expect(t.of("GET", "/v1/agency/clients")[0]!.org).toBeNull();
  });

  it("in a folder linked to a client's organization the agency that looks after it", async () => {
    mkdirSync(join(f.dir, ".figala"), { recursive: true });
    writeFileSync(join(f.dir, ".figala", "project.json"), JSON.stringify({ project_id: "prj_1", org_id: "org_client", api: API }));
    const api = agencyRoutes({ "GET /v1/me": me([own, studio, second], [{ id: "org_client", slug: "anna", via_agency: { id: "org_b", slug: "second" } }]) });
    expect((await run(["clients"], api)).code).toBe(0);
    expect(api.of("GET", "/v1/agency/clients")[0]!.org).toBe("org_b");
  });

  it("two agencies and no choice, or none: it says what to do", async () => {
    expect((await run(["clients"], agencyRoutes({ "GET /v1/me": me([studio, second]) }))).out.error).toMatchObject({ code: "agency.choose", organizations: ["northlight", "second"] });
    expect((await run(["clients"], agencyRoutes({ "GET /v1/me": me([own]) }))).out.error).toMatchObject({ code: "agency.not_registered", next_step: expect.stringMatching(/figala agency register/) });
    expect((await run(["clients", "--org", "nora"], agencyRoutes())).out.error).toMatchObject({ code: "agency.not_registered", message: expect.stringMatching(/nora/) });
    const api = agencyRoutes({ "GET /v1/me": me([studio, second]) });
    await run(["clients", "--org", "second"], api);
    expect(api.of("GET", "/v1/agency/clients")[0]!.org).toBe("org_b");
  });

  it("a new project in the client's organization goes there with the header, with a token too", async () => {
    const card = { id: "ap_1", client: { id: "c1", name: "Anna's Bakery" }, project: { id: "prj_n", slug: "shop", name: "Shop" }, url: "https://shop.figala.app" };
    const api = agencyRoutes({ "GET /v1/agency/clients": () => json({ data: [client("c1", "Anna's Bakery", { organization: { id: "org_client", slug: "anna" } })] }), "POST /v1/projects": () => json({ data: { id: "prj_n" } }, 201), "GET /v1/agency/projects/prj_n": () => json({ data: card }) });
    const r = await run(["clients", "new-project", "anna", "Shop", "--slug", "shop", "--in-client-organization"], api, TOKEN);
    expect(r.out.project.id).toBe("ap_1");
    expect(api.of("POST", "/v1/projects")[0]).toMatchObject({ org: "org_client", body: { name: "Shop", slug: "shop" } });
  });
});

describe("commands", () => {
  it("register: a new organization unless --org names one (its slug is enough)", async () => {
    const w = { org_id: "org_n", slug: "northlight-studio", name: "Northlight Studio" };
    const api = agencyRoutes({ "POST /v1/agency": () => json({ data: w }, 201) });
    const r = await run(["agency", "register", "Northlight Studio", "--website", "northlight.eu"], api);
    expect(r.out).toMatchObject({ agency: w, next_step: expect.stringMatching(/orgs use northlight-studio/) });
    expect(api.of("POST", "/v1/agency")[0]).toMatchObject({ org: null, body: { name: "Northlight Studio", website: "northlight.eu" } });
    await run(["agency", "register", "Nora", "--org", "nora"], api);
    expect(api.of("POST", "/v1/agency")[1]!.body).toEqual({ name: "Nora", organization_id: "org_me" });
  });

  it("a part of the name finds one client; more than one, or deleting, needs the whole name or the id", async () => {
    const api = agencyRoutes({ "PATCH /v1/agency/clients/c3": () => json({ data: client("c3", "Bolt") }), "DELETE /v1/agency/clients/c3": () => new Response(null, { status: 204 }) });
    expect((await run(["clients", "edit", "bol", "--email", "x@y.eu"], api)).code).toBe(0);
    expect((await run(["clients", "edit", "anna", "--email", "x@y.eu"], api)).out.error).toMatchObject({ code: "agency.ambiguous", matches: ["Anna's Bakery (c1)", "Anna Design (c2)"] });
    expect((await run(["clients", "delete", "bol", "--yes"], api)).out.error.code).toBe("agency.not_found");
    expect((await run(["clients", "delete", "bolt", "--yes"], api)).out).toEqual({ deleted: "Bolt", id: "c3" });
  });

  it("an email that did not go out is said out loud, with the link", async () => {
    const d = { id: "d1", number: 4, title: "Offer", kind: "proposal", status: "draft", client: { id: "c1", name: "Anna" }, signers: [{ side: "client", name: "Anna", email: "a@x.eu", status: "pending" }], preview: { missing: [], unknown: [], placeholders: [], ready: true }, agency_signs: false };
    const api = agencyRoutes({ "GET /v1/agency/documents": () => json({ data: [d] }), "GET /v1/agency/documents/d1": () => json({ data: d }),
      "POST /v1/agency/documents/d1/send": () => json({ data: { url: "https://agencies.figala.dev/d/t", mails: [{ to: "a@x.eu", queued: false, reason: "address_suppressed" }], document: { ...d, status: "sent" } } }) });
    expect((await run(["documents", "send", "4", "--yes"], api)).out).toMatchObject({ url: "https://agencies.figala.dev/d/t", warning: expect.stringMatching(/a@x\.eu \(address_suppressed\)/) });
  });

  it("downloads never leave the folder, whatever name the server gives", async () => {
    const api = agencyRoutes({ "GET /v1/agency/export": () => new Response("PK", { headers: { "content-disposition": "attachment; filename*=UTF-8''..%2F..%2Fevil.zip" } }) });
    expect((await run(["agency", "export"], api)).out.saved).toBe(join(f.dir, "evil.zip"));
  });
});

describe("the local MCP server", () => {
  const tools = async (api: ReturnType<typeof fakeApi>, env: Record<string, string>) => {
    const mk = () => makeCtx({ env: { FIGALA_CONFIG_DIR: f.cfg, FIGALA_NO_KEYCHAIN: "1", FIGALA_API_URL: API, ...env }, out: makeOut({ json: true, stdout: () => {}, stderr: () => {} }), interactive: false, cwd: f.dir, version: "0", fetch: api.f, sleep: async () => {} });
    const h = createMcpHandler(() => localServer(mk, "0"));
    const c = new Client({ name: "t", version: "0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
    await c.connect(new StreamableHTTPClientTransport(new URL("http://local.test/mcp"), { fetch: (u, i) => h.fetch(new Request(u, i)) }));
    const n = (await c.listTools()).tools.length;
    await c.close();
    return n;
  };
  it("55 tools for an agency, 40 for everybody else, signed out, for a viewer, or when the API does not answer", async () => {
    expect(await tools(agencyRoutes(), OAUTH)).toBe(55);
    expect(await tools(agencyRoutes({ "GET /v1/me": me([own]) }), OAUTH)).toBe(40);
    expect(await tools(agencyRoutes({ "GET /v1/me": me([{ ...studio, role: "viewer" }]) }), OAUTH)).toBe(40);
    expect(await tools(agencyRoutes({ "GET /v1/me": () => json({ error: { message: "down" } }, 503) }), OAUTH)).toBe(40);
    expect(await tools(agencyRoutes(), {})).toBe(40);
  });
});
