// "Deploy again" for the CLI and both MCP servers. It starts from the live version or, when nothing is live yet, from the last
// attempt: a first deployment that failed for a missing variable is started again after `figala env set`, as with the button in
// the panel (apps/panel/src/pult/app/telepites/kuldes.ts holds the same rules). A finished build runs again as it is; a build
// that failed needs a new one: from the connected repository, or from the uploaded folder while the platform still has it.
import type { Api } from "./api.ts";
import type { Overview } from "./context.ts";
import { CliError, EXIT } from "./output.ts";

type Svc = Overview["services"][number];
interface Row { id: string; status: string; build_id: string | null; image_repo?: string | null; image_digest?: string | null;
  build?: { status: string; upload_id: string | null; upload_expires_at: string | null } | null }

const RUNNING = ["queued", "building", "migrating", "starting"];
/** What a client calls for the folder, a branch, or to follow a deployment. */
const WORDS = {
  cli: { folder: "Deploy the folder: `figala deploy`.", follow: (id: string) => `It runs already (${id}). Follow it: \`figala status\`; the new variables take effect with the next deployment.` },
  mcp: { folder: "Deploy the folder, a repository or a template with deploy.", follow: (id: string) => `Call deployment_status with deployment_id ${id} and wait_seconds 50; when it has ended, repeat this call for the new variables.` },
};

export interface Redeployed { build_id: string | null; deployment_id: string; redeploy_of: string; from: "live" | "last_attempt"; rebuild: boolean }

/** Starts the service again; a CliError with the next step when there is nothing to start it from. */
export async function redeployService(api: Api, svc: Svc, client: "cli" | "mcp"): Promise<Redeployed> {
  const w = WORDS[client];
  const image = (d: Row) => !d.build_id && d.image_repo && d.image_digest ? `${d.image_repo}@${d.image_digest}` : null;
  const start = async (body: Record<string, unknown>) => (await api.request<any>("POST", `/v1/services/${svc.id}/deployments`, { body })).data.id as string;
  if (svc.live_deployment_id) {
    const live = (await api.request<Row>("GET", `/v1/deployments/${svc.live_deployment_id}`)).data;
    const body = live.build_id ? { build_id: live.build_id } : image(live) ? { image: image(live) } : null;
    if (!body) throw new CliError("the live deployment has neither a build nor an image to deploy again", EXIT.error, { code: "deployment.not_redeployable", next_step: w.folder });
    return { build_id: live.build_id ?? null, deployment_id: await start(body), redeploy_of: live.id, from: "live", rebuild: false };
  }
  const last = ((await api.request<Row[]>("GET", `/v1/services/${svc.id}/deployments`)).data ?? [])[0];
  if (!last) throw new CliError(`service ${svc.name} has no deployment yet`, EXIT.error, { code: "deployment.none", next_step: w.folder });
  // Not ready to run yet: a second one now would only throw away the build that runs. A starting one is replaced (it keeps the old variables).
  if (RUNNING.includes(last.status) && last.status !== "starting") {
    throw new CliError(`the first deployment of ${svc.name} is still ${last.status}`, EXIT.error, { code: "deployment.in_progress", deployment_id: last.id, status: last.status, next_step: w.follow(last.id) });
  }
  const out = (deployment_id: string, build_id: string | null, rebuild: boolean): Redeployed => ({ build_id, deployment_id, redeploy_of: last.id, from: "last_attempt", rebuild });
  if (last.build_id && last.build?.status === "succeeded") return out(await start({ build_id: last.build_id }), last.build_id, false);
  const source = (await api.request<{ source?: { repo: string | null; image: string | null } | null }>("GET", `/v1/services/${svc.id}`)).data.source ?? null;
  // An image set in figala.toml: its tag is looked up again, because the failed one may have been fixed under the same tag.
  if (source?.image) return out(await start({}), null, false);
  if (!last.build_id && image(last)) return out(await start({ image: image(last) }), null, false);
  const upload = last.build?.upload_id && Date.parse(last.build.upload_expires_at ?? "") > Date.now() ? last.build.upload_id : null;
  const body = source?.repo ? { source: "git", deploy: true } : upload ? { upload_id: upload, deploy: true } : null;
  if (!body) throw new CliError(`the last build of ${svc.name} failed, and the uploaded folder is no longer kept`, EXIT.error, { code: "deployment.not_redeployable", next_step: w.folder });
  const b = (await api.request<any>("POST", `/v1/services/${svc.id}/builds`, { body })).data;
  return out(b.deployment_id, b.id, true);
}
