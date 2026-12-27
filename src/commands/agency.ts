// Figala for Agencies in the terminal: `figala agency` (the workspace), `figala clients`, `figala share` (versions and comments),
// `figala launch` (the handover) and `figala documents`. What the dashboard can do is here too, except signing and money.
//
// With --json every command prints the API's answer. An email to a client (a document, a reminder, the launch, a report) and
// everything that cannot be taken back asks first: an agent gets exit 2 with what would go out, shows it to the user, and
// runs the command again with --yes.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { type A, agencyApi, createClientProject, documentRow, endConnection, eventRow, findClient, findDocument, findForm, findOwnProject, findProjectOf, findReport, findTemplate, findVersion, given, lastMonth, launchPreview,
  presentVersion, projectRow, readDocument, reportPreview, sendDocument, sendLaunch, sendPreview, shareVersion, templates, uploadFile } from "../agency.ts";
import type { Api } from "../api.ts";
import { confirm, type Ctx, signedIn } from "../context.ts";
import { CliError, EXIT, table, UsageError } from "../output.ts";

export interface Flags { [name: string]: string | boolean | string[] | undefined }

const text = (v: Flags[string]) => (typeof v === "string" ? v : undefined);
/** A field that an empty value clears (--phone ""). */
const field = (v: Flags[string]) => (typeof v === "string" ? (v.trim() === "" ? null : v) : undefined);
/** An amount in the currency's main unit, net: 1200 or 49.90. */
function amount(v: Flags[string], name: string) {
  if (typeof v !== "string") return undefined;
  if (v.trim() === "") return null;
  if (!/^\d+(\.\d{1,2})?$/.test(v)) throw new UsageError(`--${name} takes a net amount such as 1200 or 49.90`);
  return Math.round(Number(v) * 100);
}
const money = (cents: number | null | undefined, currency: string) => (cents ? `${(cents / 100).toFixed(2).replace(/\.00$/, "")} ${currency.toUpperCase()}` : "");
const one = (args: string[], usage: string) => { if (!args[0]) throw new UsageError(`usage: ${usage}`); return args[0]; };
const get = async (api: Api, path: string, query: A = {}) => (await api.request<any>("GET", path, { query })).data;

/** Asks before something goes out to a client; an agent sees in the error exactly what would be sent. */
async function askToSend(ctx: Ctx, f: Flags, action: string, name: string, will: A) {
  if (will.missing) throw new CliError("it cannot be sent yet", EXIT.error, { code: "agency.not_ready", missing: will.missing, next_step: "Fill in what is missing, then try again." });
  if (f.yes) return;
  if (ctx.interactive) ctx.out.info(JSON.stringify(will, null, 2));
  try { await confirm(ctx, { yes: false, action, name }); } catch (e) {
    throw e instanceof CliError && e.data?.code === "confirmation_required" ? new CliError(e.message, e.exit, { ...e.data, will }) : e;
  }
}
/** Saves bytes the API sent (a PDF, a ZIP, an uploaded file); an existing file stays without --force. */
async function save(ctx: Ctx, api: Api, path: string, out: string | undefined, force: boolean) {
  const r = await api.download(path);
  const file = resolve(ctx.options.cwd ?? process.cwd(), out ?? basename(r.name));
  if (existsSync(file) && !force) throw new CliError(`${file} already exists`, EXIT.usage, { code: "agency.file_exists", next_step: "Pass --out <file>, or --force to overwrite it." });
  writeFileSync(file, r.bytes, { mode: 0o600 });
  ctx.out.result({ saved: file, bytes: r.bytes.length }, `Saved ${file}.`);
  return EXIT.ok;
}
const readLocal = (ctx: Ctx, path: string) => {
  const file = resolve(ctx.options.cwd ?? process.cwd(), path);
  try { return { name: basename(file), bytes: new Uint8Array(readFileSync(file)) }; }
  catch { throw new CliError(`cannot read ${file}`, EXIT.usage, { code: "agency.no_such_file" }); }
};
const readText = (ctx: Ctx, path: string) => new TextDecoder().decode(readLocal(ctx, path).bytes);

// --- figala clients ------------------------------------------------------------------------------------------------------------

const CLIENTS = "figala clients [list | show <client> | add <name> | edit <client> | note <client> <text> | room <client> [--new | --open | --close] | delete <client> | restore <client> | projects [<project>] | new-project <client> <name> | assign <client> <project> | set-project <project> | unassign <project>]";

const clientFields = (f: Flags) => given({
  contact_name: field(f.contact), email: field(f.email), phone: field(f.phone), website: field(f.website), legal_name: field(f["legal-name"]), address: field(f.address), country: field(f.country), tax_id: field(f["tax-id"]),
  stage: text(f.stage), lost_reason: field(f["lost-reason"]), currency: text(f.currency), value_once_cents: amount(f.value, "value"), value_monthly_cents: amount(f.monthly, "monthly"), next_step: field(f["next-step"]), next_step_on: field(f["next-step-on"]),
});

