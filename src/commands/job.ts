// `figala job`: one-off jobs with the image and variables of the service's live deployment (for example a seed or a migration).
//
//   figala job run [--timeout s] [--no-wait] -- <command…>   runs it and follows the log; exits 1 when the job fails
//   figala job list                                           the service's last jobs
//   figala job logs <id> [-f]                                 the log of a job
//   figala job status <id>
//
// With --json the log lines come one JSON object per line ({n, t}), the last line is the result. The platform masks the
// values of secret variables in the log.
import type { Api } from "../api.ts";
import { type Ctx, serviceTarget, signedIn } from "../context.ts";
import { CliError, EXIT, table, UsageError } from "../output.ts";

export interface JobFlags { project?: string | undefined; service?: string | undefined; timeoutSec?: number | undefined; wait: boolean; follow: boolean }

async function follow(ctx: Ctx, api: Api, id: string, live: boolean) {
  let end: { status: string; exit_code: number | null; reason: string | null } | null = null;
  for await (const ev of api.stream(`/v1/jobs/${id}/logs`, { query: { follow: live } })) {
    if (ev.event === "line") { const l = JSON.parse(ev.data) as { n: number; t: string }; ctx.out.result(l, l.t); }
    else if (ev.event === "end") { end = JSON.parse(ev.data); break; }
    else if (ev.event === "error") throw new CliError(JSON.parse(ev.data).message ?? "the job log was interrupted", EXIT.error, { code: "job.log_interrupted", retryable: true });
  }
  return end;
}

function verdict(ctx: Ctx, id: string, s: { status: string; exit_code: number | null; reason: string | null }) {
  if (s.status === "succeeded") {
    ctx.out.result({ id, status: s.status, exit_code: s.exit_code }, `job ${id}: succeeded`);
    return EXIT.ok;
  }
  // The reason is stored as "<code>: <text>" (core/bukas.ts): the code goes to `code`, the text to the message.
  const m = /^([a-z_]+\.[a-z_]+): (.*)$/s.exec(s.reason ?? "");
  const text = m?.[2] ?? s.reason ?? (s.exit_code !== null ? `exit code ${s.exit_code}` : null);
  throw new CliError(`the job ${s.status}${text ? `: ${text}` : ""}`, EXIT.error,
    { code: m?.[1] ?? "job.failed", id, status: s.status, exit_code: s.exit_code, reason: s.reason, next_step: `Read the log: figala job logs ${id}.` });
}

export async function jobRun(ctx: Ctx, command: string[], flags: JobFlags) {
  if (!command.length) throw new UsageError("usage: figala job run -- <command…>");
  const { api, svc } = await serviceTarget(ctx, flags);
  if (!svc.live_deployment_id) throw new CliError(`service ${svc.name} has no live deployment to run the job with`, EXIT.error, { code: "job.no_live_deployment", next_step: "Deploy first: `figala deploy`." });
  // The API runs the command with /bin/sh -c; one argument is taken as it is, several are joined with spaces.
  const cmd = command.length === 1 ? command[0]! : command.map((a) => (/^[A-Za-z0-9_./:=@%+-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(" ");
  const j = (await api.request<any>("POST", `/v1/services/${svc.id}/jobs`, { body: { command: cmd, ...(flags.timeoutSec ? { timeout_seconds: flags.timeoutSec } : {}) } })).data;
  ctx.out.info(`job ${j.id} queued on ${svc.name}`);
  if (!flags.wait) {
    ctx.out.result({ id: j.id, status: j.status, service: { id: svc.id, name: svc.name }, next_step: `Follow it: figala job logs ${j.id} -f.` }, `Job ${j.id} queued.`);
    return EXIT.ok;
  }
  const end = await follow(ctx, api, j.id, true);
  const s = end ?? (await api.request<any>("GET", `/v1/jobs/${j.id}`)).data;
  if (s.status === "queued" || s.status === "running") {
    throw new CliError(`the job is still ${s.status}`, EXIT.error, { code: "job.timeout", id: j.id, retryable: true, next_step: `Follow it: figala job logs ${j.id} -f.` });
  }
  return verdict(ctx, j.id, s);
}

export async function jobList(ctx: Ctx, flags: JobFlags) {
  const { api, svc } = await serviceTarget(ctx, flags);
  const jobs = (await api.request<any[]>("GET", `/v1/services/${svc.id}/jobs`)).data ?? [];
  ctx.out.result({ service: { id: svc.id, name: svc.name }, jobs }, table(jobs, ["id", "status", "exit_code", "created_at", "command"]) || "No jobs yet.");
  return EXIT.ok;
}

export async function jobLogs(ctx: Ctx, id: string | undefined, flags: JobFlags) {
  if (!id) throw new UsageError("usage: figala job logs <id> [-f]");
  const api = await signedIn(ctx);
  const end = await follow(ctx, api, id, flags.follow);
  if (flags.follow && end) return verdict(ctx, id, end);
  return EXIT.ok;
}

export async function jobStatus(ctx: Ctx, id: string | undefined) {
  if (!id) throw new UsageError("usage: figala job status <id>");
  const api = await signedIn(ctx);
  const j = (await api.request<any>("GET", `/v1/jobs/${id}`)).data;
  ctx.out.result(j, `job ${j.id}: ${j.status}${j.exit_code !== null ? ` (exit code ${j.exit_code})` : ""}${j.reason ? `, ${j.reason}` : ""}`);
  return EXIT.ok;
}
