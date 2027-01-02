# figala

The command line tool for [Figala](https://figala.dev), the European app platform. It deploys a folder, reads logs, and
links projects. It works the same for people and for AI agents: an agent gets JSON on stdout, no prompts, and an exit
code that says what to do next.

```bash
npx figala@latest deploy          # works without an account: the app waits five hours, only its claimer can see it
npx figala@latest claim           # a link for the user to keep the app
npx figala@latest login           # sign in (device code); for an agent it prints the link and exits with 3
```

Node.js 22 or newer for `npx`. Without Node: `curl -fsSL https://figala.dev/install.sh | sh` (Linux, macOS; on Alpine
and other musl systems `apk add libstdc++ libgcc` first), or `brew install getfigala/tap/figala`, or the binaries on the
[release page](https://github.com/getfigala/cli/releases) with `SHA256SUMS`.

## Commands

| Command | What it does |
|---|---|
| `figala deploy [folder]` | Packs the folder (without `.git`, `node_modules`, `.env*`, what `.gitignore` and `.figalaignore` exclude, and symbolic links), uploads it, builds and deploys it, and waits until it is live. Signed in, it creates the project and a `web` service when they do not exist yet; with a `figala.toml` it deploys every service that is built from the folder (`--service` for one). On failure the error carries the platform's explanation and the fix. |
| `figala claim [--status \| --wait]` | The claim link of a deployment made before sign-in. |
| `figala login [--continue] [--with-token]` | Device-code sign-in, or an `fgl_` API token from stdin. |
| `figala logout` | Removes the stored credentials. |
| `figala whoami` | The user, the organization, the scopes. |
| `figala orgs [use <slug>]` | The organizations; sets the default one. |
| `figala projects [delete \| deleted \| restore \| erase]` | The organization's projects. A deleted one can be restored for 7 days. |
| `figala services [delete \| deleted \| restore]` | The project's services; a deleted one comes back with its volume for 7 days. |
| `figala init` | Writes `figala.toml` from the folder's Docker Compose file (`--from <file>` for another one), or from what the folder looks like. |
| `figala config [show \| apply [file]]` | The project's live settings as `figala.toml`, or change them from a file; `--dry-run` shows what would change. |
| `figala link [project]` | Links the folder to a project. |
| `figala status [project]` | The project's services and their deployments. |
| `figala logs [-f] [--since 1h] [-q text]` | The service's log; `--build` for the build log. With `--json`, `-f` prints one JSON object per line. |
| `figala open [project] [--print]` | Opens the app's address. |
| `figala env [list \| set \| unset \| pull \| push]` | Variables of the service, environment, project or organization (`--scope`). A new variable is secret (its value never comes back) unless `--plain` or a public prefix (`NEXT_PUBLIC_`, `VITE_`, …); `--stdin` keeps a value out of the process list. |
| `figala redeploy [--predeploy "<command>"]` | Deploys the live version again without a build, so new variables take effect; with `--predeploy` it runs the command first (the migration that creates the tables). |
| `figala usage` | This month's build minutes, traffic, logs and app email against the limits, and the free plan's awake hours. |
| `figala billing` | What the organization pays for, when it renews or ends, an unpaid invoice, and the page to pay, change or cancel. Read only. |
| `figala deployments`, `figala rollback [id]` | The deployments; back to an earlier live one (asks first). |
| `figala restart`, `figala scale <n>` | Rolling restart; 0-10 instances (0 asks first). |
| `figala job run -- <command>` | A one-off job with the live version's image and variables; its log follows, the exit code says whether it succeeded. |
| `figala domains [add \| status \| verify \| mode \| remove]` | Custom domains: `add` prints the DNS records to set. |
| `figala db [create \| status \| query \| backups \| restore \| swap \| cancel \| ca \| pool \| public \| share \| shares \| unshare \| delete]` | Databases. `query` reads by default (`--restore <id>`: the restored copy, before the swap); `share --with <project>` lets another project of the organization read it (paid plans, never write). `--write`, `swap`, `unshare` and `delete` ask first. |
| `figala db connect [--port n]`, `figala db shell [-- psql args]` | The database through a tunnel (a WebSocket to the platform, a local port on 127.0.0.1): no public access needed. `shell` starts `psql` (`mariadb`, `valkey-cli`) with the password in its environment, never on its command line. For an agent `connect` prints the password only with `--show-password`. |
| `figala run -- <command>` | A local command with the service's variables, secrets included; the databases they point to are reached through local tunnels (`DATABASE_URL`, `PGHOST`, … rewritten to 127.0.0.1). `FIGALA_TOKEN` is not passed on; the exit code is the command's. |
| `figala git connect <owner/repo>` | Connects the repository and builds it; after that a push to the branch deploys. Without a project it creates one. |
| `figala buckets [files \| get \| put \| delete]` | File storage: browse, download, upload. |
| `figala wp -- <arguments>` | WP-CLI on a WordPress service, in a one-off job. |
| `figala protection [on \| off]` | Who can open the app: your organization or everyone. |
| `figala pause [project]`, `resume [project]`, `rename <name>`, `check-name <name>` | A free project: stop it, start it again, change its address. |
| `figala notifications [connect \| test \| on \| off]` | Slack, Discord, Telegram and email: which event goes where. |
| `figala members` | Who is in the organization, with which role. |
| `figala transfer <organization or email>` | Hands the project over: they accept it, and it is theirs without downtime. |
| `figala templates [deploy <id> --repo <name>]` | Templates as a new GitHub repository. |
| `figala previews [approve \| sleep \| wake \| protect]` | Pull request previews. |
| `figala export [--download <dir>]` | The whole project: databases, volumes, files, variables. |
| `figala mail [enable \| domains \| smtp \| log \| stats \| suppressions]` | App email. |

`figala help --json` describes every command and flag.

### Figala for Agencies

For web agencies and freelancers with an [agency workspace](https://agencies.figala.dev) (free). An agent works with the same
commands. Documents, reports and the launch invitation go out only with `--yes`.

| Command | What it does |
|---|---|
| `figala agency [register \| overview \| tasks \| reports \| forms \| files \| revenue]` | The workspace: what needs doing, enquiry forms, client reports, your share. |
| `figala clients [add \| show \| note \| room \| new-project]` | The clients, the private page each of them sees, and their projects. |
| `figala share "<version>"` | Names what is live as a version for the client; `present <number>` puts an earlier one live. |
| `figala share comments`, `reply`, `resolve` | The comments the client pinned to the page. |
| `figala documents [create \| send \| remind \| pdf]` | Proposals and contracts from templates. Your own signature is given in the dashboard. |
| `figala launch [check \| send]` | The checklist before the launch, and the invitation that hands the project over to the client. |

## For agents and CI

- Output is JSON when `--json` is given or an agent runs the tool (`AI_AGENT`, `CLAUDECODE`, `CURSOR_AGENT`,
  `CODEX_*`, …). `FIGALA_OUTPUT=text` or `json` overrides it. Messages and progress go to stderr.
- Exit codes: `0` success, `1` error, `2` usage error, `3` sign-in needed. An error's JSON has `code`, `message`,
  `next_step` and `retryable`.
- A word that a command does not read is a usage error, so a name never goes missing: `figala restart web` says to write
  `--service web`.
- No prompts without a terminal, in CI, under an agent, or with `--no-input`.
- A destructive step (rollback, delete, a writing query, 0 instances) needs `--yes`. Without it an agent gets exit code 2
  with `confirmation_required`: it asks the user, then runs the command again with `--yes`.
- `FIGALA_TOKEN` takes an `fgl_` API token (for CI) and is never stored.

## Where credentials live

The system keychain (macOS Keychain, Windows Credential Manager, Secret Service on Linux). Without one, a file readable
only by the user: `~/.config/figala/credentials.json` (mode 0600). The token of a deployment made before sign-in lives in
`.figala/sandbox.json` in the project folder until it expires; `.figala/` has its own `.gitignore`.

## License

MIT
