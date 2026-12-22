// The npm bundle: one ESM file (dist/figala.mjs) for `npx figala`, Node 22 or newer. The keychain module is native and
// optional, so it stays outside the bundle and is loaded only when present.
import { readFileSync, writeFileSync } from "node:fs";
import { build } from "esbuild";
import { sbom } from "./scripts/sbom.mjs";

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
const { version } = pkg;
const r = await build({
  entryPoints: ["src/bin.ts"],
  outfile: "dist/figala.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  external: ["@napi-rs/keyring"],
  define: { __FIGALA_VERSION__: JSON.stringify(version) },
  // CommonJS dependencies inside an ES module bundle call require() for Node's own modules.
  banner: { js: 'import { createRequire as __figalaRequire } from "node:module"; const require = __figalaRequire(import.meta.url);' },
  legalComments: "linked",
  logLevel: "warning",
  metafile: true,
});
// The SBOM next to the bundle (CRA Annex I Part II (1)); published with the package and attached to each release.
const bom = sbom(r.metafile, { cwd: process.cwd(), root: { name: pkg.name, version, license: pkg.license }, optional: Object.keys(pkg.optionalDependencies ?? {}) });
writeFileSync("dist/figala.cdx.json", `${JSON.stringify(bom, null, 2)}\n`);
console.log(`dist/figala.mjs ${version}, dist/figala.cdx.json ${bom.components.length} components`);
