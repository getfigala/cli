// The shared tools: the list (count, names, titles, hints, order), and the server with a real MCP client in both protocol
// eras over an in-process HTTP handler: structured results, tool errors with next_step, schema rejection, and the
// confirmation of a destructive call (input_required with elicitation; the client's own approval without it).
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import * as z from "zod/v4";
import { buildServer, type Handler, TOOLS, toolsFor } from "../src/index.ts";

describe("the tool list", () => {
  it("40 tools locally, 39 remotely (login is local), within the 40 of Cursor; valid unique names in a fixed order", () => {
    expect(toolsFor("local")).toHaveLength(40);
    expect(toolsFor("remote")).toHaveLength(39);
    const names = TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    for (const n of names) expect(n).toMatch(/^[a-z_]{3,40}$/);
    expect(names.slice(0, 3)).toEqual(["whoami", "login", "list_projects"]);
  });

  it("every tool: a title, a description, an object schema; read-only tools need only read; the destructive ones ask a person", () => {
    for (const t of TOOLS) {
      expect(t.title.length, t.name).toBeGreaterThan(3);
      expect(t.description.length, t.name).toBeGreaterThan(40);
      expect((z.toJSONSchema(t.input) as { type?: string }).type, t.name).toBe("object");
      // A csak olvasó eszköz read-et kér, kivéve az adat olvasását (05. fejezet: a query read módja deploy hatókörrel) és az
      // export állapotát (letöltési linkek a projekt minden adatához: admin); a 8. lépés átvétele igazította az API-hoz.
      const kivetel: Record<string, string> = { query_database: "deploy" };
      if (t.readOnly) expect(t.scope, t.name).toBe(kivetel[t.name] ?? "read");
      if (t.destructive) expect(t.human, t.name).toBe(true);
    }
    expect(TOOLS.filter((t) => t.human).map((t) => t.name).sort()).toEqual(["approve_preview", "rollback", "scale_service", "sleep_environment"]);
    // A Claude könyvtárának szabálya (review-criteria, 12-28): ami meglévő adatot ír felül vagy töröl, azon ott a destructiveHint.
    expect(TOOLS.filter((t) => t.overwrites).map((t) => t.name).sort()).toEqual(["connect_git", "mail_setup", "manage_project", "run_job", "set_env", "set_protection", "wordpress"]);
    // Fizetős projekt csak a felhasználó igenjével jön létre (a könyvtár szabályzata, 4.A): a leírás és a séma is mondja.
    const uj = TOOLS.find((t) => t.name === "create_project")!;
    expect(uj.description).toMatch(/next invoice.*confirm: true/);
    expect(Object.keys((z.toJSONSchema(uj.input) as { properties: object }).properties)).toContain("confirm");
    for (const t of TOOLS) if (t.readOnly) expect(!!t.overwrites || !!t.destructive, t.name).toBe(false);
  });
});

const calls: Array<{ name: string; args: unknown }> = [];
const handlers: Record<string, Handler> = {
  whoami: async () => ({ user: { email: "dev@example.com" }, organization: { slug: "dev" } }),
  rollback: async (args) => { calls.push({ name: "rollback", args }); return { status: "queued", rollback_of: args.deployment_id ?? "previous" }; },
  scale_service: async (args) => { calls.push({ name: "scale_service", args }); return { replicas: args.replicas }; },
  logs: async () => { throw Object.assign(new Error("no service web in project shop"), { data: { code: "service.not_found", next_step: "Services: api." } }); },
};

function connect(o: { era: "modern" | "legacy"; elicit?: "accept" | "decline" | null }) {
  const handler = createMcpHandler(() => buildServer({ where: "local", version: "0.0.0", handlers }));
  const transport = new StreamableHTTPClientTransport(new URL("http://local.test/mcp"), { fetch: (u, i) => handler.fetch(new Request(u, i)) });
  const c = new Client({ name: "test", version: "0" }, {
    ...(o.elicit ? { capabilities: { elicitation: { form: {} } } } : {}),
    versionNegotiation: { mode: o.era === "modern" ? { pin: "2026-07-28" } : "legacy" },
  });
  let asked = 0;
  if (o.elicit) c.setRequestHandler("elicitation/create", (async () => { asked++; return o.elicit === "accept" ? { action: "accept", content: { confirm: true } } : { action: "decline" }; }) as never);
  return { c, transport, asked: () => asked };
}
const text = (r: { content?: unknown }) => ((r.content as Array<{ text: string }>)[0]?.text ?? "");

