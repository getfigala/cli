// The handlers of the agency tools (@figala/mcp agency.ts) over the API: the same functions as the commands (agency.ts).
// Short results by default: a list row has what an agent needs to choose, `response_format: detailed` gives every field.
// Sends without `confirm: true` only show what would go out.
import type { Handler } from "@figala/mcp";
import { type A, agencyApi, clientBody, clientRow, createClientProject, documentRow, endConnection, eventRow, findClient, findDocument, findForm, findOwnProject, findProjectOf, findReport, findTemplate, findVersion, given, lastMonth, launchPreview, need,
  presentVersion, projectRow, readDocument, reportPreview, reportRow, sendDocument, sendLaunch, sendPreview, shareVersion, taskRow, templates, uploadFile } from "./agency.ts";
import type { Api } from "./api.ts";
import type { Ctx } from "./context.ts";
import { CliError, EXIT } from "./output.ts";

type Wrap = (f: (ctx: Ctx, a: A) => Promise<A>) => Handler;
/** Local: a file of the working folder (a PDF to attach). Remote: none. */
export type ReadFile = (ctx: Ctx, path: string) => { name: string; bytes: Uint8Array };

const list = async (api: Api, path: string, query: A = {}) => (await api.request<A[]>("GET", path, { query })).data ?? [];
const withoutHtml = (d: A) => { const { preview, ...rest } = d, { html: _html, ...p } = preview; return { ...rest, preview: p }; };
const waiting = (what: string, preview: A): A => ({ needs_confirmation: true, will: preview,
  next_step: preview.missing ? `Fix what is missing first; then show the user this ${what} and call again with confirm: true.` : `Nothing was sent. Show the user this ${what}; if they agree, call again with the same arguments and confirm: true.` });

async function overview(api: Api, detailed: boolean): Promise<A> {
  const o = (await api.request<A>("GET", "/v1/agency/overview")).data;
  if (detailed) return o;
  const w = o.workspace;
  return {
    agency: { name: w.name, slug: w.slug, paying_clients: w.paying_clients, own_site: { project: w.own_site.project?.slug ?? null, state: w.own_site.state, reason: w.own_site.reason, days_left: w.own_site.days_left }, limits: w.limits },
    todos: { total: o.todos.total, items: (o.todos.items as A[]).slice(0, 20).map((t) => given({ kind: t.kind, title: t.title, detail: t.detail ?? undefined, at: t.at, count: t.count > 1 ? t.count : undefined, client: t.client?.name, target: t.target })) },
    board: (o.board as A[]).map((b) => ({ stage: b.stage, clients: b.clients, ...(b.value.length ? { value: b.value } : {}) })), projects_by_phase: Object.fromEntries((o.projects.by_phase as A[]).map((p) => [p.phase, p.count])),
    revenue: o.revenue ? { rate: o.revenue.rate, expected_monthly: o.revenue.expected_monthly, quarter: o.revenue.quarter } : null, latest: (o.timeline as A[]).slice(0, 8).map(eventRow),
  };
}

