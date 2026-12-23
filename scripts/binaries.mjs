// The single-file binaries for the GitHub Release, Homebrew and the install script: Bun `--compile` for 8 targets.
//
//   BUN=/path/to/bun node scripts/binaries.mjs [--only linux-x64,…] [--out dist/release]
//
// - Each target gets its own staging folder where npm installs the dependencies for that platform (`--os --cpu --libc`),
//   so the keychain's native module of the target (`@napi-rs/keyring-<platform>`) is embedded; the script checks that it is.
// - `.env` and `bunfig.toml` autoloading is off: a compiled Bun binary would otherwise load the user's project `.env` into
//   the CLI's environment (measured in the skill, references/cli.md).
// - x64 uses the `-baseline` runtime (SSE4.2); in Bun 1.4.4 it is the same file as the default one.
// - Output, version-less names so `releases/latest/download/<name>` works: figala-<target>.tar.gz (.zip on Windows) with
//   the binary, LICENSE and README.md, and SHA256SUMS.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
// The shared MCP tools: next to the CLI in the mirror (mcp/), in the monorepo packages/mcp.
const MCP = [join(ROOT, "mcp"), join(ROOT, "..", "..", "packages", "mcp")].find((d) => existsSync(join(d, "package.json")));
if (!MCP) throw new Error("the @figala/mcp package is missing (mcp/ or ../../packages/mcp)");

/** The npm packages the source imports, read from the source: a hand-written list missed `yaml` in the first 0.3.0 build. */
export function bundledPackages(dirs = [join(ROOT, "src"), join(MCP, "src")]) {
  const names = new Set();
  for (const dir of dirs) for (const f of readdirSync(dir, { recursive: true })) {
    if (!/\.ts$/.test(f)) continue;
    for (const m of readFileSync(join(dir, f), "utf8").matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)"([^"\n]+)"/g)) {
      const s = m[1];
      if (s.startsWith(".") || s.startsWith("node:") || s.startsWith("@figala/")) continue;
      names.add(s.split("/").slice(0, s.startsWith("@") ? 2 : 1).join("/"));
    }
  }
  return [...names].sort();
}

/** What a stage folder installs: the runtime dependencies and every imported package, at the version in package.json. */
export function stageDependencies() {
  const deps = { ...pkg.dependencies, ...pkg.optionalDependencies };
  for (const n of bundledPackages()) {
    const v = deps[n] ?? pkg.devDependencies[n];
    if (!v) throw new Error(`${n} is imported by the source, but package.json does not list it`);
    deps[n] = v;
  }
  return deps;
}

export const TARGETS = [
  { name: "linux-x64", bun: "bun-linux-x64-baseline", os: "linux", cpu: "x64", libc: "glibc", node: "linux-x64-gnu" },
  { name: "linux-arm64", bun: "bun-linux-arm64", os: "linux", cpu: "arm64", libc: "glibc", node: "linux-arm64-gnu" },
  { name: "linux-x64-musl", bun: "bun-linux-x64-baseline-musl", os: "linux", cpu: "x64", libc: "musl", node: "linux-x64-musl" },
  { name: "linux-arm64-musl", bun: "bun-linux-arm64-musl", os: "linux", cpu: "arm64", libc: "musl", node: "linux-arm64-musl" },
  { name: "darwin-x64", bun: "bun-darwin-x64-baseline", os: "darwin", cpu: "x64", node: "darwin-x64" },
  { name: "darwin-arm64", bun: "bun-darwin-arm64", os: "darwin", cpu: "arm64", node: "darwin-arm64" },
  { name: "windows-x64", bun: "bun-windows-x64-baseline", os: "win32", cpu: "x64", node: "win32-x64-msvc" },
  { name: "windows-arm64", bun: "bun-windows-arm64", os: "win32", cpu: "arm64", node: "win32-arm64-msvc" },
];

function args() {
  const a = process.argv.slice(2);
  const get = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
  return { only: get("--only")?.split(","), out: resolve(ROOT, get("--out") ?? "dist/release") };
}

