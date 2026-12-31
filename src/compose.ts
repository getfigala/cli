// Docker Compose → figala.toml. A pure function: text in, text and notes out. Used by `figala init`, by the public API
// (POST /v1/compose) and by the docs, so an agent gets the same answer everywhere.
//
// What it does:
// - Postgres, MariaDB/MySQL and Redis/Valkey containers become the managed database of the project (one per environment, by
//   that order of preference); the others stay containers, reachable inside the project only.
// - Connection URLs, host names, users and passwords of the managed database become references (${{db.DATABASE_URL}}).
// - No secret is copied: a literal value under a secret-looking key becomes a generated secret if the app only needs a random
//   string, otherwise it is left out and reported, to be set with `figala env set`.
// - A service with published ports becomes public, the others stay internal. Reverse proxies, certificate and update
//   helpers are left out: the platform does that work.
// - Whatever has no equivalent (bind-mounted files, the Docker socket, UDP, host networking) is reported, never dropped silently.
import { isMap, parseDocument } from "yaml";

export interface ComposeNote { level: "warning" | "info"; service: string | null; message: string }
export interface ComposeResult {
  toml: string;
  /** Compose service → name on Figala (null: left out). */
  services: Record<string, string | null>;
  /** The public service on the project's main address; null: the file has only supporting services (often a development database). */
  web: string | null;
  /** Variables the user has to set after the first apply: service → names. */
  set_after: Record<string, string[]>;
  notes: ComposeNote[];
}
export class ComposeError extends Error {}

export const COMPOSE_FILES = ["compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml"] as const;
export const COMPOSE_MAX = 64 * 1024; // the same as figala.toml: the public API parses it without sign-in
const MAX_SERVICES = 30;

type Raw = Record<string, any>;
type Engine = "postgres" | "mariadb" | "valkey";
interface Item {
  key: string; name: string; raw: Raw; image: string | null; base: string; env: Map<string, string>;
  engine: Engine | null; managed: boolean; container: number | null; published: number | null; publishedHost: number | null;
}

const DB_NAME = "db";
const str = (v: unknown) => (v === null || v === undefined ? "" : String(v));
const q = (v: string) => JSON.stringify(v); // JSON string escaping is valid for TOML basic strings
const ref = (name: string, key: string) => `\${{${name}.${key}}}`;

const SECRET_KEY = /(SECRET|PASSWORD|PASSWD|PASS$|_PWD$|TOKEN|PRIVATE|CREDENTIAL|API_?KEY|ACCESS_?KEY|AUTH_?KEY|SIGNING_?KEY|ENCRYPTION_?KEY|APP_KEY|DSN|SALT$|PEPPER)/i;
/** Secrets that are any long random string to the app (session signing, encryption). */
const RANDOM_SECRET = /^(?!.*(AWS|S3|STRIPE|OPENAI|ANTHROPIC|GOOGLE|GITHUB|GITLAB|SLACK|SMTP|MAIL|TWILIO|OAUTH|OIDC|CLIENT|WEBHOOK_URL)).*(SECRET|SECRET_KEY(_BASE)?|JWT|SESSION|COOKIE|ENCRYPTION_?KEY|SIGNING_?KEY|HASH_?KEY|SALT|PEPPER|AUTH_?KEY|INTERNAL_(API_)?(TOKEN|KEY)|RUNNERS_AUTH_TOKEN)/i;
const NOT_SECRET_VALUE = /^(true|false|yes|no|on|off|none|[0-9]{1,6})?$/i;
/** The key of a known provider is a secret under any name (F-11). The same list as the server's figala.toml check (packages/core konfig.ts TITOK_ERTEKEK). */
const SECRET_VALUE = /(?<![A-Za-z0-9])([sr]k_(live|test)_[A-Za-z0-9]{3,}|whsec_[A-Za-z0-9+/=]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|(AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])|xox[abeoprs]-[A-Za-z0-9-]{10,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{30,}|sk-(ant|proj|svcacct)-[A-Za-z0-9_-]{10,}|fgl_[A-Za-z0-9_-]{20,})|-----BEGIN [A-Z ]*PRIVATE KEY/;
const RESERVED_ENV = /^(PORT|HOSTNAME|FIGALA_.*)$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const RUNNERS = new Set(["sh", "bash", "/bin/sh", "/bin/bash", "node", "npm", "npx", "pnpm", "yarn", "bun", "deno", "python", "python3", "gunicorn", "uvicorn", "celery",
  "flask", "daphne", "hypercorn", "poetry", "uv", "bundle", "rails", "rake", "ruby", "puma", "sidekiq", "php", "php-fpm", "java", "go", "dotnet", "mix", "redis-server", "valkey-server"]);

