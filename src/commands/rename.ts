// `figala rename <cím>` és `figala check-name <név>`: az ingyenes projekt címe (D97, F15 7. lépés). A cím a
// `<cím>.figala.app`; átnevezéskor az új az elsődleges, a régi 30 napig átirányít, és 30 naponta egyszer lehet. A projekt
// neve (slug) és a belső nevek maradnak. A `check-name` megmondja, szabad-e egy név (forma, foglalt, márka, trágár).
//
//   figala rename <cím> [--project <p>]
//   figala check-name <név>
import { type Ctx, currentProject, signedIn } from "../context.ts";
import { CliError, EXIT } from "../output.ts";

export async function renameCmd(ctx: Ctx, cim: string | undefined, flags: { project?: string | undefined }): Promise<number> {
  if (!cim) throw new CliError("the new address is required: figala rename <name> (gives <name>.figala.app)", EXIT.usage, { code: "request.invalid" });
  const uj = cim.trim().toLowerCase().replace(/\.figala\.app$/, "");
  const { api, project } = await currentProject(ctx, await signedIn(ctx), flags.project);
  const r = (await api.request<{ address: string; url: string; previous_url?: string; redirect_until?: string; next_step?: string }>("PATCH",
    `/v1/projects/${project.id}`, { body: { address: uj } })).data;
  ctx.out.result({ project: project.slug, ...r },
    r.previous_url ? `${r.url} (${r.previous_url} redirects here until ${r.redirect_until?.slice(0, 10)})` : `${r.url} (unchanged)`);
  return EXIT.ok;
}

export async function checkNameCmd(ctx: Ctx, nev: string | undefined): Promise<number> {
  if (!nev) throw new CliError("the name is required: figala check-name <name>", EXIT.usage, { code: "request.invalid" });
  const api = await signedIn(ctx);
  const r = (await api.request<{ name: string; available: boolean; url?: string; reason?: string; message?: string }>("GET",
    `/v1/names/check?project=${encodeURIComponent(nev.trim().toLowerCase().replace(/\.figala\.app$/, ""))}`)).data;
  ctx.out.result(r, r.available ? `${r.url} is free.` : `${r.name}: ${r.message ?? r.reason}`);
  return r.available ? EXIT.ok : EXIT.error;
}
