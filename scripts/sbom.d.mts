/** The CycloneDX SBOM of the npm bundle from esbuild's metafile (scripts/sbom.mjs). */
export declare function packageRoot(file: string): string | undefined;
export declare function sbom(
  metafile: { inputs: Record<string, unknown> },
  o: { cwd: string; root: { name: string; version: string; license?: string }; optional?: string[] },
): any;
