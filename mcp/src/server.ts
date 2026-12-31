// One factory for both servers: registers the tools of one side (local or remote) with their handlers, and does what is the
// same everywhere: the hints, the confirmation of destructive calls (input_required where the client can answer it, else the
// client's own approval), the result (structuredContent and the same JSON as text), and errors as tool errors with the
// next step (never a stack trace).
import {
  acceptedContent, type AuthInfo, CLIENT_CAPABILITIES_META_KEY, type CallToolResult, type ClientCapabilities, type InputRequiredResult,
  inputRequired, inputResponse, McpServer, requireScopes,
} from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { AGENCY_INSTRUCTIONS, AGENCY_TOOLS } from "./agency.ts";
import { INSTRUCTIONS, type ToolDef, TOOLS, type Where } from "./tools.ts";

export interface ToolContext { authInfo?: AuthInfo | undefined; signal?: AbortSignal | undefined }
export type Handler = (args: any, ctx: ToolContext) => Promise<Record<string, unknown>>;

export interface BuildOptions {
  where: Where;
  version: string;
  handlers: Partial<Record<string, Handler>>;
  /** Remote: the verified token; each tool then asks for its scope (403 insufficient_scope before the handler runs). */
  authInfo?: AuthInfo;
  /** The organization is an agency (Figala for Agencies): its tools are listed too. */
  agency?: boolean;
}

/**
 * The input schema with a closed list of parameters: an unknown one is an error that names the right ones, instead of being dropped (F-12:
 * validate_config with `content` looked for a file, because the parameter is `config`). A tool without parameters stays open: some
 * clients send a dummy one there.
 */
const closed = (def: ToolDef): z.ZodObject => {
  const names = Object.keys(def.input.shape);
  return names.length ? z.strictObject(def.input.shape, { error: (i) => i.code === "unrecognized_keys"
    ? `unknown parameter ${(i as unknown as { keys: string[] }).keys.map((k) => `"${k}"`).join(", ")}; ${def.name} takes: ${names.join(", ")}` : undefined }) : def.input;
};

const confirmSchema = z.object({ confirm: z.boolean().meta({ title: "Yes, go ahead" }) });

/** An error from a handler as a tool error: the message, and its data (code, next_step, links) when it has some. */
export function toolError(e: unknown): CallToolResult {
  const err = e as { message?: string; data?: Record<string, unknown> };
  const body = { error: { message: err?.message ?? String(e), ...(err?.data && typeof err.data === "object" ? err.data : {}) } };
  return { isError: true, content: [{ type: "text", text: JSON.stringify(body) }] };
}

export const result = (data: Record<string, unknown>): CallToolResult =>
  ({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });

export function toolsFor(where: Where, o: { agency?: boolean | undefined } = {}): ToolDef[] {
  return [...TOOLS, ...(o.agency ? AGENCY_TOOLS : [])].filter((t) => !t.only || t.only === where);
}

export function buildServer(o: BuildOptions): McpServer {
  const server = new McpServer({ name: "figala", version: o.version }, { instructions: o.agency ? `${INSTRUCTIONS} ${AGENCY_INSTRUCTIONS}` : INSTRUCTIONS });
  for (const def of toolsFor(o.where, { agency: o.agency })) {
    const handler = o.handlers[def.name];
    if (!handler) continue;
    server.registerTool(def.name, {
      title: def.title,
      description: def.description,
      inputSchema: closed(def),
      annotations: { title: def.title, readOnlyHint: def.readOnly, ...(def.readOnly ? {} : { destructiveHint: !!def.destructive || !!def.overwrites }),
        ...(def.idempotent ? { idempotentHint: true } : {}), openWorldHint: !!def.openWorld },
      ...(def.human ? { _meta: { "anthropic/requiresUserInteraction": true } } : {}),
      ...(o.authInfo ? { scopeChallenge: requireScopes(def.scope) } : {}),
    }, (async (args: Record<string, unknown>, ctx: any): Promise<CallToolResult | InputRequiredResult> => {
      const question = def.confirm?.(args) ?? null;
      if (question) {
        // Where the client can answer (elicitation), ask; where it cannot (stateless 2025-era HTTP), the client's own
        // approval stands (destructiveHint, requiresUserInteraction).
        const envelope = ctx.mcpReq?.envelope as Record<string, unknown> | undefined;
        const caps = (envelope?.[CLIENT_CAPABILITIES_META_KEY] as ClientCapabilities | undefined) ?? server.server.getClientCapabilities();
        if (caps?.elicitation) {
          const view = inputResponse(ctx.mcpReq.inputResponses, "confirm");
          if (view.kind === "elicit" && view.action !== "accept") {
            return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: { message: "The user did not confirm; nothing changed.", code: "confirmation_declined" } }) }] };
          }
          const ok = acceptedContent(ctx.mcpReq.inputResponses, "confirm", confirmSchema);
          if (ok?.confirm !== true) {
            return inputRequired({ inputRequests: { confirm: inputRequired.elicit({ message: question, requestedSchema: confirmSchema }) } });
          }
        }
      }
      try {
        return result(await handler(args, { authInfo: ctx.http?.authInfo ?? o.authInfo, signal: ctx.mcpReq?.signal }));
      } catch (e) {
        return toolError(e);
      }
    }) as never);
  }
  return server;
}
