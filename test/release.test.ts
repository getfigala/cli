// The release pieces: the Homebrew formula from SHA256SUMS, and the install script (run with dash, strict POSIX) against a
// local HTTP server: the right file is installed and runs; a checksum mismatch installs nothing; a version can be pinned.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { build } from "esbuild";
import { bundledPackages, stageDependencies } from "../scripts/binaries.mjs";
import { formula } from "../scripts/formula.mjs";
import { packageRoot, sbom } from "../scripts/sbom.mjs";

const INSTALL = join(import.meta.dirname, "..", "install.sh");
const NAMES = ["linux-x64", "linux-arm64", "linux-x64-musl", "linux-arm64-musl", "darwin-x64", "darwin-arm64"];
const fakeSums = NAMES.map((n, i) => `${String(i).repeat(64)}  figala-${n}.tar.gz`).join("\n") + `\n${"f".repeat(64)}  figala-windows-x64.zip\n`;

describe("SBOM (CRA Annex I Part II (1))", () => {
  it("every bundled package once, with version, purl and licence; the own code and the root skipped; deterministic", () => {
    const d = mkdtempSync(join(tmpdir(), "sbom-"));
    const pkg = (dir: string, p: object) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "package.json"), JSON.stringify(p)); };
    pkg(join(d, "app"), { name: "figala", version: "1.0.0" });
    pkg(join(d, "node_modules/.pnpm/zod@4.0.0/node_modules/zod"), { name: "zod", version: "4.0.0", license: "MIT" });
    pkg(join(d, "node_modules/.pnpm/zod@4.0.0/node_modules/zod/v4"), { type: "module" });
    pkg(join(d, "node_modules/.pnpm/@x+y@2.0.0/node_modules/@x/y"), { name: "@x/y", version: "2.0.0", license: "(MIT OR Apache-2.0)" });
    pkg(join(d, "mcp"), { name: "@figala/mcp", version: "1.0.0", license: "MIT" });
    pkg(join(d, "app/node_modules/@napi-rs/keyring"), { name: "@napi-rs/keyring", version: "2.1.2", license: "MIT" });
    expect(packageRoot(join(d, "node_modules/.pnpm/@x+y@2.0.0/node_modules/@x/y/dist/a.js"))).toBe(join(d, "node_modules/.pnpm/@x+y@2.0.0/node_modules/@x/y"));
    const inputs = Object.fromEntries(["src/bin.ts", "../node_modules/.pnpm/zod@4.0.0/node_modules/zod/index.js", "../node_modules/.pnpm/zod@4.0.0/node_modules/zod/v4/x.js",
      "../node_modules/.pnpm/@x+y@2.0.0/node_modules/@x/y/dist/a.js", "../mcp/src/tools.ts"].map((k) => [k, {}]));
    const o = { cwd: join(d, "app"), root: { name: "figala", version: "1.0.0", license: "MIT" }, optional: ["@napi-rs/keyring", "missing"] };
    const b = sbom({ inputs }, o);
    expect(b.bomFormat).toBe("CycloneDX");
    expect(b.metadata.component.purl).toBe("pkg:npm/figala@1.0.0");
    expect(b.components.map((c: { name: string }) => c.name)).toEqual(["@figala/mcp", "@napi-rs/keyring", "@x/y", "zod"]);
    expect(b.components.find((c: { name: string }) => c.name === "@x/y")).toMatchObject({ purl: "pkg:npm/%40x/y@2.0.0", licenses: [{ expression: "(MIT OR Apache-2.0)" }] });
    expect(b.components.find((c: { name: string }) => c.name === "@napi-rs/keyring").scope).toBe("optional");
    expect(b.dependencies[0].dependsOn).toHaveLength(4);
    expect(b.serialNumber).toMatch(/^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(sbom({ inputs }, o)).toEqual(b);
  });
});

