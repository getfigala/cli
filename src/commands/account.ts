// What the organization has used this month and what it pays for, from the terminal and for an agent (whoami with include). Reading
// only: paying, changing a plan and cancelling are done by the signed-in user in the dashboard, and the result carries that link.
//
//   figala usage      build minutes, traffic, logs, app email against the limits, and the free plan's awake hours
//   figala billing    the plan, what is paid for, when it renews or ends, an unpaid invoice, and where to cancel
import type { Api } from "../api.ts";
import { type Ctx, signedIn } from "../context.ts";
import { CliError, EXIT, table } from "../output.ts";
import { orgId } from "./manage.ts";

interface Meter { used: number; limit: number | null }
interface UsageRow {
  scope: "project" | "organization"; plan: string; project_name?: string; project_slug?: string; projects?: string[];
  build_minutes: Meter; served_bytes: Meter; log_bytes: Meter; mail?: Meter; database_bytes?: Meter | null;
}
export interface Usage {
  month: string; warning_ratio: number; usage: UsageRow[];
  free: { awake_hours: { used_hours: number; limit_hours: number; exhausted: boolean; resets_at: string }; active_projects: Meter; paused_projects: number } | null;
}

export async function readUsage(api: Api) {
  const u = (await api.request<Usage>("GET", `/v1/orgs/${await orgId(api)}/usage`)).data;
  const [y, m] = u.month.split("-").map(Number) as [number, number];
  // The meters that are close to their limit, in words: an agent tells the user before a build waits or a mail stays behind.
  const near = u.usage.flatMap((r) => (["build_minutes", "served_bytes", "log_bytes", "mail", "database_bytes"] as const).flatMap((k) => {
    const v = r[k];
    return v && v.limit && v.used >= v.limit * u.warning_ratio ? [`${r.project_slug ?? "the organization"}: ${k.replace("_", " ")} at ${Math.round((v.used / v.limit) * 100)}%`] : [];
  }));
  if (u.free && u.free.awake_hours.used_hours >= u.free.awake_hours.limit_hours * u.warning_ratio) near.push(`free projects: awake hours at ${Math.round((u.free.awake_hours.used_hours / u.free.awake_hours.limit_hours) * 100)}%`);
  return { ...u, resets_at: new Date(Date.UTC(y, m, 1)).toISOString(), near_limit: near };
}

/** Traffic and logs count in powers of ten (1 GB = 10^9 bytes), the database in powers of two, like the limits themselves. */
const bytes = (n: number, base: 1000 | 1024) => {
  let i = 0, v = n;
  while (v >= base && i < 3) { v /= base; i++; }
  return `${i && v < 10 ? Math.round(v * 10) / 10 : Math.round(v)} ${["B", "KB", "MB", "GB"][i]}`;
};
const of = (m: Meter | null | undefined, f: (n: number) => string) => (!m ? "" : m.limit === null ? f(m.used) : `${f(m.used)} of ${f(m.limit)}`);

export async function usageCmd(ctx: Ctx): Promise<number> {
  const u = await readUsage(await signedIn(ctx));
  const n = (x: number) => String(Math.round(x * 10) / 10);
  ctx.out.result(u, [
    `${u.month}, until ${u.resets_at.slice(0, 10)}`,
    table(u.usage.map((r) => ({ project: r.project_slug ?? `${(r.projects ?? []).join(", ")} (shared)`, plan: r.plan, build: of(r.build_minutes, n), traffic: of(r.served_bytes, (x) => bytes(x, 1000)),
      logs: of(r.log_bytes, (x) => bytes(x, 1000)), email: of(r.mail, n), database: of(r.database_bytes, (x) => bytes(x, 1024)) })), ["project", "plan", "build", "traffic", "logs", "email", "database"]) || "No projects.",
    "Build in minutes, email in messages.",
    ...(u.free ? [`Free projects: ${n(u.free.awake_hours.used_hours)} of ${n(u.free.awake_hours.limit_hours)} awake hours; ${u.free.active_projects.used} of ${u.free.active_projects.limit} active${u.free.paused_projects ? `, ${u.free.paused_projects} paused` : ""}.`] : []),
    ...(u.near_limit.length ? [`Close to the limit: ${u.near_limit.join("; ")}.`] : []),
  ].join("\n"));
  return EXIT.ok;
}

// --- billing ------------------------------------------------------------------------------------------------------

