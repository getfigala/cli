// `figala resume`: a szünetelő ingyenes projekt folytatása (D97, F15 6. lépés). 7 nap valódi forgalom nélkül az ingyenes
// projekt szünetel (az app nem fut, az adat megmarad); ez egy hívással újra aktív, és ha a fiók havi órakeretében van hely,
// azonnal felébred. Ha a felhasználó 3 aktív ingyenes projektje már megvan, a válasz a pénztár linkje (402). Az `awake` csak annyi, hogy
// az indítás elkezdődött: a parancs megvárja, amíg a cím valóban válaszol (F-28; `--no-wait` nélkül legfeljebb másfél perc).
//
//   figala resume [--project <p>] [--no-wait]
import type { Api } from "../api.ts";
import { type Ctx, currentProject, signedIn } from "../context.ts";
import { waitAnswer } from "../first-answer.ts";
import { EXIT } from "../output.ts";

/** The address answers yet? For a project that was just told to wake; null when it has no address. */
export async function waitAwake(ctx: Ctx, api: Api, projectId: string, limit?: { tries: number; totalMs: number }) {
  const o = (await api.request<{ url?: string | null }>("GET", `/v1/projects/${projectId}`)).data;
  const w = await waitAnswer(o.url, ctx.outside ?? ctx.fetch, ctx.sleep, limit);
  return w ? { url: o.url as string, ...w } : null;
}

export async function resumeCmd(ctx: Ctx, flags: { project?: string | undefined; noWait?: boolean }): Promise<number> {
  const { api, project } = await currentProject(ctx, await signedIn(ctx), flags.project);
  const r = (await api.request<{ id: string; status: string; awake: boolean }>("POST", `/v1/projects/${project.id}/resume`)).data;
  if (r.awake && !flags.noWait) ctx.out.info(`${project.slug}: resumed, the app is starting...`);
  const w = r.awake && !flags.noWait ? await waitAwake(ctx, api, project.id) : null;
  const slow = `It is still starting: \`figala status --project ${project.slug}\` and \`figala logs --project ${project.slug}\` show what it does.`;
  ctx.out.result({ project: project.slug, ...r, ...(w ?? {}), ...(r.awake && !w?.answers ? { next_step: slow } : {}) },
    r.awake ? (w?.answers ? `${project.slug}: resumed, and ${w.url} answers (${w.waited_seconds} s).` : `${project.slug}: resumed. ${slow}`) : `${project.slug}: resumed; it wakes with the first visit (the account's awake hours of the month are used up).`);
  return EXIT.ok;
}