describe("the packages of the binaries", () => {
  it("the stage folder installs exactly what the bundler finds in the source, at the pinned versions", async () => {
    const mcp = [join(import.meta.dirname, "..", "mcp"), join(import.meta.dirname, "..", "..", "..", "packages", "mcp")].find((d) => existsSync(join(d, "package.json")))!;
    const r = await build({
      entryPoints: { cli: join(import.meta.dirname, "..", "src", "bin.ts"), mcp: join(mcp, "src", "index.ts") }, outdir: tmpdir(),
      bundle: true, write: false, metafile: true, platform: "node", format: "esm", packages: "external", logLevel: "silent",
    });
    const found = new Set(Object.values(r.metafile.inputs).flatMap((i) => i.imports).filter((i) => i.external && !/^node:|^@figala\//.test(i.path))
      .map((i) => i.path.split("/").slice(0, i.path.startsWith("@") ? 2 : 1).join("/")));
    expect(bundledPackages()).toEqual([...found].sort());
    expect(bundledPackages()).toContain("yaml");
    for (const n of bundledPackages()) expect(stageDependencies()[n], n).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

describe("Homebrew formula", () => {
  it("one url and sha256 per macOS and Linux CPU, from the versioned release; the test runs --version", () => {
    const f = formula("v0.2.0", fakeSums);
    expect(f).toMatch(/version "0\.2\.0"/);
    for (const [n, i] of [["darwin-arm64", 5], ["darwin-x64", 4], ["linux-arm64", 1], ["linux-x64", 0]] as const) {
      expect(f).toContain(`url "https://github.com/getfigala/cli/releases/download/v0.2.0/figala-${n}.tar.gz"\n      sha256 "${String(i).repeat(64)}"`);
    }
    expect(f).not.toMatch(/musl|windows/);
    expect(f).toMatch(/bin\.install "figala"/);
    expect(f).toMatch(/shell_output\("#\{bin\}\/figala --version"\)/);
    expect(() => formula("0.2.0", fakeSums.replace(/.*darwin-arm64.*\n/, ""))).toThrow(/darwin-arm64/);
    expect(() => formula("latest", fakeSums)).toThrow(/not a version/);
  });
});

describe("install.sh", () => {
  const root = mkdtempSync(join(tmpdir(), "figala-rel-"));
  let server: Server;
  let base: string;
  const served: string[] = [];
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const musl = spawnSync("sh", ["-c", "ldd --version 2>&1 | grep -qi musl"]).status === 0;
  const name = `figala-linux-${arch}${musl ? "-musl" : ""}.tar.gz`;

  function release(dir: string, version: string, tamper = false) {
    const stage = mkdtempSync(join(tmpdir(), "figala-stage-"));
    writeFileSync(join(stage, "figala"), `#!/bin/sh\necho ${version}\n`);
    chmodSync(join(stage, "figala"), 0o755);
    mkdirSync(dir, { recursive: true });
    execFileSync("tar", ["-czf", join(dir, name), "-C", stage, "figala"]);
    const h = createHash("sha256").update(readFileSync(join(dir, name))).digest("hex");
    writeFileSync(join(dir, "SHA256SUMS"), `${tamper ? "0".repeat(64) : h}  ${name}\n`);
  }

  beforeAll(async () => {
    release(join(root, "latest", "download"), "0.3.0");
    release(join(root, "download", "v0.2.0"), "0.2.0");
    release(join(root, "download", "v0.1.9"), "0.1.9", true);
    server = createServer((req, res) => {
      served.push(req.url ?? "");
      const f = join(root, decodeURIComponent((req.url ?? "/").split("?")[0]!));
      if (!f.startsWith(root) || !existsSync(f)) { res.writeHead(404).end(); return; }
      res.writeHead(200).end(readFileSync(f));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => { server.close(); });

  // Asynchronously: a synchronous child would block this process's event loop, and the HTTP server above could not answer.
  const run = (env: Record<string, string>) => new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
    const c = spawn("dash", [INSTALL], { env: { PATH: process.env.PATH ?? "", HOME: root, FIGALA_DOWNLOAD_URL: base, ...env } });
    let stdout = "";
    let stderr = "";
    c.stdout.on("data", (d: Buffer) => { stdout += d; });
    c.stderr.on("data", (d: Buffer) => { stderr += d; });
    c.on("close", (status) => resolve({ status, stdout, stderr }));
  });

  it.runIf(process.platform === "linux")("installs the latest release for this machine after checking SHA256SUMS, without touching shell files", async () => {
    const dest = join(root, "bin-latest");
    const r = await run({ FIGALA_INSTALL_DIR: dest });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`figala 0.3.0 installed: ${dest}/figala`);
    expect(r.stdout).toContain(`export PATH="${dest}:$PATH"`);
    expect(execFileSync(join(dest, "figala"), { encoding: "utf8" }).trim()).toBe("0.3.0");
    expect(served).toContain(`/latest/download/${name}`);
    expect(existsSync(join(root, ".bashrc")) || existsSync(join(root, ".zshrc")) || existsSync(join(root, ".profile"))).toBe(false);
  });

  it.runIf(process.platform === "linux")("a pinned version comes from its own release; a checksum mismatch installs nothing", async () => {
    const pinned = join(root, "bin-pinned");
    expect((await run({ FIGALA_INSTALL_DIR: pinned, FIGALA_VERSION: "v0.2.0" })).status).toBe(0);
    expect(execFileSync(join(pinned, "figala"), { encoding: "utf8" }).trim()).toBe("0.2.0");
    const bad = join(root, "bin-bad");
    const r = await run({ FIGALA_INSTALL_DIR: bad, FIGALA_VERSION: "0.1.9" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/checksum mismatch/);
    expect(existsSync(join(bad, "figala"))).toBe(false);
    const missing = await run({ FIGALA_INSTALL_DIR: join(root, "bin-none"), FIGALA_VERSION: "9.9.9" });
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toMatch(/download failed/);
  });
});
