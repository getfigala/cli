// The project root never reaches the home folder (0.2.0, found 12-22 on a clean machine: install.sh puts the binary in
// ~/.figala/bin, and `figala deploy` in a folder under the home packed the whole home), and the home is never uploaded.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { projectRoot } from "../src/config.ts";
import { packFolder } from "../src/pack.ts";

const base = mkdtempSync(join(tmpdir(), "figala-root-"));
const home = join(base, "home", "anna");
const dir = (...p: string[]) => { const d = join(home, ...p); mkdirSync(d, { recursive: true }); return d; };
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("projectRoot", () => {
  it("stops below the home folder: ~/.figala/bin from install.sh and a home kept in git are not project markers", () => {
    dir(".figala", "bin");
    dir(".git");
    const app = dir("code", "app");
    expect(projectRoot(app, home)).toBe(app);
    expect(projectRoot(dir("code", "app", "src"), home)).toBe(join(home, "code", "app", "src"));
  });

  it("finds the nearest real marker: figala.toml, .git, or .figala/ with a link or a sandbox", () => {
    const linked = dir("p", "linked");
    dir("p", "linked", ".figala");
    writeFileSync(join(linked, ".figala", "project.json"), "{}");
    expect(projectRoot(dir("p", "linked", "src", "lib"), home)).toBe(linked);
    const repo = dir("p", "repo");
    dir("p", "repo", ".git");
    expect(projectRoot(dir("p", "repo", "web"), home)).toBe(repo);
    const toml = dir("p", "toml");
    writeFileSync(join(toml, "figala.toml"), "");
    expect(projectRoot(dir("p", "toml", "a"), home)).toBe(toml);
    // A .figala/ without a link or a sandbox (for example only bin/) is not a marker.
    const bare = dir("p", "bare");
    dir("p", "bare", ".figala", "bin");
    expect(projectRoot(dir("p", "bare", "x"), home)).toBe(join(home, "p", "bare", "x"));
  });

  it("outside the home folder the search works as before", () => {
    const other = join(base, "srv", "proj");
    mkdirSync(join(other, "a"), { recursive: true });
    writeFileSync(join(other, "figala.toml"), "");
    expect(projectRoot(join(other, "a"), home)).toBe(other);
  });
});

describe("packFolder", () => {
  it("refuses the home folder and every folder above it", async () => {
    writeFileSync(join(home, "notes.txt"), "x");
    await expect(packFolder(home, undefined, home)).rejects.toThrow(/home folder/);
    await expect(packFolder(join(base, "home"), undefined, home)).rejects.toThrow(/home folder/);
    const app = dir("code", "ok");
    writeFileSync(join(app, "index.js"), "1");
    const p = await packFolder(app, undefined, home);
    expect(p.files).toBe(1);
    rmSync(p.dir, { recursive: true, force: true });
  });
});