export async function clients(ctx: Ctx, sub: string | undefined, args: string[], f: Flags) {
  const api = await agencyApi(ctx);
  switch (sub ?? "list") {
    case "list": {
      const c = (await get(api, "/v1/agency/clients", { stage: text(f.stage), q: text(f.query), deleted: f.deleted ? "true" : undefined })) as A[];
      ctx.out.result({ clients: c }, table(c.map((x) => ({ name: x.name, stage: x.stage, email: x.email, projects: x.projects.map((p: A) => p.slug).join(" "), value: [money(x.value_once_cents, x.currency), x.value_monthly_cents ? `${money(x.value_monthly_cents, x.currency)}/month` : ""].filter(Boolean).join(" + "),
        waiting: [x.open_requests && `${x.open_requests} requests`, x.open_comments && `${x.open_comments} comments`, x.waiting_documents && `${x.waiting_documents} documents`].filter(Boolean).join(", ") })), ["name", "stage", "email", "projects", "value", "waiting"])
        || "No clients yet: figala clients add \"Anna's Bakery\" --email anna@example.com");
      return EXIT.ok;
    }
    case "show": {
      const c = await get(api, `/v1/agency/clients/${(await findClient(api, one(args, "figala clients show <client>"))).id}`);
      ctx.out.result({ client: c }, [`${c.name}  ${c.stage}${c.email ? `  ${c.email}` : ""}`, ...(c.next_step ? [`next: ${c.next_step}${c.next_step_on ? ` (${c.next_step_on})` : ""}`] : []), `client room: ${c.room.enabled ? c.room.url : "closed"}`,
        ...(c.organization ? [`organization: ${c.organization.slug} (connected)`] : []), ...block("projects", c.project_cards.map(projectRow), ["slug", "phase", "url"]), ...block("documents", c.documents.map(documentRow), ["number", "title", "status"]),
        ...block("tasks", c.tasks.filter((t: A) => t.status === "open" || t.status === "in_progress"), ["id", "kind", "title", "status", "due_on"])].join("\n"));
      return EXIT.ok;
    }
    case "add": {
      const c = (await api.request<A>("POST", "/v1/agency/clients", { body: { name: one(args, "figala clients add <name> [--email …]"), ...clientFields(f) } })).data;
      ctx.out.result({ client: c }, `${c.name} added. The client room: ${c.room.url}`);
      return EXIT.ok;
    }
    case "edit": {
      const c = await findClient(api, one(args, "figala clients edit <client> [--email …]"));
      const body = { ...clientFields(f), ...(text(f.name) ? { name: f.name } : {}) };
      if (!Object.keys(body).length) throw new UsageError("nothing to change: pass at least one field, for example --email");
      const u = (await api.request<A>("PATCH", `/v1/agency/clients/${c.id}`, { body })).data;
      ctx.out.result({ client: u }, `${u.name} saved.`);
      return EXIT.ok;
    }
    case "note": {
      const c = await findClient(api, one(args, "figala clients note <client> <text>"));
      const note = args.slice(1).join(" ").trim();
      if (!note) throw new UsageError("usage: figala clients note <client> <text>");
      await api.request("POST", `/v1/agency/clients/${c.id}/notes`, { body: { text: note } });
      ctx.out.result({ client: c.name, noted: true }, `Noted for ${c.name}. The client does not see it.`);
      return EXIT.ok;
    }
    case "room": {
      const c = await findClient(api, one(args, "figala clients room <client> [--new | --open | --close]"));
      if (f.new) {
        await confirm(ctx, { yes: !!f.yes, action: `make a new room link for ${c.name} (the old one stops working)`, name: c.name });
        const room = (await api.request<A>("POST", `/v1/agency/clients/${c.id}/room-link`)).data;
        ctx.out.result({ client: c.name, room }, room.url);
        return EXIT.ok;
      }
      const room = f.open || f.close ? (await api.request<A>("PATCH", `/v1/agency/clients/${c.id}`, { body: { room_enabled: !f.close } })).data.room : c.room;
      ctx.out.result({ client: c.name, room }, room.enabled ? room.url : `The room of ${c.name} is closed.`);
      return EXIT.ok;
    }
    case "delete": {
      const c = await findClient(api, one(args, "figala clients delete <client> --yes"), { exact: true });
      await confirm(ctx, { yes: !!f.yes, action: `delete the client ${c.name} (its room closes; restorable for 30 days)`, name: c.name });
      await api.request("DELETE", `/v1/agency/clients/${c.id}`);
      ctx.out.result({ deleted: c.name, id: c.id }, `${c.name} deleted. Within 30 days: figala clients restore ${c.id}`);
      return EXIT.ok;
    }
    case "restore": {
      const c = await findClient(api, one(args, "figala clients restore <client>"), { deleted: true });
      await api.request("POST", `/v1/agency/clients/${c.id}/restore`);
      ctx.out.result({ restored: c.name, id: c.id }, `${c.name} restored.`);
      return EXIT.ok;
    }
    case "projects": {
      if (args[0]) {
        const p = await get(api, `/v1/agency/projects/${(await findProjectOf(ctx, api, args[0])).id}`);
        ctx.out.result({ project: p }, projectText(p));
        return EXIT.ok;
      }
      const list = (await get(api, "/v1/agency/projects", { client_id: text(f.client) ? (await findClient(api, text(f.client)!)).id : undefined, phase: text(f.phase) })) as A[];
      ctx.out.result({ projects: list }, table(list.map((p) => ({ ...projectRow(p), version: p.latest_version ? `${p.latest_version.number} ${p.latest_version.name} (${p.latest_version.status})` : "" })), ["slug", "client", "phase", "version", "open_comments", "url"])
        || "No client projects yet: figala clients new-project <client> <name>");
      return EXIT.ok;
    }
    case "new-project": {
      if (!args[1]) throw new UsageError("usage: figala clients new-project <client> <name> [--slug <slug>] [--due <date>] [--in-client-organization]");
      const p = await createClientProject(api, { client: args[0]!, name: args[1], slug: text(f.slug), due_on: field(f.due), in_client_organization: !!f["in-client-organization"] });
      ctx.out.result({ project: p, next_step: `Deploy into it: figala deploy --project ${p.project.slug}` }, `${p.project.name} (${p.url}) is a project of ${p.client.name}.\nNext: figala deploy --project ${p.project.slug}`);
      return EXIT.ok;
    }
    case "assign": {
      if (!args[1]) throw new UsageError("usage: figala clients assign <client> <project>");
      const c = await findClient(api, args[0]!), p = await findOwnProject(api, args[1]);
      const r = (await api.request<A>("POST", "/v1/agency/projects", { body: given({ client_id: c.id, project_id: p.id, due_on: field(f.due) }) })).data;
      ctx.out.result({ project: r }, `${p.slug} belongs to ${c.name} now.`);
      return EXIT.ok;
    }
    case "set-project": {
      const p = await findProjectOf(ctx, api, args[0]);
      const body = given({ phase: text(f.phase), due_on: field(f.due) });
      if (!Object.keys(body).length) throw new UsageError("nothing to change: pass --phase or --due");
      const r = (await api.request<A>("PATCH", `/v1/agency/projects/${p.id}`, { body })).data;
      ctx.out.result({ project: r }, `${r.project.slug}: ${r.phase}${r.due_on ? `, due on ${r.due_on}` : ""}.`);
      return EXIT.ok;
    }
    case "unassign": {
      const p = await findProjectOf(ctx, api, one(args, "figala clients unassign <project>"), { exact: true });
      await api.request("DELETE", `/v1/agency/projects/${p.id}`);
      ctx.out.result({ unassigned: p.project.slug, client: p.client.name }, `${p.project.slug} no longer belongs to ${p.client.name}. The project itself is unchanged.`);
      return EXIT.ok;
    }
    default: throw new UsageError(`usage: ${CLIENTS}`);
  }
}
const block = (title: string, rows: A[], cols: string[]) => (rows.length ? ["", `${title}:`, table(rows, cols)] : []);
const projectText = (p: A) => [`${p.project.slug}  ${p.phase}  ${p.url}  (${p.client.name})`, ...block("versions", p.versions, ["number", "name", "status", "running"]),
  ...block("open comments", p.comments.filter((c: A) => !c.resolved_at).map((c: A) => ({ id: c.id, by: c.author.name, page: c.page_path, body: c.body })), ["id", "by", "page", "body"]), "", checklistText(p.checklist)].join("\n");
