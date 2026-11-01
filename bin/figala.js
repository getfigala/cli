#!/usr/bin/env node
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { detectProject } from '../src/detect.js';
import { projectNameProblems, suggestProjectName } from '../src/names.js';
import { renderToml } from '../src/toml.js';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const HELP = `figala ${version}

Usage:
  figala init [dir] [--project <name>] [--force] [--stdout] [--json]
  figala check-name <project> [--json]
  figala --version

This early version works locally and sends nothing anywhere. The platform is not
publicly available yet, so deploy and the other platform commands are not included.
`;

class UsageError extends Error {}

function report(json, data, text) {
  console.log(json ? JSON.stringify(data) : text);
}

function init(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      project: { type: 'string' },
      force: { type: 'boolean', default: false },
      stdout: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
  });
  if (positionals.length > 1) throw new UsageError('init takes one folder');
  const dir = resolve(positionals[0] ?? '.');
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new UsageError(`not a folder: ${dir}`);

  const found = detectProject(dir);
  const project = values.project ?? suggestProjectName(found.packageName ?? '') ?? suggestProjectName(basename(dir));
  if (!project) throw new UsageError('could not derive a valid project name; pass --project <name>');
  const problems = projectNameProblems(project);
  if (problems.length > 0) throw new UsageError(`project name "${project}" ${problems.join(', ')}`);

  const text = renderToml(project, found);
  const target = join(dir, 'figala.toml');
  const data = { project, framework: found.framework, runtime: found.runtime, type: found.type, postgres: found.wantsPostgres };
  if (values.stdout) {
    if (values.json) report(true, { ...data, toml: text });
    else process.stdout.write(text);
    return 0;
  }
  if (existsSync(target) && !values.force) {
    report(values.json, { ...data, written: false, error: 'figala.toml already exists' },
      'figala.toml already exists; pass --force to overwrite it.');
    return 1;
  }
  writeFileSync(target, text);
  report(values.json, { ...data, written: true, path: target },
    `Wrote ${target}\nDetected: ${found.framework ?? found.runtime ?? 'nothing specific'}. Check the file before you commit it.`);
  return 0;
}

function checkName(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { json: { type: 'boolean', default: false } },
  });
  if (positionals.length !== 1) throw new UsageError('check-name takes one name');
  const problems = projectNameProblems(positionals[0]);
  report(values.json, { name: positionals[0], valid: problems.length === 0, problems },
    problems.length === 0 ? `${positionals[0]} follows the naming rules.` : `${positionals[0]} ${problems.join(', ')}.`);
  return problems.length === 0 ? 0 : 2;
}

function main(argv) {
  const [command, ...rest] = argv;
  if (command === undefined || command === 'help' || command === '--help' || command === '-h') {
    console.log(HELP);
    return 0;
  }
  if (command === '--version' || command === '-v') {
    console.log(version);
    return 0;
  }
  try {
    if (command === 'init') return init(rest);
    if (command === 'check-name') return checkName(rest);
    throw new UsageError(`unknown command: ${command}`);
  } catch (error) {
    if (error instanceof UsageError || error.code?.startsWith('ERR_PARSE_ARGS')) {
      console.error(`${error.message}\n\n${HELP}`);
      return 2;
    }
    console.error(error.message);
    return 1;
  }
}

process.exitCode = main(process.argv.slice(2));
