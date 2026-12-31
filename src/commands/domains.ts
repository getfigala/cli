// `figala domains`: custom domains of a service (03. fejezet 3.10). The platform gives the records; the user sets them at
// their DNS provider (we never manage the customer's zone, D28), then `verify` checks at once.
//
//   figala domains [list]                          the project's domains with their status
//   figala domains add <hostname> [--apex-mode cloudflare|redirect|serve] [--migration]
//   figala domains status <hostname|id>            the status, the records to set, the warnings
//   figala domains verify <hostname|id>            check now (after setting the records)
//   figala domains mode <hostname|id> <redirect|serve>
//   figala domains remove <hostname|id>            asks first (30 days of quarantine; the records to remove come back)
import type { Api } from "../api.ts";
import { type Ctx, confirm, serviceTarget } from "../context.ts";
import { type Connect, connectInfo, dnsFields, dnsStep, withHosts } from "../dns-help.ts";
import { CliError, EXIT, table, UsageError } from "../output.ts";

export interface DomainFlags { project?: string | undefined; service?: string | undefined; apexMode?: string | undefined; migration: boolean; yes: boolean }
type Rec = { type: string; name: string; host?: string; value: string; purpose: string; phase: number; note?: string };
type Domain = { id: string; hostname: string; service_id: string; status: string; reason?: string | null; reason_text: string | null; detail?: string | null; records: Rec[]; warnings: string[]; ssl_status: string | null;
  last_checked_at: string | null; dns_zone?: string | null };

// `host` is the name relative to the zone, the way DNS panels ask for it; older API versions do not send it.
const recordsText = (rs: Rec[]) => rs.length ? table(rs.map((r) => ({ ...r, note: r.note ?? "" })), [...(rs.every((r) => r.host) ? ["type", "host"] : ["type", "name"]), "value", "purpose"]) : "";
const setRecords = (d: Domain) => d.status === "pending_dns" || d.status === "failed";

const noteLines = (c: Connect | null, rs: Rec[]) => dnsFields(c, rs).dns_notes?.map((n) => `\nnote: ${n}`).join("") ?? "";

async function projectDomains(api: Api, services: Array<{ id: string; name: string }>) {
  const all: Array<Domain & { service: string }> = [];
  for (const s of services) for (const d of (await api.request<Domain[]>("GET", `/v1/services/${s.id}/domains`)).data ?? []) all.push({ ...d, service: s.name });
  return all;
}

async function findDomain(api: Api, services: Array<{ id: string; name: string }>, key: string) {
  const d = (await projectDomains(api, services)).find((x) => x.id === key || x.hostname === key.toLowerCase().replace(/\.$/, ""));
  if (!d) throw new CliError(`no domain ${key} in this project`, EXIT.error, { code: "domain.not_found", next_step: "List them: `figala domains`." });
  return d;
}

function nextFor(d: Domain, c: Connect | null = null) {
  if (d.status === "active") return null;
  if (d.status === "pending_dns" || d.status === "pending_verification") return `${dnsStep(c)} Then run \`figala domains verify ${d.hostname}\`; the platform also checks on its own.`;
  if (d.status === "failed") return `${d.reason_text ?? "The domain failed."} Fix the records, then \`figala domains verify ${d.hostname}\`.`;
  // Moving a live domain: the certificate is ready before the switch, and the reason says which record to change now.
  if (d.reason === "cutover.ready") return `${d.reason_text} Then check with \`figala domains status ${d.hostname}\`.`;
  return `The certificate is on its way; check with \`figala domains status ${d.hostname}\`.`;
}

