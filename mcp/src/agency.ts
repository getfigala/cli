// The tools of Figala for Agencies: clients, their projects, versions, comments, documents, the launch, reports, forms and
// the workspace itself. They are listed only for an organization that is registered as an agency (`toolsFor(where, {agency})`),
// so everybody else keeps the short list. The project tools (deploy, logs, set_env, rollback, …) work on the clients' projects
// too, wherever the project lives.
//
// The rules of tools.ts hold, and three more. Anything that leaves the workspace by email (a document, a reminder, the
// launch invitation, a report) needs `confirm: true`: without it the result shows the recipient and the content, and
// nothing is sent. Signing is for a person in the dashboard. Money and closing the workspace are not tools.
import * as z from "zod/v4";
import type { ToolDef } from "./tools.ts";

const client = z.string().min(1).describe("Client: its name, email or id, or the slug of its organization");
const project = z.string().min(1).optional().describe("The client's project: its slug, name or id. Locally it defaults to the project linked to the folder.");
const document = z.string().min(1).describe("Document: its number, title or id");
const confirm = z.boolean().optional().describe("true: send it. Without it the result only shows what would go out and to whom; send only what the user agreed to.");
const day = (what: string) => z.string().max(10).nullable().optional().describe(`${what} (YYYY-MM-DD; null clears it)`);
const cents = (what: string) => z.number().int().min(0).nullable().optional().describe(`${what}, in cents (net)`);
const text = (max: number, what: string) => z.string().max(max).nullable().optional().describe(what);
const format = z.enum(["concise", "detailed"]).default("concise").describe("concise: the essentials; detailed: every field");

const items = z.array(z.object({
  title: z.string().min(1).max(200), description: z.string().max(1000).nullable().optional(), quantity: z.number().min(0).optional().describe("Default 1"),
  unit_price_cents: z.number().int().min(0).describe("Net price of one, in cents"), monthly: z.boolean().optional().describe("true: a monthly fee; default one-time"),
})).max(60).optional().describe("The priced items; {{price.items}}, {{price.once}} and {{price.monthly}} in the text come from these");
const signers = z.array(z.object({
  name: z.string().min(1).max(120), email: z.string().min(3).max(254).describe("The code for signing goes here"), title: z.string().max(120).nullable().optional(),
})).min(1).max(4).optional().describe("Who signs for the client; default: the client's contact");

const STAGES = ["new", "talking", "proposal", "contract", "client", "lost"] as const;
const SIGN_KINDS = ["proposal", "contract", "other"] as const;
const FIELD = z.enum(["off", "optional", "required"]).optional();

const t = (d: ToolDef) => d;

