export interface Target { name: string; bun: string; os: string; cpu: string; libc?: string; node: string }
export const TARGETS: Target[];
export function bundledPackages(dirs?: string[]): string[];
export function stageDependencies(): Record<string, string>;
export function build(o?: { only?: string[]; out: string }): { version: string; bun: string; results: { target: string; archive: string; binary_bytes: number; archive_bytes: number; keyring_embedded: boolean }[] };
