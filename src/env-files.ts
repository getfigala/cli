// The .env files `figala deploy` leaves on this machine: which variables the browser code reads from them. A name with a public
// prefix ends up in the built page, so without it on the platform the app goes live with an empty value and no error anywhere.
// Only the names are read out of the files; a value never leaves this module.
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Api } from "./api.ts";
import { parseDotenv } from "./commands/env.ts";

export const PUBLIC_PREFIX = /^(NEXT_PUBLIC_|VITE_|PUBLIC_|NUXT_PUBLIC_|REACT_APP_|EXPO_PUBLIC_|GATSBY_)/;
const TEMPLATE = /\.(example|sample|template|dist|defaults|test|development)(\.local)?$/;

/** The public variables of the left-out files that have a value there, by name. */
export function publicNames(root: string, files: string[]): string[] {
  const names = new Set<string>();
  for (const f of files) {
    if (TEMPLATE.test(basename(f))) continue;
    let text: string;
    try { text = readFileSync(join(root, f), "utf8"); } catch { continue; }
    for (const [k, v] of Object.entries(parseDotenv(text))) if (v && PUBLIC_PREFIX.test(k)) names.add(k);
  }
  return [...names].sort();
}

/** Those of the names no scope of the service has on the platform. If a scope cannot be read, nothing is claimed about it. */
export async function notSet(api: Api, names: string[], scopes: string[]): Promise<string[]> {
  if (!names.length) return [];
  const set = new Set<string>();
  for (const path of scopes) {
    try { for (const v of (await api.request<Array<{ key: string }>>("GET", path)).data ?? []) set.add(v.key); } catch { return []; }
  }
  return names.filter((n) => !set.has(n));
}

/** How the user sets them, on the service that was built. Before sign-in `figala env set` needs an account, so there the file carries them. */
export const setHint = (names: string[], signedIn: boolean, service = "web") => signedIn
  ? `Set ${names.length > 1 ? "them" : "it"} with \`figala env set ${names.map((n) => `${n}=<value>`).join(" ")}${service === "web" ? "" : ` --service ${service}`}\``
  : `Put ${names.length > 1 ? "them" : "it"} in figala.toml under ${envTable(service)} (${names[0]} = "<value>")`;
/** The table of figala.toml that carries the service's variables. */
export const envTable = (service = "web") => `[services.${service}.env]`;