const checklistText = (c: A) => [`before the launch (${c.done} of ${c.total}):`, ...c.items.map((i: A) => `  ${i.state === "done" ? "[x]" : i.state === "open" ? "[ ]" : " - "} ${i.title}${i.state === "open" ? `: ${i.detail}` : ""}`)].join("\n");

// --- figala share --------------------------------------------------------------------------------------------------------------

export async function share(ctx: Ctx, args: string[], f: Flags) {
  const api = await agencyApi(ctx), project = text(f.project);
  switch (args[0]) {
    case undefined: throw new UsageError("usage: figala share \"<name of the version>\" [--note <text>] | list | present <number> | comments | comment <text> | reply <comment id> <text> | resolve <comment id> | reopen <comment id>");
    case "list": {
      const p = await findProjectOf(ctx, api, project), v = (await get(api, `/v1/agency/projects/${p.id}/versions`)) as A[];
      ctx.out.result({ project: p.project.slug, versions: v }, table(v, ["number", "name", "status", "running", "decided_by", "created_at"]) || "No versions yet: figala share \"First version\"");
      return EXIT.ok;
    }
    case "present": {
      if (!args[1]) throw new UsageError("usage: figala share present <number>");
      const r = await presentVersion(ctx, api, { project, version: args[1] });
      ctx.out.result(r, `Version ${r.number} (${r.name}) ${r.already_live ? "is live already" : "is going live again"}.${r.warning ? `\n${r.warning}` : ""}`);
      return EXIT.ok;
    }
    case "comments": {
      const p = await findProjectOf(ctx, api, project), c = (await get(api, `/v1/agency/projects/${p.id}/comments`, { open: f.all ? undefined : "true" })) as A[];
      ctx.out.result({ project: p.project.slug, comments: c }, c.flatMap((x) => [`${x.id}  ${x.author.name}${x.page_path ? `  ${x.page_path}` : ""}${x.resolved_at ? "  (resolved)" : ""}\n  ${x.body.replace(/\n/g, "\n  ")}`,
        ...x.replies.map((r: A) => `    ${r.author.name}: ${r.body.replace(/\n/g, "\n    ")}`)]).join("\n") || "No open comments.");
      return EXIT.ok;
    }
    case "comment": case "reply": {
      const reply = args[0] === "reply", body = args.slice(reply ? 2 : 1).join(" ").trim();
      if (!body || (reply && !args[1])) throw new UsageError(reply ? "usage: figala share reply <comment id> <text>" : "usage: figala share comment <text> [--page /about]");
      const p = await findProjectOf(ctx, api, project);
      const c = (await api.request<A>("POST", `/v1/agency/projects/${p.id}/comments`, { body: given({ body, parent_id: reply ? args[1] : undefined, page_path: text(f.page), version_id: text(f.version) ? (await findVersion(api, p.id, text(f.version)!)).id : undefined }) })).data;
      ctx.out.result({ project: p.project.slug, comment: c }, "Sent. The client sees it in the client room.");
      return EXIT.ok;
    }
    case "resolve": case "reopen": {
      if (!args[1]) throw new UsageError(`usage: figala share ${args[0]} <comment id>`);
      const c = (await api.request<A>("PATCH", `/v1/agency/comments/${encodeURIComponent(args[1])}`, { body: { resolved: args[0] === "resolve" } })).data;
      ctx.out.result({ comment: c }, args[0] === "resolve" ? "Resolved." : "Open again.");
      return EXIT.ok;
    }
    default: {
      const r = await shareVersion(ctx, api, { project, name: args.join(" "), note: field(f.note) });
      ctx.out.result(r, `Version ${r.number} (${r.name}) shared.${r.room_url ? `\nThe link for the client: ${r.room_url}` : `\n${r.next_step}`}`);
      return EXIT.ok;
    }
  }
}

