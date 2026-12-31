// `figala init` detection: static site generators, development servers in the start script, and programs without HTTP.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { detectProject, renderToml } from "../src/detect.ts";

async function detect(files: Record<string, string | object>) {
  const d = mkdtempSync(join(tmpdir(), "detect-"));
  try {
    for (const [n, t] of Object.entries(files)) writeFileSync(join(d, n), typeof t === "string" ? t : JSON.stringify(t));
    const f = await detectProject(d);
    return { ...f, toml: renderToml("demo", f) };
  } finally { rmSync(d, { recursive: true, force: true }); }
}
const app = (deps: string[], scripts: Record<string, string>) => ({ "package.json": { dependencies: Object.fromEntries(deps.map((x) => [x, "^1"])), scripts } });

describe("figala init detection", () => {
  it("static site generators are static services, without the development server as the start command", async () => {
    for (const [dep, start, build, framework] of [
      ["@docusaurus/core", "docusaurus start", "docusaurus build", "docusaurus"], ["gatsby", "npm run develop", "gatsby build", "gatsby"],
      ["@11ty/eleventy", "eleventy --serve", "eleventy", "eleventy"], ["hexo", "hexo server", "hexo generate", "hexo"], ["@angular/core", "ng serve", "ng build", "angular"],
      ["react-scripts", "react-scripts start", "react-scripts build", "create-react-app"], ["vitepress", "vitepress dev docs", "vitepress build docs", "vitepress"],
    ] as const) {
      const r = await detect(app([dep], { start, develop: "gatsby develop", build }));
      expect(r, dep).toMatchObject({ type: "static", framework, start: null, port: null });
      expect(r.toml, dep).toContain('type = "static"'); expect(r.toml, dep).not.toContain("start =");
    }
  });
  it("a server next to the tool stays the start command", async () => {
    expect(await detect(app(["express", "vite"], { start: "node server.js", build: "vite build" }))).toMatchObject({ type: "web", start: "npm start" });
    expect((await detect(app(["express", "vite"], { start: "vite build && node server.js" }))).start).toBe("npm start");
    expect(await detect(app(["@tanstack/react-start", "vite"], { build: "vite build" }))).toMatchObject({ type: "web", framework: "tanstack-start" });
    expect(await detect(app(["astro", "@astrojs/node"], { start: "astro dev", build: "astro build" }))).toMatchObject({ type: "web", framework: "astro", start: null });
    expect(await detect(app(["astro"], { build: "astro build" }))).toMatchObject({ type: "static" });
  });
  it("a chat bot is a worker with its own service name; with a web framework it is a web service", async () => {
    const r = await detect(app(["discord.js", "pg"], { start: "node bot.js" }));
    expect(r).toMatchObject({ type: "worker", start: "npm start" });
    expect(r.toml).toContain('[services.bot]\ntype = "worker"\nstart = "npm start"\n\n[services.bot.env]\n'); expect(r.toml).not.toContain("primary");
    expect((await detect(app(["telegraf", "express"], { start: "node bot.js" }))).type).toBe("web");
    expect((await detect({ "requirements.txt": "python-telegram-bot==22\n", "bot.py": "" })).type).toBe("worker");
    expect((await detect({ "requirements.txt": "aiogram\nfastapi\n" })).type).toBe("web");
    expect((await detect({ "requirements.txt": "discord.py\n", Dockerfile: "FROM python:3\n" })).type).toBe("worker");
    expect(await detect({ "requirements.txt": "discord.py\n", Dockerfile: "FROM python:3\nEXPOSE 8080\n" })).toMatchObject({ type: "web", port: 8080 });
  });
  it("writes the migration and the health path into figala.toml; a command the image may not have stays a comment", async () => {
    const pkg = { dependencies: { pg: "^8", express: "^5" }, scripts: { start: "node server.js", "db:migrate": "node migrate.js" } };
    const r = await detect({ "package.json": pkg, "server.js": "app.get('/health', ok)" });
    expect(r.toml).toContain('predeploy = "node migrate.js"'); expect(r.toml).toContain('health = "/health"'); expect(r.toml).toContain("[databases.db]");
    const own = await detect({ "package.json": { ...pkg, scripts: { ...pkg.scripts, "db:migrate": "drizzle-kit migrate" } }, Dockerfile: "FROM node:24\nCOPY dist .\nCMD node server.js\n" });
    expect(own.toml).toContain('# predeploy = "npm run db:migrate"'); expect(own.toml).not.toMatch(/^predeploy/m);
    expect((await detect({ "package.json": { dependencies: { express: "^5" }, scripts: { start: "node server.js" } } })).toml).not.toContain("predeploy");
  });
});