export async function domains(ctx: Ctx, sub: string | undefined, args: string[], flags: DomainFlags) {
  const { api, o, svc } = await serviceTarget(ctx, flags);
  switch (sub ?? "list") {
    case "list": {
      const all = await projectDomains(api, o.services);
      ctx.out.result({ domains: all }, table(all, ["hostname", "service", "status", "ssl_status"]) || "No custom domains yet. Add one: figala domains add <hostname>");
      return EXIT.ok;
    }
    case "add": {
      const hostname = args[0];
      if (!hostname) throw new UsageError("usage: figala domains add <hostname> [--apex-mode cloudflare|redirect|serve] [--migration]");
      const d = (await api.request<Domain>("POST", `/v1/services/${svc.id}/domains`, { body: { hostname, ...(flags.migration ? { migration: true } : {}),
        ...(flags.apexMode ? { apex_mode: flags.apexMode } : {}) } })).data;
      const c = await connectInfo(api, `/v1/domains/${d.id}`);
      d.records = withHosts(d.records, c);
      const next = nextFor(d, c);
      ctx.out.result({ ...d, ...dnsFields(c, d.records), ...(next ? { next_step: next } : {}) },
        `${d.hostname} added to ${svc.name}. The records${c?.zone ?? d.dns_zone ? ` in the ${c?.zone ?? d.dns_zone} zone` : ""}:\n${recordsText(d.records)}${noteLines(c, d.records)}${d.warnings.length ? `\n${d.warnings.map((w) => `warning: ${w}`).join("\n")}` : ""}${next ? `\n${next}` : ""}`);
      return EXIT.ok;
    }
    case "status": case "verify": {
      if (!args[0]) throw new UsageError(`usage: figala domains ${sub} <hostname|id>`);
      const found = await findDomain(api, o.services, args[0]);
      const get = async () => (await api.request<Domain>("GET", `/v1/domains/${found.id}`)).data;
      let d = await get();
      if (sub === "verify") {
        // The check is queued (202); the controller runs it within seconds: wait until the new result is in (at most 30 s).
        const before = d.last_checked_at;
        await api.request("POST", `/v1/domains/${found.id}/check`);
        for (let i = 0; i < 15; i++) {
          await ctx.sleep(2000);
          d = await get();
          if (d.last_checked_at !== before || d.status === "active") break;
        }
      }
      const c = setRecords(d) ? await connectInfo(api, `/v1/domains/${d.id}`) : null;
      d.records = withHosts(d.records, c);
      const next = nextFor(d, c);
      ctx.out.result({ ...d, ...dnsFields(c, d.records), ...(next ? { next_step: next } : {}) },
        `${d.hostname}: ${d.status}${d.reason_text ? ` (${d.reason_text})` : ""}${d.status !== "active" && d.detail ? `\nwhat DNS answers now: ${d.detail}` : ""}${d.status !== "active" && d.records.length ? `\n${recordsText(d.records)}${noteLines(c, d.records)}` : ""}${next ? `\n${next}` : ""}`);
      return EXIT.ok;
    }
    case "mode": {
      const [key, mode] = args;
      if (!key || (mode !== "redirect" && mode !== "serve")) throw new UsageError("usage: figala domains mode <hostname|id> <redirect|serve>");
      const found = await findDomain(api, o.services, key);
      const d = (await api.request<Domain>("PATCH", `/v1/domains/${found.id}`, { body: { apex_mode: mode } })).data;
      ctx.out.result(d, `${d.hostname}: ${mode}`);
      return EXIT.ok;
    }
    case "remove": {
      if (!args[0]) throw new UsageError("usage: figala domains remove <hostname|id>");
      const found = await findDomain(api, o.services, args[0]);
      await confirm(ctx, { yes: flags.yes, action: `remove the domain ${found.hostname} (it stops serving at once, 30 days of quarantine)`, name: found.hostname });
      const r = await api.request<any>("DELETE", `/v1/domains/${found.id}`);
      const del = (r.data?.delete_records ?? []) as Rec[];
      ctx.out.result({ removed: found.hostname, ...r.data, ...(del.length ? { next_step: "Remove these records at the DNS provider." } : {}) },
        `${found.hostname} removed.${del.length ? `\nRemove these records at the DNS provider:\n${recordsText(del)}` : ""}`);
      return EXIT.ok;
    }
    default: throw new UsageError("usage: figala domains [list | add | status | verify | mode | remove]");
  }
}