describe("the server", () => {
  for (const era of ["modern", "legacy"] as const) {
    it(`${era}: only the tools with a handler, with title, hints and requiresUserInteraction; structured result; tool error with next_step`, async () => {
      const { c, transport } = connect({ era });
      await c.connect(transport);
      const { tools } = await c.listTools();
      expect(tools.map((t) => t.name)).toEqual(["whoami", "logs", "scale_service", "rollback"]);
      const rb = tools.find((t) => t.name === "rollback")!;
      expect(rb.annotations).toMatchObject({ title: "Roll back", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
      expect(rb._meta?.["anthropic/requiresUserInteraction"]).toBe(true);
      expect(tools.find((t) => t.name === "whoami")!.annotations).toMatchObject({ readOnlyHint: true });
      const w = await c.callTool({ name: "whoami", arguments: {} });
      expect(w.structuredContent).toEqual({ user: { email: "dev@example.com" }, organization: { slug: "dev" } });
      expect(JSON.parse(text(w))).toEqual(w.structuredContent);
      const e = await c.callTool({ name: "logs", arguments: {} });
      expect(e.isError).toBe(true);
      expect(JSON.parse(text(e)).error).toMatchObject({ message: "no service web in project shop", code: "service.not_found", next_step: "Services: api." });
      // An unknown parameter is an error with the right names; a tool without parameters accepts a client's dummy one.
      expect((tools.find((t) => t.name === "logs")!.inputSchema as { additionalProperties?: boolean }).additionalProperties).toBe(false);
      const typo = await c.callTool({ name: "logs", arguments: { service_name: "web" } });
      expect(typo.isError).toBe(true);
      expect(text(typo)).toMatch(/unknown parameter "service_name"; logs takes: .*service/);
      const bad = await c.callTool({ name: "logs", arguments: { limit: 9999 } });
      expect(bad.isError).toBe(true);
      expect(text(bad)).toMatch(/limit/);
      await c.close();
    });
  }

  it("modern with elicitation: a destructive call asks (input_required) and runs only after accept; a decline changes nothing", async () => {
    calls.length = 0;
    const yes = connect({ era: "modern", elicit: "accept" });
    await yes.c.connect(yes.transport);
    const r = await yes.c.callTool({ name: "rollback", arguments: { deployment_id: "dep_1" } });
    expect(r.isError).not.toBe(true);
    expect(yes.asked()).toBe(1);
    expect(calls).toEqual([{ name: "rollback", args: { deployment_id: "dep_1" } }]);
    const no = connect({ era: "modern", elicit: "decline" });
    await no.c.connect(no.transport);
    const d = await no.c.callTool({ name: "rollback", arguments: {} });
    expect(d.isError).toBe(true);
    expect(JSON.parse(text(d)).error.code).toBe("confirmation_declined");
    expect(calls).toHaveLength(1);
    // scale to 2 is not destructive: no question
    await yes.c.callTool({ name: "scale_service", arguments: { replicas: 2 } });
    expect(yes.asked()).toBe(1);
    await yes.c.close();
    await no.c.close();
  });

  it("without elicitation (and on stateless legacy HTTP) the client's own approval stands: the call runs", async () => {
    calls.length = 0;
    for (const era of ["modern", "legacy"] as const) {
      const { c, transport, asked } = connect({ era, elicit: null });
      await c.connect(transport);
      const r = await c.callTool({ name: "rollback", arguments: {} });
      expect(r.isError, era).not.toBe(true);
      expect(asked()).toBe(0);
      await c.close();
    }
    expect(calls).toHaveLength(2);
  });

  it("no tool waits past the clients' 60-second request limit (run_job and wordpress waited exactly 60 until 12-24)", () => {
    const waiting = TOOLS.map((t) => [t.name, (t.input as unknown as { shape: Record<string, { safeParse(v: unknown): { success: boolean; data?: unknown } }> }).shape.wait_seconds] as const).filter(([, w]) => w);
    expect(waiting.map(([n]) => n)).toEqual(expect.arrayContaining(["deployment_status", "database_status", "run_job", "wordpress"]));
    for (const [name, w] of waiting) {
      expect(w!.safeParse(51).success, name).toBe(false);
      expect(Number(w!.safeParse(undefined).data ?? 0), name).toBeLessThanOrEqual(50);
    }
  });
});
