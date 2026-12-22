// A Figala Sites WordPress-eszköze (F14 4. lépés, D91): a WP-CLI a WordPress-szolgáltatás egyszeri feladatában (a futó
// verzió képével, változóival és tartós kötetével), `www-data`-ként, hogy a fájlok tulajdonosa ne változzon. A WP-CLI
// rögzített kiadás, ellenőrzőösszeggel; az első hívás a kötetre tölti (`wp-content/figala/`, az Apache ezt nem szolgálja ki).
//
// A korlátok az ügynöknek szóló korlátok (a feladat API-ja tetszőleges parancsot futtat): a platform titkai (a wp-config.php
// értékei, a jelszó-hashek) nem kerülnek a kimenetbe, és a megkerülő parancsok (eval, shell, db query, config) nincsenek.
// A kimenetből a feladat naplója a szolgáltatás titkos változóit amúgy is kitakarja.

export const WP_CLI = {
  verzio: "2.12.0",
  url: "https://github.com/wp-cli/wp-cli/releases/download/v2.12.0/wp-cli-2.12.0.phar",
  sha512: "be928f6b8ca1e8dfb9d2f4b75a13aa4aee0896f8a9a0a1c45cd5d2c98605e6172e6d014dda2e27f88c98befc16c040cbb2bd1bfa121510ea5cdf5f6a30fe8832",
  ut: "/var/www/html/wp-content/figala/wp-cli.phar",
  wordpress: "/var/www/html",
} as const;

/**
 * A tiltott WP-CLI-parancsok (az első szó): tetszőleges kód (eval, eval-file, shell), az adatbázis közvetlenül (db: a
 * jelszó-hashek és a dump), a wp-config.php (a platform titkai), és a WP-CLI saját karbantartása (cli, package, server).
 * Minden más mehet, a bővítmények saját parancsai is (például `wp redis`, `wp wc`): a teljes hozzáférés a D91 szerint.
 */
export const WP_TILTOTT = new Set(["eval", "eval-file", "shell", "db", "config", "cli", "package", "server"]);
const TILTOTT_KAPCSOLOK = /^--(exec|require|ssh|http|path|skip-themes)(=|$)/;
const HASH_MEZOK = /user_pass|user_activation_key|session_tokens/i;

export class WpHiba extends Error {
  readonly code = "wordpress.not_allowed";
  constructor(uzenet: string) { super(uzenet); }
}

/** A WP-CLI argumentumai (a `wp` utáni szavak) az ügynöknek szóló korlátok szerint; hiba esetén WpHiba. */
export function wpEllenoriz(args: string[]): void {
  if (!args.length) throw new WpHiba("give the WP-CLI command, for example [\"post\", \"list\"]");
  const [elso, masodik] = args;
  if (WP_TILTOTT.has(elso!) || !/^[a-z][a-z0-9-]{0,40}$/.test(elso!)) {
    throw new WpHiba(`wp ${elso} is not available here: the site's secrets and arbitrary code stay out of reach (not available: ${[...WP_TILTOTT].join(", ")})`);
  }
  for (const a of args) {
    if (TILTOTT_KAPCSOLOK.test(a)) throw new WpHiba(`the ${a.split("=")[0]} flag is not available here`);
    if (a.length > 32_000 || /\u0000/.test(a)) throw new WpHiba("an argument is too long (at most 32 000 characters) or invalid");
  }
  if (elso === "user" && (masodik === "meta" || masodik === "session" || args.some((a) => HASH_MEZOK.test(a)))) {
    throw new WpHiba("password hashes, activation keys and session tokens do not leave the site");
  }
}

const idez = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Csak olvasó igék (a második vagy harmadik szó): ezek előtt nincs mentés. */
const OLVASO = new Set(["list", "get", "status", "is-installed", "is-active", "exists", "path", "version", "check-update", "verify-checksums",
  "search", "count", "help", "info", "pluck", "export", "backups", "logs"]);

/**
 * Módosít-e a parancs (előtte mentés kell): minden, ami nem csak olvas. A `figala` parancsok (mentés, visszaállítás) maguk
 * mentenek; a `search-replace --dry-run` és az `export` csak olvas.
 */
export function wpModosit(args: string[]): boolean {
  if (args[0] === "figala" || args[0] === "help" || args[0] === "export") return false;
  if (args[0] === "search-replace") return !args.includes("--dry-run");
  return !(OLVASO.has(args[1] ?? "") || OLVASO.has(args[2] ?? ""));
}

/** A visszaállítás (a mentés óta történt változásokat felülírja): megerősítést kér. */
export const wpVisszaallitas = (args: string[]) => args[0] === "figala" && args[1] === "restore";

/**
 * A feladat parancsa: ha kell, a WP-CLI letöltése a kötetre (az ellenőrzőösszeg egyezése után); a Figala Sites
 * bővítménye frissen a kötetre (a sablon `SITES_MU_PLUGIN` változójából: a `wp figala` mentés is ebben van); módosító
 * parancs előtt mentés (`wp figala backup`; ha a mentés nem sikerül, a parancs nem fut; a sablon nélküli WordPressen
 * mentés nincs, ezt kiírja); utána a parancs `www-data`-ként, színkódok nélkül. A letöltés PHP-val megy.
 */
