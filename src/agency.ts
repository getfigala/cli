// Figala for Agencies on the client side: which organization is the agency, and finding a client, a project, a document, a
// version, a report, a template or a form by the name a person would say. The commands (`figala agency`, `clients`, `share`,
// `launch`, `documents`) and the MCP tools both work through these functions, so they behave the same.
//
// What goes out to a client by email is prepared first (`…Preview`): who gets it, what it says, and what is still missing.
// It is sent only after a confirmation (--yes, or confirm: true).
import { type Api } from "./api.ts";
import { type Ctx, findProject, inOrg, type ProjectSummary, signedIn, tomlProject } from "./context.ts";
import { suggestProjectName } from "./detect.ts";
import { CliError, EXIT } from "./output.ts";

export type A = Record<string, any>;

const notAgency = (org?: string) => new CliError(org ? `the organization ${org} is not registered as an agency` : "you have no agency workspace", EXIT.error, { code: "agency.not_registered",
  next_step: "Register it: `figala agency register <name>`, or the Agency page of the dashboard. It is free." });

/**
 * The API in the agency's organization. An API token (and the remote MCP) has one organization; with OAuth it is the chosen
 * one, or the agency that looks after the client's organization this folder is linked to, or the only agency of the user.
 */
export async function agencyApi(ctx: Ctx): Promise<Api> {
  const api = await signedIn(ctx);
  if (api.auth.kind !== "oauth") return api;
  const me = (await api.request<A>("GET", "/v1/me", { noOrg: true })).data;
  const mine = ((me?.organizations ?? []) as A[]).filter((o) => o.agency === true);
  const is = (o: A) => o.id === api.auth.org || o.slug === api.auth.org;
  const via = ((me?.client_organizations ?? []) as A[]).find(is)?.via_agency?.id as string | undefined;
  const chosen = mine.find(is)?.id ?? via;
  if (chosen) return inOrg(api, chosen);
  const named = ctx.orgFlag ?? ctx.env.FIGALA_ORG;
  if (named) throw notAgency(named);
  if (mine.length === 1) return inOrg(api, mine[0]!.id);
  if (!mine.length) throw notAgency();
  throw new CliError("which agency? you belong to more than one", EXIT.usage, { code: "agency.choose", organizations: mine.map((o) => o.slug), next_step: "Pass --org <id>, or set the default with `figala orgs use <slug>`." });
}

/** Whether the signed-in user (or the token) works in an agency: the MCP server lists the agency tools then. */
export async function isAgency(ctx: Ctx): Promise<boolean> {
  const api = await ctx.api();
  if (api.auth.kind !== "oauth" && api.auth.kind !== "api_token") return false;
  const me = (await api.request<A>("GET", "/v1/me", { noOrg: true })).data;
  return ((me?.organizations ?? []) as A[]).some((o) => o.agency === true && o.role !== "viewer");
}

// --- finding things ----------------------------------------------------------------------------------------------------------

interface Find<T> { what: string; ids: (x: T) => Array<string | number | null | undefined>; names: (x: T) => Array<string | null | undefined>; label: (x: T) => string; list: string }

/** One item by id or exact name, else by a unique part of the name (not for deleting: `exact`). */
function pick<T>(items: T[], key: string, f: Find<T>, exact = false): T {
  const k = key.trim().toLowerCase();
  const same = (v: string | number | null | undefined) => v !== null && v !== undefined && String(v).toLowerCase() === k;
  let hits = items.filter((x) => f.ids(x).some(same));
  if (!hits.length) hits = items.filter((x) => f.names(x).some(same));
  if (!hits.length && !exact && k.length >= 2) hits = items.filter((x) => f.names(x).some((v) => v?.toLowerCase().includes(k)));
  if (hits.length === 1) return hits[0]!;
  const code = hits.length ? "agency.ambiguous" : "agency.not_found";
  const some = (hits.length ? hits : items).slice(0, 20).map(f.label);
  throw new CliError(hits.length ? `${hits.length} ${f.what}s match ${key}` : `no ${f.what} ${key}`, hits.length ? EXIT.usage : EXIT.error,
    { code, matches: some, next_step: hits.length ? "Pass the id, or the full name." : `List them with ${f.list}.` });
}

