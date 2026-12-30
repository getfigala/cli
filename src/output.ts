// Output, errors and exit codes. stdout carries only data (JSON with --json or for agents); everything else goes to stderr.
//
// Exit codes: 0 success, 1 error, 2 usage error, 3 sign-in needed (the link is on stderr and in the JSON).

export const EXIT = { ok: 0, error: 1, usage: 2, login: 3 } as const;
export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

export class CliError extends Error {
  readonly exit: ExitCode;
  /** Structured details for --json output (for example the API error with code, next_step, links). */
  readonly data: Record<string, unknown> | undefined;
  constructor(message: string, exit: ExitCode = EXIT.error, data?: Record<string, unknown>) {
    super(message);
    this.exit = exit;
    this.data = data;
  }
}

export class UsageError extends CliError {
  constructor(message: string) { super(message, EXIT.usage); }
}

const AGENT_VARS = ["AI_AGENT", "CLAUDECODE", "CLAUDE_CODE", "CURSOR_AGENT", "GEMINI_CLI", "CODEX_SANDBOX", "CODEX_THREAD_ID", "OPENCODE", "COPILOT_AGENT", "GOOSE_TERMINAL"];

/** The agent or tool that runs us, if it says so (for the sandbox's client_id and for the output defaults). */
export function agentName(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.AI_AGENT) return env.AI_AGENT.slice(0, 60);
  if (env.CLAUDECODE || env.CLAUDE_CODE) return "claude-code";
  if (env.CURSOR_AGENT) return "cursor";
  if (env.GEMINI_CLI) return "gemini-cli";
  if (env.CODEX_SANDBOX || env.CODEX_THREAD_ID) return "codex";
  if (env.OPENCODE) return "opencode";
  // https://goose-docs.ai/docs/guides/environment-variables
  if (env.GOOSE_TERMINAL) return "goose";
  if (Object.keys(env).some((k) => k.startsWith("COPILOT_"))) return "copilot";
  return null;
}

export const isAgent = (env: NodeJS.ProcessEnv = process.env) => AGENT_VARS.some((v) => env[v]) || agentName(env) !== null;

/** Prompts and browser opening only for a person at a terminal: never under an agent or CI, never without a TTY. */
export function interactive(env: NodeJS.ProcessEnv = process.env, tty = { in: !!process.stdin.isTTY, out: !!process.stdout.isTTY }): boolean {
  return tty.in && tty.out && !isAgent(env) && !env.CI && env.FIGALA_NO_INPUT !== "1";
}

export interface Out {
  json: boolean;
  /** The command's result: JSON on stdout, or the text for people. */
  result(data: unknown, text?: string): void;
  /** A document that is meant to be redirected into a file: the text itself on stdout, for agents too. */
  text(text: string): void;
  /** A progress or info line for people (stderr), never part of the data. */
  info(message: string): void;
  warn(message: string): void;
}

export function makeOut(o: { json: boolean; stdout?: (s: string) => void; stderr?: (s: string) => void }): Out {
  const so = o.stdout ?? ((s: string) => { process.stdout.write(s); });
  const se = o.stderr ?? ((s: string) => { process.stderr.write(s); });
  return {
    json: o.json,
    result(data, text) {
      if (o.json) so(`${JSON.stringify(data)}\n`);
      else so(`${text ?? JSON.stringify(data, null, 2)}\n`);
    },
    text(text) { so(`${text}\n`); },
    info(message) { se(`${message}\n`); },
    warn(message) { se(`warning: ${message}\n`); },
  };
}

/** Prints an error: the structured form on stdout with --json (so the agent can parse it), the message on stderr. */
export function reportError(out: Out, err: CliError) {
  if (out.json) out.result({ error: { message: err.message, exit_code: err.exit, ...(err.data ?? {}) } });
  out.info(`error: ${err.message}`);
  if (out.json) return;
  // The links of the human steps (checkout_url, claim_url, github_connect_url, …): a person needs the address itself.
  for (const [k, v] of Object.entries(err.data ?? {})) if (k.endsWith("_url") && typeof v === "string") out.info(`${k.replace(/_url$/, "").replace(/_/g, " ")}: ${v}`);
  const next = err.data?.next_step;
  if (typeof next === "string") out.info(`next: ${next}`);
}

/** A plain text table for people: the columns padded, empty cells as "-". */
export function table(rows: Array<Record<string, unknown>>, cols: string[]): string {
  if (!rows.length) return "";
  const cell = (v: unknown) => (v === null || v === undefined || v === "" ? "-" : typeof v === "object" ? JSON.stringify(v) : String(v));
  const w = cols.map((c) => Math.max(c.length, ...rows.map((r) => cell(r[c]).length)));
  const line = (vals: string[]) => vals.map((v, i) => (i === vals.length - 1 ? v : v.padEnd(w[i]!))).join("  ");
  return [line(cols.map((c) => c.toUpperCase())), ...rows.map((r) => line(cols.map((c) => cell(r[c]))))].join("\n");
}