/** Containers whose job the platform does. */
const HELPERS: Array<[RegExp, string]> = [
  [/(^|\/)(traefik|nginx-proxy|nginx-proxy-manager|docker-letsencrypt-nginx-proxy-companion|acme-companion|haproxy|caddy-docker-proxy|swag)$/, "a reverse proxy: Figala routes the addresses and handles TLS"],
  [/(^|\/)(certbot|dns-(route53|cloudflare|google))$/, "certificates: Figala issues and renews them"],
  [/(^|\/)(watchtower|ouroboros|autoheal|diun)$/, "container updates and restarts: Figala restarts a failed app, updates are a new image tag"],
  [/(^|\/)(portainer(-ce|-ee)?|dozzle|docker-socket-proxy|cadvisor)$/, "container management: use the dashboard, `figala logs` and `figala status`"],
  [/(^|\/)(cloudflared)$/, "a tunnel: apps on Figala already have a public address"],
  [/(^|\/)(pgadmin4|adminer|phpmyadmin|redis-commander|redisinsight)$/, "a database console: use `figala db shell` or the data browser in the dashboard"],
  [/(^|\/)(postgres-backup-s3|postgres-backup-local|docker-volume-backup|pgbackrest)$/, "backups: the managed database has continuous backup and point-in-time restore"],
  [/(^|\/)(mailhog|mailpit|maildev|mailcatcher)$/, "a mail catcher for development: use app email ([mail] smtp = true)"],
];

/** The image without registry, tag and digest, lower case: `bitnami/postgresql`. */
function imageBase(image: string): string {
  let s = image.split("@")[0]!;
  const parts = s.split("/");
  if (parts.length > 1 && /[.:]|^localhost$/.test(parts[0]!)) parts.shift();
  s = parts.join("/").replace(/:[^/:]*$/, "").replace(/^library\//, "");
  return s.toLowerCase();
}
const imageTag = (image: string) => /:([^/:@]+)(@.*)?$/.exec(image)?.[1] ?? null;

function engineOf(base: string): Engine | null {
  if (/(^|\/)(postgres|postgresql|postgis|pgvector|timescaledb(-ha)?|postgres-ssl|pgautoupgrade)$/.test(base)) return "postgres";
  if (/(^|\/)(mariadb|mysql|mysql-server|percona(-server)?)$/.test(base)) return "mariadb";
  if (/(^|\/)(redis|valkey|redis-stack-server|keydb|dragonfly)$/.test(base)) return "valkey";
  return null;
}

/** Service names on Figala: a-z, 0-9 and -, at most 20 characters, starting with a letter. */
function serviceName(raw: string, taken: Set<string>): string {
  let n = raw.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/-{2,}/g, "-").replace(/^[^a-z]+/, "").slice(0, 20).replace(/-+$/, "");
  if (n.length < 2 || n === "mail" || /^(pg|mdb|vk)-|-tls$|-perem-|-atiranyit-/.test(n)) n = `app-${n}`.slice(0, 20).replace(/-+$/, "");
  let out = n;
  for (let i = 2; taken.has(out); i++) out = `${n.slice(0, 20 - String(i).length - 1)}-${i}`;
  taken.add(out);
  return out;
}

// A variable without a default keeps its identity as a marker, so two services that share `${SECRET}` still share one value.
const MARK = "\u0001";
const unknown = (v: string) => v.includes(MARK);

/** `${VAR:-default}` with its default; `${VAR}` without one becomes a marker with its name. */
function interpolate(v: string): string {
  if (v.length > 4000) return v; // no such value in practice; keeps the work linear on hostile input
  return v.replace(/\$\$/g, "\u0000").replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-?+])((?:[^{}]|\{[^{}]*\})*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (_m, name?: string, op?: string, alt?: string, bare?: string) => {
      if (op === ":-" || op === "-") return interpolate(alt ?? "");
      if (op === ":+" || op === "+") return "";
      return `${MARK}${name ?? bare}${MARK}`;
    }).replace(/\u0000/g, "$");
}
/** The value if every variable in it has one, otherwise null. */
const known = (v: string): string | null => { const x = interpolate(v); return unknown(x) ? null : x; };

function envOf(raw: Raw): Map<string, string> {
  const m = new Map<string, string>();
  const passed = (k: string) => `${MARK}${k}${MARK}`; // `- KEY` takes the value from the shell that runs Compose
  const e = raw.environment;
  if (Array.isArray(e)) {
    for (const line of e) {
      const s = str(line), i = s.indexOf("=");
      if (i < 0) m.set(s.trim(), passed(s.trim())); else m.set(s.slice(0, i).trim(), interpolate(s.slice(i + 1)));
    }
  } else if (e && typeof e === "object") {
    for (const [k, v] of Object.entries(e)) m.set(k, v === null || v === undefined ? passed(k) : interpolate(str(v)));
  }
  return m;
}