// --- figala launch -------------------------------------------------------------------------------------------------------------

export async function launch(ctx: Ctx, sub: string | undefined, f: Flags) {
  const api = await agencyApi(ctx), what = { project: text(f.project), email: text(f.email), message: field(f.message), link_only: !!f["link-only"] };
  if (sub !== undefined && !["check", "send", "cancel"].includes(sub)) throw new UsageError("usage: figala launch [check | send [--email <address>] [--message <text>] [--link-only] | cancel]");
  const { id, ...will } = await launchPreview(ctx, api, what);
  if (!sub || sub === "check") {
    const l = await get(api, `/v1/agency/projects/${id}/launch`);
    ctx.out.result({ project: will.project, client: will.client, phase: will.phase, ...l }, [`${will.project} (${will.client}): ${will.phase}`, checklistText(l.checklist), ...(l.launch ? ["", `invitation: ${l.launch.status}, ${l.launch.email ?? "link only"}${l.launch.url ? `\n${l.launch.url}` : ""}`] : ["", "Send the invitation: figala launch send"])].join("\n"));
    return EXIT.ok;
  }
  if (sub === "cancel") {
    await confirm(ctx, { yes: !!f.yes, action: `take back the launch invitation of ${will.project}`, name: String(will.project) });
    await api.request("DELETE", `/v1/agency/projects/${id}/launch`);
    ctx.out.result({ cancelled: true, project: will.project }, "The invitation is taken back; its link no longer works.");
    return EXIT.ok;
  }
  await askToSend(ctx, f, what.link_only ? `make the launch link of ${will.project} for ${will.client}` : `send ${will.client} (${will.to}) the invitation to take over ${will.project}`, String(will.project), will);
  const r = await sendLaunch(api, id, what);
  ctx.out.result(r, [r.warning ?? (what.link_only ? "The link is ready." : `The invitation went to ${r.launch.email}.`), `The link: ${r.launch.url}`].join("\n"));
  return EXIT.ok;
}

// --- figala documents ------------------------------------------------------------------------------------------------------------

const DOCUMENTS = "figala documents [list | show <document> | templates [show <template> | save <name> --file <text.md> | delete <template>] | create --client <client> (--template <name> | --file <text.md> | --pdf <file.pdf>) | edit <document> | send <document> | remind <document> | void <document> | duplicate <document> | delete <document> | pdf <document> [--out <file>]]";

/** --item "Website=4500", --item "Care plan=120/month", --item "Page=300 x 4" */
function items(v: Flags[string]) {
  if (!Array.isArray(v) || !v.length) return undefined;
  return v.map((s) => {
    const m = /^(.+)=\s*(\d+(?:\.\d{1,2})?)\s*(\/month)?\s*(?:x\s*(\d+(?:\.\d+)?))?$/.exec(s.trim());
    if (!m) throw new UsageError(`--item takes "<title>=<net price>", for example "Website=4500", "Care plan=120/month" or "Page=300 x 4" (got ${s})`);
    return given({ title: m[1]!.trim(), unit_price_cents: Math.round(Number(m[2]) * 100), monthly: m[3] ? true : undefined, quantity: m[4] ? Number(m[4]) : undefined });
  });
}
/** --signer "Anna Kovacs <anna@example.com>" */
function signers(v: Flags[string]) {
  if (!Array.isArray(v) || !v.length) return undefined;
  return v.map((s) => {
    const m = /^(.+?)\s*<([^<>\s]+@[^<>\s]+)>$/.exec(s.trim());
    if (!m) throw new UsageError(`--signer takes "Name <address>" (got ${s})`);
    return { name: m[1]!, email: m[2]! };
  });
}

