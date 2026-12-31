// What the platform saw in a connected repository, in the words of the client: what was set up from it, and what is still missing.
// The answers of `git connect` (POST /v1/projects/{id}/repository, PUT /v1/services/{id}/source) and GET /v1/services/{id}/detect
// carry the same fields. An API older than 0.4.5 leaves them out; then nothing is claimed.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type ProjectSigns, signNotes } from "@figala/mcp/signs";
import type { Api } from "./api.ts";
import type { Ctx, Hint, Overview } from "./context.ts";
import { CliError } from "./output.ts";

export interface SeenSetup {
  detected?: ProjectSigns | null;
  /** The service is described by the repository's figala.toml: `config_file`, or `config` with what it changed. */
  config_file?: boolean;
  config?: unknown;
  database_url?: boolean;
  predeploy?: string | null;
  database_id?: string | null;
  database_error?: string | null;
}

/** What the code asks for and the service does not have, each with its fix. */
export function missingNotes(r: SeenSetup, client: "cli" | "mcp"): string[] {
  if (!r.detected) return [];
  const notes = signNotes(r.detected, { database_url: !!r.database_url, predeploy: r.predeploy ?? null, config_file: r.config_file ?? !!r.config }, client);
  return r.database_error ? [`The database could not be created: ${r.database_error}`, ...notes] : notes;
}

/** What the platform set up from the code, one sentence each. */
export function madeNotes(r: SeenSetup): string[] {
  const from = r.detected?.database?.from;
  return [...(r.database_id && !r.config ? [`A Postgres database is created for it${from ? ` (${from})` : ""}; its address is in DATABASE_URL.`] : []),
    ...(r.predeploy && !r.config ? [`Before each new version goes live, \`${r.predeploy}\` runs${r.detected?.migration?.command === r.predeploy ? ` (${r.detected.migration.from})` : ""}.`] : [])];
}

/** The same question about a service that is already there; null for an uploaded folder (the platform has no code to read). */
export async function seenSetup(api: Api, serviceId: string): Promise<SeenSetup | null> {
  const r = await api.request<SeenSetup>("GET", `/v1/services/${serviceId}/detect`).catch(() => null);
  return r?.data?.detected ? r.data : null;
}
export const missingSetupOf = async (api: Api, serviceId: string, client: "cli" | "mcp") => { const r = await seenSetup(api, serviceId); return r ? missingNotes(r, client) : []; };

/** What to do about a live app whose address answers with an error: the exact call when the code has a migration that nothing runs, else the platform's advice. */
export async function hintStep(api: Api, serviceId: string, hint: Hint, client: "cli" | "mcp"): Promise<string> {
  const exact = hint.status === null || hint.status >= 500 ? await missingSetupOf(api, serviceId, client) : [];
  return exact.length ? exact.join(" ") : hint.fix[0] ?? "";
}

/** `--predeploy none` (or an empty text) takes the command away. */
export const predeployValue = (v: string) => (/^(none)?$/i.test(v.trim()) ? null : v.trim());

/**
 * Sets the pre-deploy command of a service; the next deployment runs with it. The return value is a warning when a figala.toml describes
 * the service, because the file is applied with the next push or `figala deploy`, and what it does not say is taken away.
 */
export async function savePredeploy(ctx: Ctx, api: Api, serviceId: string, command: string | null, o: { localFile: boolean }): Promise<string | null> {
  await api.request("PATCH", `/v1/services/${serviceId}`, { body: { predeploy_cmd: command } });
  const file = (o.localFile && existsSync(join(ctx.root, "figala.toml"))) || !!(await seenSetup(api, serviceId))?.config_file;
  return !file ? null : command ? `figala.toml describes this service, and the next deployment from the file takes its value: write predeploy = ${JSON.stringify(command)} into the service there too.`
    : "figala.toml describes this service: if it has a predeploy line, take it out there too, or the next deployment from the file sets it again.";
}

/**
 * A service that was there before its repository. One that never ran is as good as new: it gets the database and the migration its code
 * asks for, like the service made from a repository. One that ran keeps its settings, and only what was asked for changes.
 */
export async function setUpConnected(ctx: Ctx, api: Api, svc: Overview["services"][number], r: SeenSetup, ask: { predeploy?: string | null | undefined; database?: boolean | undefined }): Promise<{ seen: SeenSetup; warning: string | null }> {
  const d = !svc.live_deployment_id && !svc.last_deployment && !r.config_file ? r.detected : null, seen: SeenSetup = {};
  if ((ask.database ?? !!d?.database) && !r.database_url) {
    try {
      const made = (await api.request<{ id: string }>("POST", `/v1/environments/${svc.environment_id}/databases`, { body: {} })).data;
      Object.assign(seen, { database_id: made.id, database_url: true });
    } catch (e) {
      // A database nobody asked for by name stops nothing: the app is connected without it, and the reason is said.
      if (ask.database || !(e instanceof CliError) || Number(e.data?.status ?? 0) >= 500) throw e;
      seen.database_error = e.message;
    }
  }
  // Without an address the migration could only fail, and the first deployment with it.
  const found = d?.migration?.sure && !r.predeploy && (r.database_url || seen.database_url) ? d.migration.command : undefined;
  const predeploy = ask.predeploy !== undefined ? ask.predeploy : found;
  const warning = predeploy === undefined ? null : await savePredeploy(ctx, api, svc.id, predeploy, { localFile: false });
  return { seen: { ...seen, ...(predeploy !== undefined ? { predeploy } : {}) }, warning };
}
