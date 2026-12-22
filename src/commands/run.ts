// `figala run -- <command>`: a local command with the service's runtime variables (05. fejezet), secrets included. The
// databases the variables point to are reached through local tunnels: DATABASE_URL, PGHOST and the rest are rewritten to
// 127.0.0.1 (for example `figala run -- npm run migrate` against the production database). FIGALA_TOKEN is not passed on.
// The exit code is the command's own.
import { spawn } from "node:child_process";
import { type Ctx, serviceTarget } from "../context.ts";
import { EXIT, UsageError } from "../output.ts";
import { type Listener, listen, rewriteForTunnels } from "../tunnel.ts";

type Db = { id: string; name: string; status: string; internal_host: string; port: number; pool: { enabled: boolean; host?: string } | null };

export async function run(ctx: Ctx, command: string[], flags: { project?: string | undefined; service?: string | undefined; tunnel: boolean }) {
  if (!command.length) throw new UsageError("usage: figala run [--service <s>] -- <command…>");
  const { api, svc } = await serviceTarget(ctx, flags);
  const r = (await api.request<{ variables: Record<string, string>; secret_keys: string[] }>("GET", `/v1/services/${svc.id}/variables/resolved`)).data;
  let vars = r.variables;
  const listeners: Listener[] = [];
  try {
    if (flags.tunnel) {
      const dbs = (await api.request<Db[]>("GET", `/v1/environments/${svc.environment_id}/databases`)).data ?? [];
      const values = Object.values(vars);
      const tunnels: Array<{ hosts: string[]; port: number; localPort: number }> = [];
      for (const d of dbs) {
        const hosts = [d.internal_host, d.pool?.enabled ? d.pool.host : undefined].filter((h): h is string => !!h);
        if (d.status !== "ready" || !values.some((v) => hosts.some((h) => v.includes(h)))) continue;
        const l = await listen({ api, dbId: d.id, env: ctx.env, out: ctx.out });
        listeners.push(l);
        tunnels.push({ hosts, port: d.port, localPort: l.port });
        ctx.out.info(`tunnel: ${d.name} → 127.0.0.1:${l.port}`);
      }
      vars = rewriteForTunnels(vars, tunnels);
    }
    const env: NodeJS.ProcessEnv = { ...ctx.env, ...vars };
    delete env.FIGALA_TOKEN;
    ctx.out.info(`running ${command[0]} with the ${Object.keys(vars).length} variables of ${svc.name} (${r.secret_keys.length} secret)`);
    return await new Promise<number>((resolve) => {
      const child = spawn(command[0]!, command.slice(1), { stdio: "inherit", env });
      const forward = (sig: NodeJS.Signals) => () => child.kill(sig);
      const onInt = forward("SIGINT");
      const onTerm = forward("SIGTERM");
      process.on("SIGINT", onInt);
      process.on("SIGTERM", onTerm);
      const done = (code: number) => { process.off("SIGINT", onInt); process.off("SIGTERM", onTerm); resolve(code); };
      child.on("error", (e: NodeJS.ErrnoException) => { ctx.out.warn(e.code === "ENOENT" ? `${command[0]}: command not found` : e.message); done(e.code === "ENOENT" ? 127 : EXIT.error); });
      child.on("exit", (code, signal) => done(code ?? (signal ? 128 : EXIT.error)));
    });
  } finally {
    for (const l of listeners) await l.close();
  }
}