const sha256 = (f) => createHash("sha256").update(readFileSync(f)).digest("hex");

export function build({ only, out } = args()) {
  const bun = process.env.BUN ?? "bun";
  const bunVersion = execFileSync(bun, ["--version"], { encoding: "utf8" }).trim();
  const targets = only ? TARGETS.filter((t) => only.includes(t.name)) : TARGETS;
  if (!targets.length) throw new Error(`no such target; targets: ${TARGETS.map((t) => t.name).join(", ")}`);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const deps = stageDependencies();
  const sums = [];
  const results = [];
  for (const t of targets) {
    const stage = mkdtempSync(join(tmpdir(), `figala-bin-${t.name}-`));
    try {
      cpSync(join(ROOT, "src"), join(stage, "src"), { recursive: true });
      writeFileSync(join(stage, "package.json"), JSON.stringify({ name: "figala-stage", private: true, type: "module", dependencies: deps }));
      execFileSync("npm", ["install", "--prefix", stage, "--os", t.os, "--cpu", t.cpu, ...(t.libc ? ["--libc", t.libc] : []),
        "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel", "error"], { stdio: ["ignore", "ignore", "inherit"] });
      cpSync(join(MCP, "src"), join(stage, "node_modules", "@figala", "mcp", "src"), { recursive: true });
      cpSync(join(MCP, "package.json"), join(stage, "node_modules", "@figala", "mcp", "package.json"));
      const native = join(stage, "node_modules", "@napi-rs", `keyring-${t.node}`);
      if (!existsSync(native)) throw new Error(`${t.name}: the keychain module @napi-rs/keyring-${t.node} was not installed`);
      const exe = t.os === "win32" ? "figala.exe" : "figala";
      const dir = join(stage, "pkg");
      mkdirSync(dir);
      execFileSync(bun, ["build", join(stage, "src", "bin.ts"), "--compile", "--minify", "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig",
        "--define", `__FIGALA_VERSION__=${JSON.stringify(pkg.version)}`, `--target=${t.bun}`, "--outfile", join(dir, exe)], { stdio: ["ignore", "ignore", "inherit"] });
      // The native module must be inside the binary, or the keychain falls back to a file on that platform.
      const embedded = readFileSync(join(dir, exe)).includes(Buffer.from(`keyring.${t.node}`));
      if (!embedded) throw new Error(`${t.name}: keyring.${t.node}.node is not embedded in the binary`);
      cpSync(join(ROOT, "LICENSE"), join(dir, "LICENSE"));
      cpSync(join(ROOT, "README.md"), join(dir, "README.md"));
      const archive = join(out, `figala-${t.name}${t.os === "win32" ? ".zip" : ".tar.gz"}`);
      if (t.os === "win32") execFileSync("python3", ["-m", "zipfile", "-c", archive, exe, "LICENSE", "README.md"], { cwd: dir });
      else execFileSync("tar", ["-czf", archive, "--owner=0", "--group=0", "-C", dir, exe, "LICENSE", "README.md"]);
      sums.push(`${sha256(archive)}  ${archive.split("/").pop()}`);
      results.push({ target: t.name, archive, binary_bytes: statSync(join(dir, exe)).size, archive_bytes: statSync(archive).size, keyring_embedded: embedded });
      // The binary of this machine for local trials, outside the release files.
      if (t.os === process.platform && t.cpu === process.arch && (t.libc ?? "glibc") === "glibc") {
        mkdirSync(join(out, "host"), { recursive: true });
        cpSync(join(dir, exe), join(out, "host", exe));
      }
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  }
  writeFileSync(join(out, "SHA256SUMS"), `${sums.join("\n")}\n`);
  return { version: pkg.version, bun: bunVersion, results };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const r = build();
  for (const x of r.results) console.log(`${x.target.padEnd(18)} ${(x.binary_bytes / 1e6).toFixed(1)} MB binary, ${(x.archive_bytes / 1e6).toFixed(1)} MB archive, keychain embedded`);
  console.log(`figala ${r.version}, bun ${r.bun}: SHA256SUMS written`);
}
