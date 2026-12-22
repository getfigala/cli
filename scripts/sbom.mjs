// The software bill of materials of the npm bundle (Cyber Resilience Act, Annex I Part II (1): "a software bill of
// materials in a commonly used and machine-readable format covering at the very least the top-level dependencies").
// CycloneDX 1.6 JSON, built from esbuild's metafile: every package whose code is inside dist/figala.mjs, plus the optional
// native keychain module that stays outside it. Deterministic: no timestamp, the serial number derives from the content.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

const purl = (name, version) => `pkg:npm/${name.startsWith("@") ? `%40${name.slice(1)}` : name}@${version}`;

function licenses(pkg) {
  const l = pkg.license ?? (Array.isArray(pkg.licenses) ? pkg.licenses.map((x) => x.type).join(" OR ") : undefined);
  if (!l || typeof l !== "string") return undefined;
  return /\s(OR|AND|WITH)\s|[()]/.test(l) ? [{ expression: l }] : [{ license: { id: l } }];
}

/** The package root of a bundled input path: the folder after the last node_modules, or the nearest package.json. */
export function packageRoot(file) {
  const parts = file.split(sep);
  const i = parts.lastIndexOf("node_modules");
  if (i >= 0) return parts.slice(0, i + (parts[i + 1]?.startsWith("@") ? 3 : 2)).join(sep);
  let d = dirname(file);
  while (d !== dirname(d)) {
    if (existsSync(join(d, "package.json"))) return d;
    d = dirname(d);
  }
  return undefined;
}

/**
 * @param {{ inputs: Record<string, unknown> }} metafile  esbuild's metafile
 * @param {{ cwd: string, root: { name: string, version: string, license?: string }, optional?: string[] }} o
 */
export function sbom(metafile, o) {
  const own = resolve(o.cwd);
  const found = new Map();
  for (const input of Object.keys(metafile.inputs)) {
    const file = resolve(o.cwd, input);
    const dir = packageRoot(file);
    if (!dir || dir === own || found.has(dir)) continue;
    found.set(dir, JSON.parse(readFileSync(join(dir, "package.json"), "utf8")));
  }
  const comps = new Map();
  const add = (pkg, scope) => {
    const key = `${pkg.name}@${pkg.version}`;
    if (comps.has(key)) return;
    comps.set(key, {
      type: "library", "bom-ref": purl(pkg.name, pkg.version), name: pkg.name, version: pkg.version,
      ...(scope ? { scope } : {}), purl: purl(pkg.name, pkg.version), ...(licenses(pkg) ? { licenses: licenses(pkg) } : {}),
    });
  };
  for (const pkg of found.values()) if (pkg.name && pkg.version) add(pkg);
  for (const name of o.optional ?? []) {
    try {
      add(JSON.parse(readFileSync(join(own, "node_modules", name, "package.json"), "utf8")), "optional");
    } catch {
      // not installed on this machine: the version comes from package.json's range
    }
  }
  const components = [...comps.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
  const rootRef = purl(o.root.name, o.root.version);
  const body = {
    bomFormat: "CycloneDX",
    specVersion: "1.6",
    version: 1,
    metadata: {
      component: {
        type: "application", "bom-ref": rootRef, name: o.root.name, version: o.root.version, purl: rootRef,
        ...(o.root.license ? { licenses: [{ license: { id: o.root.license } }] } : {}),
        supplier: { name: "Figala Tech Ltd.", url: ["https://figala.dev"] },
      },
    },
    components,
    dependencies: [{ ref: rootRef, dependsOn: components.map((c) => c["bom-ref"]) }],
  };
  const h = createHash("sha256").update(JSON.stringify(body)).digest("hex");
  const serial = `urn:uuid:${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
  return { bomFormat: body.bomFormat, specVersion: body.specVersion, serialNumber: serial, ...body };
}
