// The service commands: deployments, redeploy, rollback, restart, scale.
//
//   figala deployments                  the service's deployments, newest first
//   figala redeploy                     the live version again (new variables take effect), without a build
//   figala rollback [<deployment id>]   back to an earlier live deployment (default: the one before the live one); asks first
//   figala restart                      the same version, rolling
//   figala scale <n>                    instances 0-10, without a new deployment; 0 stops the service and asks first
import { type Ctx, confirm, serviceTarget } from "../context.ts";
import { CliError, EXIT, table, UsageError } from "../output.ts";
import { finish } from "./deploy.ts";

type Target = { project?: string | undefined; service?: string | undefined };
type Wait = { wait: boolean; timeoutSec: number };

export async function deployments(ctx: Ctx, flags: Target) {
  const { api, svc } = await serviceTarget(ctx, flags);
  const list = (await api.request<any[]>("GET", `/v1/services/${svc.id}/deployments`)).data ?? [];
  const rows = list.map((d) => ({ id: d.id, status: d.status, trigger: d.trigger, build_id: d.build_id, created_at: d.created_at, live_at: d.live_at,
    failure: d.failure?.code ?? null, live: d.id === svc.live_deployment_id }));
  ctx.out.result({ service: { id: svc.id, name: svc.name }, live_deployment_id: svc.live_deployment_id, deployments: rows },
    table(rows.map((r) => ({ ...r, id: `${r.live ? "*" : " "}${r.id}` })), ["id", "status", "trigger", "created_at", "failure"]) || "No deployments yet.");
  return EXIT.ok;
}

export async function redeploy(ctx: Ctx, flags: Target & Wait) {
  const { api, o, svc } = await serviceTarget(ctx, flags);
  if (!svc.live_deployment_id) throw new CliError(`service ${svc.name} has no live deployment`, EXIT.error, { code: "deployment.none", next_step: "Deploy first: `figala deploy`." });
  const live = (await api.request<any>("GET", `/v1/deployments/${svc.live_deployment_id}`)).data;
  const body = live.build_id ? { build_id: live.build_id } : live.image_repo && live.image_digest ? { image: `${live.image_repo}@${live.image_digest}` } : null;
  if (!body) throw new CliError("the live deployment has neither a build nor an image to deploy again", EXIT.error, { code: "deployment.not_redeployable" });
  const d = (await api.request<any>("POST", `/v1/services/${svc.id}/deployments`, { body })).data;
  return finish(ctx, api, { build_id: live.build_id ?? null, deployment_id: d.id }, flags, { service: { id: svc.id, name: svc.name }, url: svc.urls[0] ?? o.url, redeploy_of: live.id });
}

export async function rollback(ctx: Ctx, id: string | undefined, flags: Target & Wait & { yes: boolean }) {
  const { api, o, svc } = await serviceTarget(ctx, flags);
  let targetId = id;
  if (!targetId) {
    const list = (await api.request<any[]>("GET", `/v1/services/${svc.id}/deployments`)).data ?? [];
    targetId = list.find((d) => d.live_at && d.id !== svc.live_deployment_id)?.id;
    if (!targetId) throw new CliError("there is no earlier live deployment to roll back to", EXIT.error, { code: "rollback.no_target", next_step: "List them: `figala deployments`." });
  }
  await confirm(ctx, { yes: flags.yes, action: `roll back ${svc.name} to deployment ${targetId}`, name: svc.name });
  const r = await api.request<any>("POST", `/v1/deployments/${targetId}/rollback`);
  if (r.body?.migration_between) ctx.out.warn("a migration ran after that deployment: the database does not roll back, the old code meets the new schema");
  return finish(ctx, api, { build_id: r.data.build_id ?? null, deployment_id: r.data.id }, flags,
    { service: { id: svc.id, name: svc.name }, url: svc.urls[0] ?? o.url, rollback_of: targetId, migration_between: !!r.body?.migration_between });
}

export async function restart(ctx: Ctx, flags: Target) {
  const { api, svc } = await serviceTarget(ctx, flags);
  const r = (await api.request<any>("POST", `/v1/services/${svc.id}/restart`)).data;
  ctx.out.result({ status: "restarting", service: { id: svc.id, name: svc.name }, ...r }, `Restarting ${svc.name} (rolling).`);
  return EXIT.ok;
}

export async function scale(ctx: Ctx, n: string | undefined, flags: Target & { yes: boolean }) {
  const replicas = Number(n);
  if (n === undefined || !Number.isInteger(replicas) || replicas < 0 || replicas > 10) throw new UsageError("usage: figala scale <0-10>");
  const { api, svc } = await serviceTarget(ctx, flags);
  if (replicas === 0) await confirm(ctx, { yes: flags.yes, action: `stop ${svc.name} (0 instances)`, name: svc.name });
  const r = await api.request<any>("POST", `/v1/services/${svc.id}/scale`, { body: { replicas } });
  for (const w of r.body?.warnings ?? []) ctx.out.warn(String(w));
  ctx.out.result({ service: { id: svc.id, name: svc.name }, replicas, warnings: r.body?.warnings ?? [] }, `${svc.name}: ${replicas} instance${replicas === 1 ? "" : "s"}.`);
  return EXIT.ok;
}