export async function documents(ctx: Ctx, sub: string | undefined, args: string[], f: Flags) {
  const api = await agencyApi(ctx);
  const fields = async (clientId?: string) => given({ title: text(f.title), body_md: text(f.file) ? readText(ctx, text(f.file)!) : undefined, file_id: text(f.pdf) ? (await uploadFile(api, readLocal(ctx, text(f.pdf)!), clientId)).id : undefined,
    agency_project_id: text(f.project) ? (await findProjectOf(ctx, api, text(f.project))).id : undefined, items: items(f.item), currency: text(f.currency), valid_until: field(f["valid-until"]), ends_on: field(f["ends-on"]), message: field(f.message),
    agency_signs: f["agency-signs"] ? true : f["client-only"] ? false : undefined, signers: signers(f.signer) });
  const draft = (d: A) => {
    const p = d.preview, open = [...p.missing.map((m: A) => `${m.variable}: ${m.where}`), ...p.unknown.map((u: string) => `unknown variable ${u}`), ...p.placeholders.map((x: string) => `to fill in: [${x}]`), ...(p.signers_missing ? ["nobody to sign: pass --signer, or add the client's contact and email"] : [])];
    ctx.out.result({ document: d, next_step: p.ready ? `figala documents send ${d.number}` : "Fill in what preview lists, then send it." }, [`#${d.number} ${d.title} (${d.kind}, ${d.status})`, ...(p.ready ? [`Ready. Next: figala documents send ${d.number}`] : ["Before it can go out:", ...open.map((o) => `  ${o}`)])].join("\n"));
    return EXIT.ok;
  };
  switch (sub ?? "list") {
    case "list": {
      const d = (await get(api, "/v1/agency/documents", { client_id: text(f.client) ? (await findClient(api, text(f.client)!)).id : undefined, agency_project_id: text(f.project) ? (await findProjectOf(ctx, api, text(f.project))).id : undefined, kind: text(f.kind), status: text(f.status) })) as A[];
      ctx.out.result({ documents: d }, table(d.map((x) => ({ ...documentRow(x), number: `#${x.number}`, price: [money(x.price_once_cents, x.currency), x.price_monthly_cents ? `${money(x.price_monthly_cents, x.currency)}/month` : ""].filter(Boolean).join(" + ") })), ["number", "title", "client", "status", "waiting_for", "price"])
        || "No documents yet: figala documents templates");
      return EXIT.ok;
    }
    case "show": {
      const d = await readDocument(api, (await findDocument(api, one(args, "figala documents show <document>"))).id);
      ctx.out.result({ document: d }, [`#${d.number} ${d.title} (${d.kind}, ${d.status})${d.client ? `, ${d.client.name}` : ""}`, ...d.signers.map((s: A) => `  ${s.side}: ${s.name} <${s.email}> ${s.status}${s.signed_at ? ` ${s.signed_at}` : ""}`), ...(d.url ? [d.url] : []), ...(d.body_md ? ["", d.body_md] : []),
        ...(d.record.length ? ["", ...d.record.map((r: A) => `${r.at}  ${r.text}`)] : [])].join("\n"));
      return EXIT.ok;
    }
    case "templates": {
      if (args[0] === "show") { const t = await findTemplate(api, args[1] ?? ""); ctx.out.result({ template: t }, t.body_md); return EXIT.ok; }
      if (args[0] === "save") {
        if (!args[1] || !text(f.file)) throw new UsageError("usage: figala documents templates save <name> --file <text.md> [--kind proposal|contract|other] [--item …]");
        const t = (await api.request<A>("POST", "/v1/agency/templates", { body: given({ kind: text(f.kind) ?? "contract", name: args[1], body_md: readText(ctx, text(f.file)!), items: items(f.item) }) })).data;
        ctx.out.result({ template: t }, `Template ${t.name} saved.`);
        return EXIT.ok;
      }
      if (args[0] === "delete") {
        const t = await findTemplate(api, args[1] ?? "", true);
        await confirm(ctx, { yes: !!f.yes, action: `delete the template ${t.name} permanently`, name: t.name });
        await api.request("DELETE", `/v1/agency/templates/${t.id}`);
        ctx.out.result({ deleted: t.name }, `Template ${t.name} deleted.`);
        return EXIT.ok;
      }
      if (args[0]) throw new UsageError("usage: figala documents templates [show <template> | save <name> --file <text.md> | delete <template>]");
      const t = await templates(api);
      ctx.out.result(t, table(t.templates, ["id", "kind", "name", "description"]));
      return EXIT.ok;
    }
    case "create": {
      const c = await findClient(api, text(f.client) ?? one([], "figala documents create --client <client> (--template <name> | --file <text.md> | --pdf <file.pdf>)"));
      const template_id = text(f.template) ? (await findTemplate(api, text(f.template)!)).id : undefined;
      return draft((await api.request<A>("POST", "/v1/agency/documents", { body: given({ client_id: c.id, template_id, ...(await fields(c.id)), kind: text(f.kind) }) })).data);
    }
    case "edit": {
      const d = await findDocument(api, one(args, "figala documents edit <document> [--file <text.md>] [--item …]")), body = await fields(d.client?.id);
      if (!Object.keys(body).length) throw new UsageError("nothing to change: pass --file, --item, --title, --valid-until, …");
      return draft((await api.request<A>("PATCH", `/v1/agency/documents/${d.id}`, { body })).data);
    }
    case "duplicate": return draft((await api.request<A>("POST", `/v1/agency/documents/${(await findDocument(api, one(args, "figala documents duplicate <document>"))).id}/duplicate`)).data);
    case "send": case "remind": case "void": {
      const d = await findDocument(api, one(args, `figala documents ${sub} <document>`), true);
      const what = { action: sub as "send" | "remind" | "void", signers: signers(f.signer), message: field(f.message), link_only: !!f["link-only"] }, will = await sendPreview(api, d.id, what);
      const to = (will.to as A[] | undefined)?.map((s) => s.email).join(", ");
      await askToSend(ctx, f, sub === "void" ? `withdraw document ${d.number} (${d.title}); its link stops working` : what.link_only ? `freeze document ${d.number} (${d.title}) and make its link` : `${sub === "remind" ? "remind" : "send"} ${to} ${sub === "remind" ? "of" : "the document"} ${d.number} (${d.title})`, String(d.number), will);
      const r = await sendDocument(api, d.id, what);
      ctx.out.result(r, r.warning ?? (sub === "void" ? `#${d.number} is withdrawn.` : sub === "remind" ? `The reminder went to ${to}.` : `${what.link_only ? "The link is ready." : `Sent to ${to}.`}\nThe link: ${r.url}`));
      return EXIT.ok;
    }
    case "delete": {
      const d = await findDocument(api, one(args, "figala documents delete <document> --yes"), true);
      await confirm(ctx, { yes: !!f.yes, action: `delete document ${d.number} (${d.title}) permanently`, name: String(d.number) });
      await api.request("DELETE", `/v1/agency/documents/${d.id}`);
      ctx.out.result({ deleted: `#${d.number} ${d.title}` }, `#${d.number} deleted.`);
      return EXIT.ok;
    }
    case "pdf": return save(ctx, api, `/v1/agency/documents/${(await findDocument(api, one(args, "figala documents pdf <document> [--out <file>]"))).id}/pdf`, text(f.out), !!f.force);
    default: throw new UsageError(`usage: ${DOCUMENTS}`);
  }
}