export async function findClient(api: Api, key: string, o: { deleted?: boolean; exact?: boolean } = {}): Promise<A> {
  const all = (await api.request<A[]>("GET", "/v1/agency/clients", { query: { deleted: o.deleted ? "true" : undefined } })).data ?? [];
  return pick(all, key, { what: "client", ids: (c) => [c.id, c.organization?.id, c.organization?.slug], names: (c) => [c.name, c.email, c.contact_name, c.legal_name], label: (c) => `${c.name} (${c.id})`,
    list: "`figala clients` (list_clients)" }, o.exact);
}

/** A client project by slug, name or id; without a key the one this folder is linked to. */
export async function findProjectOf(ctx: Ctx, api: Api, key?: string, o: { exact?: boolean } = {}): Promise<A> {
  const all = (await api.request<A[]>("GET", "/v1/agency/projects")).data ?? [];
  const k = key ?? ctx.link?.project_id ?? tomlProject(ctx.root);
  if (!k) throw new CliError("which project?", EXIT.usage, { code: "project.unknown", projects: all.slice(0, 20).map((p) => p.project.slug), next_step: "Pass project (its slug; list_client_projects lists them), or run the command in a folder linked to it." });
  return pick(all, k, { what: "client project", ids: (p) => [p.id, p.project.id, p.project.slug], names: (p) => [p.project.name], label: (p) => `${p.project.slug} (${p.client.name})`,
    list: "`figala clients projects` (list_client_projects); a project of your own is assigned with `figala clients assign` (manage_client_project)" }, o.exact);
}

/** Any project of the agency, a client's or not (to assign it, or as the agency's own site). */
export async function findOwnProject(api: Api, key: string): Promise<ProjectSummary> {
  const p = await findProject(api, key);
  if (!p) throw new CliError(`no project ${key}`, EXIT.error, { code: "project.not_found", next_step: "List them with `figala projects` (list_projects)." });
  return p;
}

