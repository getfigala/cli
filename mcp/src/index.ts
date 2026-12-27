// @figala/mcp: the Figala MCP tools, shared by the local server (figala mcp) and the remote one (mcp.figala.dev).
export { AGENCY_INSTRUCTIONS, AGENCY_TOOLS } from "./agency.ts";
export { INSTRUCTIONS, type Scope, type ToolDef, TOOLS, type Where } from "./tools.ts";
export { type BuildOptions, buildServer, type Handler, result, type ToolContext, toolError, toolsFor } from "./server.ts";
export { bovitmenyJegyzek, bovitmenyTelepites, WP_CLI, WP_TILTOTT, WpHiba, wpEllenoriz, wpModosit, wpParancs, wpVisszaallitas, type BovitmenyItelet } from "./wordpress.ts";