// --- figala agency -----------------------------------------------------------------------------------------------------------------

const AGENCY = "figala agency [overview | register <name> | settings | own-site [<project> | none] | logo <image | none> | revenue | timeline | connections | disconnect <organization> | tasks [add <client> <title> | edit <id> | delete <id>] | reports [create | edit | send] | forms [add | edit | delete] | files [upload <file> | get <id> | delete <id>] | export]";

export async function agency(ctx: Ctx, sub: string | undefined, args: string[], f: Flags) {
  if (sub === "register") {
    const api = await signedIn(ctx), name = one(args, "figala agency register <name> [--website <url>] [--org <organization id>]");
    // Without --org a new organization opens for the agency; an existing one is chosen explicitly.
    const orgs = ctx.orgFlag ? ((await api.request<A>("GET", "/v1/me", { noOrg: true })).data?.organizations ?? []) as A[] : [];
    const organization_id = ctx.orgFlag ? orgs.find((o) => o.id === ctx.orgFlag || o.slug === ctx.orgFlag)?.id ?? ctx.orgFlag : undefined;
    const w = (await api.request<A>("POST", "/v1/agency", { noOrg: true, body: given({ name, website: field(f.website), country: field(f.country), contact_email: field(f.email), organization_id }) })).data;
    ctx.out.result({ agency: w, next_step: `Work in it with --org ${w.org_id}, or make it the default: figala orgs use ${w.slug}` }, [`${w.name} is registered as an agency (organization ${w.slug}).`, "The Pro limits of its own site are free for the first 30 days, then while at least one client pays for a plan.",
      `Next: figala orgs use ${w.slug}, then figala clients add <name>`].join("\n"));
    return EXIT.ok;
  }
  const api = await agencyApi(ctx);
  switch (sub ?? "overview") {
    case "overview": {
      const o = await get(api, "/v1/agency/overview"), w = o.workspace;
      ctx.out.result(o, [`${w.name}: ${w.paying_clients} paying ${w.paying_clients === 1 ? "client" : "clients"}, ${w.limits.projects_in_build.used} of ${w.limits.projects_in_build.limit} projects in the making`,
        ...(o.revenue ? [`share: ${o.revenue.expected_monthly.map((x: A) => money(x.cents, x.currency)).filter(Boolean).join(", ") || "0 EUR"} a month at ${o.revenue.rate * 100}%`] : []), "",
        o.todos.items.length ? `to do (${o.todos.total}):\n${o.todos.items.slice(0, 15).map((t: A) => `  ${t.title}${t.client ? ` (${t.client.name})` : ""}${t.detail ? `\n    ${t.detail}` : ""}`).join("\n")}` : "Nothing waits for you.",
        "", `clients: ${o.board.map((b: A) => `${b.stage} ${b.clients}`).join(", ")}`, `projects: ${o.projects.by_phase.map((p: A) => `${p.phase} ${p.count}`).join(", ")}`].join("\n"));
      return EXIT.ok;
    }
    case "settings": {
      const body = given({ name: text(f.name), website: field(f.website), country: field(f.country), contact_email: text(f.email), legal_name: field(f["legal-name"]), address: field(f.address), tax_id: field(f["tax-id"]), signer_name: field(f.signer), signer_title: field(f["signer-title"]),
        reports_auto_send: f["auto-reports"] === "on" ? true : f["auto-reports"] === "off" ? false : undefined });
      const w = Object.keys(body).length ? (await api.request<A>("PATCH", "/v1/agency", { body })).data : await get(api, "/v1/agency");
      ctx.out.result({ agency: w }, ["name", "website", "country", "contact_email", "legal_name", "address", "tax_id", "signer_name", "signer_title", "reports_auto_send"].map((k) => `${k.padEnd(18)} ${w[k] ?? "-"}`).join("\n"));
      return EXIT.ok;
    }
    case "own-site": {
      const w = args[0] ? (await api.request<A>("PUT", "/v1/agency/own-site", { body: { project_id: args[0] === "none" ? null : (await findOwnProject(api, args[0])).id } })).data : await get(api, "/v1/agency"), s = w.own_site;
      ctx.out.result({ own_site: s }, s.project ? `${s.project.slug}: ${s.state === "pro" ? "Pro limits, free of charge" : s.state}${s.days_left !== null ? ` (${s.entitled ? `${s.days_left} days left without a paying client` : "no paying client"})` : ""}` : "No own site is chosen: figala agency own-site <project>");
      return EXIT.ok;
    }
    case "logo": {
      const w = await get(api, "/v1/agency"), at = `/v1/orgs/${w.org_id}/branding/logo`, file = one(args, "figala agency logo <image (PNG or WebP, 256 KB at most) | none>");
      const b = file === "none" ? (await api.request<A>("DELETE", at)).data : (await api.request<A>("PUT", at, { raw: readLocal(ctx, file).bytes })).data;
      ctx.out.result({ branding: b }, b.logo ? "The logo is on the client room, the documents page and the invitations." : "No logo.");
      return EXIT.ok;
    }
    case "revenue": {
      const r = await get(api, "/v1/agency/revenue"), sum = (x: A[]) => x.map((m) => money(m.cents, m.currency)).filter(Boolean).join(", ") || "0 EUR";
      ctx.out.result({ revenue: r }, [`expected a month: ${sum(r.expected_monthly)} (${r.rate * 100}% of what the clients pay)`, `this quarter (${r.quarter.period}): ${sum(r.quarter.earned)}`, `all time: ${sum(r.total)}`,
        ...block("clients", r.clients.map((c: A) => ({ client: c.client?.name ?? c.organization?.name, status: c.status, pays_a_month: money(c.plan?.monthly_cents, c.currency), your_share: money(c.expected_monthly_cents, c.currency) })), ["client", "status", "pays_a_month", "your_share"])].join("\n"));
      return EXIT.ok;
    }
    case "timeline": {
      const r = await api.request<A[]>("GET", "/v1/agency/events", { query: { client_id: text(f.client) ? (await findClient(api, text(f.client)!)).id : undefined, agency_project_id: text(f.project) ? (await findProjectOf(ctx, api, text(f.project))).id : undefined, limit: text(f.limit), cursor: text(f.cursor) } });
      ctx.out.result({ events: r.data, next_cursor: r.body?.next_cursor ?? null }, table(r.data.map(eventRow), ["at", "kind", "client", "by", "body"]) || "Nothing happened yet.");
      return EXIT.ok;
    }
    case "connections": {
      const l = (await get(api, "/v1/agency/links")) as A[];
      ctx.out.result({ connections: l }, table(l.map((x) => ({ organization: x.organization.slug, client: x.client?.name, since: x.since, ended: x.ended_at })), ["organization", "client", "since", "ended"]) || "No connected organizations yet: a launch connects the client's.");
      return EXIT.ok;
    }
    case "disconnect": {
      const org = one(args, "figala agency disconnect <organization> --yes");
      await confirm(ctx, { yes: !!f.yes, action: `end the connection with ${org} (you lose access to its projects and your share at once)`, name: org });
      const r = await endConnection(api, org);
      ctx.out.result(r, `The connection with ${r.ended} has ended.`);
      return EXIT.ok;
    }
    case "tasks": return tasks(ctx, api, args, f);
    case "reports": return reports(ctx, api, args, f);
    case "forms": return forms(ctx, api, args, f);
    case "files": return files(ctx, api, args, f);
    case "export": return save(ctx, api, "/v1/agency/export", text(f.out), !!f.force);
    default: throw new UsageError(`usage: ${AGENCY}`);
  }
}

