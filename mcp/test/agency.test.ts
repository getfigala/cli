// The agency tools: listed only for an agency, under the same rules as the others, and what leaves by email needs confirm.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import * as z from "zod/v4";
import { AGENCY_TOOLS, buildServer, TOOLS, toolsFor } from "../src/index.ts";

describe("the agency tools", () => {
  it("15 more tools for an agency only; no name twice; the usual list does not change", () => {
    expect(AGENCY_TOOLS).toHaveLength(15);
    expect(toolsFor("local")).toHaveLength(40);
    expect(toolsFor("remote", { agency: false })).toHaveLength(39);
    expect(toolsFor("remote", { agency: true })).toHaveLength(54);
    const names = [...TOOLS, ...AGENCY_TOOLS].map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("every tool: a title, a description, an object schema, the hints; reading needs only read", () => {
    for (const t of AGENCY_TOOLS) {
      expect(t.name).toMatch(/^[a-z_]{3,40}$/);
      expect(t.title.length, t.name).toBeGreaterThan(3);
      expect(t.description.length, t.name).toBeGreaterThan(40);
      expect(t.description, t.name).not.toMatch(/[–—]/);
      expect((z.toJSONSchema(t.input) as { type?: string }).type, t.name).toBe("object");
      if (t.readOnly) expect(t.scope, t.name).toBe("read");
      if (t.destructive) expect(t.human, t.name).toBe(true);
    }
    // Ami töröl vagy felülír, azon ott a destructiveHint (a Claude könyvtárának szabálya); a hozzászólás csak hozzáad és lezár.
    expect(AGENCY_TOOLS.filter((t) => !t.readOnly && !t.overwrites && !t.destructive).map((t) => t.name)).toEqual(["manage_comment"]);
    expect(AGENCY_TOOLS.filter((t) => t.scope === "admin").map((t) => t.name).sort()).toEqual(["launch_project", "manage_agency"]);
  });

  it("the tools that email a client have confirm, and say that without it nothing is sent", () => {
    const out = AGENCY_TOOLS.filter((t) => t.openWorld);
    expect(out.map((t) => t.name).sort()).toEqual(["launch_project", "manage_report", "send_document"]);
    for (const t of out) {
      expect(Object.keys(t.input.shape), t.name).toContain("confirm");
      expect(t.description, t.name).toMatch(/without confirm/);
    }
  });

  it("the questions of what cannot be taken back; nothing is asked for the everyday actions", () => {
    const q = (name: string, args: Record<string, unknown>) => AGENCY_TOOLS.find((t) => t.name === name)!.confirm?.(args) ?? null;
    expect(q("manage_client", { action: "delete", client: "Anna" })).toMatch(/Anna.*30 days/);
    expect(q("manage_client", { action: "update", client: "Anna" })).toBeNull();
    expect(q("manage_agency", { action: "end_connection", organization: "anna" })).toMatch(/anna/);
    expect(q("manage_agency", { action: "update" })).toBeNull();
    expect(q("manage_document", { action: "create" })).toBeNull();
  });

  it("a client sees them, with the agency part of the instructions, only when the server is built for an agency", async () => {
    for (const agency of [true, false]) {
      const handler = createMcpHandler(async () => buildServer({ where: "remote", version: "0", agency, handlers: { whoami: async () => ({}), agency_overview: async () => ({ ok: true }), send_document: async () => ({}) } }));
      const c = new Client({ name: "t", version: "0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
      await c.connect(new StreamableHTTPClientTransport(new URL("http://mcp.test/mcp"), { fetch: (u, i) => handler.fetch(new Request(u, i)) }));
      const { tools } = await c.listTools();
      expect(tools.map((t) => t.name)).toEqual(agency ? ["whoami", "agency_overview", "send_document"] : ["whoami"]);
      expect(/Figala for Agencies/.test(c.getInstructions() ?? "")).toBe(agency);
      if (agency) expect(tools.find((t) => t.name === "send_document")!.annotations).toMatchObject({ openWorldHint: true, readOnlyHint: false });
      await c.close();
    }
  });
});