export async function findDocument(api: Api, key: string, exact = false): Promise<A> {
  const all = (await api.request<A[]>("GET", "/v1/agency/documents")).data ?? [];
  return pick(all, key.replace(/^#/, ""), { what: "document", ids: (d) => [d.id, d.number], names: (d) => [d.title], label: (d) => `#${d.number} ${d.title} (${d.client?.name ?? "no client"}, ${d.status})`, list: "`figala documents` (list_documents)" }, exact);
}
export const readDocument = async (api: Api, id: string) => (await api.request<A>("GET", `/v1/agency/documents/${id}`)).data;

export async function templates(api: Api): Promise<{ templates: A[]; variables: A[] }> {
  const r = await api.request<A[]>("GET", "/v1/agency/templates");
  return { templates: r.data ?? [], variables: r.body?.variables ?? [] };
}
export async function findTemplate(api: Api, key: string, exact = false): Promise<A> {
  return pick((await templates(api)).templates, key, { what: "template", ids: (t) => [t.id], names: (t) => [t.name], label: (t) => `${t.name} (${t.id})`, list: "`figala documents templates` (list_documents with templates: true)" }, exact);
}
export async function findForm(api: Api, key: string, exact = false): Promise<A> {
  const all = (await api.request<A[]>("GET", "/v1/agency/forms")).data ?? [];
  return pick(all, key, { what: "form", ids: (f) => [f.id], names: (f) => [f.name, f.title], label: (f) => `${f.name} (${f.id})`, list: "`figala agency forms` (agency_overview, view forms)" }, exact);
}
/** A version of the project by number or id. */
export async function findVersion(api: Api, projectId: string, key: string): Promise<A> {
  const all = (await api.request<A[]>("GET", `/v1/agency/projects/${projectId}/versions`)).data ?? [];
  return pick(all, key.replace(/^[#v]/i, ""), { what: "version", ids: (v) => [v.id, v.number], names: (v) => [v.name], label: (v) => `${v.number} ${v.name}`, list: "`figala share list` (list_client_projects with project)" });
}
/** A report by id, or by project and month. */
export async function findReport(ctx: Ctx, api: Api, o: { report?: string | undefined; project?: string | undefined; month?: string | undefined }): Promise<A> {
  if (o.report) return (await api.request<A>("GET", `/v1/agency/reports/${encodeURIComponent(o.report)}`)).data;
  const p = await findProjectOf(ctx, api, o.project);
  const list = (await api.request<A[]>("GET", "/v1/agency/reports", { query: { agency_project_id: p.id, month: o.month } })).data ?? [];
  if (!list[0]) throw new CliError(`no report of ${p.project.slug}${o.month ? ` for ${o.month}` : ""}`, EXIT.error, { code: "agency.not_found", next_step: "Make it first: `figala agency reports create` (manage_report create)." });
  return list[0];
}
export const lastMonth = (now = new Date()) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);

// --- what the commands and the tools share --------------------------------------------------------------------------------------

/** The body without the missing fields; null stays (it clears a value). */
export const given = (o: A): A => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
const CLIENT_FIELDS = ["name", "contact_name", "email", "phone", "website", "legal_name", "address", "country", "tax_id", "stage", "lost_reason", "currency", "value_once_cents", "value_monthly_cents", "next_step", "next_step_on", "room_enabled"];
export const clientBody = (a: A): A => given(Object.fromEntries(CLIENT_FIELDS.map((k) => [k, a[k]])));
const usage = (message: string, next_step: string) => new CliError(message, EXIT.usage, { code: "agency.missing_argument", next_step });
export const need = <T>(v: T | undefined | null, name: string, where: string): T => {
  if (v === undefined || v === null || v === "") throw usage(`${name} is required for ${where}`, `Call it again with ${name}.`);
  return v;
};

/** A new project for the client in the agency's organization, or (a connected client) in the client's own. */
export async function createClientProject(api: Api, a: { client: string; name: string; slug?: string | undefined; due_on?: string | null | undefined; in_client_organization?: boolean | undefined }): Promise<A> {
  const c = await findClient(api, a.client);
  const slug = a.slug ?? suggestProjectName(a.name);
  if (!slug) throw new CliError("cannot derive a slug from the name", EXIT.usage, { code: "project.invalid_slug", next_step: "Pass slug: 3-24 characters [a-z0-9-]." });
  if (!a.in_client_organization) return (await api.request<A>("POST", "/v1/agency/projects", { body: given({ client_id: c.id, name: a.name, slug, due_on: a.due_on }) })).data;
  if (!c.organization) throw new CliError(`${c.name} has no connected organization yet`, EXIT.error, { code: "agency.invalid_state", next_step: "Create it in your own organization (without in_client_organization); the launch moves it to the client." });
  // The card of the client gets the project by itself; the plan is free, or the shared allowance of a Business organization: only the client orders a plan.
  const p = (await inOrg(api, c.organization.id).request<A>("POST", "/v1/projects", { body: { name: a.name, slug } })).data;
  const card = (await api.request<A>("GET", `/v1/agency/projects/${p.id}`)).data;
  return a.due_on === undefined ? card : (await api.request<A>("PATCH", `/v1/agency/projects/${card.id}`, { body: { due_on: a.due_on } })).data;
}

/** Shares what is live now as a version; the client sees it in the room. */
export async function shareVersion(ctx: Ctx, api: Api, a: { project?: string | undefined; name: string; note?: string | null | undefined }): Promise<A> {
  const p = await findProjectOf(ctx, api, a.project);
  const v = (await api.request<A>("POST", `/v1/agency/projects/${p.id}/versions`, { body: given({ name: a.name, note: a.note }) })).data;
  return { project: p.project.slug, ...v, next_step: v.room_url ? "Give the user room_url for the client: no email went out." : "The client room is closed: open it to show the version (manage_client update with room_enabled: true, or `figala clients room --open`)." };
}
export async function presentVersion(ctx: Ctx, api: Api, a: { project?: string | undefined; version: string }): Promise<A> {
  const p = await findProjectOf(ctx, api, a.project);
  const v = await findVersion(api, p.id, a.version);
  const r = (await api.request<A>("POST", `/v1/agency/versions/${v.id}/present`)).data;
  return { project: p.project.slug, number: v.number, name: v.name, ...r, ...(r.already_live ? { next_step: "This version is live already; the client room marks it as the one presented." }
    : r.migration_between ? { warning: "The database has migrated since this version and does not go back: open the site and check it before you show it." } : {}) };
}

/** The signers of the call, else those of the draft. */
export async function sendPreview(api: Api, id: string, a: { action: "send" | "remind" | "void"; signers?: A[] | undefined; message?: string | null | undefined; link_only?: boolean | undefined }): Promise<A> {
  const d = await readDocument(api, id);
  const clients = ((a.signers ?? (d.signers as A[]).filter((s) => s.side === "client")) as A[]).filter((s) => a.action !== "remind" || s.status !== "signed");
  const missing = { variables: d.preview.missing, unknown_variables: d.preview.unknown, placeholders: d.preview.placeholders, ...(clients.length ? {} : { signers: "the client has no contact with an email: pass signers, or add them to the client" }) };
  const ready = a.action !== "send" || (!d.preview.missing.length && !d.preview.unknown.length && !d.preview.placeholders.length && clients.length > 0);
  return {
    action: a.action, document: { number: d.number, kind: d.kind, title: d.title, status: d.status, client: d.client?.name ?? null, price_once_cents: d.price_once_cents, price_monthly_cents: d.price_monthly_cents, currency: d.currency, valid_until: d.valid_until },
    ...(a.action === "void" ? {} : { to: a.link_only ? [] : clients.map((s) => ({ name: s.name, email: s.email })), message: a.message === undefined ? d.message : a.message }),
    ...(a.action === "send" ? { agency_signs: d.agency_signs, ready, ...(ready ? {} : { missing }) } : {}),
  };
}
export async function sendDocument(api: Api, id: string, a: { action: "send" | "remind" | "void"; signers?: A[] | undefined; message?: string | null | undefined; link_only?: boolean | undefined }): Promise<A> {
  if (a.action === "void") { const d = (await api.request<A>("POST", `/v1/agency/documents/${id}/void`)).data; return { number: d.number, title: d.title, status: d.status }; }
  if (a.action === "remind") return (await api.request<A>("POST", `/v1/agency/documents/${id}/remind`)).data;
  const r = (await api.request<A>("POST", `/v1/agency/documents/${id}/send`, { body: given({ signers: a.signers, message: a.message, send_email: a.link_only ? false : undefined }) })).data;
  return { number: r.document.number, title: r.document.title, status: r.document.status, url: r.url, mails: r.mails, ...undelivered(r.mails),
    ...(a.link_only ? { next_step: "Give the user url for the client: no email went out." } : r.document.agency_signs ? { next_step: "When the client has signed, a person of the agency signs it in the dashboard." } : {}) };
}
/** An address on the suppression list gets nothing: the user passes the link on. */
const undelivered = (mails: A[] | A | null | undefined): A => {
  const no = (Array.isArray(mails) ? mails : mails ? [mails] : []).filter((m) => !m.queued);
  return no.length ? { warning: `No email went to ${no.map((m) => `${m.to} (${m.reason})`).join(", ")}: give the client the link, or correct the address.` } : {};
};

/** What the launch would send, and what is still open on the checklist. */
export async function launchPreview(ctx: Ctx, api: Api, a: { project?: string | undefined; email?: string | undefined; message?: string | null | undefined; link_only?: boolean | undefined }): Promise<A> {
  const p = await findProjectOf(ctx, api, a.project);
  const l = (await api.request<A>("GET", `/v1/agency/projects/${p.id}/launch`)).data;
  const open = (l.checklist.items as A[]).filter((i) => i.state === "open").map((i) => ({ title: i.title, detail: i.detail }));
  const to = a.email ?? l.suggested_email ?? null;
  return { id: p.id, project: p.project.slug, client: p.client.name, phase: p.phase, to: a.link_only ? null : to, ...(a.message ? { message: a.message } : {}),
    checklist: { done: l.checklist.done, total: l.checklist.total, open }, invitation: l.launch ? { status: l.launch.status, email: l.launch.email, url: l.launch.url, expires_at: l.launch.expires_at } : null,
    ...(to || a.link_only ? {} : { missing: "The client has no email address: pass email, or add it to the client." }) };
}
export async function sendLaunch(api: Api, id: string, a: { email?: string | undefined; message?: string | null | undefined; link_only?: boolean | undefined }): Promise<A> {
  const r = (await api.request<A>("POST", `/v1/agency/projects/${id}/launch`, { body: given({ email: a.email, message: a.message, send_email: a.link_only ? false : undefined }) })).data;
  return { ...r, ...undelivered(r.mail), next_step: "The client opens the link, chooses an organization and orders the Pro plan (a Business organization uses its shared allowance); then the project moves there and the phase becomes live. Until then it runs on as it is." };
}

/** The report's recipient and its content before sending. */
export async function reportPreview(api: Api, r: A): Promise<A> {
  const c = await findClient(api, r.client.id);
  return { id: r.id, project: r.project, month: r.month, status: r.status, client: r.client.name, to: c.email, note: r.note, data: r.data, ...(c.email ? {} : { missing: "The client has no email address: add it to the client." }) };
}

/** Uploads a file to the workspace (PDF, PNG, JPEG or WebP, 5 MB at most). */
export const uploadFile = async (api: Api, f: { name: string; bytes: Uint8Array }, clientId?: string): Promise<A> =>
  (await api.request<A>("POST", "/v1/agency/files", { raw: f.bytes, query: { name: f.name, client_id: clientId } })).data;

/** Ends the connection with a client's organization (its exact slug or id). */
export async function endConnection(api: Api, org: string): Promise<A> {
  const l = ((await api.request<A[]>("GET", "/v1/agency/links")).data ?? []).find((x) => !x.ended_at && (x.organization.slug === org || x.organization.id === org));
  if (!l) throw new CliError(`no live connection with ${org}`, EXIT.error, { code: "agency.not_found", next_step: "List them with `figala agency connections` (agency_overview, view connections)." });
  await api.request("DELETE", `/v1/agency/links/${l.organization.id}`, { query: { confirm: l.organization.slug } });
  return { ended: l.organization.slug, next_step: "The agency can no longer open that organization's projects; they keep running, and the client got an email." };
}

// --- short forms (a list for a person or for an agent's context) -----------------------------------------------------------------

export const clientRow = (c: A) => given({ id: c.id, name: c.name, stage: c.stage, contact_name: c.contact_name ?? undefined, email: c.email, currency: c.value_once_cents || c.value_monthly_cents ? c.currency : undefined,
  value_once_cents: c.value_once_cents ?? undefined, value_monthly_cents: c.value_monthly_cents ?? undefined, next_step: c.next_step ?? undefined, next_step_on: c.next_step_on ?? undefined,
  projects: (c.projects as A[]).map((p) => ({ slug: p.slug, name: p.name, phase: p.phase })), open_comments: c.open_comments || undefined, open_requests: c.open_requests || undefined, open_tasks: c.open_tasks || undefined,
  waiting_documents: c.waiting_documents || undefined, room_url: c.room.enabled ? c.room.url : null, organization: c.organization?.slug });
export const projectRow = (p: A) => given({ id: p.id, slug: p.project.slug, name: p.project.name, client: p.client.name, phase: p.phase, due_on: p.due_on ?? undefined, plan: p.project.plan, url: p.url,
  in_client_organization: p.project.in_client_organization || undefined, latest_version: p.latest_version ? { number: p.latest_version.number, name: p.latest_version.name, status: p.latest_version.status } : null,
  open_comments: p.open_comments, last_deployment: p.last_deployment ? { id: p.last_deployment.id, status: p.last_deployment.status } : null, failed_build: p.failed_build ?? undefined, launch: p.launch ? { status: p.launch.status, email: p.launch.email } : undefined });
export const documentRow = (d: A) => given({ id: d.id, number: d.number, kind: d.kind, title: d.title, client: d.client?.name ?? null, status: d.status, waiting_for: d.waiting_for ?? undefined, valid_until: d.valid_until ?? undefined, ends_on: d.ends_on ?? undefined,
  currency: d.currency, price_once_cents: d.price_once_cents || undefined, price_monthly_cents: d.price_monthly_cents || undefined, signers: (d.signers as A[]).map((s) => ({ name: s.name, email: s.email, side: s.side, status: s.status })), url: d.url ?? undefined, decline_reason: d.decline_reason ?? undefined });
export const taskRow = (t: A) => given({ id: t.id, kind: t.kind, title: t.title, status: t.status, client: t.client.name, project: t.project ?? undefined, body: t.body ?? undefined, reply: t.reply ?? undefined, due_on: t.due_on ?? undefined,
  from_client: t.from_client || undefined, by: t.by ?? undefined, assignee: t.assignee?.name });
export const reportRow = (r: A) => given({ id: r.id, month: r.month, status: r.status, client: r.client.name, project: r.project, note: r.note ?? undefined, sent_to: r.sent_to ?? undefined, sent_at: r.sent_at ?? undefined });
export const eventRow = (e: A) => given({ at: e.created_at, kind: e.kind, by: e.actor?.name ?? e.actor?.type, client: e.client?.name ?? undefined, agency_project_id: e.agency_project_id ?? undefined, body: e.body ?? undefined,
  detail: e.detail && Object.keys(e.detail).length ? e.detail : undefined });
