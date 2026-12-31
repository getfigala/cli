// `figala logs`: the service's runtime log, or the build log with --build.
//
//   figala logs [--service s] [--since 1h] [-q text] [--level error] [--limit n]   recent lines, oldest first
//   figala logs -f                                                                  follow (signed in): one line per event
//   figala logs --build [id] [-f]                                                   the build log (default: the last deployment's)
//
// With --json (and for agents) a follow prints NDJSON: one JSON object per line, so an agent can read it as it comes.
import type { Api } from "../api.ts";
import { type Ctx, currentProject, type Overview, overview, pickService } from "../context.ts";
import { CliError, EXIT, UsageError } from "../output.ts";
import { liveSandbox } from "../sandbox.ts";

export interface LogFlags { project?: string | undefined; service?: string | undefined; since?: string | undefined; q?: string | undefined; level?: string | undefined;
  limit?: number | undefined; follow: boolean; build?: string | boolean | undefined }

/** 30s, 15m, 2h, 7d → an ISO time; an ISO time stays as it is. */
export function sinceToIso(v: string, now = Date.now()): string {
  const m = /^(\d+)([smhd])$/.exec(v.trim());
  if (m) return new Date(now - Number(m[1]) * { s: 1e3, m: 6e4, h: 3.6e6, d: 8.64e7 }[m[2] as "s" | "m" | "h" | "d"]).toISOString();
  if (!Number.isNaN(Date.parse(v))) return new Date(v).toISOString();
  throw new UsageError(`--since takes 30s, 15m, 2h, 7d or a date, not ${v}`);
}

async function target(ctx: Ctx, flags: LogFlags): Promise<{ api: Api; o: Overview; svc: Overview["services"][number] }> {
  const api0 = await ctx.api();
  if (api0.auth.kind === "none" || api0.auth.kind === "sandbox") {
    if (api0.auth.kind === "none") await liveSandbox(ctx);
    const api = api0.auth.kind === "sandbox" ? api0 : ctx.sandboxApi();
    const projectId = ctx.sandbox?.project_id ?? (api ? (await api.request<any>("GET", "/v1/me")).data?.auth?.project_ids?.[0] : null);
    if (!api || !projectId) throw new CliError("sign-in required", EXIT.login, { code: "auth.required", next_step: "Run `figala login` (or deploy first: `figala deploy`)." });
    const o = await overview(api, projectId);
    return { api, o, svc: pickService(o, flags.service) };
  }
  const { project, api } = await currentProject(ctx, api0, flags.project);
  const o = await overview(api, project.id);
  return { api, o, svc: pickService(o, flags.service, ctx.link?.service_id) };
}

export async function logs(ctx: Ctx, flags: LogFlags) {
  const { api, svc } = await target(ctx, flags);
  if (flags.build !== undefined && flags.build !== false) return buildLogs(ctx, api, svc, typeof flags.build === "string" ? flags.build : null, flags.follow);

  if (flags.follow) {
    if (api.auth.kind === "sandbox") throw new CliError("following the log needs sign-in", EXIT.login,
      { code: "auth.required", next_step: "Use `figala logs` without -f, or claim and sign in (`figala claim`, `figala login`)." });
    const history = flags.since ? Math.min(900, Math.max(0, Math.round((Date.now() - Date.parse(sinceToIso(flags.since))) / 1000))) : 60;
    for await (const ev of api.stream(`/v1/services/${svc.id}/logs/stream`, { query: { q: flags.q, level: flags.level, history } })) {
      if (ev.event === "line") printLine(ctx, JSON.parse(ev.data));
      else if (ev.event === "end") break;
    }
    return EXIT.ok;
  }
  const r = await api.request<Array<{ time: string; pod: string; container: string; message: string }>>("GET", `/v1/services/${svc.id}/logs`,
    { query: { since: flags.since ? sinceToIso(flags.since) : undefined, q: flags.q, level: flags.level, limit: flags.limit } });
  const lines = [...(r.data ?? [])].reverse(); // the API gives the newest first
  ctx.out.result({ service: { id: svc.id, name: svc.name }, since: r.body?.since ?? null, until: r.body?.until ?? null, lines },
    lines.map((l) => `${l.time} ${l.pod} ${l.message}`).join("\n") || "No log lines in this time window.");
  return EXIT.ok;
}

/** A build line as text: the time of day (UTC) in front, when the platform gave one. */
const buildLine = (l: { t: string; time?: string | null }) => l.time ? `${l.time.slice(11, 19)} ${l.t}` : l.t;

function printLine(ctx: Ctx, l: { time?: string; pod?: string; message?: string; container?: string; t?: string; n?: number }) {
  ctx.out.result(l, l.t !== undefined ? buildLine({ ...l, t: l.t }) : `${l.time} ${l.pod} ${l.message}`);
}

async function buildLogs(ctx: Ctx, api: Api, svc: Overview["services"][number], id: string | null, follow: boolean) {
  let buildId = id;
  if (!buildId) {
    const last = svc.last_deployment?.id;
    if (!last) throw new CliError(`service ${svc.name} has no deployment yet`, EXIT.error, { code: "build.none", next_step: "Deploy first: `figala deploy`." });
    buildId = (await api.request<any>("GET", `/v1/deployments/${last}`)).data?.build_id;
    if (!buildId) throw new CliError("the last deployment was made from an image, without a build", EXIT.error, { code: "build.none" });
  }
  const lines: unknown[] = [];
  let status: string | null = null;
  for await (const ev of api.stream(`/v1/builds/${buildId}/logs`, { query: { follow } })) {
    if (ev.event === "line") {
      const l = JSON.parse(ev.data);
      if (follow) printLine(ctx, l);
      else lines.push(l);
    } else if (ev.event === "status" || ev.event === "end") status = JSON.parse(ev.data).status ?? status;
    else if (ev.event === "error") throw new CliError(JSON.parse(ev.data).message ?? "the build log was interrupted", EXIT.error, { code: "build.log_interrupted", retryable: true });
    if (ev.event === "end") break;
  }
  if (follow) {
    if (ctx.out.json) ctx.out.result({ event: "end", build_id: buildId, status });
    else ctx.out.info(`build ${buildId}: ${status}`);
    return status === "failed" ? EXIT.error : EXIT.ok;
  }
  ctx.out.result({ build_id: buildId, status, lines }, (lines as Array<{ t: string; time?: string | null }>).map(buildLine).join("\n"));
  return EXIT.ok;
}
