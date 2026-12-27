// Where the DNS records go: the provider's DNS page and, where the provider supports Domain Connect, a link that sets the
// records in one click (the user signs in at the provider and approves them there). Used by `figala domains`, `figala mail`
// and the MCP tools. An older API without this endpoint, or an unreachable provider, only means that there is no link.
import type { Api } from "./api.ts";

export interface Connect { zone: string | null; provider: { id: string; name: string; dns_url: string; notes: string[] } | null; one_click: { url: string; provider: string } | null }
export type DnsRecord = { type: string; name: string; value: string; host?: string };

const NOTES: Record<string, string> = {
  trailing_dot: "Write a dot at the end of the CNAME target, otherwise this provider appends your domain to it.",
  dns_only: "Leave the proxy status of the CNAME on DNS only (grey cloud).",
  subdomain_first: "Create the subdomain first, then set its DNS record.",
  blank_root: "For the domain itself (@) leave the name field empty.",
};

export async function connectInfo(api: Api, path: string): Promise<Connect | null> {
  try { return (await api.request<Connect>("GET", `${path}/connect`)).data ?? null; } catch { return null; }
}

/** The records with `host`: the name inside the DNS zone, the way DNS panels ask for it (@ is the zone itself). The zone of
 * the live lookup wins, because a delegated subdomain has a zone of its own. */
export function withHosts<R extends DnsRecord>(records: R[], c: Connect | null): R[] {
  const z = c?.zone;
  return z ? records.map((r) => ({ ...r, host: r.name === z ? "@" : r.name.endsWith(`.${z}`) ? r.name.slice(0, -(z.length + 1)) : r.name })) : records;
}

/** The fields for JSON and for the MCP result. */
export function dnsFields(c: Connect | null, records: DnsRecord[] = []): { dns_provider?: string; dns_url?: string; dns_notes?: string[]; one_click_url?: string } {
  if (!c?.provider) return {};
  // the app's CNAME may be proxied at Cloudflare (docs/domains), the DKIM CNAMEs of the sending domain may not
  const apex = records.some((r) => r.host === "@"), cname = records.some((r) => r.type === "CNAME" || r.type === "ALIAS"), dkim = records.some((r) => r.name.includes("._domainkey."));
  const notes = c.provider.notes.filter((n) => (n === "blank_root" ? apex : n === "subdomain_first" ? !apex : n === "trailing_dot" ? cname : n === "dns_only" ? dkim : false)).map((n) => NOTES[n]).filter((x): x is string => !!x);
  return { dns_provider: c.provider.name, dns_url: c.provider.dns_url, ...(notes.length ? { dns_notes: notes } : {}), ...(c.one_click ? { one_click_url: c.one_click.url } : {}) };
}

/** What the user does next, in one or two sentences. */
export function dnsStep(c: Connect | null): string {
  if (c?.one_click) return `Open this link, sign in at ${c.one_click.provider} and approve the records there: ${c.one_click.url}`;
  if (c?.provider) return `Set the records at ${c.provider.name}: ${c.provider.dns_url}`;
  return "Set the records at the DNS provider of the domain.";
}