const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);

/** The first TCP port: container side, and the published one (for `localhost:8080` style URLs). */
function portsOf(raw: Raw): { container: number | null; host: number | null; udp: boolean; more: number } {
  const list: Array<{ c: number; h: number | null }> = [];
  let udp = false;
  for (const p of asList(raw.ports)) {
    if (p && typeof p === "object") {
      const o = p as Raw;
      if (o.protocol === "udp") { udp = true; continue; }
      const c = Number(str(o.target));
      if (c) list.push({ c, h: Number(known(str(o.published)) ?? "") || null });
      continue;
    }
    const s = interpolate(str(p)).replace(/\u0001[^\u0001]*\u0001/g, "");
    if (/\/udp$/.test(s)) { udp = true; continue; }
    const m = /(?:^|:)(\d+)?(?:-\d+)?:?(\d+)(?:-\d+)?(?:\/tcp)?$/.exec(s.replace(/^\[?[0-9a-f.:]*\]?(?=:\d+:\d+)/i, "").replace(/^:/, ""));
    if (m) list.push({ c: Number(m[2]), h: m[1] ? Number(m[1]) : null });
  }
  // The HTTP-looking port first: apps that also publish an SSH or a protocol port are common.
  const notHttp = new Set([22, 2222, 25, 465, 587, 143, 993, 1883, 5432, 3306, 6379, 9418]);
  const best = list.find((x) => !notHttp.has(x.c)) ?? list[0] ?? null;
  return { container: best?.c ?? null, host: best?.h ?? null, udp, more: list.length > 1 ? list.length - 1 : 0 };
}

/** A shell line from a Compose string or list. */
function shell(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (!Array.isArray(v)) { const s = known(str(v)); return s?.replace(/\s*\n\s*/g, " ").trim() || null; }
  const words = v.map((x) => known(str(x)));
  if (words.some((w) => w === null)) return null;
  if (words.length === 3 && /^(\/bin\/)?(ba)?sh$/.test(words[0]!) && words[1] === "-c") return words[2]!.trim();
  return words.map((w) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(w!) ? w : `'${w!.replace(/'/g, "'\\''")}'`)).join(" ") || null;
}

function sizeOf(raw: Raw): string | null {
  const v = str(raw.mem_limit ?? raw.deploy?.resources?.limits?.memory);
  const m = /^([0-9.]+)\s*([kmg])?i?b?$/i.exec(v);
  if (!m) return null;
  const mb = Number(m[1]) * ({ k: 1 / 1024, m: 1, g: 1024 }[(m[2] ?? "").toLowerCase()] ?? 1 / 1048576);
  return mb <= 256 ? "256mb" : mb <= 512 ? "512mb" : mb <= 1024 ? "1gb" : mb <= 2048 ? "2gb" : "4gb";
}

/** The path of an HTTP health check on the service itself. */
function healthOf(raw: Raw): string | null {
  const test = raw.healthcheck?.test;
  const s = Array.isArray(test) ? test.map(str).join(" ") : str(test);
  const m = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::(?:\d+|\$\{?\w+\}?))?(\/[A-Za-z0-9._~\/-]*)/.exec(s);
  return m && m[1] !== "/" ? m[1]! : null;
}

const relative = (p: string) => p.replace(/^\.\/+/, "").replace(/\/+$/, "").replace(/^\.$/, "");
const URL_RE = /^([a-z][a-z0-9+.-]*(?::[a-z0-9]+)?):\/\/(?:([^:@/\s]*)(?::([^@/\s]*))?@)?([A-Za-z0-9_.-]+)(?::(\d+))?([/?][^\s]*)?$/i;

