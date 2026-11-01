# figala

Command line tool for [Figala](https://github.com/getfigala), a European app platform.

**Status:** early version. The platform is not publicly available yet, so `figala deploy` and the other platform
commands do not exist in this release. What works today runs entirely on your machine and sends nothing anywhere.

## Install

```sh
npm install -g figala
```

Requires Node.js 20 or newer. No dependencies.

## Commands

### `figala init [dir]`

Looks at a project folder and writes a `figala.toml` describing how to build and run it.

```sh
figala init
figala init ./apps/web --project recipes
figala init --json
```

It recognises Next.js, Nuxt, Astro, SvelteKit, Remix, Vite, Express, Fastify, NestJS, Django, Flask, FastAPI and
projects with a `Dockerfile`, and suggests a Postgres database when it finds a Postgres client or ORM. It reads
`package.json`, `requirements.txt`, `pyproject.toml` and the lockfile names. It never reads `.env` files, and secrets do
not belong in `figala.toml`.

An existing `figala.toml` is left alone unless you pass `--force`. Check the result before you commit it: detection
is a suggestion.

| Option | Meaning |
|---|---|
| `--project <name>` | project name; by default it comes from `package.json` or the folder name |
| `--force` | overwrite an existing `figala.toml` |
| `--stdout` | print the file instead of writing it |
| `--json` | machine-readable output |

### `figala check-name <project>`

Checks a project name against the naming rules: 3 to 24 characters, `a-z`, `0-9` and `-`, starts with a letter, does
not end with `-`, no `--`, and not a reserved name. It does not check whether the name is taken.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | success |
| 1 | the command failed, for example `figala.toml` already exists |
| 2 | wrong usage or invalid name |

## License

MIT
