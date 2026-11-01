import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { projectNameProblems, suggestProjectName } from '../src/names.js';

const BIN = fileURLToPath(new URL('../bin/figala.js', import.meta.url));
let dir;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'figala-cli-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const run = (...args) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8' });
const writePackage = (content) => writeFileSync(join(dir, 'package.json'), JSON.stringify(content));
const output = () => readFileSync(join(dir, 'figala.toml'), 'utf8');

test('name rules', () => {
  assert.deepEqual(projectNameProblems('receptkonyv'), []);
  assert.deepEqual(projectNameProblems('abc'), []);
  for (const bad of ['ab', 'a'.repeat(25), '9abc', 'Abc', 'abc-', 'a--b', 'ab_c', 'admin', 'figala']) {
    assert.notDeepEqual(projectNameProblems(bad), [], bad);
  }
});

test('name suggestions', () => {
  assert.equal(suggestProjectName('@acme/My_App'), 'my-app');
  assert.equal(suggestProjectName('Receptkönyv'), 'receptkonyv');
  assert.equal(suggestProjectName('123-shop'), 'shop');
  assert.equal(suggestProjectName('a'.repeat(23) + '--b'), 'a'.repeat(23));
  assert.equal(suggestProjectName('x'), null);
  assert.equal(suggestProjectName('admin'), null);
});

test('next.js with pnpm and prisma', () => {
  writePackage({ name: 'recipes', scripts: { build: 'next build', start: 'next start' }, dependencies: { next: '16.0.0', '@prisma/client': '6.0.0' } });
  writeFileSync(join(dir, 'pnpm-lock.yaml'), '');
  assert.equal(run('init', dir).status, 0);
  const toml = output();
  assert.match(toml, /project = "recipes"/);
  assert.match(toml, /type = "web"/);
  assert.match(toml, /build = "pnpm build"/);
  assert.match(toml, /start = "pnpm start"/);
  assert.match(toml, /port = 3000/);
  assert.match(toml, /engine = "postgres"/);
  assert.match(toml, /DATABASE_URL = "\$\{\{db\.DATABASE_URL\}\}"/);
});

test('vite without a server is static', () => {
  writePackage({ name: 'site', scripts: { build: 'vite build' }, devDependencies: { vite: '7.0.0' } });
  assert.equal(run('init', dir).status, 0);
  const toml = output();
  assert.match(toml, /type = "static"/);
  assert.match(toml, /build = "npm run build"/);
  assert.doesNotMatch(toml, /port =/);
  assert.doesNotMatch(toml, /start =/);
  assert.doesNotMatch(toml, /databases/);
});

test('django from requirements.txt', () => {
  writeFileSync(join(dir, 'requirements.txt'), 'Django==5.2\ngunicorn\n');
  assert.equal(run('init', dir, '--project', 'blogapp').status, 0);
  const toml = output();
  assert.match(toml, /project = "blogapp"/);
  assert.match(toml, /port = 8000/);
  assert.match(toml, /engine = "postgres"/);
});

test('fastapi from pyproject.toml dependencies', () => {
  writeFileSync(join(dir, 'pyproject.toml'), '[project]\nname = "x"\ndependencies = [\n  "fastapi>=0.1",\n]\n');
  assert.equal(run('init', dir, '--project', 'apiapp').status, 0);
  assert.match(output(), /port = 8000/);
});

test('an unknown folder still gets a usable file', () => {
  const result = run('init', dir, '--project', 'plainapp', '--json');
  assert.equal(result.status, 0);
  assert.equal(JSON.parse(result.stdout).framework, null);
  assert.match(output(), /type = "web"/);
});

test('existing figala.toml is kept unless --force', () => {
  writeFileSync(join(dir, 'figala.toml'), 'keep me\n');
  const refused = run('init', dir, '--project', 'plainapp');
  assert.equal(refused.status, 1);
  assert.equal(output(), 'keep me\n');
  assert.equal(run('init', dir, '--project', 'plainapp', '--force').status, 0);
  assert.notEqual(output(), 'keep me\n');
});

test('--stdout writes nothing', () => {
  const result = run('init', dir, '--project', 'plainapp', '--stdout');
  assert.equal(result.status, 0);
  assert.match(result.stdout, /project = "plainapp"/);
  assert.equal(existsSync(join(dir, 'figala.toml')), false);
});

test('.env content never reaches the file', () => {
  writePackage({ name: 'recipes', dependencies: { next: '16.0.0' } });
  writeFileSync(join(dir, '.env'), 'SECRET_KEY=topsecret\n');
  assert.equal(run('init', dir).status, 0);
  assert.doesNotMatch(output(), /topsecret|SECRET_KEY/);
});

test('invalid input exits with 2', () => {
  assert.equal(run('init', dir, '--project', 'a--b').status, 2);
  assert.equal(run('init', join(dir, 'missing')).status, 2);
  assert.equal(run('init', '--unknown').status, 2);
  assert.equal(run('deploy').status, 2);
  assert.equal(run('check-name').status, 2);
});

test('check-name', () => {
  assert.equal(run('check-name', 'receptkonyv').status, 0);
  const bad = run('check-name', 'a--b', '--json');
  assert.equal(bad.status, 2);
  assert.equal(JSON.parse(bad.stdout).valid, false);
});

test('version and help', () => {
  assert.equal(run('--version').stdout.trim(), '0.1.0');
  assert.equal(run('--help').status, 0);
  assert.equal(run().status, 0);
});