async function tasks(ctx: Ctx, api: Api, [sub, ...args]: string[], f: Flags) {
  const project = text(f.project) ? await findProjectOf(ctx, api, text(f.project)) : null;
  const body = given({ title: text(f.title), body: field(f.body), status: text(f.status), reply: field(f.reply), due_on: field(f.due), client_visible: f.visible === "yes" ? true : f.visible === "no" ? false : undefined, agency_project_id: project?.id });
  if (!sub || sub === "list") {
    const t = (await get(api, "/v1/agency/tasks", { client_id: text(f.client) ? (await findClient(api, text(f.client)!)).id : undefined, agency_project_id: project?.id, status: f.all ? undefined : text(f.status) ?? "active" })) as A[];
    ctx.out.result({ tasks: t }, table(t.map((x) => ({ ...x, client: x.client.name })), ["id", "kind", "status", "client", "due_on", "title"]) || "No open tasks.");
    return EXIT.ok;
  }
  if (sub === "add") {
    if (!args[1]) throw new UsageError("usage: figala agency tasks add <client> <title> [--body …] [--due <date>] [--request]");
    const t = (await api.request<A>("POST", "/v1/agency/tasks", { body: { ...body, client_id: (await findClient(api, args[0]!)).id, title: args.slice(1).join(" "), ...(f.request ? { kind: "request" } : {}) } })).data;
    ctx.out.result({ task: t }, `Task ${t.id} added for ${t.client.name}.`);
    return EXIT.ok;
  }
  const at = `/v1/agency/tasks/${encodeURIComponent(one(args, `figala agency tasks ${sub} <id>`))}`;
  if (sub === "edit") {
    if (!Object.keys(body).length) throw new UsageError("nothing to change: pass --status, --reply, --title, --body, --due or --visible");
    const t = (await api.request<A>("PATCH", at, { body })).data;
    ctx.out.result({ task: t }, `${t.title}: ${t.status}.`);
    return EXIT.ok;
  }
  if (sub !== "delete") throw new UsageError("usage: figala agency tasks [list | add <client> <title> | edit <id> | delete <id>]");
  await confirm(ctx, { yes: !!f.yes, action: `delete the task ${args[0]} permanently`, name: args[0]! });
  await api.request("DELETE", at);
  ctx.out.result({ deleted: args[0] }, "Task deleted.");
  return EXIT.ok;
}

