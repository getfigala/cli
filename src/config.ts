// Configuration and stored credentials.
//
// - User level (FIGALA_CONFIG_DIR, else $XDG_CONFIG_HOME/figala, else ~/.config/figala): config.json (API address, default
//   organization), the pending device login, and the credentials when there is no system keychain.
// - Credentials go to the system keychain (@napi-rs/keyring: macOS Keychain, Windows Credential Manager, Secret Service on
//   Linux). Where there is none (headless Linux, containers), to credentials.json with mode 0600 and a warning, as gh does.
//   FIGALA_TOKEN overrides everything and is never stored.
// - Project level (the folder with figala.toml, .figala/ or .git): .figala/project.json (the linked project) and
//   .figala/sandbox.json (a deployment made before sign-in: its token lives a few hours). .figala/ gets its own .gitignore.
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { CliError, EXIT } from "./output.ts";

export const DEFAULT_API = "https://api.figala.dev";

export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.FIGALA_CONFIG_DIR) return env.FIGALA_CONFIG_DIR;
  return join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "figala");
}

export function readJson<T>(path: string): T | null {
  try { return JSON.parse(readFileSync(path, "utf8")) as T; } catch { return null; }
}

/** Writes a JSON file readable only by the user (0600); the folder 0700. */
export function writePrivateJson(path: string, data: unknown) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

/**
 * Can the sign-in be stored here? Checked before a link goes to the user: the approval of a sign-in that cannot be saved is
 * lost. Agents often run in a sandbox where only the project folder can be written.
 */
export function checkConfigWritable(env: NodeJS.ProcessEnv = process.env) {
  const dir = configDir(env), probe = join(dir, `.write-${process.pid}`);
  try {
    writePrivateJson(probe, null);
    rmSync(probe, { force: true });
  } catch (e) {
    throw new CliError(`the sign-in cannot be saved: ${dir} is not writable (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`, EXIT.error, { code: "config.not_writable", path: dir,
      next_step: "Allow writing to this folder, or set FIGALA_CONFIG_DIR to a private folder outside the project, the same for every figala command (for `figala mcp`: in the server's env). With an API token in FIGALA_TOKEN nothing is stored." });
  }
}

export interface UserConfig { api?: string; org?: string }
export const readConfig = (env = process.env) => readJson<UserConfig>(join(configDir(env), "config.json")) ?? {};
export const writeConfig = (c: UserConfig, env = process.env) => writePrivateJson(join(configDir(env), "config.json"), c);

export function apiBase(env: NodeJS.ProcessEnv = process.env, flag?: string): string {
  return (flag || env.FIGALA_API_URL || readConfig(env).api || DEFAULT_API).replace(/\/+$/, "");
}

// --- credentials ---------------------------------------------------------------------------------------------------

export type Credentials =
  | { type: "oauth"; access_token: string; refresh_token?: string; expires_at: number; client_id: string; resource: string; token_endpoint: string }
  | { type: "api_token"; token: string };

export interface CredentialStore {
  get(): Promise<Credentials | null>;
  set(c: Credentials): Promise<{ where: "keychain" | "file" }>;
  delete(): Promise<void>;
}

type KeyringEntry = { getPassword(): string | null; setPassword(p: string): void; deletePassword(): boolean };

async function keyringEntry(account: string, env: NodeJS.ProcessEnv): Promise<KeyringEntry | null> {
  if (env.FIGALA_NO_KEYCHAIN === "1") return null;
  try {
    const mod = (await import("@napi-rs/keyring")) as { Entry: new (service: string, account: string, o?: { linux?: { store: string } }) => KeyringEntry };
    // On Linux only the Secret Service: without it the package falls back to the kernel keyring, which "is completely
    // in-memory and will not persist across reboots" (its README), so the sign-in would vanish after a reboot. A file then.
    const entry = new mod.Entry("figala", account, process.platform === "linux" ? { linux: { store: "secret-service" } } : undefined);
    entry.getPassword(); // throws without a usable keychain (headless Linux without Secret Service)
    return entry;
  } catch {
    return null;
  }
}