/** `h`: the error wrapper of mcp-tools.ts (a fresh context per call, sign-in errors, no secrets). */
export function agencyHandlers(h: Wrap, o: { readFile?: ReadFile | undefined }): Record<string, Handler> {
  const upload = async (ctx: Ctx, api: Api, path: string, clientId?: string): Promise<string> => {
    if (!o.readFile) throw new CliError("the remote server cannot read local files", EXIT.usage, { code: "agency.file_local_only", next_step: "Pass the text as body_md, or upload the PDF in the dashboard or with `figala documents create --pdf`." });
    return (await uploadFile(api, o.readFile(ctx, path), clientId)).id as string;
  };
  return {
    agency_overview: h(async (ctx, a) => {
      const api = await agencyApi(ctx), detailed = a.response_format === "detailed";
      const client = a.client ? await findClient(api, a.client) : null, project = a.project ? await findProjectOf(ctx, api, a.project) : null;
      const filter = { client_id: client?.id, agency_project_id: project?.id };
      switch (a.view ?? "overview") {
        case "settings": return (await api.request<A>("GET", "/v1/agency")).data;
        case "revenue": return (await api.request<A>("GET", "/v1/agency/revenue")).data;
        case "timeline": {
          const r = await api.request<A[]>("GET", "/v1/agency/events", { query: { ...filter, cursor: a.cursor, limit: a.limit } });
          return { events: detailed ? r.data : r.data.map(eventRow), next_cursor: r.body?.next_cursor ?? null };
        }
        case "connections": return { connections: await list(api, "/v1/agency/links") };
        case "tasks": { const t = await list(api, "/v1/agency/tasks", { ...filter, status: a.status ?? "active" }); return { tasks: detailed ? t : t.map(taskRow) }; }
        case "reports": { const r = await list(api, "/v1/agency/reports", filter); return { reports: detailed ? r : r.map(reportRow) }; }
        case "forms": return { forms: await list(api, "/v1/agency/forms") };
        case "files": return { files: await list(api, "/v1/agency/files", { client_id: client?.id }) };
        default: return overview(api, detailed);
      }
    }),
    list_clients: h(async (ctx, a) => {
      const api = await agencyApi(ctx), detailed = a.response_format === "detailed";
      if (!a.client) { const c = await list(api, "/v1/agency/clients", { stage: a.stage, q: a.query, deleted: a.deleted ? "true" : undefined }); return { clients: detailed ? c : c.map(clientRow) }; }
      const c = (await api.request<A>("GET", `/v1/agency/clients/${(await findClient(api, a.client)).id}`)).data;
      if (detailed) return { client: c };
      const { project_cards, documents, tasks, launches, timeline, reports, projects: _projects, position: _position, accent: _accent, ...card } = c;
      return { client: { ...card, projects: project_cards.map(projectRow), documents: documents.map(documentRow), tasks: (tasks as A[]).filter((t) => t.status === "open" || t.status === "in_progress").map(taskRow),
        launches: (launches as A[]).map((l) => ({ status: l.status, email: l.email, url: l.url, expires_at: l.expires_at })), reports: (reports as A[]).slice(0, 6).map(reportRow), latest: (timeline as A[]).slice(0, 10).map(eventRow) } };
    }),
    list_client_projects: h(async (ctx, a) => {
      const api = await agencyApi(ctx), detailed = a.response_format === "detailed";
      if (!a.project) {
        const p = await list(api, "/v1/agency/projects", { client_id: a.client ? (await findClient(api, a.client)).id : undefined, phase: a.phase });
        return { projects: detailed ? p : p.map(projectRow) };
      }
      const p = (await api.request<A>("GET", `/v1/agency/projects/${(await findProjectOf(ctx, api, a.project)).id}`)).data;
      if (detailed) return { project: p };
      const version = (id: string | null) => (p.versions as A[]).find((v) => v.id === id)?.number ?? null;
      return { project: { ...projectRow(p), client: { id: p.client.id, name: p.client.name, email: p.client.email, room_url: p.client.room.enabled ? p.client.room.url : null },
        versions: (p.versions as A[]).slice(0, 10).map((v) => given({ id: v.id, number: v.number, name: v.name, status: v.status, running: v.running, presented: v.presented || undefined, decision_note: v.decision_note ?? undefined, decided_by: v.decided_by ?? undefined, created_at: v.created_at })),
        open_comment_threads: (p.comments as A[]).filter((c) => !c.resolved_at).map((c) => given({ id: c.id, by: c.author.name, from: c.author.type, body: c.body, version: version(c.version_id) ?? undefined, page_path: c.page_path ?? undefined, device: c.device ?? undefined, pin: c.pin ?? undefined,
          created_at: c.created_at, replies: c.replies.length ? (c.replies as A[]).map((r) => ({ by: r.author.name, from: r.author.type, body: r.body })) : undefined })),
        checklist: { ready: p.checklist.ready, items: (p.checklist.items as A[]).map((i) => ({ title: i.title, state: i.state, detail: i.detail })) }, tasks: (p.tasks as A[]).filter((t) => t.status === "open" || t.status === "in_progress").map(taskRow),
        documents: p.documents.map(documentRow), reports: (p.reports as A[]).slice(0, 6).map(reportRow) } };
    }),
    list_documents: h(async (ctx, a) => {
      const api = await agencyApi(ctx), detailed = a.response_format === "detailed";
      if (a.templates) {
        const t = await templates(api);
        return { templates: detailed ? t.templates : t.templates.map((x) => ({ id: x.id, name: x.name, kind: x.kind, description: x.description, builtin: x.builtin })), variables: t.variables };
      }
      if (a.document) { const d = await readDocument(api, (await findDocument(api, a.document)).id); return { document: detailed ? d : withoutHtml(d) }; }
      const d = await list(api, "/v1/agency/documents", { client_id: a.client ? (await findClient(api, a.client)).id : undefined, agency_project_id: a.project ? (await findProjectOf(ctx, api, a.project)).id : undefined, kind: a.kind, status: a.status });
      return { documents: detailed ? d : d.map(documentRow) };
    }),
    manage_client: h(async (ctx, a) => {
      const api = await agencyApi(ctx);
      if (a.action === "create") return { client: clientRow((await api.request<A>("POST", "/v1/agency/clients", { body: { ...clientBody(a), name: need(a.name, "name", "create") } })).data) };
      const c = await findClient(api, need(a.client, "client", a.action), { deleted: a.action === "restore", exact: a.action === "delete" });
      const at = `/v1/agency/clients/${c.id}`;
      switch (a.action) {
        case "update": return { client: clientRow((await api.request<A>("PATCH", at, { body: clientBody(a) })).data) };
        case "note": await api.request("POST", `${at}/notes`, { body: { text: need(a.note, "note", "note") } }); return { client: c.name, noted: true };
        case "new_room_link": return { client: c.name, room: (await api.request<A>("POST", `${at}/room-link`)).data, next_step: "Give the user the new link for the client: the old one no longer opens." };
        case "delete": await api.request("DELETE", at); return { deleted: c.name, id: c.id, next_step: "It can be restored for 30 days (action restore)." };
        default: await api.request("POST", `${at}/restore`); return { client: clientRow((await api.request<A>("GET", at)).data) };
      }
    }),
    manage_client_project: h(async (ctx, a) => {
      const api = await agencyApi(ctx);
      if (a.action === "create") {
        const p = await createClientProject(api, { client: need(a.client, "client", "create"), name: need(a.name, "name", "create"), slug: a.slug, due_on: a.due_on, in_client_organization: a.in_client_organization });
        return { project: projectRow(p), next_step: `Deploy into it with project: ${p.project.slug}, then share_version.` };
      }
      if (a.action === "assign") {
        const c = await findClient(api, need(a.client, "client", "assign"));
        const p = await findOwnProject(api, need(a.project ?? ctx.link?.project_id, "project", "assign"));
        return { project: projectRow((await api.request<A>("POST", "/v1/agency/projects", { body: given({ client_id: c.id, project_id: p.id, due_on: a.due_on }) })).data) };
      }
      const p = await findProjectOf(ctx, api, a.project, { exact: a.action === "unassign" });
      if (a.action === "unassign") { await api.request("DELETE", `/v1/agency/projects/${p.id}`); return { unassigned: p.project.slug, client: p.client.name, next_step: "The project itself is unchanged." }; }
      return { project: projectRow((await api.request<A>("PATCH", `/v1/agency/projects/${p.id}`, { body: given({ phase: a.phase, due_on: a.due_on }) })).data) };
    }),
    share_version: h(async (ctx, a) => {
      const api = await agencyApi(ctx);
      return a.action === "present" ? presentVersion(ctx, api, { project: a.project, version: need(a.version, "version", "present") })
        : shareVersion(ctx, api, { project: a.project, name: need(a.name, "name", "share"), note: a.note });
    }),
    manage_comment: h(async (ctx, a) => {
      const api = await agencyApi(ctx);
      if (a.action !== "add") return { comment: (await api.request<A>("PATCH", `/v1/agency/comments/${encodeURIComponent(need(a.comment, "comment", a.action))}`, { body: { resolved: a.action === "resolve" } })).data };
      const p = await findProjectOf(ctx, api, a.project);
      const body = given({ body: need(a.body, "body", "add"), parent_id: a.reply_to, page_path: a.page_path, version_id: a.version ? (await findVersion(api, p.id, a.version)).id : undefined });
      return { project: p.project.slug, comment: (await api.request<A>("POST", `/v1/agency/projects/${p.id}/comments`, { body })).data };
    }),
    manage_task: h(async (ctx, a) => {
      const api = await agencyApi(ctx);
      const p = a.project ? await findProjectOf(ctx, api, a.project) : null;
      const body = given({ title: a.title, body: a.body, status: a.status, reply: a.reply, client_visible: a.client_visible, due_on: a.due_on, agency_project_id: p?.id });
      if (a.action === "create") {
        const client_id = a.client ? (await findClient(api, a.client)).id : need(p?.client.id, "client", "create");
        return { task: taskRow((await api.request<A>("POST", "/v1/agency/tasks", { body: { ...body, title: need(a.title, "title", "create"), client_id, ...(a.kind ? { kind: a.kind } : {}) } })).data) };
      }
      const at = `/v1/agency/tasks/${encodeURIComponent(need(a.task, "task", a.action))}`;
      if (a.action === "delete") { await api.request("DELETE", at); return { deleted: a.task }; }
      return { task: taskRow((await api.request<A>("PATCH", at, { body })).data) };
    }),
    manage_document: h(async (ctx, a) => {
      const api = await agencyApi(ctx);
      const after = (d: A) => ({ document: withoutHtml(d), next_step: d.preview.ready ? "Show the user the draft; send_document sends it."
        : "The draft cannot go out yet: preview lists what is missing. Client data belongs on the client (manage_client update), the agency's own data in its settings (manage_agency update), the rest in the text." });
      if (a.action === "save_template" || a.action === "update_template") {
        const body = given({ kind: a.kind, name: a.title, body_md: a.body_md, items: a.items });
        if (a.action === "save_template") return { template: (await api.request<A>("POST", "/v1/agency/templates", { body: { ...body, kind: a.kind ?? "contract", name: need(a.title, "title", "save_template"), body_md: need(a.body_md, "body_md", "save_template") } })).data };
        return { template: (await api.request<A>("PATCH", `/v1/agency/templates/${(await findTemplate(api, need(a.template, "template", a.action))).id}`, { body })).data };
      }
      if (a.action === "delete_template") { const t = await findTemplate(api, need(a.template, "template", a.action), true); await api.request("DELETE", `/v1/agency/templates/${t.id}`); return { deleted: t.name }; }
      const project = a.project ? await findProjectOf(ctx, api, a.project) : null;
      const fields = async (clientId?: string) => given({ title: a.title, body_md: a.body_md, file_id: a.file ? await upload(ctx, api, a.file, clientId) : undefined, agency_project_id: project?.id, items: a.items, currency: a.currency,
        valid_until: a.valid_until, ends_on: a.ends_on, message: a.message, agency_signs: a.agency_signs, signers: a.signers });
      if (a.action === "create") {
        const client_id = a.client ? (await findClient(api, a.client)).id : need(project?.client.id, "client", "create");
        const template_id = a.template ? (await findTemplate(api, a.template)).id : undefined;
        return after((await api.request<A>("POST", "/v1/agency/documents", { body: given({ client_id, kind: a.kind, template_id, ...(await fields(client_id)) }) })).data);
      }
      const d = await findDocument(api, need(a.document, "document", a.action), a.action === "delete");
      const at = `/v1/agency/documents/${d.id}`;
      if (a.action === "delete") { await api.request("DELETE", at); return { deleted: `#${d.number} ${d.title}` }; }
      if (a.action === "duplicate") return after((await api.request<A>("POST", `${at}/duplicate`)).data);
      return after((await api.request<A>("PATCH", at, { body: await fields(d.client?.id) })).data);
    }),
    send_document: h(async (ctx, a) => {
      const api = await agencyApi(ctx), d = await findDocument(api, a.document, true), action = a.action ?? "send";
      const what = { action, signers: a.signers, message: a.message, link_only: a.link_only };
      return a.confirm === true ? sendDocument(api, d.id, what) : waiting(action === "void" ? "withdrawal" : "email", await sendPreview(api, d.id, what));
    }),
    launch_project: h(async (ctx, a) => {
      const api = await agencyApi(ctx), { id, ...will } = await launchPreview(ctx, api, a);
      if (a.confirm !== true) return a.action === "cancel" ? waiting("withdrawal", { cancel: will.invitation, project: will.project, client: will.client }) : waiting("invitation", will);
      if (a.action === "cancel") { await api.request("DELETE", `/v1/agency/projects/${id}/launch`); return { cancelled: true, project: will.project }; }
      return sendLaunch(api, id, a);
    }),
    manage_report: h(async (ctx, a) => {
      const api = await agencyApi(ctx);
      if (a.action === "create") {
        const p = await findProjectOf(ctx, api, a.project);
        return { report: (await api.request<A>("POST", `/v1/agency/projects/${p.id}/reports`, { body: { month: a.month ?? lastMonth() } })).data, next_step: "Show the user the numbers; update adds the agency's sentence, send emails it to the client." };
      }
      const r = await findReport(ctx, api, a);
      if (a.action === "update") return { report: (await api.request<A>("PATCH", `/v1/agency/reports/${r.id}`, { body: given({ note: a.note, status: a.status }) })).data };
      if (a.confirm !== true) return waiting("report", await reportPreview(api, r));
      const s = (await api.request<A>("POST", `/v1/agency/reports/${r.id}/send`)).data;
      return { sent_to: s.sent_to, mail: s.mail, report: reportRow(s.report) };
    }),
    manage_form: h(async (ctx, a) => {
      const api = await agencyApi(ctx);
      const body = given({ name: a.name, title: a.title, intro: a.intro, button: a.button, thanks: a.thanks, fields: a.fields, enabled: a.enabled });
      if (a.action === "create") return { form: (await api.request<A>("POST", "/v1/agency/forms", { body })).data };
      const f = await findForm(api, need(a.form, "form", a.action), a.action === "delete");
      if (a.action === "delete") { await api.request("DELETE", `/v1/agency/forms/${f.id}`); return { deleted: f.name }; }
      return { form: (await api.request<A>("PATCH", `/v1/agency/forms/${f.id}`, { body })).data };
    }),
    manage_agency: h(async (ctx, a) => {
      const api = await agencyApi(ctx);
      if (a.action === "update") {
        const body = given(Object.fromEntries(["name", "website", "country", "contact_email", "legal_name", "address", "tax_id", "signer_name", "signer_title", "reports_auto_send"].map((k) => [k, a[k]])));
        return (await api.request<A>("PATCH", "/v1/agency", { body })).data;
      }
      if (a.action === "own_site") {
        const project_id = a.project === null ? null : (await findOwnProject(api, need(a.project, "project (null: none)", "own_site"))).id;
        return (await api.request<A>("PUT", "/v1/agency/own-site", { body: { project_id } })).data;
      }
      return endConnection(api, need(a.organization, "organization", "end_connection"));
    }),
  };
}
