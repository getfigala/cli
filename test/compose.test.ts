import { describe, expect, it } from "vitest";
import { parse } from "smol-toml";
import { composeToFigala, ComposeError, COMPOSE_MAX } from "../src/compose.ts";

const run = (yaml: string) => { const r = composeToFigala(yaml); return { ...r, t: parse(r.toml) as any, text: r.notes.map((n) => `${n.service ?? "-"}: ${n.message}`).join("\n") }; };

describe("compose → figala.toml", () => {
  it("an app with Postgres: managed database, references instead of passwords, generated secret, public address", () => {
    const r = run(`
services:
  web:
    image: ghcr.io/acme/app:1.2.3
    ports: ["8080:3000"]
    environment:
      DATABASE_URL: postgresql://app:hunter2@db:5432/app
      APP_URL: http://localhost:8080
      SESSION_SECRET: change-me
      LOG_LEVEL: info
    healthcheck: { test: ["CMD-SHELL", "curl -f http://localhost:3000/api/health || exit 1"] }
    depends_on: [db]
  db:
    image: postgres:17-alpine
    environment: { POSTGRES_USER: app, POSTGRES_PASSWORD: hunter2, POSTGRES_DB: app }
    volumes: ["db-data:/var/lib/postgresql/data"]
volumes: { db-data: {} }`);
    expect(r.t.services.web).toMatchObject({ type: "image", primary: true, image: "ghcr.io/acme/app:1.2.3", port: 3000, health: "/api/health",
      env: { DATABASE_URL: "${{db.DATABASE_URL}}", APP_URL: "${{web.PUBLIC_URL}}", SESSION_SECRET: { generate: "secret" }, LOG_LEVEL: "info" } });
    expect(r.t.databases).toEqual({ db: { engine: "postgres", version: "17" } });
    expect(r.toml).not.toContain("hunter2");
    expect(r.services).toEqual({ web: "web", db: "db" });
  });

  it("host, user, password and name variables, and driver-specific URLs, point to the managed database", () => {
    const r = run(`
services:
  api:
    build: ./api
    ports: ["8000:8000"]
    environment:
      - DB_HOST=postgres
      - DB_USER=shop
      - DB_PASSWORD=s3cret-value
      - DB_NAME=shopdb
      - ASYNC_URL=postgresql+asyncpg://shop:s3cret-value@postgres:5432/shopdb
      - JDBC_URL=jdbc:postgresql://postgres:5432/shopdb
  postgres:
    image: pgvector/pgvector:pg16
    environment: [POSTGRES_USER=shop, POSTGRES_PASSWORD=s3cret-value, POSTGRES_DB=shopdb]`);
    expect(r.t.services.api).toMatchObject({ type: "web", root: "api", dockerfile: "api/Dockerfile", port: 8000 });
    expect(r.t.services.api.env).toEqual({
      DB_HOST: "${{db.PGHOST}}", DB_USER: "${{db.PGUSER}}", DB_PASSWORD: "${{db.PGPASSWORD}}", DB_NAME: "${{db.PGDATABASE}}",
      ASYNC_URL: "postgresql+asyncpg://${{db.PGUSER}}:${{db.PGPASSWORD}}@${{db.PGHOST}}:${{db.PGPORT}}/${{db.PGDATABASE}}",
      JDBC_URL: "jdbc:postgresql://${{db.PGHOST}}:${{db.PGPORT}}/${{db.PGDATABASE}}",
    });
    expect(r.t.databases.db.extensions).toEqual(["pgvector"]);
    expect(r.text).toContain("Postgres 16 becomes Postgres 18");
  });

  it("a second database stays an internal container; its password is generated once and referenced", () => {
    const r = run(`
services:
  web: { image: "acme/web:2.0.0", ports: ["80:3000"], environment: { DATABASE_URL: "postgres://u:pw-one@db/app", REDIS_URL: "redis://:pw-two@cache:6379/0", REDIS_PASSWORD: pw-two } }
  worker: { image: "acme/web:2.0.0", command: ["node", "worker.js"], environment: { REDIS_URL: "redis://cache:6379" } }
  db: { image: "postgres:18", environment: { POSTGRES_USER: u, POSTGRES_PASSWORD: pw-one } }
  cache: { image: "redis:8.2", environment: { REDIS_PASSWORD: pw-two }, volumes: ["cache:/data"] }
volumes: { cache: }`);
    expect(r.t.services.cache).toMatchObject({ type: "worker", image: "docker.io/library/redis:8.2", port: 6379, size: "256mb", volume: { path: "/data", size: "1gb" }, env: { REDIS_PASSWORD: { generate: "secret" } } });
    expect(r.t.services.web.env.REDIS_URL).toBe("redis://:${{cache.REDIS_PASSWORD}}@cache:6379/0");
    expect(r.t.services.web.env.REDIS_PASSWORD).toBe("${{cache.REDIS_PASSWORD}}");
    expect(r.t.services.worker).toMatchObject({ type: "worker", start: "node worker.js", env: { REDIS_URL: "redis://cache:6379" } });
    expect(r.toml).not.toMatch(/pw-(one|two)/);
  });

  it("a migration that must finish first becomes the pre-deploy command", () => {
    const r = run(`
services:
  migrate: { build: ., command: npm run db:migrate }
  web: { build: ., ports: ["3000:3000"], depends_on: { migrate: { condition: service_completed_successfully } } }`);
    expect(r.t.services).toEqual({ web: { type: "web", primary: true, dockerfile: "Dockerfile", port: 3000, predeploy: "npm run db:migrate" } });
    expect(r.services.migrate).toBeNull();
  });

  it("internal calls: a public service answers on port 80, an internal one on its own port", () => {
    const r = run(`
services:
  web: { image: "a/web:1.0", ports: ["80:3000"], environment: { API: "http://api:4000/v1", SEARCH: "http://search:7700" } }
  api: { image: "a/api:1.0", ports: ["4000:4000"], environment: { WEB: "http://web:3000" } }
  search: { image: "getmeili/meilisearch:v1.30" }`);
    expect(r.t.services.web.env).toEqual({ API: "http://api/v1", SEARCH: "http://search:7700" });
    expect(r.t.services.api.env).toEqual({ WEB: "http://web" });
    expect(r.t.services.search).toMatchObject({ type: "worker", port: 7700 });
  });

  it("reverse proxies, helpers and Docker-socket users are left out; a Traefik label gives the port", () => {
    const r = run(`
services:
  traefik: { image: "traefik:v3.6", ports: ["80:80"], volumes: ["/var/run/docker.sock:/var/run/docker.sock"] }
  runner: { image: "acme/runner:1.0", volumes: ["/var/run/docker.sock:/var/run/docker.sock"] }
  adminer: { image: adminer }
  app: { image: "acme/app:1.0", labels: ["traefik.http.routers.app.rule=Host(\`x.example\`)", "traefik.http.services.app.loadbalancer.server.port=8000"] }`);
    expect(r.services).toEqual({ traefik: null, runner: null, adminer: null, app: "app" });
    expect(r.t.services.app).toMatchObject({ primary: true, port: 8000 });
    expect(r.text).toContain("runner: left out: it needs the Docker socket");
  });

  it("other people's secrets are left out and listed; nothing of them is in the output", () => {
    const r = run(`
services:
  web: { image: "a/b:1.0", ports: ["3000"], environment: { STRIPE_API_KEY: sk_live_abc123, SMTP_PASSWORD: mailpw99, OPENAI_API_KEY: "\${OPENAI_API_KEY}", BROKER: "amqp://user:rabbitpw@rabbit:5672", REFRESH_TOKEN_TTL: "3600" } }`);
    expect(r.set_after).toEqual({ web: ["STRIPE_API_KEY", "SMTP_PASSWORD", "OPENAI_API_KEY", "BROKER"] });
    expect(r.t.services.web.env).toEqual({ REFRESH_TOKEN_TTL: "3600" });
    expect(JSON.stringify(r)).not.toMatch(/sk_live_abc123|mailpw99|rabbitpw/);
  });

  it("the key of a known provider is a secret under any name", () => {
    const r = run(`
services:
  web: { image: "a/b:1.0", ports: ["3000"], environment: { FIZETES: "sk_test_51AbCdEfGhIjKl", BILLING_KEY_ID: "rk_live_51AbCdEf", ROLE: "AKIAIOSFODNN7EXAMPLE", PUBLIC_KEY: "pk_test_51AbCdEf", ASK_LIVE: "ask_live_support" } }`);
    expect(r.set_after).toEqual({ web: ["FIZETES", "BILLING_KEY_ID", "ROLE"] });
    expect(r.t.services.web.env).toEqual({ PUBLIC_KEY: "pk_test_51AbCdEf", ASK_LIVE: "ask_live_support" });
    expect(JSON.stringify(r)).not.toMatch(/sk_test_51|rk_live_51|AKIAIOSFODNN7EXAMPLE/);
  });

  it("a variable shared by two services stays one value: generated once, referenced by the other; the database's own too", () => {
    const r = run(`
services:
  app: &app
    image: acme/app:1.0
    ports: ["3000:3000"]
    environment: { ENCRYPTION_KEY: "\${KEY}", DB_NAME: "\${PG_DB}", DB_USER: "\${PG_USER}", DB_PASSWORD: "\${PG_PW}", SMTP_HOST: "\${SMTP_HOST}" }
  worker: { <<: *app, ports: [], command: node worker.js }
  db: { image: "postgres:18", environment: { POSTGRES_DB: "\${PG_DB}", POSTGRES_USER: "\${PG_USER}", POSTGRES_PASSWORD: "\${PG_PW}" } }`);
    const db = { DB_NAME: "${{db.PGDATABASE}}", DB_USER: "${{db.PGUSER}}", DB_PASSWORD: "${{db.PGPASSWORD}}" };
    expect(r.t.services.app.env).toEqual({ ENCRYPTION_KEY: { generate: "secret" }, ...db });
    expect(r.t.services.worker.env).toEqual({ ENCRYPTION_KEY: "${{app.ENCRYPTION_KEY}}", ...db });
    expect(r.set_after).toEqual({ app: ["SMTP_HOST"], worker: ["SMTP_HOST"] });
    expect(r.toml).not.toContain("\u0001");
    expect(r.web).toBe("app");
  });

  it("an app user of the database that an init script would create: the managed database's own user", () => {
    const r = run(`
services:
  n8n: { image: "n8nio/n8n:2.0.0", ports: ["5678:5678"], environment: ["DB_POSTGRESDB_HOST=postgres", "DB_POSTGRESDB_USER=\${APP_USER}", "DB_POSTGRESDB_PASSWORD=\${APP_PW}", "OTHER_DB_TOKEN=\${X}"] }
  postgres: { image: "postgres:17", environment: [POSTGRES_USER, POSTGRES_PASSWORD, APP_USER, APP_PW] }`);
    expect(r.t.services.n8n.env).toEqual({ DB_POSTGRESDB_HOST: "${{db.PGHOST}}", DB_POSTGRESDB_USER: "${{db.PGUSER}}", DB_POSTGRESDB_PASSWORD: "${{db.PGPASSWORD}}" });
    expect(r.set_after).toEqual({ n8n: ["OTHER_DB_TOKEN"] });
  });

  it("only a development database: no web service", () => {
    expect(run('services: { db: { image: "postgres:18" }, redis: { image: "redis:8" } }').web).toBeNull();
  });

  it("what has no equivalent is reported: mounted files, system folders, a second volume, image tags, entrypoint arguments", () => {
    const r = run(`
services:
  app:
    image: acme/app:\${VERSION}
    command: worker --fast
    ports: ["3000:3000", "2222:22", "53:53/udp"]
    volumes: ["./config.yml:/config.yml:ro", "./data:/data/", "media:/media", "x:/usr/src/app/data"]
volumes: { media: , x: }`);
    expect(r.t.services.app).toMatchObject({ image: "docker.io/acme/app", port: 3000, volume: { path: "/data", size: "1gb" } });
    expect(r.t.services.app.start).toBeUndefined();
    for (const s of ["image tag is missing", "files cannot be mounted", "one volume per service", "system folders are closed", "UDP ports", "replaces the entrypoint"]) expect(r.text).toContain(s);
  });

  it("anchors and merge keys work; a YAML bomb, a non-Compose file and an oversized file are refused", () => {
    const r = run(`
x-common: &common { image: "a/b:1.0", environment: { MODE: prod } }
services:
  web: { <<: *common, ports: ["3000:3000"] }
  jobs: { <<: *common, command: node jobs.js }`);
    expect(r.t.services.jobs).toMatchObject({ type: "worker", start: "node jobs.js", env: { MODE: "prod" } });
    const bomb = ["a: &a [x,x,x,x,x,x,x,x,x]", ..."bcdefghij".split("").map((c, i) => `${c}: &${c} [${Array(9).fill(`*${"abcdefghij"[i]}`).join(",")}]`), "services: { web: { image: a, x: *j } }"].join("\n");
    expect(() => composeToFigala(bomb)).toThrow(ComposeError);
    // Many unclosed variables: the work must not grow quadratically (the public API takes files without sign-in).
    const t0 = Date.now();
    composeToFigala(`services: { a: { image: "x:1", ports: ["80:80"], environment: { A: "${"${A:-{".repeat(9000)}" } } }`);
    composeToFigala(`services: { a: { image: "x:1", ports: ["80:80"], environment: [${Array.from({ length: 15 }, (_, i) => `"A${i}=${"${A:-{".repeat(560)}"`).join(",")}] } }`);
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(() => composeToFigala("hello: world")).toThrow("not a Compose file");
    expect(() => composeToFigala(`#${"x".repeat(COMPOSE_MAX)}`)).toThrow("larger than 64 KiB");
  });
});
