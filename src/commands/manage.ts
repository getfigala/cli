// What the panel's settings pages do, from the terminal: pause a free project, hand a project over, read and apply its
// figala.toml, the notification channels, and who is in the organization. Changing members, and anything that erases for
// good, needs a signed-in person in the panel (D115); those are not commands.
//
//   figala pause [--project <p>]                         the free project stops; the data stays; `figala resume` brings it back
//   figala transfer <organization|email> [--note <text>] offer the project; the receiver gets an email with the link
//   figala transfer list | cancel <id>
//   figala config [show] | apply [<file>] [--dry-run]    the live settings as figala.toml, or change them from a file
//   figala notifications [list] | connect slack|discord --stdin | connect telegram [--group] | test <id> | remove <id>
//                        | on <event> --channel <id|email> | off <event> --channel <id|email>
//   figala members                                       who is in the organization, and the open invitations
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Api } from "../api.ts";
import { type Ctx, confirm, currentProject, signedIn } from "../context.ts";
import { CliError, EXIT, table, UsageError } from "../output.ts";

type P = { project?: string | undefined };

export async function pauseCmd(ctx: Ctx, flags: P & { yes: boolean }): Promise<number> {
  const { api, project } = await currentProject(ctx, await signedIn(ctx), flags.project);
  await confirm(ctx, { yes: flags.yes, action: `pause ${project.slug} (the app, its jobs and its database stop; the data stays)`, name: project.slug });
  const r = (await api.request<{ status: string; deletion_date: string }>("POST", `/v1/projects/${project.id}/pause`)).data;
  ctx.out.result({ project: project.slug, ...r, next_step: "Bring it back with `figala resume`." },
    `${project.slug} is paused. Resume it with \`figala resume\`. If nobody does, it is deleted on ${r.deletion_date}, after two emails.`);
  return EXIT.ok;
}

// --- transfer -----------------------------------------------------------------------------------------------------

export interface Transfer {
  id: string; status: string; direction?: "incoming" | "outgoing"; project: { name: string; slug: string }; from: { id: string; slug?: string; name?: string };
  to: { id: string; slug?: string; name?: string } | null; to_email: string | null; expires_at: string; accept_url: string;
}
export const orgId = async (api: Api): Promise<string> => {
  const id = (await api.request<{ organization?: { id?: string } | null }>("GET", "/v1/me")).data?.organization?.id;
  if (!id) throw new CliError("no organization is selected", EXIT.usage, { code: "org.not_selected", next_step: "`figala orgs` lists them, `figala orgs use <slug>` sets the default (or pass --org)." });
  return id;
};
export const listTransfers = async (api: Api) => (await api.request<Transfer[]>("GET", `/v1/orgs/${await orgId(api)}/transfers`)).data ?? [];
const party = (t: Transfer) => t.to?.slug ?? t.to?.name ?? t.to_email ?? "";

const TRANSFER = "usage: figala transfer <organization|email> [--note <text>] [--project <p>] --yes | figala transfer list | figala transfer cancel <id>";
export async function transferCmd(ctx: Ctx, args: string[], flags: P & { note?: string | undefined; yes: boolean }): Promise<number> {
  const [first, second] = args;
  if (!first) throw new UsageError(TRANSFER);
  if (first === "list") {
    const l = await listTransfers(await signedIn(ctx));
    ctx.out.result({ transfers: l }, table(l.map((t) => ({ id: t.id, project: t.project.slug, direction: t.direction ?? "", to: party(t), status: t.status, expires: t.expires_at.slice(0, 10) })),
      ["id", "project", "direction", "to", "status", "expires"]) || "No transfers.");
    return EXIT.ok;
  }
  if (first === "cancel") {
    if (!second) throw new UsageError(TRANSFER);
    await (await signedIn(ctx)).request("DELETE", `/v1/transfers/${encodeURIComponent(second)}`);
    ctx.out.result({ canceled: second }, "The offer is withdrawn.");
    return EXIT.ok;
  }
  if (second) throw new UsageError(`one receiver, not "${first}" and "${second}"; for the project write --project. ${TRANSFER}`);
  const { api, project } = await currentProject(ctx, await signedIn(ctx), flags.project);
  await confirm(ctx, { yes: flags.yes, action: `offer the project ${project.slug} to ${first} (they get an email; after they accept, it is theirs and they pay for it)`, name: project.slug });
  const r = (await api.request<Transfer & { notified?: unknown }>("POST", `/v1/projects/${project.id}/transfer`, { body: { to: first, ...(flags.note ? { note: flags.note } : {}) } })).data;
  ctx.out.result({ transfer: r, next_step: `Give accept_url to the receiver. Withdraw it with \`figala transfer cancel ${r.id}\`.` },
    `Offered ${project.slug} to ${first}, open until ${r.expires_at.slice(0, 10)}.\nLink for the receiver: ${r.accept_url}\nWithdraw: figala transfer cancel ${r.id}`);
  return EXIT.ok;
}

