import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// The first match wins, so meta-frameworks come before the libraries they are built on.
const NODE_FRAMEWORKS = [
  { dep: 'next', framework: 'nextjs', type: 'web', port: 3000 },
  { dep: 'nuxt', framework: 'nuxt', type: 'web', port: 3000 },
  { dep: '@remix-run/node', framework: 'remix', type: 'web', port: 3000 },
  { dep: '@sveltejs/kit', framework: 'sveltekit', type: 'web', port: 3000 },
  { dep: 'astro', framework: 'astro', type: 'static' },
  { dep: '@nestjs/core', framework: 'nestjs', type: 'web', port: 3000 },
  { dep: 'fastify', framework: 'fastify', type: 'web', port: 3000 },
  { dep: 'express', framework: 'express', type: 'web', port: 3000 },
  { dep: 'vite', framework: 'vite', type: 'static' },
];

const PYTHON_FRAMEWORKS = [
  { dep: 'django', framework: 'django', type: 'web', port: 8000 },
  { dep: 'fastapi', framework: 'fastapi', type: 'web', port: 8000 },
  { dep: 'flask', framework: 'flask', type: 'web', port: 8000 },
];

const POSTGRES_NODE = ['pg', 'postgres', 'prisma', '@prisma/client', 'drizzle-orm', 'typeorm', 'sequelize', 'knex'];
const POSTGRES_PYTHON = ['psycopg', 'psycopg2', 'psycopg2-binary', 'asyncpg', 'sqlalchemy', 'django'];

const LOCKFILES = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['package-lock.json', 'npm'],
];

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function pythonDependencies(dir) {
  const names = new Set();
  for (const file of ['requirements.txt', 'pyproject.toml']) {
    const path = join(dir, file);
    if (!existsSync(path)) continue;
    for (const match of readFileSync(path, 'utf8').matchAll(/^[\s"']*([A-Za-z][A-Za-z0-9._-]*)/gm)) {
      names.add(match[1].toLowerCase());
    }
  }
  return names;
}

/** Inspects a folder and returns what it found. Reads only manifests, never .env files. */
export function detectProject(dir) {
  const result = {
    runtime: null,
    framework: null,
    type: 'web',
    port: null,
    packageManager: null,
    start: null,
    build: null,
    wantsPostgres: false,
    packageName: null,
    dockerfile: existsSync(join(dir, 'Dockerfile')),
  };

  const pkg = readJson(join(dir, 'package.json'));
  if (pkg) {
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    result.runtime = 'node';
    result.packageName = typeof pkg.name === 'string' ? pkg.name : null;
    result.packageManager = LOCKFILES.find(([file]) => existsSync(join(dir, file)))?.[1] ?? 'npm';
    const run = result.packageManager === 'npm' ? 'npm run' : result.packageManager;
    const known = NODE_FRAMEWORKS.find(({ dep }) => dep in deps);
    if (known) Object.assign(result, { framework: known.framework, type: known.type, port: known.port ?? null });
    if (pkg.scripts?.build) result.build = `${run} build`;
    if (pkg.scripts?.start) result.start = result.packageManager === 'npm' ? 'npm start' : `${run} start`;
    result.wantsPostgres = POSTGRES_NODE.some((name) => name in deps);
    return result;
  }

  const python = pythonDependencies(dir);
  if (python.size > 0) {
    result.runtime = 'python';
    const known = PYTHON_FRAMEWORKS.find(({ dep }) => python.has(dep));
    if (known) Object.assign(result, { framework: known.framework, type: known.type, port: known.port });
    result.wantsPostgres = POSTGRES_PYTHON.some((name) => python.has(name));
  }
  return result;
}