async function reports(ctx: Ctx, api: Api, [sub, ...args]: string[], f: Flags) {
  if (!sub || sub === "list") {
    const r = (await get(api, "/v1/agency/reports", { client_id: text(f.client) ? (await findClient(api, text(f.client)!)).id : undefined, agency_project_id: text(f.project) ? (await findProjectOf(ctx, api, text(f.project))).id : undefined, month: text(f.month) })) as A[];
    ctx.out.result({ reports: r }, table(r.map((x) => ({ ...x, client: x.client.name })), ["id", "month", "client", "project", "status", "sent_at"]) || "No reports yet: figala agency reports create --project <project>");
    return EXIT.ok;
  }
  if (sub === "create") {
    const p = await findProjectOf(ctx, api, text(f.project)), r = (await api.request<A>("POST", `/v1/agency/projects/${p.id}/reports`, { body: { month: text(f.month) ?? lastMonth() } })).data;
    ctx.out.result({ report: r }, `The ${r.month} report of ${r.project} is ready (${r.id}). Next: figala agency reports send ${r.id}`);
    return EXIT.ok;
  }
  if (sub !== "edit" && sub !== "send") throw new UsageError("usage: figala agency reports [list | create | edit <id> | send <id>] [--project <p>] [--month 2026-12]");
  const r = await findReport(ctx, api, { report: args[0], project: text(f.project), month: text(f.month) });
  if (sub === "edit") {
    const body = given({ note: field(f.note), status: text(f.status) });
    if (!Object.keys(body).length) throw new UsageError("nothing to change: pass --note or --status draft|approved|skipped");
    const u = (await api.request<A>("PATCH", `/v1/agency/reports/${r.id}`, { body })).data;
    ctx.out.result({ report: u }, `The ${u.month} report of ${u.project}: ${u.status}.`);
    return EXIT.ok;
  }
  const will = await reportPreview(api, r);
  await askToSend(ctx, f, `send ${will.to} the ${r.month} report of ${r.project}`, r.month, will);
  const s = (await api.request<A>("POST", `/v1/agency/reports/${r.id}/send`)).data;
  ctx.out.result(s, `The report went to ${s.sent_to}.`);
  return EXIT.ok;
}

async function forms(ctx: Ctx, api: Api, [sub, ...args]: string[], f: Flags) {
  if (!sub || sub === "list") {
    const l = (await get(api, "/v1/agency/forms")) as A[];
    ctx.out.result({ forms: l }, table(l, ["id", "name", "enabled", "submissions", "url"]) || "No lead forms yet: figala agency forms add \"Website\"");
    return EXIT.ok;
  }
  const fields = Array.isArray(f.field) && f.field.length ? Object.fromEntries(f.field.map((x) => {
    const m = /^(phone|company|website|budget)=(off|optional|required)$/.exec(x);
    if (!m) throw new UsageError(`--field takes phone|company|website|budget=off|optional|required (got ${x})`);
    return [m[1]!, m[2]!];
  })) : undefined;
  const body = given({ name: text(f.name), title: text(f.title), intro: field(f.intro), button: text(f.button), thanks: text(f.thanks), fields, enabled: f.enable ? true : f.disable ? false : undefined });
  if (sub === "add") {
    const x = (await api.request<A>("POST", "/v1/agency/forms", { body: { ...body, ...(args[0] ? { name: args[0] } : {}) } })).data;
    ctx.out.result({ form: x }, `The form's page: ${x.url}\nFor your own site:\n${x.html}`);
    return EXIT.ok;
  }
  if (sub !== "edit" && sub !== "delete") throw new UsageError("usage: figala agency forms [list | add <name> | edit <form> | delete <form>]");
  const x = await findForm(api, one(args, `figala agency forms ${sub} <form>`), sub === "delete");
  if (sub === "edit") {
    const u = (await api.request<A>("PATCH", `/v1/agency/forms/${x.id}`, { body })).data;
    ctx.out.result({ form: u }, `${u.name} saved.`);
    return EXIT.ok;
  }
  await confirm(ctx, { yes: !!f.yes, action: `delete the form ${x.name} (pages that embed it stop working)`, name: x.name });
  await api.request("DELETE", `/v1/agency/forms/${x.id}`);
  ctx.out.result({ deleted: x.name }, `${x.name} deleted.`);
  return EXIT.ok;
}

async function files(ctx: Ctx, api: Api, [sub, ...args]: string[], f: Flags) {
  const client = text(f.client) ? await findClient(api, text(f.client)!) : null;
  if (!sub || sub === "list") {
    const l = (await get(api, "/v1/agency/files", { client_id: client?.id })) as A[];
    ctx.out.result({ files: l }, table(l, ["id", "name", "content_type", "size", "created_at"]) || "No files yet.");
    return EXIT.ok;
  }
  const what = one(args, `figala agency files ${sub} <${sub === "upload" ? "file" : "id"}>`);
  if (sub === "upload") {
    const r = await uploadFile(api, readLocal(ctx, what), client?.id);
    ctx.out.result({ file: r }, `${r.name} uploaded (${r.id}).`);
    return EXIT.ok;
  }
  if (sub === "get") return save(ctx, api, `/v1/agency/files/${encodeURIComponent(what)}`, text(f.out), !!f.force);
  if (sub !== "delete") throw new UsageError("usage: figala agency files [list | upload <file> [--client <client>] | get <id> [--out <file>] | delete <id>]");
  await confirm(ctx, { yes: !!f.yes, action: `delete the file ${what} permanently`, name: what });
  await api.request("DELETE", `/v1/agency/files/${encodeURIComponent(what)}`);
  ctx.out.result({ deleted: what }, "File deleted.");
  return EXIT.ok;
}

export const USAGE = { agency: AGENCY, clients: CLIENTS, documents: DOCUMENTS };