// --- config -------------------------------------------------------------------------------------------------------

export async function configCmd(ctx: Ctx, args: string[], flags: P & { dryRun: boolean; json: boolean }): Promise<number> {
  const [sub = "show", file] = args;
  const { api, project } = await currentProject(ctx, await signedIn(ctx), flags.project);
  if (sub === "show") {
    const c = (await api.request<{ toml: string; applied_at: string | null; source: string | null; error: unknown }>("GET", `/v1/projects/${project.id}/config`)).data;
    // `figala config show > figala.toml` is what we tell everybody to run: under an agent the default JSON would land in the
    // file, and the next deploy would refuse it (found 12-29). JSON only when it is asked for.
    if (flags.json || ctx.env.FIGALA_OUTPUT === "json") ctx.out.result({ project: project.slug, ...c });
    else ctx.out.text(c.toml.trimEnd());
    return EXIT.ok;
  }
  if (sub === "apply") {
    const path = file ? resolve(ctx.options.cwd ?? process.cwd(), file) : join(ctx.root, "figala.toml");
    if (!existsSync(path)) throw new CliError(`no such file: ${file ?? "figala.toml"}`, EXIT.usage, { code: "config.file_missing", next_step: "Write the live settings to a file first: `figala config show > figala.toml`." });
    const r = (await api.request<{ changes?: string[]; warnings?: string[]; requires?: string; deployments?: unknown[] }>("PUT", `/v1/projects/${project.id}/config`,
      { raw: new Uint8Array(readFileSync(path)), contentType: "application/toml", query: flags.dryRun ? { dry_run: "true" } : {} })).data;
    const n = r.changes?.length ?? 0;
    const next = flags.dryRun ? "Nothing was changed. Apply it without --dry-run." : r.requires === "none" || !r.requires ? null : r.requires === "rebuild" ? "Run `figala deploy` to build with the new settings." : "Run `figala redeploy` to start with the new settings.";
    ctx.out.result({ project: project.slug, dry_run: flags.dryRun, ...r, ...(next ? { next_step: next } : {}) },
      [n ? `${flags.dryRun ? "Would change" : "Changed"}: ${n} setting${n === 1 ? "" : "s"}.` : "Nothing to change.", ...(r.changes ?? []).map((c) => `  ${c}`), ...(r.warnings ?? []).map((w) => `  warning: ${w}`), ...(next ? [next] : [])].join("\n"));
    return EXIT.ok;
  }
  throw new UsageError("usage: figala config [show | apply [<file>] [--dry-run]] [--project <p>]");
}

// --- notifications ------------------------------------------------------------------------------------------------

export interface Channel { id: string; kind: string; status: string; label: string | null; last_status: number | null; disabled_reason: string | null }
export interface Notifications { channels: Channel[]; email: { recipients: number }; rows: Array<{ key: string; group: string; events: string[]; email_required: boolean }>; rules: Record<string, string[]> }
export const readNotifications = async (api: Api) => { const org = await orgId(api); return { org, n: (await api.request<Notifications>("GET", `/v1/orgs/${org}/notifications`)).data }; };

/** `email`, a channel's id, or its kind when there is only one of that kind (slack, discord, telegram, webhook). */
export function pickChannel(n: Notifications, key: string): string {
  if (key === "email") return "email";
  const byId = n.channels.find((c) => c.id === key);
  if (byId) return byId.id;
  const byKind = n.channels.filter((c) => c.kind === key || c.label === key);
  if (byKind.length === 1) return byKind[0]!.id;
  throw new CliError(byKind.length ? `more than one ${key} channel: pass the id` : `no notification channel ${key}`, EXIT.usage, { code: "notification.channel_not_found",
    channels: ["email", ...n.channels.map((c) => `${c.id} (${c.kind})`)], next_step: "List them with `figala notifications`." });
}
/** The events of a panel row: one event switches with the ones it belongs to, the way the panel's switch does. */
export function eventGroup(n: Notifications, event: string): string[] {
  const row = n.rows.find((r) => r.key === event || r.events.includes(event));
  if (!row) throw new CliError(`no such event: ${event}`, EXIT.usage, { code: "notification.unknown_event", events: n.rows.flatMap((r) => r.events), next_step: "Pick one of these events." });
  return row.events;
}

