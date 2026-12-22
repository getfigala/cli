// `figala claim`: the claim link of the deployment made before sign-in (sandbox, 03. fejezet 3.16).
//
// The agent gives claim_url to the user unchanged. The user signs in (or registers) on that page and the app moves to
// their personal organization; the CLI gets no token from this. After the claim the user signs in the CLI with
// `figala login` and later deploys go to the same project (the link is kept in .figala/project.json).
//
//   figala claim            a new link (15 minutes; a new one invalidates the previous)
//   figala claim --status   the state only (active, claimed, expired, …)
//   figala claim --wait     a new link, then waits until the user claimed it (or the link expired)
import { Api } from "../api.ts";
import { removeSandbox, writeLink } from "../config.ts";
import type { Ctx } from "../context.ts";
import { openBrowser } from "../login.ts";
import { CliError, EXIT } from "../output.ts";

const noSandbox = () => new CliError("this folder has no deployment made before sign-in", EXIT.usage,
  { code: "sandbox.none", next_step: "Deploy first: `figala deploy` works without an account and prints the URL." });

async function sandboxTarget(ctx: Ctx): Promise<{ id: string; api: Api; projectId: string | null }> {
  const env = await ctx.api();
  if (env.auth.kind === "sandbox") {
    // FIGALA_TOKEN=fsb_…: the id comes from the token itself.
    const me = (await env.request<any>("GET", "/v1/me", { allow: [401] })).data;
    const tid = String(me?.auth?.token_id ?? "");
    if (!tid.startsWith("sandbox:")) throw new CliError("the sandbox token is no longer valid", EXIT.login, { code: "sandbox.invalid", next_step: "Sign in: `figala login`." });
    return { id: tid.slice("sandbox:".length), api: env, projectId: me?.auth?.project_ids?.[0] ?? null };
  }
  const api = ctx.sandboxApi();
  if (!ctx.sandbox || !api) throw noSandbox();
  return { id: ctx.sandbox.id, api, projectId: ctx.sandbox.project_id };
}

export async function claimStatus(ctx: Ctx) {
  const t = await sandboxTarget(ctx);
  const r = await t.api.request<any>("GET", `/v1/sandbox/deployments/${t.id}`, { allow: [401, 404] });
  if (r.status === 401 || r.status === 404) {
    removeSandbox(ctx.root);
    throw new CliError("the deployment expired or was removed", EXIT.error, { code: "sandbox.expired", next_step: "Deploy again: `figala deploy`." });
  }
  return { id: t.id, projectId: t.projectId, ...r.data } as { id: string; projectId: string | null; status: string; url?: string; expires_at?: string; next_step?: string };
}

/** After the claim: keep the project link for the signed-in CLI and drop the sandbox token. */
function afterClaim(ctx: Ctx, projectId: string | null) {
  if (projectId) writeLink(ctx.root, { project_id: projectId, api: ctx.apiBase });
  removeSandbox(ctx.root);
}

export async function claim(ctx: Ctx, flags: { status: boolean; wait: boolean; timeoutSec: number; noBrowser: boolean }) {
  if (flags.status) {
    const s = await claimStatus(ctx);
    if (s.status === "claimed") afterClaim(ctx, s.projectId);
    ctx.out.result({ id: s.id, status: s.status, ...(s.url ? { url: s.url } : {}), ...(s.expires_at ? { expires_at: s.expires_at } : {}),
      ...(s.status === "claimed" ? { next_step: "Sign in to continue: `figala login`; the next deploy goes to the same project." } : {}) },
      `Status: ${s.status}`);
    return EXIT.ok;
  }
  const t = await sandboxTarget(ctx);
  let c;
  try {
    c = (await t.api.request<any>("POST", `/v1/sandbox/deployments/${t.id}/claim`)).data;
  } catch (e) {
    if (e instanceof CliError && e.exit === EXIT.login) {
      // The token stopped working: either claimed or expired. The status call still answers for a claimed one.
      const s = await claimStatus(ctx).catch(() => null);
      if (s?.status === "claimed") {
        afterClaim(ctx, s.projectId);
        throw new CliError("the deployment is already claimed", EXIT.login, { code: "sandbox.claimed", next_step: "Sign in to continue: `figala login`." });
      }
    }
    throw e;
  }
  ctx.out.info(`To keep the app, open ${c.claim_url}\nand sign in or create an account (code ${c.user_code}, valid ${Math.round(c.expires_in / 60)} minutes).`);
  if (ctx.interactive && !flags.noBrowser) openBrowser(c.claim_url);
  if (!flags.wait) {
    ctx.out.result({ status: "pending", id: t.id, claim_url: c.claim_url, user_code: c.user_code, expires_in: c.expires_in, expires_at: c.expires_at,
      next_step: "Give claim_url to the user unchanged. Then `figala claim --status` (or `figala claim --wait`) shows when it is done; after that, `figala login`." },
      c.claim_url);
    return EXIT.ok;
  }
  const until = Date.now() + Math.min(flags.timeoutSec, c.expires_in) * 1000;
  const every = Math.max(2, Number(c.interval ?? 5)) * 1000;
  while (Date.now() < until) {
    await ctx.sleep(every);
    const s = await claimStatus(ctx);
    if (s.status === "claimed") {
      afterClaim(ctx, s.projectId);
      ctx.out.result({ status: "claimed", id: t.id, project_id: s.projectId, next_step: "Sign in to continue: `figala login`; the next deploy goes to the same project." },
        "Claimed. Sign in with `figala login` to keep deploying.");
      return EXIT.ok;
    }
    if (s.status !== "active") throw new CliError(`the deployment is ${s.status}`, EXIT.error, { code: `sandbox.${s.status}` });
  }
  throw new CliError("not claimed yet", EXIT.login, { code: "sandbox.claim_pending", claim_url: c.claim_url,
    next_step: "Ask the user to open claim_url, then run `figala claim --status`." });
}
