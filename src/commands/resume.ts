// `figala resume`: a szünetelő ingyenes projekt folytatása (D97, F15 6. lépés). 7 nap valódi forgalom nélkül az ingyenes
// projekt szünetel (az app nem fut, az adat megmarad); ez egy hívással újra aktív, és ha a fiók havi órakeretében van hely,
// azonnal felébred. Ha a felhasználó 3 aktív ingyenes projektje már megvan, a válasz a pénztár linkje (402).
//
//   figala resume [--project <p>]
import { type Ctx, currentProject, signedIn } from "../context.ts";
import { EXIT } from "../output.ts";

export async function resumeCmd(ctx: Ctx, flags: { project?: string | undefined }): Promise<number> {
  const { api, project } = await currentProject(ctx, await signedIn(ctx), flags.project);
  const r = (await api.request<{ id: string; status: string; awake: boolean }>("POST", `/v1/projects/${project.id}/resume`)).data;
  ctx.out.result({ project: project.slug, ...r },
    r.awake ? `${project.slug}: resumed, the app is waking up.` : `${project.slug}: resumed; it wakes with the first visit (the account's awake hours of the month are used up).`);
  return EXIT.ok;
}