interface Item { item: string | null; quantity: number; interval: string | null; free?: boolean; ends_at?: string | null }
interface Subscription {
  status: string | null; plan_kind: string | null;
  subscription: { status: string; interval: string; currency: string; current_period_end: string | null; cancel_at: string | null; ended_at: string | null; items: Item[]; pending_plan: { plan: string; effective_at: string } | null } | null;
  pending_start: { starts_at: string; plan: string } | null; pending_payment: { pay_by: string; plan: string } | null; overdue: Record<string, unknown> | null;
  invoices: Array<{ number: string | null; status: string; currency: string; total_gross: number; paid_at: string | null }>;
}

const link = (ctx: Ctx, org: string) => `${ctx.panel ?? ctx.apiBase.replace("://api.", "://")}/szamlazas?org=${encodeURIComponent(org)}&lap=szamlazas`;

/** The answer to "what do we pay for, when does it renew, how do I cancel": without names, addresses and tax ids. */
export async function readBilling(ctx: Ctx, api: Api) {
  const org = await orgId(api), manage_url = link(ctx, org);
  let s: Subscription;
  try { s = (await api.request<Subscription>("GET", `/v1/orgs/${org}/subscription`)).data; } catch (e) {
    // An API token has no role, and a developer may not read the invoices: the page still answers the user.
    if (e instanceof CliError && /^auth\.(token_not_allowed|forbidden)$/.test(String(e.data?.code))) throw new CliError(e.message, e.exit, { ...e.data, manage_url, next_step: `Billing is for the owner, an admin or the billing role, signed in as themselves (figala login). The user reads it at ${manage_url}.` });
    throw e;
  }
  const x = s.subscription, live = !!x && !["canceled", "incomplete_expired"].includes(x.status);
  const last = s.invoices[0];
  return {
    plan: s.plan_kind === "business" ? "business" : live && x!.items.length ? "pro" : "free", status: s.status,
    subscription: live ? { status: x!.status, interval: x!.interval, renews_at: x!.cancel_at ? null : x!.current_period_end, ends_at: x!.cancel_at,
      items: x!.items.map((i) => ({ item: i.item, quantity: i.quantity, interval: i.interval, ...(i.free ? { free: true } : {}), ...(i.ends_at ? { ends_at: i.ends_at } : {}) })), pending_plan: x!.pending_plan ? { plan: x!.pending_plan.plan, effective_at: x!.pending_plan.effective_at } : null } : null,
    pending_start: s.pending_start ? { starts_at: s.pending_start.starts_at, plan: s.pending_start.plan } : null,
    pending_payment: s.pending_payment ? { pay_by: s.pending_payment.pay_by, plan: s.pending_payment.plan } : null,
    overdue: s.overdue,
    last_invoice: last ? { number: last.number, status: last.status, total: last.total_gross / 100, currency: last.currency.toUpperCase(), paid_at: last.paid_at } : null,
    manage_url,
    next_step: `Paying, changing the plan, invoices and cancelling: the signed-in user at ${manage_url}. One project is cancelled in its own settings (plan: Free); it runs until the end of the paid period.`,
  };
}

const day = (s: string | null | undefined) => s?.slice(0, 10) ?? "";
export async function billingCmd(ctx: Ctx): Promise<number> {
  const b = await readBilling(ctx, await signedIn(ctx)), s = b.subscription;
  ctx.out.result(b, [
    !s ? "The free plan: nothing to pay." : `${b.plan === "business" ? "Business" : "Pro"}, ${s.interval === "year" ? "paid yearly" : "paid monthly"}: ${s.ends_at ? `cancelled, ends on ${day(s.ends_at)}` : `renews on ${day(s.renews_at)}`}.`,
    ...(s?.items.length ? [table(s.items.map((i) => ({ item: i.item ?? "", quantity: String(i.quantity), billed: i.free ? "free" : i.interval ?? "" })), ["item", "quantity", "billed"])] : []),
    ...(s?.pending_plan ? [`From ${day(s.pending_plan.effective_at)}: ${s.pending_plan.plan}.`] : []),
    ...(b.pending_start ? [`Ordered: ${b.pending_start.plan}, starts on ${day(b.pending_start.starts_at)}.`] : []),
    ...(b.pending_payment ? [`The first payment did not go through: pay by ${day(b.pending_payment.pay_by)}.`] : []),
    ...(b.overdue ? ["An invoice is unpaid."] : []),
    ...(b.last_invoice ? [`Last invoice: ${b.last_invoice.number ?? ""} ${b.last_invoice.total.toFixed(2)} ${b.last_invoice.currency}, ${b.last_invoice.status}.`] : []),
    `Pay, change the plan, download invoices, cancel: ${b.manage_url}`,
  ].join("\n"));
  return EXIT.ok;
}
