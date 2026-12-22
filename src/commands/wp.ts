// `figala wp -- <WP-CLI arguments>`: a WP-CLI a Figala Sites (WordPress) szolgáltatás egyszeri feladatában (F14 4. lépés,
// @figala/mcp wordpress.ts): a futó verzió képével, változóival és kötetével, `www-data`-ként. Ugyanazok a korlátok, mint
// az ügynök `wordpress` eszközénél: eval, shell, db, config, cli, package és a jelszó-hashek nincsenek; a wordpress.org-bővítmény
// előbb a jegyzékben (a lezárt nem települ). URL-ről vagy ZIP-ből telepítéshez és a visszaállításhoz (`figala restore`)
// --yes kell. Módosító parancs előtt a Figala Sites bővítménye mentést készít (`wp figala backups`).
//
//   figala wp [--service <s>] [--timeout <s>] [--yes] -- plugin install contact-form-7 --activate
import { bovitmenyJegyzek, bovitmenyTelepites, WpHiba, wpParancs, wpVisszaallitas } from "@figala/mcp";
import type { Ctx } from "../context.ts";
import { CliError, EXIT, UsageError } from "../output.ts";
import { jobRun, type JobFlags } from "./job.ts";

export async function wp(ctx: Ctx, args: string[], flags: JobFlags & { yes: boolean }) {
  if (!args.length) throw new UsageError("usage: figala wp -- <WP-CLI arguments>, for example: figala wp -- post list --post_type=page");
  let parancs: string;
  try { parancs = wpParancs(args); } catch (e) {
    if (e instanceof WpHiba) throw new CliError(e.message, EXIT.usage, { code: e.code });
    throw e;
  }
  if (wpVisszaallitas(args) && !flags.yes) {
    throw new CliError("restoring a backup replaces the changes made since then (posts, comments, orders): it needs --yes", 2,
      { code: "wordpress.confirmation_required", next_step: "Ask the user first; the current state is backed up before the restore. Then run again with --yes." });
  }
  const { slugok, kulso } = bovitmenyTelepites(args);
  if (kulso.length && !flags.yes) {
    throw new CliError(`installing a plugin from outside the wordpress.org directory (${kulso.join(", ")}) needs --yes`, 2,
      { code: "wordpress.confirmation_required", next_step: "Ask the user first: its code runs on the site with full access. Then run again with --yes." });
  }
  for (const slug of slugok) {
    const it = await bovitmenyJegyzek(slug);
    if (!it.ok) throw new CliError(`plugin ${slug}: ${it.ok_szoveg}`, EXIT.usage, { code: "wordpress.plugin_refused", next_step: "Choose a maintained plugin from the wordpress.org directory." });
    if (it.figyelmeztetes) ctx.out.info(`plugin ${slug}: ${it.figyelmeztetes}`);
  }
  return jobRun(ctx, [parancs], { ...flags, timeoutSec: flags.timeoutSec ?? 300 });
}
