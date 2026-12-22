// A Figala Sites WordPress-eszköze (F14 4. lépés): a WP-CLI argumentumainak korlátai, a parancs (idézés, ellenőrzött
// letöltés, www-data), és a bővítmény-jegyzék ítélete.
import { describe, expect, it } from "vitest";
import { bovitmenyJegyzek, bovitmenyTelepites, WP_CLI, WpHiba, wpEllenoriz, wpModosit, wpParancs, wpVisszaallitas } from "../src/wordpress.ts";

describe("WordPress-eszköz", () => {
  it("a bővítmények parancsai is mennek; az eval, a shell, a db, a config, a jelszó-hashek és a megkerülő kapcsolók nem", () => {
    expect(() => wpEllenoriz(["redis", "enable"])).not.toThrow();
    expect(() => wpEllenoriz(["wc", "product", "list", "--user=admin"])).not.toThrow();
    expect(() => wpEllenoriz(["--info"])).toThrow(WpHiba);
    expect(() => wpEllenoriz(["post", "list", "--post_type=page", "--format=json"])).not.toThrow();
    expect(() => wpEllenoriz(["plugin", "install", "contact-form-7", "--activate"])).not.toThrow();
    expect(() => wpEllenoriz(["search-replace", "http://a", "https://a", "--dry-run"])).not.toThrow();
    for (const rossz of [["eval", "echo 1;"], ["eval-file", "x.php"], ["shell"], ["db", "query", "select 1"], ["config", "get", "DB_PASSWORD"], ["cli", "update"], ["package", "install", "x"]]) {
      expect(() => wpEllenoriz(rossz), rossz.join(" ")).toThrow(WpHiba);
    }
    expect(() => wpEllenoriz(["post", "list", "--exec=system('id');"])).toThrow(/--exec/);
    expect(() => wpEllenoriz(["option", "get", "home", "--require=/tmp/x.php"])).toThrow(/--require/);
    expect(() => wpEllenoriz(["post", "list", "--path=/etc"])).toThrow(/--path/);
    expect(() => wpEllenoriz(["user", "list", "--fields=ID,user_login,user_pass"])).toThrow(/password hashes/);
    expect(() => wpEllenoriz(["user", "meta", "list", "1"])).toThrow(WpHiba);
    expect(() => wpEllenoriz(["user", "list", "--fields=ID,user_login"])).not.toThrow();
    expect(() => wpEllenoriz([])).toThrow(WpHiba);

    // egy oldal tartalma egy argumentumban (a 11. lépés próbája: a Menu-oldal 2550 karakternél a régi 2000-es határon elbukott)
    expect(() => wpEllenoriz(["post", "create", `--post_content=${"<!-- wp:paragraph --><p>Sourdough rye 4,20 €</p><!-- /wp:paragraph -->".repeat(400)}`])).not.toThrow();
    expect(() => wpEllenoriz(["post", "create", `--post_content=${"x".repeat(32_001)}`])).toThrow(/too long/);
  });
  it("a parancs: ellenőrzött letöltés PHP-val, www-data, minden argumentum idézve (a shell nem értelmezi)", () => {
    const p = wpParancs(["post", "create", "--post_title=It's $(id) `x`", "--post_status=publish"]);
    expect(p).toContain(WP_CLI.sha512);
    expect(p).toContain("hash_file(\"sha512\"");
    expect(p).toContain("exec runuser -u www-data -- php -d memory_limit=256M '/var/www/html/wp-content/figala/wp-cli.phar' --path='/var/www/html' --no-color 'post' 'create'");
    expect(p).toContain(`'--post_title=It'\\''s $(id) \`x\`'`);
    expect(() => wpParancs(["eval", "phpinfo();"])).toThrow(WpHiba);
  });
  it("mentés a módosító parancs előtt; olvasó parancs, a figala-parancsok és a próbafuttatás előtt nem", () => {
    for (const m of [["post", "create", "--post_title=x"], ["plugin", "install", "akismet"], ["option", "update", "blogname", "x"], ["theme", "activate", "x"], ["search-replace", "a", "b"], ["menu", "item", "add-post", "main", "1"], ["redis", "enable"]]) {
      expect(wpModosit(m), m.join(" ")).toBe(true);
    }
    for (const o of [["post", "list"], ["option", "get", "home"], ["plugin", "is-installed", "x"], ["core", "check-update"], ["post", "meta", "list", "1"], ["search-replace", "a", "b", "--dry-run"], ["figala", "backups"], ["figala", "restore", "--last"], ["export", "--stdout"]]) {
      expect(wpModosit(o), o.join(" ")).toBe(false);
    }
    const p = wpParancs(["option", "update", "blogname", "x"]);
    expect(p).toContain(`figala backup --label='before: wp option update blogname x'`);
    expect(p).toContain(`printf '%s\\n' "$SITES_MU_PLUGIN" > '/var/www/html/wp-content/mu-plugins/figala.php'`);
    expect(p.indexOf("figala backup")).toBeLessThan(p.indexOf("exec runuser"));
    expect(wpParancs(["post", "list"])).not.toContain("figala backup");
    expect(wpVisszaallitas(["figala", "restore", "--last"])).toBe(true);
    expect(wpVisszaallitas(["figala", "backups"])).toBe(false);
  });
  it("a bővítmény-telepítés: jegyzékből (slug) és kívülről (URL, ZIP)", () => {
    expect(bovitmenyTelepites(["plugin", "install", "akismet", "https://x.test/p.zip", "sajat.zip", "--activate"])).toEqual({ slugok: ["akismet"], kulso: ["https://x.test/p.zip", "sajat.zip"] });
    expect(bovitmenyTelepites(["plugin", "list"])).toEqual({ slugok: [], kulso: [] });
  });
  it("a jegyzék ítélete: lezárt és nem létező nem, a két éve nem frissített figyelmeztetéssel, a jegyzék kiesésekor figyelmeztetés", async () => {
    const valasz = (body: unknown) => (async () => new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch;
    const most = new Date("2026-11-19T00:00:00Z");
    expect(await bovitmenyJegyzek("regi-zart", valasz({ error: "closed", closed: true, reason_text: "Security Issue" }), most)).toMatchObject({ ok: false, ok_szoveg: expect.stringContaining("closed") });
    expect(await bovitmenyJegyzek("nincs", valasz({ error: "Plugin not found." }), most)).toMatchObject({ ok: false });
    expect(await bovitmenyJegyzek("oreg", valasz({ last_updated: "2023-05-01 10:00am GMT", tested: "6.2" }), most)).toMatchObject({ ok: true, figyelmeztetes: expect.stringContaining("6.2") });
    expect(await bovitmenyJegyzek("friss", valasz({ last_updated: "2026-10-01 3:12pm GMT", tested: "7.1" }), most)).toEqual({ slug: "friss", ok: true });
    const kieso = (async () => { throw new Error("network"); }) as unknown as typeof fetch;
    expect(await bovitmenyJegyzek("barmi", kieso, most)).toMatchObject({ ok: true, figyelmeztetes: expect.stringContaining("did not answer") });
    expect(await bovitmenyJegyzek("Rossz Slug", valasz({}), most)).toMatchObject({ ok: false });
  });
});