export function composeToFigala(text: string, opts: { project?: string | null } = {}): ComposeResult {
  if (Buffer.byteLength(text, "utf8") > COMPOSE_MAX) throw new ComposeError(`the Compose file is larger than ${COMPOSE_MAX / 1024} KiB`);
  const doc = parseDocument(text, { merge: true, uniqueKeys: false });
  if (doc.errors.length) throw new ComposeError(`not valid YAML: ${doc.errors[0]!.message.split("\n")[0]}`);
  if (!isMap(doc.contents)) throw new ComposeError("not a Compose file: no services");
  let root: Raw;
  // maxAliasCount: a small file must not expand into gigabytes.
  try { root = doc.toJS({ maxAliasCount: 100 }) as Raw; } catch (e) { throw new ComposeError(`not valid YAML: ${(e as Error).message}`); }
  const rawServices = root?.services;
  if (!rawServices || typeof rawServices !== "object" || Array.isArray(rawServices) || !Object.keys(rawServices).length) throw new ComposeError("not a Compose file: no services");
  if (Object.keys(rawServices).length > MAX_SERVICES) throw new ComposeError(`more than ${MAX_SERVICES} services`);

  const notes: ComposeNote[] = [];
  const note = (level: ComposeNote["level"], service: string | null, message: string) => { notes.push({ level, service, message }); };
  const result: Record<string, string | null> = {};
  const setAfter: Record<string, string[]> = {};
  const taken = new Set<string>([DB_NAME]);
  const named = new Set(Object.keys(root.volumes ?? {}));
  if (root.include) note("warning", null, "`include` is not followed: convert the included files separately, or merge them first (`docker compose config`).");

  // --- 1. what each service is ---
  const items: Item[] = [];
  const predeploy = new Map<string, string>(); // compose service → command that must finish before it starts
  const oneShot = new Set<string>();
  for (const [key, v] of Object.entries(rawServices as Record<string, Raw>)) {
    const raw = (v ?? {}) as Raw;
    // `app:${VERSION}` without a default: the image is known, only its tag is the user's to fill in.
    const image = raw.image ? known(str(raw.image)) ?? known(str(raw.image).replace(/:(v)?\$\{?\w+[^/]*$/, "")) : null;
    const base = image ? imageBase(image) : "";
    if (raw.extends) note("warning", key, "`extends` is not followed: run `docker compose config` and convert its output.");
    if (asList(raw.profiles).length) { result[key] = null; note("info", key, `left out: it only starts with the Compose profile ${asList(raw.profiles).map(str).join(", ")}.`); continue; }
    const helper = image ? HELPERS.find(([re]) => re.test(base)) : undefined;
    if (helper) { result[key] = null; note("info", key, `left out: ${helper[1]}.`); continue; }
    if (asList(raw.volumes).some((x) => str(typeof x === "object" && x ? (x as Raw).source : x).includes("docker.sock"))) {
      result[key] = null; note("warning", key, "left out: it needs the Docker socket, which no app gets on Figala."); continue;
    }
    if (!image && !raw.build) { result[key] = null; note("warning", key, raw.image ? "left out: the image name is a variable without a default." : "left out: it has neither an image nor a build."); continue; }
    const p = portsOf(raw);
    const labels = Array.isArray(raw.labels) ? raw.labels.map(str) : Object.entries(raw.labels ?? {}).map(([k, x]) => `${k}=${str(x)}`);
    const routed = labels.some((l) => /^traefik\.http\.routers\..+\.rule=/.test(l));
    const labelPort = Number(/loadbalancer\.server\.port=(\d+)/.exec(labels.join("\n"))?.[1]) || null;
    const exposed = Number(str(asList(raw.expose)[0]).split("/")[0]) || null;
    items.push({ key, name: "", raw, image: raw.build ? null : image, base, env: envOf(raw), engine: raw.build ? null : engineOf(base), managed: false,
      container: p.container ?? labelPort ?? exposed, published: p.container ?? (routed ? labelPort ?? exposed ?? 80 : null), publishedHost: p.host });
    if (p.udp) note("warning", key, "UDP ports are not available on Figala.");
    if (p.more) note("info", key, `only port ${p.container} is public; a service has one HTTP port.`);
    if (raw.privileged || raw.network_mode === "host" || asList(raw.devices).length || asList(raw.cap_add).length) note("warning", key, "privileged mode, host networking, devices and extra capabilities are not available; the app may not work.");
  }
  if (!items.length) throw new ComposeError("nothing to deploy: every service was left out");

  // One-shot jobs (migrations) that another service waits for: its pre-deploy command, when they run the same code.
  for (const it of items) {
    for (const [dep, cond] of Object.entries((it.raw.depends_on && !Array.isArray(it.raw.depends_on) ? it.raw.depends_on : {}) as Record<string, Raw>)) {
      if (cond?.condition !== "service_completed_successfully") continue;
      const job = items.find((x) => x.key === dep);
      if (!job) continue;
      const same = job.image ? job.image === it.image : JSON.stringify(job.raw.build) === JSON.stringify(it.raw.build);
      const cmd = shell(job.raw.command) ?? shell(job.raw.entrypoint);
      if (same && cmd) { predeploy.set(it.key, cmd); oneShot.add(job.key); note("info", job.key, `became the pre-deploy command of ${it.key}: it runs once before each new version goes live.`); }
    }
  }
  // --- 2. the managed database: one per environment ---
  const dbs = items.filter((i) => i.engine);
  const main = (["postgres", "mariadb", "valkey"] as const).map((e) => dbs.find((i) => i.engine === e)).find(Boolean) ?? null;
  if (main) { main.managed = true; main.name = DB_NAME; result[main.key] = DB_NAME; }
  for (const it of items) {
    if (oneShot.has(it.key)) { result[it.key] = null; continue; }
    if (!it.managed) { it.name = serviceName(it.key, taken); result[it.key] = it.name; }
  }
  const apps = items.filter((i) => !i.managed && !oneShot.has(i.key));
  const byKey = new Map(items.map((i) => [i.key, i]));
  for (const it of items) if (it.raw.container_name) byKey.set(str(it.raw.container_name), it);
  // Another service that talks to a port of an unpublished one tells which port that is.
  const allValues = items.flatMap((i) => [...i.env.values()]);
  const DEFAULT_PORT: Record<Engine, number> = { postgres: 5432, mariadb: 3306, valkey: 6379 };
  for (const it of apps) {
    if (it.container) continue;
    if (it.engine) { it.container = DEFAULT_PORT[it.engine]; continue; }
    const re = new RegExp(`(?:^|[/@,\\s])${it.key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:(\\d{2,5})(?![0-9])`);
    for (const v of allValues) { const m = re.exec(v); if (m) { it.container = Number(m[1]); break; } }
  }
  // Database containers never get a public address, even if Compose published their port for local use.
  const isPublic = (it: Item) => !it.engine && it.published !== null;
  const publicApps = apps.filter(isPublic);
  const score = (it: Item) => (/^(web|app|frontend|front|site|www|ui|server)$/.test(it.key) ? 2 : 0) + (it.raw.build ? 1 : 0);
  const primary = [...publicApps].sort((a, b) => score(b) - score(a))[0] ?? null;
  if (!primary) note("warning", null, "no service publishes a port, so nothing gets a public address: add `ports` to the web service, or set type = \"web\", port and primary = true.");

  // --- 3. the variables ---
  const generated = new Map<string, string>(); // literal secret → the reference of the service that generates it
  const dbEnv = main?.env ?? new Map<string, string>();
  const dbKeys = main ? ({
    postgres: { url: "DATABASE_URL", host: "PGHOST", port: "PGPORT", user: "PGUSER", pass: "PGPASSWORD", name: "PGDATABASE", in: ["POSTGRES_USER", "POSTGRES_PASSWORD", "POSTGRES_DB"] },
    mariadb: { url: "DATABASE_URL", host: "MYSQL_HOST", port: "MYSQL_PORT", user: "MYSQL_USER", pass: "MYSQL_PASSWORD", name: "MYSQL_DATABASE", in: ["MYSQL_USER", "MYSQL_PASSWORD", "MYSQL_DATABASE"] },
    valkey: { url: "REDIS_URL", host: "REDIS_HOST", port: "REDIS_PORT", user: "", pass: "REDIS_PASSWORD", name: "", in: ["", "REDIS_PASSWORD", ""] },
  } as const)[main.engine!] : null;
  const dbVal = (i: 0 | 1 | 2) => (dbKeys ? dbEnv.get(dbKeys.in[i]) ?? dbEnv.get(dbKeys.in[i].replace("MYSQL_", "MARIADB_")) ?? null : null);
  const isDbHost = (h: string) => !!main && byKey.get(h) === main;
  const usesDb = (it: Item) => !it.engine && [...it.env.values()].some((v) => isDbHost(v) || isDbHost(v.replace(/:\d+$/, "")));

  /** The internal address of another service: web services answer on port 80, internal ones on their own port. */
  const hostPort = (it: Item, port: string | undefined) => (isPublic(it) ? it.name : `${it.name}:${port ?? it.container ?? 80}`);

  function value(it: Item, key: string, v: string): string | { generate: true } | { skip: string } {
    // `DATABASE_URL=${DATABASE_URL}`: the whole value came from outside; the managed database gives it here.
    if (main && v === `${MARK}${key}${MARK}` && key === dbKeys!.url) return ref(DB_NAME, key);
    const jdbc = /^jdbc:/i.test(v);
    const m = URL_RE.exec(jdbc ? v.slice(5) : v);
    if (m) {
      const [, scheme, , pass, host, port, rest = ""] = m as unknown as [string, string, string?, string?, string?, string?, string?];
      if (isDbHost(host!)) {
        const plain = /^(postgres|postgresql|mysql|mariadb|redis|valkey)$/i.test(scheme) && !jdbc;
        if (main!.engine === "valkey") return `${ref(DB_NAME, "REDIS_URL")}${/^\/\d+$/.test(rest) && rest !== "/0" ? rest : ""}`;
        const query = rest.includes("?") ? rest.slice(rest.indexOf("?")) : "";
        if (plain && !query) return ref(DB_NAME, "DATABASE_URL");
        const k = dbKeys!;
        const address = `${ref(DB_NAME, k.host)}:${ref(DB_NAME, k.port)}/${ref(DB_NAME, k.name)}`;
        if (jdbc) return `jdbc:${scheme}://${address}${query}`;
        return plain ? `${ref(DB_NAME, "DATABASE_URL")}${query}` : `${scheme}://${ref(DB_NAME, k.user)}:${ref(DB_NAME, k.pass)}@${address}${query}`;
      }
      if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0)$/.test(host!) && /^https?$/i.test(scheme)) {
        const target = publicApps.find((a) => a.publishedHost !== null && String(a.publishedHost) === port) ?? publicApps.find((a) => String(a.container) === port) ?? (port ? null : primary);
        if (target) return `${ref(target.name, "PUBLIC_URL")}${rest === "/" ? "" : rest}`;
      }
      const other = byKey.get(host!);
      if (other && !other.managed && !oneShot.has(other.key)) {
        const auth = pass ? (() => { const g = generated.get(pass); return g ? `${m[2] ?? ""}:${g}@` : null; })() : m[2] ? `${m[2]}@` : "";
        if (auth === null) return { skip: "it is an address with a password" };
        return `${jdbc ? "jdbc:" : ""}${scheme}://${auth}${hostPort(other, port)}${rest}`;
      }
      if (pass) return unknown(v) ? v : { skip: "it is an address with a password" };
    }
    const hp = /^([A-Za-z0-9_.-]+):(\d{2,5})$/.exec(v);
    if (hp && isDbHost(hp[1]!)) return `${ref(DB_NAME, dbKeys!.host)}:${ref(DB_NAME, dbKeys!.port)}`;
    if (hp && byKey.has(hp[1]!) && !byKey.get(hp[1]!)!.managed) return hostPort(byKey.get(hp[1]!)!, hp[2]);
    if (isDbHost(v) && /HOST|SERVER|ADDR|HOSTNAME|_DB$|^DB/i.test(key)) return ref(DB_NAME, dbKeys!.host);
    if (byKey.has(v) && !byKey.get(v)!.managed && !oneShot.has(v) && /HOST|SERVER|ADDR/i.test(key)) return byKey.get(v)!.name;
    if (main && /(DB|DATABASE|PG|POSTGRES|MYSQL|MARIADB|SQL|REDIS|VALKEY)/i.test(key)) {
      // `DB_USER=${APP_DB_USER}` without a default, in a service that talks to the managed database: its user, its password.
      if (unknown(v) && usesDb(it)) {
        if (/PASS(WORD)?$|PWD$/i.test(key)) return ref(DB_NAME, dbKeys!.pass);
        if (dbKeys!.user && /USER(NAME)?$/i.test(key)) return ref(DB_NAME, dbKeys!.user);
        if (dbKeys!.name && /(NAME|DATABASE|_DB|DBNAME)$/i.test(key)) return ref(DB_NAME, dbKeys!.name);
      }
      if (/PASS|PWD/i.test(key) && v && v === dbVal(1)) return ref(DB_NAME, dbKeys!.pass);
      if (dbKeys!.user && /USER/i.test(key) && v && (v === dbVal(0) || (main.engine === "postgres" && v === "postgres"))) return ref(DB_NAME, dbKeys!.user);
      if (dbKeys!.name && /(NAME|DATABASE|_DB|DBNAME)$/i.test(key) && v && (v === dbVal(2) || (main.engine === "postgres" && !dbVal(2) && v === (dbVal(0) ?? "postgres")))) return ref(DB_NAME, dbKeys!.name);
    }
    if (SECRET_VALUE.test(v)) return { skip: "it looks like a secret" };
    if (SECRET_KEY.test(key) && !NOT_SECRET_VALUE.test(v)) {
      const known = generated.get(v);
      if (known) return known;
      if (it.engine || RANDOM_SECRET.test(key)) { generated.set(v, ref(it.name, key)); return { generate: true }; }
      return unknown(v) ? v : { skip: "it looks like a secret" };
    }
    return v;
  }

  // Database containers first: their generated passwords are referenced by the apps.
  const lines: string[] = [];
  const blocks = new Map<string, string[]>();
  for (const it of [...apps].sort((a, b) => Number(!!b.engine) - Number(!!a.engine))) {
    const raw = it.raw, out: string[] = [];
    const pub = isPublic(it);
    const type = pub ? (it.image ? "image" : "web") : "worker";
    out.push(`[services.${it.name}]`, `type = ${q(type)}`);
    if (it === primary) out.push("primary = true");
    if (it.image) {
      const tag = imageTag(it.image);
      out.push(`image = ${q(/^[^/]+\.[^/]+\//.test(it.image) ? it.image : `docker.io/${it.image.includes("/") ? "" : "library/"}${it.image}`)}`);
      if (!it.image.includes("@") && (!tag || /^v?(latest|stable|main|master|edge|nightly|release)$/.test(tag))) note("warning", it.key, `the image tag is ${tag ? `\`${tag}\`` : "missing"}: set an exact version, otherwise the next deployment may bring another one.`);
    } else {
      const b = typeof raw.build === "string" ? { context: raw.build } : (raw.build as Raw);
      const context = relative(known(str(b.context ?? ".")) ?? "");
      const file = b.dockerfile ? relative(str(b.dockerfile)) : "";
      if (/^(https?:|git@|\.\.|\/)/.test(context)) note("warning", it.key, `the build context ${str(b.context)} is outside this folder; put the code into the folder that you deploy.`);
      else if (context) out.push(`root = ${q(context)}`);
      // Compose gives the Dockerfile relative to the build context, figala.toml relative to the uploaded folder.
      if (b.dockerfile_inline) note("warning", it.key, "the inline Dockerfile has to become a file in the folder.");
      else if (!/^(https?:|git@|\.\.|\/)/.test(context)) out.push(`dockerfile = ${q([context, file || "Dockerfile"].filter(Boolean).join("/"))}`);
      if (b.target) note("warning", it.key, `the build target \`${str(b.target)}\` is not used: the last stage of the Dockerfile is built.`);
      if (b.args && Object.keys(b.args).length) note("info", it.key, "build arguments are not copied: set them as variables (build = true for the ones the build needs).");
    }
    if (it.container && (pub || !!it.container)) out.push(`port = ${it.container}`);
    else if (pub) note("warning", it.key, "the port is unknown: set `port`.");
    const health = pub ? healthOf(raw) : null;
    if (health) out.push(`health = ${q(health)}`);
    const pre = predeploy.get(it.key);
    if (pre) out.push(`predeploy = ${q(pre)}`);
    // `start` replaces the entrypoint of the image, a Compose `command` keeps it: copied only when it can stand alone.
    const entry = shell(raw.entrypoint), cmd = shell(raw.command);
    if (entry || cmd) {
      const full = [entry, cmd].filter(Boolean).join(" ");
      const first = full.split(/\s+/)[0]!;
      if (entry || RUNNERS.has(first) || /^\.?\//.test(first)) out.push(`start = ${q(full)}`);
      else { out.push(`# start = ${q(full)}`); note("warning", it.key, `the Compose command \`${full.slice(0, 120)}\` is passed to the image's own entrypoint; on Figala \`start\` replaces the entrypoint, so write the full command there.`); }
    }
    const size = sizeOf(raw) ?? (it.engine === "valkey" ? "256mb" : null);
    if (size) out.push(`size = ${q(size)}`);
    const replicas = Number(raw.deploy?.replicas ?? raw.scale ?? 1);

    // Volumes: one per service. Named volumes and data folders become a volume, single files cannot be mounted.
    const mounts: string[] = [];
    for (const v of asList(raw.volumes)) {
      const o = v && typeof v === "object" ? (v as Raw) : null;
      const parts = o ? [] : interpolate(str(v)).replace(/\u0001[^\u0001]*\u0001/g, "./data").split(":");
      const source = o ? str(o.source) : parts.length > 1 ? parts[0]! : "";
      const target = o ? str(o.target) : parts.length > 1 ? parts[1]! : parts[0]!;
      const bind = o ? o.type === "bind" : !!source && !named.has(source) && /^[./~]/.test(source);
      if (o?.type === "tmpfs" || !target.startsWith("/")) continue;
      if (/^\/(etc\/(localtime|timezone)|proc|sys|dev|run|var\/run)/.test(target)) continue;
      if (bind && /\.[a-z0-9]{1,8}$/i.test(target)) { note("warning", it.key, `the file ${source} is mounted at ${target}: files cannot be mounted, add it to the image (COPY in a Dockerfile).`); continue; }
      if (bind && it.raw.build && (target === "/app" || target === "/usr/src/app" || target === "/code" || target === "/src")) { note("info", it.key, `the source mount ${source}:${target} is for development and is left out.`); continue; }
      if (bind) note("info", it.key, `the folder ${source} became a volume at ${target}; its content is not uploaded.`);
      const clean = target.replace(/\/+$/, "");
      if (/^\/(bin|boot|dev|etc|lib(32|64)?|proc|run|sbin|sys|usr)(\/|$)/.test(clean) || !/^\/[A-Za-z0-9._/-]+$/.test(clean)) {
        note("warning", it.key, `a volume cannot be mounted at ${clean || "/"} (system folders are closed): point the app to another data folder, for example /data.`); continue;
      }
      mounts.push(clean);
    }
    if (mounts.length) {
      out.push(`volume = { path = ${q(mounts[0]!)}, size = "1gb" }`);
      if (mounts.length > 1) note("warning", it.key, `one volume per service: ${mounts[0]} is kept, ${mounts.slice(1).join(", ")} is not. If they share a parent folder, mount that.`);
    }
    if (replicas > 1) { if (mounts.length) note("info", it.key, "a service with a volume runs one instance."); else out.push(`replicas = ${Math.min(10, replicas)}`); }

    const env: string[] = [], missing: string[] = [];
    if (asList(raw.env_file).length) note("info", it.key, "variables from `env_file` are not read: set them with `figala env set --service " + it.name + "`.");
    for (const [k, v] of it.env) {
      if (!ENV_NAME.test(k)) { note("warning", it.key, `the variable name ${k.slice(0, 40)} is not valid.`); continue; }
      if (RESERVED_ENV.test(k)) continue; // set by the platform
      const r = value(it, k, v);
      if (typeof r === "string" && unknown(r)) missing.push(k);
      else if (typeof r === "string") env.push(`${k} = ${q(r)}`);
      else if ("generate" in r) env.push(`${k} = { generate = "secret" }`);
      else { missing.push(k); note("info", it.key, `${k} is left out because ${r.skip}: figala env set ${k} --service ${it.name}`); }
    }
    if (missing.length) setAfter[it.name] = missing;
    if (env.length) out.push("", `[services.${it.name}.env]`, ...env);
    if (missing.length) out.push(`# Set these after the first apply (figala env set <NAME> --service ${it.name}): ${missing.join(", ")}`);
    blocks.set(it.key, out);
  }

  // --- 4. the file ---
  lines.push("# Generated from a Docker Compose file. Check it before you deploy: https://figala.dev/docs/docker-compose",
    '"$schema" = "https://figala.dev/schema/figala.json"');
  if (opts.project) lines.push(`project = ${q(opts.project)}`);
  for (const it of [...apps].sort((a, b) => Number(b === primary) - Number(a === primary))) lines.push("", ...blocks.get(it.key)!);
  if (main) {
    lines.push("", `[databases.${DB_NAME}]`, `engine = ${q(main.engine!)}`);
    const tag = main.image ? imageTag(main.image) : null;
    const major = /(?:^|[^0-9])(1[0-9])(?:[^0-9]|$)/.exec(tag ?? "")?.[1];
    if (main.engine === "postgres") {
      if (major === "17" || major === "18") lines.push(`version = ${q(major)}`);
      else if (major) note("info", main.key, `Postgres ${major} becomes Postgres 18: load the data with pg_dump and pg_restore.`);
      const ext = /postgis/.test(main.base) ? "postgis" : /pgvector/.test(main.base) ? "pgvector" : null;
      if (ext) lines.push(`extensions = [${q(ext)}]`);
      if (/timescale/.test(main.base)) note("warning", main.key, "the TimescaleDB extension is not available.");
    }
    if (main.engine === "mariadb" && !/mariadb/.test(main.base)) note("info", main.key, "MySQL becomes MariaDB 12: most apps work unchanged, check yours.");
    note("info", main.key, `became the managed database \`${DB_NAME}\` (${main.engine}) with backups; the data is not copied.`);
    if (asList(main.raw.volumes).some((v) => /docker-entrypoint-initdb\.d/.test(typeof v === "object" && v ? str((v as Raw).target) : str(v)))) note("warning", main.key, "the init scripts do not run: apply them as migrations (`predeploy`), or with `figala db shell`.");
  }
  for (const it of apps) if (it.engine) note("info", it.key, "stays a container inside the project: the plan includes one managed database per environment.");
  const built = apps.filter((a) => !a.image);
  if (built.length > 1) note("info", null, `${built.length} services are built from this folder: deploy them one by one (figala deploy --service <name>).`);
  if (apps.length > 3) note("info", null, `${apps.length} services: the Pro plan has room for 3; on Business the services share the memory of the organization.`);
  return { toml: `${lines.join("\n")}\n`, web: primary?.name ?? null, services: result, set_after: setAfter, notes };
}