export function wpParancs(args: string[]): string {
  wpEllenoriz(args);
  const letoltes = `$t=$argv[1].".tmp"; if(!@copy($argv[2],$t)){fwrite(STDERR,"wp-cli download failed\\n"); exit(1);} `
    + `if(hash_file("sha512",$t)!==$argv[3]){unlink($t); fwrite(STDERR,"wp-cli checksum mismatch\\n"); exit(1);} rename($t,$argv[1]);`;
  const mappa = WP_CLI.ut.slice(0, WP_CLI.ut.lastIndexOf("/"));
  const wp = `runuser -u www-data -- php -d memory_limit=256M ${idez(WP_CLI.ut)} --path=${idez(WP_CLI.wordpress)} --no-color`;
  const mu = `${WP_CLI.wordpress}/wp-content/mu-plugins`;
  const cimke = args.join(" ").slice(0, 200);
  return [
    "set -e",
    `if [ ! -f ${idez(WP_CLI.ut)} ]; then mkdir -p ${idez(mappa)} && php -r ${idez(letoltes)} ${idez(WP_CLI.ut)} ${idez(WP_CLI.url)} ${idez(WP_CLI.sha512)} && chown -R www-data:www-data ${idez(mappa)}; fi`,
    `if [ -n "$SITES_MU_PLUGIN" ]; then mkdir -p ${idez(mu)} && printf '%s\\n' "$SITES_MU_PLUGIN" > ${idez(`${mu}/figala.php`)}; fi`,
    // A még nem telepített WordPressen (a `core install` előtt) nincs mit menteni.
    ...(wpModosit(args) ? [`if [ -n "$SITES_MU_PLUGIN" ]; then if ${wp} core is-installed >/dev/null 2>&1; then ${wp} figala backup --label=${idez(`before: wp ${cimke}`)}; `
      + `else echo 'Figala: WordPress is not installed yet, no backup'; fi; else echo 'Figala: no backup before this change (this WordPress does not run the Figala Sites plugin)'; fi`] : []),
    `exec ${wp} ${args.map(idez).join(" ")}`,
  ].join("\n");
}

/** A `plugin install` jegyzékből telepítendő bővítményei (slug), és hogy van-e köztük URL vagy ZIP. */
export function bovitmenyTelepites(args: string[]): { slugok: string[]; kulso: string[] } {
  if (args[0] !== "plugin" || args[1] !== "install") return { slugok: [], kulso: [] };
  const nevek = args.slice(2).filter((a) => !a.startsWith("--"));
  const kulso = nevek.filter((n) => /^https?:\/\//i.test(n) || /\.zip$/i.test(n));
  return { slugok: nevek.filter((n) => !kulso.includes(n)), kulso };
}

export interface BovitmenyItelet { slug: string; ok: boolean; figyelmeztetes?: string; ok_szoveg?: string }

/**
 * Egy wordpress.org-bővítmény a jegyzék szerint: a lezárt és a nem létező nem települ; a két éve nem frissített
 * figyelmeztetést kap. A jegyzék elérhetetlenségekor nem tilt (figyelmeztet).
 */
export async function bovitmenyJegyzek(slug: string, fetchImpl: typeof fetch = fetch, most = new Date()): Promise<BovitmenyItelet> {
  if (!/^[a-z0-9-]{1,100}$/.test(slug)) return { slug, ok: false, ok_szoveg: "not a wordpress.org plugin slug" };
  let r: Response;
  try {
    r = await fetchImpl(`https://api.wordpress.org/plugins/info/1.2/?action=plugin_information&request[slug]=${slug}&request[fields][sections]=0`, { signal: AbortSignal.timeout(10_000) });
  } catch { return { slug, ok: true, figyelmeztetes: "the wordpress.org directory did not answer; the plugin was not checked" }; }
  const j = await r.json().catch(() => null) as { error?: string; closed?: boolean; reason_text?: string; last_updated?: string; tested?: string } | null;
  if (!j) return { slug, ok: true, figyelmeztetes: "the wordpress.org directory did not answer; the plugin was not checked" };
  if (j.error === "closed" || j.closed) return { slug, ok: false, ok_szoveg: `the plugin is closed in the wordpress.org directory${j.reason_text ? ` (${j.reason_text})` : ""}` };
  if (j.error) return { slug, ok: false, ok_szoveg: "no such plugin in the wordpress.org directory" };
  const frissitve = j.last_updated ? jegyzekDatum(j.last_updated) : null;
  const ev = 365 * 24 * 3600 * 1000;
  if (frissitve && !Number.isNaN(frissitve.getTime()) && most.getTime() - frissitve.getTime() > 2 * ev) {
    return { slug, ok: true, figyelmeztetes: `not updated since ${frissitve.toISOString().slice(0, 10)}${j.tested ? `, tested up to WordPress ${j.tested}` : ""}: consider a maintained alternative` };
  }
  return { slug, ok: true };
}

/** A jegyzék dátuma („2023-05-01 10:00am GMT”); érvénytelennél null. */
function jegyzekDatum(s: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:\s+(\d{1,2}):(\d{2})\s*(am|pm))?/i.exec(s.trim());
  if (!m) return null;
  let ora = Number(m[4] ?? 0);
  if (m[6]) ora = (ora % 12) + (m[6].toLowerCase() === "pm" ? 12 : 0);
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), ora, Number(m[5] ?? 0)));
  return Number.isNaN(d.getTime()) ? null : d;
}
