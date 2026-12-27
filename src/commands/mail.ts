// `figala mail`: the project's app email (D65-D68). Every service gets its own SMTP credential through ${{mail.SMTP_URL}}.
//
//   figala mail [status]                   on or off, the tier, the monthly limit and its use
//   figala mail enable|disable
//   figala mail domains [list] | add <root> | status <name> | remove <name>
//   figala mail smtp [list] | create [--service s] | revoke <id>   create shows the password once
//   figala mail log [--recipient a] [--status s] [--limit n]
//   figala mail stats [--days n]
//   figala mail suppressions [list] | remove <address>
import { type Ctx, confirm, serviceTarget } from "../context.ts";
import { connectInfo, dnsFields, dnsStep, withHosts } from "../dns-help.ts";
import { CliError, EXIT, table, UsageError } from "../output.ts";

export interface MailFlags { project?: string | undefined; service?: string | undefined; recipient?: string | undefined; status?: string | undefined;
  limit?: number | undefined; days?: number | undefined; yes: boolean }
type Rec = { type: string; name: string; host?: string; value: string };

export async function mail(ctx: Ctx, sub: string | undefined, args: string[], flags: MailFlags) {
  const { api, project, svc } = await serviceTarget(ctx, flags);
  const base = `/v1/projects/${project.id}/mail`;
  switch (sub ?? "status") {
    case "status": {
      const s = (await api.request<any>("GET", base)).data;
      ctx.out.result(s, `App email: ${s.smtp ? "on" : "off"}, tier ${s.tier}${s.suspended_reason ? ` (suspended: ${s.suspended_reason})` : ""}, ${s.quota?.used ?? 0}/${s.quota?.limit ?? "?"} this month, sending domains ${s.domains?.active ?? 0}/${s.domains?.total ?? 0} active${s.sandbox ? "; without an active domain only test sending to the team" : ""}`);
      return EXIT.ok;
    }
    case "enable": case "disable": {
      const r = await api.request<any>("PATCH", base, { body: { smtp: sub === "enable" } });
      for (const w of r.body?.warnings ?? []) ctx.out.warn(String(w));
      const next = r.body?.requires === "redeploy" ? "Run `figala redeploy` so the services get SMTP_URL." : null;
      ctx.out.result({ ...r.data, requires: r.body?.requires ?? "none", ...(next ? { next_step: next } : {}) }, `App email ${sub === "enable" ? "on" : "off"}.${next ? `\n${next}` : ""}`);
      return EXIT.ok;
    }
    case "domains": {
      const [op, name] = args;
      if (!op || op === "list") {
        const list = (await api.request<any[]>("GET", `${base}/domains`)).data ?? [];
        ctx.out.result({ domains: list }, table(list, ["name", "state", "sending_domain", "created_at"]) || "No sending domains: figala mail domains add <root domain>");
        return EXIT.ok;
      }
      if (!name) throw new UsageError(`usage: figala mail domains ${op} <name>`);
      if (op === "add" || op === "status") {
        const d = op === "add" ? (await api.request<any>("POST", `${base}/domains`, { body: { name } })).data : (await api.request<any>("GET", `${base}/domains/${encodeURIComponent(name)}`)).data;
        const c = d.state === "active" ? null : await connectInfo(api, `${base}/domains/${encodeURIComponent(name)}`);
        const recs = withHosts((d.records ?? []) as Rec[], c), dns = dnsFields(c, recs);
        const next = d.state === "active" ? null : `${dnsStep(c)} The platform checks on its own (\`figala mail domains status ${d.name}\`).`;
        ctx.out.result({ ...d, records: recs, ...dns, ...(next ? { next_step: next } : {}) }, `${d.name}: ${d.state}${d.state_reason ? ` (${d.state_reason})` : ""}${recs.length ? `\n${table(recs, ["type", c?.zone ? "host" : "name", "value"])}${dns.dns_notes?.map((n) => `\nnote: ${n}`).join("") ?? ""}` : ""}${next ? `\n${next}` : ""}`);
        return EXIT.ok;
      }
      if (op === "remove") {
        await confirm(ctx, { yes: flags.yes, action: `remove the sending domain ${name} (sending from it stops at once)`, name });
        await api.request("DELETE", `${base}/domains/${encodeURIComponent(name)}`);
        ctx.out.result({ removed: name }, `Sending domain ${name} removed.`);
        return EXIT.ok;
      }
      throw new UsageError("usage: figala mail domains [list | add | status | remove]");
    }
    case "smtp": {
      const [op, id] = args;
      if (!op || op === "list") {
        const list = (await api.request<any[]>("GET", `${base}/smtp-credentials`)).data ?? [];
        ctx.out.result({ credentials: list }, table(list, ["id", "username", "service", "environment", "auto", "last_used_at"]) || "No SMTP credentials.");
        return EXIT.ok;
      }
      if (op === "create") {
        const c = (await api.request<any>("POST", `${base}/smtp-credentials`, { body: { service_id: svc.id } })).data;
        ctx.out.warn("the password is shown only now: store it as a secret variable, never in the repository");
        ctx.out.result(c, `smtp_url: ${c.smtp_url}`);
        return EXIT.ok;
      }
      if (op === "revoke") {
        if (!id) throw new UsageError("usage: figala mail smtp revoke <id>");
        await confirm(ctx, { yes: flags.yes, action: `revoke the SMTP credential ${id}`, name: id });
        await api.request("DELETE", `${base}/smtp-credentials/${encodeURIComponent(id)}`);
        ctx.out.result({ revoked: id }, `SMTP credential ${id} revoked.`);
        return EXIT.ok;
      }
      throw new UsageError("usage: figala mail smtp [list | create | revoke <id>]");
    }
    case "log": {
      const list = (await api.request<any[]>("GET", `${base}/log`, { query: { recipient: flags.recipient, status: flags.status, limit: flags.limit } })).data ?? [];
      ctx.out.result({ messages: list }, table(list, ["created_at", "recipient", "status", "message_id"]) || "No messages in the last 30 days.");
      return EXIT.ok;
    }
    case "stats": {
      const s = (await api.request<any>("GET", `${base}/stats`, { query: { days: flags.days } })).data;
      ctx.out.result(s, `${table(s.days ?? [], Object.keys((s.days ?? [])[0] ?? {}))}\ntotal: ${Object.entries(s.totals ?? {}).map(([k, n]) => `${k} ${n}`).join(", ")}; this month ${s.quota?.used ?? 0}/${s.quota?.limit ?? "?"}`.trim());
      return EXIT.ok;
    }
    case "suppressions": {
      const [op, address] = args;
      if (!op || op === "list") {
        const list = (await api.request<any[]>("GET", `${base}/suppressions`, { query: { limit: flags.limit } })).data ?? [];
        ctx.out.result({ suppressions: list }, table(list, ["address", "reason", "created_at"]) || "The suppression list is empty.");
        return EXIT.ok;
      }
      if (op === "remove" && address) {
        await api.request("DELETE", `${base}/suppressions/${encodeURIComponent(address)}`);
        ctx.out.result({ removed: address }, `${address} removed from the suppression list.`);
        return EXIT.ok;
      }
      throw new UsageError("usage: figala mail suppressions [list | remove <address>]");
    }
    default: throw new CliError(`unknown: figala mail ${sub}`, EXIT.usage, { next_step: "Run `figala mail --help`." });
  }
}