/** The credentials of one API address: keychain first, else a 0600 file. */
export function credentialStore(api: string, env: NodeJS.ProcessEnv = process.env): CredentialStore {
  const account = new URL(api).host;
  const file = join(configDir(env), "credentials.json");
  const fromFile = () => (readJson<Record<string, Credentials>>(file) ?? {});
  return {
    async get() {
      const k = await keyringEntry(account, env);
      const raw = k?.getPassword();
      if (raw) { try { return JSON.parse(raw) as Credentials; } catch { /* fall through */ } }
      return fromFile()[account] ?? null;
    },
    async set(c) {
      const k = await keyringEntry(account, env);
      if (k) {
        k.setPassword(JSON.stringify(c));
        const rest = fromFile();
        if (rest[account]) { delete rest[account]; writePrivateJson(file, rest); }
        return { where: "keychain" };
      }
      writePrivateJson(file, { ...fromFile(), [account]: c });
      return { where: "file" };
    },
    async delete() {
      const k = await keyringEntry(account, env);
      try { k?.deletePassword(); } catch { /* not there */ }
      const rest = fromFile();
      if (rest[account]) { delete rest[account]; writePrivateJson(file, rest); }
    },
  };
}

// --- the project folder ------------------------------------------------------------------------------------------

/**
 * The project root: the nearest folder upwards with figala.toml, .git, or a .figala/ that holds a project link or a
 * sandbox; else the start folder. The search never reaches the home folder or above it: install.sh puts the binary in
 * ~/.figala/bin, and some people keep their home in git, so `figala deploy` in ~/code/app would otherwise pack the whole
 * home (0.2.0, found 12-22 on a clean machine: 48 files instead of 2).
 */
export function projectRoot(start = process.cwd(), home = homedir()): string {
  const from = resolve(start);
  const homeDir = resolve(home);
  let d = from;
  for (;;) {
    // The home folder and the folders above it are never a project root found by walking up.
    if (d !== from && isInside(d, homeDir)) return from;
    const fd = join(d, ".figala");
    if (existsSync(join(d, "figala.toml")) || existsSync(join(d, ".git"))
      || existsSync(join(fd, "project.json")) || existsSync(join(fd, "sandbox.json"))) return d;
    const up = dirname(d);
    if (up === d) return from;
    d = up;
  }
}

/** Is `child` the same as `parent` or inside it? */
export function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** `claimed`: the project came from a claim, and nothing was deployed to it signed in yet. */
export interface ProjectLink { project_id: string; org_id?: string; service_id?: string; api?: string; claimed?: boolean }
/** The last claim link, given again while it lives (a new one cancels it). */
export interface SandboxClaim { url: string; expires_at: string }
export interface SandboxState { id: string; token: string; project_id: string; service_id: string; environment_id: string; url: string; expires_at: string; api: string; claim?: SandboxClaim }

const figalaDir = (root: string) => join(root, ".figala");
function ensureFigalaDir(root: string) {
  mkdirSync(figalaDir(root), { recursive: true, mode: 0o700 });
  // The folder holds a short-lived token: never commit it.
  const gi = join(figalaDir(root), ".gitignore");
  if (!existsSync(gi)) writeFileSync(gi, "*\n");
}

export const readLink = (root: string) => readJson<ProjectLink>(join(figalaDir(root), "project.json"));
export function writeLink(root: string, link: ProjectLink) { ensureFigalaDir(root); writePrivateJson(join(figalaDir(root), "project.json"), link); }
export const readSandbox = (root: string) => readJson<SandboxState>(join(figalaDir(root), "sandbox.json"));
export function writeSandbox(root: string, s: SandboxState) { ensureFigalaDir(root); writePrivateJson(join(figalaDir(root), "sandbox.json"), s); }
export function removeSandbox(root: string) { rmSync(join(figalaDir(root), "sandbox.json"), { force: true }); }
