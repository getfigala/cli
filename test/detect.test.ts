// `figala init` detection: static site generators, development servers in the start script, and programs without HTTP.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { detectProject, renderToml } from "../src/detect.ts";

function detect(files: Record<string, string | object>) {
  const d = mkdtempSync(join(tmpdir(), "detect-"));
  try {
    for (const [n, t] of Object.entries(files)) writeFileSync(join(d, n), typeof t === "string" ? t : JSON.stringify(t));
    const f = detectProject(d);
    return { ...f, toml: renderToml("demo", f) };
  } finally { rmSync(d, { recursive: true, force: true }); }
}
const app = (deps: string[], scripts: Record<string, string>) => ({ "package.json": { dependencies: Object.fromEntries(deps.map((x) => [x, "^1"])), scripts } });

describe("figala init detection", () => {
  it("static site generators are static services, without the development server as the start command", () => {
    for (const [dep, start, build, framework] of [
      ["@docusaurus/core", "docusaurus start", "docusaurus build", "docusaurus"], ["gatsby", "npm run develop", "gatsby build", "gatsby"],
      ["@11ty/eleventy", "eleventy --serve", "eleventy", "eleventy"], ["hexo", "hexo server", "hexo generate", "hexo"], ["@angular/core", "ng serve", "ng build", "angular"],
      ["react-scripts", "react-scripts start", "react-scripts build", "create-react-app"], ["vitepress", "vitepress dev docs", "vitepress build docs", "vitepress"],
    ] as const) {
      const r = detect(app([dep], { start, develop: "gatsby develop", build }));
      expect(r, dep).toMatchObject({ type: "static", framework, start: null, port: null });
      expect(r.toml, dep).toContain('type = "static"'); expect(r.toml, dep).not.toContain("start =");
    }
  });
  it("a server next to the tool stays the start command", () => {
    expect(detect(app(["express", "vite"], { start: "node server.js", build: "vite build" }))).toMatchObject({ type: "web", start: "npm start" });
    expect(detect(app(["express", "vite"], { start: "vite build && node server.js" })).start).toBe("npm start");
    expect(detect(app(["@tanstack/react-start", "vite"], { build: "vite build" }))).toMatchObject({ type: "web", framework: "tanstack-start" });
    expect(detect(app(["astro", "@astrojs/node"], { start: "astro dev", build: "astro build" }))).toMatchObject({ type: "web", framework: "astro", start: null });
    expect(detect(app(["astro"], { build: "astro build" }))).toMatchObject({ type: "static" });
  });
  it("a chat bot is a worker with its own service name; with a web framework it is a web service", () => {
    const r = detect(app(["discord.js", "pg"], { start: "node bot.js" }));
    expect(r).toMatchObject({ type: "worker", start: "npm start" });
    expect(r.toml).toContain('[services.bot]\ntype = "worker"\nstart = "npm start"\n\n[services.bot.env]\n'); expect(r.toml).not.toContain("primary");
    expect(detect(app(["telegraf", "express"], { start: "node bot.js" })).type).toBe("web");
    expect(detect({ "requirements.txt": "python-telegram-bot==22\n", "bot.py": "" }).type).toBe("worker");
    expect(detect({ "requirements.txt": "aiogram\nfastapi\n" }).type).toBe("web");
    expect(detect({ "requirements.txt": "discord.py\n", Dockerfile: "FROM python:3\n" }).type).toBe("worker");
    expect(detect({ "requirements.txt": "discord.py\n", Dockerfile: "FROM python:3\nEXPOSE 8080\n" })).toMatchObject({ type: "web", port: 8080 });
  });
});