const NOTIFY = "usage: figala notifications [list | connect slack|discord --stdin | connect telegram [--group] | test <id> | remove <id> | on|off <event> --channel <id|email>]";
export async function notificationsCmd(ctx: Ctx, args: string[], flags: { channel?: string | undefined; stdin: boolean; group: boolean }): Promise<number> {
  const [sub = "list", what] = args;
  const api = await signedIn(ctx);
  const { org, n } = await readNotifications(api);
  const label = (id: string) => (id === "email" ? "email" : n.channels.find((c) => c.id === id)?.kind ?? id);
  switch (sub) {
    case "list":
      ctx.out.result(n, [
        table([{ id: "email", kind: "email", status: "active", label: `${n.email.recipients} recipient${n.email.recipients === 1 ? "" : "s"}` }, ...n.channels.map((c) => ({ id: c.id, kind: c.kind, status: c.status, label: c.label ?? "" }))], ["id", "kind", "status", "label"]),
        table(n.rows.map((r) => ({ events: r.events.join(", "), goes_to: [...new Set((n.rules[r.events[0]!] ?? []).map(label))].join(", ") || "nobody" })), ["events", "goes_to"]),
      ].join("\n\n"));
      return EXIT.ok;
    case "connect": {
      if (what !== "slack" && what !== "discord" && what !== "telegram") throw new UsageError(NOTIFY);
      let url: string | undefined;
      if (what !== "telegram") {
        // The webhook address is a key: it comes from stdin, never from the command line (shell history, process list).
        if (!flags.stdin) throw new CliError(`the ${what} webhook address comes from stdin`, EXIT.usage, { code: "notification.url_from_stdin", next_step: `figala notifications connect ${what} --stdin < webhook-url.txt` });
        url = (await ctx.readStdin()).trim();
      }
      const c = (await api.request<Channel & { connect_url?: string }>("POST", `/v1/orgs/${org}/notification-channels`, { body: { kind: what, ...(url ? { url } : {}), ...(flags.group ? { group: true } : {}) } })).data;
      ctx.out.result({ channel: c, ...(c.connect_url ? { next_step: "The user opens connect_url in Telegram within 30 minutes and presses Start." } : {}) },
        c.connect_url ? `Open this in Telegram within 30 minutes and press Start: ${c.connect_url}` : `Connected: ${c.kind}${c.label ? ` (${c.label})` : ""}. A test message is on its way.`);
      return EXIT.ok;
    }
    case "test": case "remove": {
      if (!what) throw new UsageError(NOTIFY);
      const id = pickChannel(n, what);
      if (id === "email") throw new UsageError("email is always on; it has no test and cannot be removed");
      if (sub === "test") await api.request("POST", `/v1/notification-channels/${id}/test`); else await api.request("DELETE", `/v1/notification-channels/${id}`);
      ctx.out.result(sub === "test" ? { tested: id } : { removed: id }, sub === "test" ? "A test message is on its way." : `Removed: ${label(id)}.`);
      return EXIT.ok;
    }
    case "on": case "off": {
      if (!what || !flags.channel) throw new UsageError(NOTIFY);
      const channel = pickChannel(n, flags.channel), events = eventGroup(n, what);
      const r = (await api.request<{ rules: Record<string, string[]> }>("PATCH", `/v1/orgs/${org}/alert-rules`, { body: { events, channel, enabled: sub === "on" } })).data;
      ctx.out.result({ events, channel, enabled: sub === "on", goes_to: r.rules?.[events[0]!] ?? [] }, `${events.join(", ")}: ${sub} for ${label(channel)}.`);
      return EXIT.ok;
    }
    default: throw new UsageError(NOTIFY);
  }
}

// --- members ------------------------------------------------------------------------------------------------------

export interface Members { members: Array<{ id: string; name: string; email: string; role: string; two_factor: boolean; last_active_at: string | null }>; invitations: Array<{ email: string; role: string; expires_at: string }> }
export async function membersCmd(ctx: Ctx): Promise<number> {
  const api = await signedIn(ctx);
  const m = (await api.request<Members>("GET", `/v1/orgs/${await orgId(api)}/members`)).data;
  ctx.out.result({ ...m, next_step: "Inviting, changing a role and removing need a signed-in person: Settings > Members in the dashboard." }, [
    table(m.members.map((x) => ({ name: x.name, email: x.email, role: x.role, two_step: x.two_factor ? "yes" : "no", last_seen: x.last_active_at?.slice(0, 10) ?? "" })), ["name", "email", "role", "two_step", "last_seen"]),
    ...(m.invitations.length ? [`Invited:\n${table(m.invitations.map((x) => ({ email: x.email, role: x.role, expires: x.expires_at.slice(0, 10) })), ["email", "role", "expires"])}`] : []),
  ].join("\n\n"));
  return EXIT.ok;
}
