// The app a folder deployed before sign-in (sandbox, 03. fejezet 3.16): what became of it, and the link that claims it.
//
// - The server keeps one claim link alive: a new one cancels the one before. So the last link is kept next to the token and
//   given again while it lives: a second deploy must not kill the link the user is just opening.
// - After the claim the app is a project in the user's account. The folder is linked to it at once, so the next deploy goes
//   there and never makes a second project.
import type { Api } from "./api.ts";
import { type ProjectLink, readSandbox, removeSandbox, type SandboxClaim, writeLink, writeSandbox } from "./config.ts";
import type { Ctx } from "./context.ts";
import { CliError, EXIT } from "./output.ts";

/** Links the folder to the claimed project and drops the sandbox token (it works no more). */
export function linkClaimed(ctx: Ctx, projectId: string | null) {
  if (projectId) writeLink(ctx.root, ctx.link = { project_id: projectId, api: ctx.apiBase, claimed: true } satisfies ProjectLink);
  removeSandbox(ctx.root);
  ctx.sandbox = null;
}

/**
 * What became of the folder's app deployed before sign-in. The server knows it even after the claim and after the end, so it
 * is asked every time: the expiry stored here says nothing about an app that was claimed meanwhile.
 */
export async function sandboxState(ctx: Ctx): Promise<"none" | "active" | "claimed" | "gone"> {
  const api = ctx.sandboxApi();
  if (!ctx.sandbox || !api) return "none";
  const st = (await api.request<{ status?: string }>("GET", `/v1/sandbox/deployments/${ctx.sandbox.id}`, { allow: [401, 404] })).data?.status;
  if (st === "active") return "active";
  if (st === "claimed") { linkClaimed(ctx, ctx.sandbox.project_id); return "claimed"; }
  removeSandbox(ctx.root);
  ctx.sandbox = null;
  return "gone";
}

/** Was the app claimed since this command started? Asked with the app's own token, which answers that much after the claim. */
export async function claimedSince(ctx: Ctx, api: Api, id: string): Promise<boolean> {
  const st = (await api.request<{ status?: string }>("GET", `/v1/sandbox/deployments/${id}`, { allow: [401, 404] }).catch(() => null))?.data?.status;
  if (st !== "claimed") return false;
  const s = readSandbox(ctx.root);
  if (s?.id === id) linkClaimed(ctx, s.project_id);
  return true;
}

export const claimedError = () => new CliError("the user has claimed this folder's app: it is a project in their account now, and changing it needs sign-in", EXIT.login,
  { code: "sandbox.claimed", next_step: "Run `figala login`, give the user the link it prints, then `figala login --continue`. After that `figala deploy` updates the same project." });

/** Claimed while the command was still waiting for the build: nothing is lost, only this token sees the app no more. */
export const claimedMeanwhile = (data: Record<string, unknown>) => new CliError("the user has claimed the app while it was being built: it is in their account now, and the build goes on there", EXIT.login,
  { code: "sandbox.claimed", ...data, next_step: "Tell the user that the app finishes in their account; they see it in the dashboard. To follow it from here, run `figala login`, give the user the link, then `figala login --continue` and `figala status`." });

export const expiredError = () => new CliError("nobody claimed the app in time, so it was deleted", EXIT.error,
  { code: "sandbox.expired", next_step: "Run `figala deploy` again and give the user the new claim_url at once; or run `figala login` first, then the app goes straight into their account." });

/** For the commands that read the app before sign-in: stops with the reason when it was claimed or deleted meanwhile. */
export async function liveSandbox(ctx: Ctx) {
  const s = await sandboxState(ctx);
  if (s === "claimed" || (s === "none" && ctx.link?.claimed)) throw claimedError();
  if (s === "gone") throw expiredError();
}

/** A new claim link; it is kept for claimLink. */
export async function newClaim(ctx: Ctx, api: Api, id: string) {
  const c = (await api.request<any>("POST", `/v1/sandbox/deployments/${id}/claim`)).data;
  const s = readSandbox(ctx.root);
  if (s?.id === id) writeSandbox(ctx.root, { ...s, claim: claimOf(c) });
  return c;
}
/** By this computer's clock: the time is shown next to it. */
const claimOf = (c: { claim_url: string; expires_in?: number }): SandboxClaim => ({ url: c.claim_url, expires_at: new Date(Date.now() + Number(c.expires_in ?? 900) * 1000).toISOString() });

const KEEP_MS = 3 * 60_000;
/** The claim link for the user: the last one while it lives, else a new one; null when the server gives none now. */
export async function claimLink(ctx: Ctx, api: Api, id: string): Promise<SandboxClaim | null> {
  const s = readSandbox(ctx.root);
  if (s?.id === id && s.claim) {
    const end = Date.parse(s.claim.expires_at), left = end - Date.now();
    // Close to the app's own end a new link would not live longer.
    if (left > KEEP_MS || (left > 0 && end >= Date.parse(s.expires_at) - 5_000)) return s.claim;
  }
  try { return claimOf(await newClaim(ctx, api, id)); } catch { return null; }
}

/** "17:32 UTC (in 4 hours 42 minutes)" */
export function clock(iso: string | undefined): string | null {
  const t = Date.parse(iso ?? "");
  if (Number.isNaN(t)) return null;
  const min = Math.max(0, Math.floor((t - Date.now()) / 60_000)), h = Math.floor(min / 60), m = min % 60;
  const left = [...(h ? [`${h} hour${h === 1 ? "" : "s"}`] : []), ...(m || !h ? [`${m} minute${m === 1 ? "" : "s"}`] : [])].join(" ");
  return `${new Date(t).toISOString().slice(11, 16)} UTC (in ${left})`;
}

/** What the result of a deploy before sign-in adds: the claim link, the time the app is deleted, and what the user does. */
export async function claimPart(ctx: Ctx, api: Api, sb: { id: string; expires_at?: string }): Promise<{ data: Record<string, unknown>; text: string[]; say: string }> {
  const c = await claimLink(ctx, api, sb.id);
  const at = clock(sb.expires_at), deleted = at ? `at ${at}` : "a few hours after the first deploy";
  const say = c ? `Give the user claim_url and tell them: open it and sign in to keep the app. Until then nobody can open the app, and it is deleted ${deleted}. The link works until ${clock(c.expires_at)}.`
    : `Nobody can open the app until the user claims it, and it is deleted ${deleted}.`;
  return {
    data: c ? { claim_url: c.url, claim_expires_at: c.expires_at } : {}, say,
    text: [`It is not in an account yet: nobody can open it, and it is deleted ${deleted}.`,
      c ? `To keep it, open ${c.url} and sign in. The link works until ${clock(c.expires_at)}; for a new one run: figala claim` : "To keep it, run: figala claim"],
  };
}