export const AGENCY_TOOLS: ToolDef[] = [
  t({ name: "agency_overview", title: "Agency workspace", scope: "read", readOnly: true, idempotent: true,
    description: "The agency's workspace. overview (default): what needs doing, the board of clients by stage, the projects by phase, the monthly share. Other views: settings (profile, own site, limits), revenue (admin scope: the share per client and quarter), timeline (what happened), connections (client organizations the agency can work in), tasks (tasks and the clients' requests), reports, forms, files. Start here when the user asks what is going on.",
    input: z.object({
      view: z.enum(["overview", "settings", "revenue", "timeline", "connections", "tasks", "reports", "forms", "files"]).default("overview"),
      client: client.optional(), project,
      status: z.enum(["active", "open", "in_progress", "done", "declined"]).optional().describe("tasks: the status; active (default) is open and in progress"),
      cursor: z.string().optional().describe("timeline: next_cursor of the page before"),
      limit: z.number().int().min(1).max(100).default(30).describe("timeline: how many"),
      response_format: format,
    }) }),
  t({ name: "list_clients", title: "Clients", scope: "read", readOnly: true, idempotent: true,
    description: "The agency's clients with stage, value, next step, projects and open items; or one client in full (pass client): contact data, the link of the client room, projects, documents, tasks, files, launches and the latest events.",
    input: z.object({
      client: client.optional().describe("One client in full: its name, email or id"),
      stage: z.enum(STAGES).optional(), query: z.string().max(200).optional().describe("Part of the name, the contact or the email"),
      deleted: z.boolean().optional().describe("true: the deleted ones, restorable for 30 days"), response_format: format,
    }) }),
  t({ name: "list_client_projects", title: "Client projects", scope: "read", readOnly: true, idempotent: true,
    description: "The clients' projects with address, phase, latest version, open comments and last deployment; or one project in full (pass project): its versions, the client's comments, the launch checklist, tasks, documents and reports. Read a comment's body, page and pin here before you fix it.",
    input: z.object({
      project: z.string().min(1).optional().describe("One project in full: its slug, name or id"), client: client.optional(),
      phase: z.enum(["building", "review", "approved", "launching", "live"]).optional(), response_format: format,
    }) }),
  t({ name: "list_documents", title: "Documents", scope: "read", readOnly: true, idempotent: true,
    description: "Proposals, contracts and other documents with their status and signers; or one document in full (pass document): the text, the items, what is still missing before it can go out, the link and the signing record. templates: true lists the templates (detailed: with their text) and the variables a text may use.",
    input: z.object({
      document: document.optional().describe("One document in full: its number, title or id"), client: client.optional(), project: z.string().min(1).optional().describe("Only this project's documents"),
      kind: z.enum(SIGN_KINDS).optional(), status: z.enum(["draft", "sent", "viewed", "signed", "accepted", "declined", "expired", "void", "open"]).optional().describe("open: waiting for a signature"),
      templates: z.boolean().optional().describe("true: the templates instead of the documents"), response_format: format,
    }) }),
  t({ name: "manage_client", title: "Create or change a client", scope: "deploy", readOnly: false, overwrites: true,
    description: "create a client (name is enough), update its data, stage, value or next step, add an internal note, make a new link for its client room (the old one stops working at once), delete it (restorable for 30 days) or restore it. Nothing here writes to the client.",
    input: z.object({
      action: z.enum(["create", "update", "note", "new_room_link", "delete", "restore"]),
      client: client.optional().describe("Every action but create: its name, email or id"),
      name: z.string().min(1).max(120).optional().describe("create, update: company or person"),
      contact_name: text(120, "The person"), email: text(254, "Documents, invitations and reports go here"), phone: text(40, "Phone"), website: text(300, "Website"),
      legal_name: text(160, "The legal name in documents"), address: text(400, "The postal address in documents"), country: text(2, "Two-letter country code"), tax_id: text(60, "Tax or VAT number in documents"),
      stage: z.enum(STAGES).optional(), lost_reason: text(300, "With stage lost: why"), currency: z.string().length(3).optional().describe("ISO 4217, default EUR"),
      value_once_cents: cents("Expected one-time value"), value_monthly_cents: cents("Expected monthly value"), next_step: text(300, "What comes next"), next_step_on: day("When"),
      room_enabled: z.boolean().optional().describe("false closes the client room; the link stays the same"),
      note: z.string().min(1).max(5000).optional().describe("With note: the text; the client never sees it"),
    }),
    confirm: (a) => (a.action === "delete" ? `Delete the client ${a.client}? Its room closes at once; it can be restored for 30 days.`
      : a.action === "new_room_link" ? `Make a new room link for ${a.client}? The link the client has now stops working.` : null) }),
  t({ name: "manage_client_project", title: "Create or assign a client project", scope: "deploy", readOnly: false, overwrites: true,
    description: "create a new project for a client (then deploy into it with its slug), assign an existing project to a client, update its phase or deadline, or unassign it (the project itself stays). Before the launch a project lives in the agency's organization. in_client_organization: true creates it in the organization of a connected client: on the free plan, or in the shared allowance of a Business organization (admin scope).",
    input: z.object({
      action: z.enum(["create", "assign", "update", "unassign"]), client: client.optional().describe("create, assign: the client's name, email or id"), project,
      name: z.string().min(1).max(100).optional().describe("create: the display name"),
      slug: z.string().optional().describe("create: 3-24 characters [a-z0-9-], the address is <slug>.figala.app; default: from the name"),
      phase: z.enum(["building", "review", "approved"]).optional().describe("update: launching and live come from the launch itself"), due_on: day("The deadline"),
      in_client_organization: z.boolean().optional(),
    }) }),
  t({ name: "share_version", title: "Share or present a version", scope: "deploy", readOnly: false, overwrites: true,
    description: "share: name what is live now as a version; the client sees it in the client room, can comment on it, approve it or ask for changes. The result has room_url for the user to pass on; no email goes out. present: put an earlier version live again, without a build (migration_between: true means the database has changed since and does not go back).",
    input: z.object({
      action: z.enum(["share", "present"]).default("share"), project,
      name: z.string().min(1).max(120).optional().describe("share: the name the client sees, for example Homepage, second round"),
      note: text(2000, "share: what changed; the client reads it"),
      version: z.string().optional().describe("present: the version's number or id"),
    }) }),
  t({ name: "manage_comment", title: "Reply to or resolve a comment", scope: "deploy", readOnly: false,
    description: "add a comment or a reply (reply_to) on a client's project: the client reads it in the room, so write it for the client; resolve a comment once the change is live, or reopen it. The comments and their ids are in list_client_projects with project.",
    input: z.object({
      action: z.enum(["add", "resolve", "reopen"]), comment: z.string().optional().describe("resolve, reopen: the comment's id"),
      project, body: z.string().min(1).max(4000).optional().describe("add: the text"), reply_to: z.string().optional().describe("add: the id of the comment it answers"),
      page_path: z.string().max(500).optional().describe("add: the page it is about, starting with /"), version: z.string().optional().describe("add: the version's number or id"),
    }) }),
  t({ name: "manage_task", title: "Tasks and client requests", scope: "deploy", readOnly: false, overwrites: true,
    description: "create, update or delete a task, or answer a client's request (update with status and reply: the client reads both). agency_overview with view tasks lists them with their ids.",
    input: z.object({
      action: z.enum(["create", "update", "delete"]), task: z.string().optional().describe("update, delete: the task's id"),
      client: client.optional().describe("create: the client's name, email or id"), project: z.string().min(1).optional().describe("The project it belongs to"),
      title: z.string().min(1).max(200).optional(), body: text(5000, "Details"), kind: z.enum(["task", "request"]).optional().describe("create: request if the client asked for it by phone or email"),
      status: z.enum(["open", "in_progress", "done", "declined"]).optional(), reply: text(2000, "The answer the client reads"),
      client_visible: z.boolean().optional().describe("The client sees the task in the room; a request is always visible"), due_on: day("The deadline"),
    }),
    confirm: (a) => (a.action === "delete" ? "Delete this task permanently?" : null) }),
  t({ name: "manage_document", title: "Write a document or a template", scope: "deploy", readOnly: false, overwrites: true,
    description: "create a draft from a template (list_documents with templates: true) or from your own Markdown, update a draft, duplicate a document, delete a draft; save_template, update_template and delete_template for the agency's own templates. The text is Markdown with variables such as {{client.legal_name}}, {{agency.name}} and {{price.monthly}}. The result's preview says what is missing. Nothing is sent: that is send_document. After sending, a document's text cannot change.",
    input: z.object({
      action: z.enum(["create", "update", "duplicate", "delete", "save_template", "update_template", "delete_template"]),
      document: document.optional().describe("update, duplicate, delete: its number, title or id"), client: client.optional().describe("create: the client's name, email or id"),
      template: z.string().optional().describe("create: the template to start from; update_template, delete_template: the template. Its name or id"),
      kind: z.enum(SIGN_KINDS).optional().describe("Default: the template's kind. A proposal is accepted, the others are signed"),
      title: z.string().min(1).max(200).optional().describe("The title; for a template its name"), body_md: z.string().max(200_000).optional().describe("The text in Markdown; raw HTML is not allowed"),
      file: z.string().optional().describe("Local server only, instead of a text: a PDF in the working folder"),
      project: z.string().min(1).optional().describe("The project it is about: its slug, name or id"), items, currency: z.string().length(3).optional(),
      valid_until: day("Until when it can be signed or accepted"), ends_on: day("When the contract ends; the agency gets a reminder 30 days before"), message: text(1000, "A short message in the email"),
      agency_signs: z.boolean().optional().describe("The agency signs too (default: on a contract)"), signers,
    }),
    confirm: (a) => (a.action === "delete" ? `Delete the document ${a.document} permanently?` : a.action === "delete_template" ? `Delete the template ${a.template} permanently?` : null) }),
  t({ name: "send_document", title: "Send a document for signature", scope: "deploy", readOnly: false, overwrites: true, openWorld: true,
    description: "send a draft to the client for signature or acceptance (the text freezes), remind those who have not signed yet, or void a sent document that nobody has finished. It goes out by email from Figala in the agency's name; link_only: true makes only the link. Call it first without confirm, show the user the recipients and the title, then call again with confirm: true. If the agency signs too, the user signs in the dashboard after the client.",
    input: z.object({
      action: z.enum(["send", "remind", "void"]).default("send"), document, signers, message: text(1000, "A short message in the email"),
      link_only: z.boolean().optional().describe("send: no email, only the link for the user to pass on"), confirm,
    }) }),
  t({ name: "launch_project", title: "Hand a project over to the client", scope: "admin", readOnly: false, overwrites: true, openWorld: true,
    description: "send the client the invitation to take over the finished project: the client opens it, chooses or creates a Figala organization, orders the Pro plan (a Business organization uses its shared allowance), and the project moves there with everything running. The agency keeps working on it and gets its share of the plan. Call it first without confirm: the result shows the recipient and what is still open on the checklist. cancel takes back an open invitation.",
    input: z.object({
      action: z.enum(["send", "cancel"]).default("send"), project, email: z.string().max(254).optional().describe("Who takes it over; default: the client's address"),
      message: text(1000, "A short message in the email and on the page"),
      link_only: z.boolean().optional().describe("No email, only the link for the user to pass on"), confirm,
    }) }),
  t({ name: "manage_report", title: "Monthly client reports", scope: "deploy", readOnly: false, overwrites: true, openWorld: true,
    description: "create the monthly report of a project from measured data (deployments, uptime, requests, backups; what was not measured is listed as missing), update its note or status, or send it to the client by email. Call send first without confirm, then with confirm: true. agency_overview with view reports lists them.",
    input: z.object({
      action: z.enum(["create", "update", "send"]), report: z.string().optional().describe("update, send: the report's id; or pass project and month"), project,
      month: z.string().regex(/^\d{4}-\d{2}$/).optional().describe("The month (YYYY-MM)"), note: text(1000, "The agency's sentence at the top of the report"),
      status: z.enum(["draft", "approved", "skipped"]).optional().describe("approved: checked, ready to send; skipped: it does not go out"), confirm,
    }) }),
  t({ name: "manage_form", title: "Lead forms", scope: "deploy", readOnly: false, overwrites: true,
    description: "create, update or delete a lead form: a ready page (url) and an HTML snippet (html) for any website. What visitors send becomes a client in the stage new. agency_overview with view forms lists them.",
    input: z.object({
      action: z.enum(["create", "update", "delete"]), form: z.string().optional().describe("update, delete: its name or id"), name: z.string().min(1).max(80).optional().describe("For the agency; visitors do not see it"),
      title: z.string().min(1).max(120).optional().describe("The heading"), intro: text(1000, "The text under the heading"), button: z.string().min(1).max(40).optional(), thanks: z.string().min(1).max(500).optional().describe("The message after sending"),
      fields: z.object({ phone: FIELD, company: FIELD, website: FIELD, budget: FIELD }).optional().describe("Name, email and message are always there"), enabled: z.boolean().optional(),
    }),
    confirm: (a) => (a.action === "delete" ? `Delete the form ${a.form}? Pages that embed it stop working; the clients it brought stay.` : null) }),
  t({ name: "manage_agency", title: "Agency settings", scope: "admin", readOnly: false, destructive: true, human: true,
    description: "update the agency's profile (what clients see and what documents contain), choose the project that is the agency's own site (it runs with the Pro limits free of charge under the agency terms), or end the connection with a client's organization: access and the share stop at once, the client's projects keep running. Closing the workspace is in the dashboard.",
    input: z.object({
      action: z.enum(["update", "own_site", "end_connection"]),
      name: z.string().min(1).max(60).optional().describe("The name clients see"), website: text(300, "Website"), country: text(2, "Two-letter country code"), contact_email: z.string().max(254).optional().describe("Replies from clients go here"),
      legal_name: text(160, "The legal name in documents"), address: text(400, "The postal address in documents"), tax_id: text(60, "Tax or VAT number in documents"), signer_name: text(120, "Who signs for the agency"), signer_title: text(120, "The signer's position"),
      reports_auto_send: z.boolean().optional().describe("Send the monthly reports without approval"),
      project: z.string().nullable().optional().describe("own_site: the project's slug or id; null: none"),
      organization: z.string().optional().describe("end_connection: the slug of the client's organization (view connections lists them)"),
    }),
    confirm: (a) => (a.action === "end_connection" ? `End the connection with ${a.organization}? The agency loses access to its projects and its share at once.` : null) }),
];

/** Added to the server's instructions for an agency. */
export const AGENCY_INSTRUCTIONS =
  "This organization is an agency (Figala for Agencies): it builds for clients. agency_overview says what needs doing. The usual path: manage_client create, manage_client_project create, deploy into that project, share_version (give the user room_url for the client), fix the comments and resolve them, manage_document and send_document for the proposal and the contract, launch_project when the client approved. list_projects also lists the projects in connected client organizations (organization and client fields), and every project tool works on them. Emails to a client go out only with confirm: true: call without it first, show the user what goes to whom, and send what they agreed to. Text written for the client is read by the client: no internal remarks.";
