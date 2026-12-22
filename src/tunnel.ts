// The database tunnel on the user's machine (`figala db connect`, `db shell`, `run`): a local TCP port on 127.0.0.1; every
// connection to it asks the API for a ticket (POST /v1/databases/{id}/tunnel, 60 s, one use) and opens a WebSocket to the
// tunnel service, which carries the bytes to the database inside the cluster. The WebSocket is Node's built-in client.
// The ticket goes in the subprotocol header, never in the address.
import { createServer, type Socket } from "node:net";
import type { Api } from "./api.ts";
import { CliError, EXIT, type Out } from "./output.ts";

export interface Ticket { url: string; protocol: string; ticket: string; expires_at: string; database: { id: string; name: string; engine: string; port: number } }

const HIGH = 1024 * 1024;

export async function ticket(api: Api, dbId: string, env: NodeJS.ProcessEnv): Promise<Ticket> {
  const t = (await api.request<Ticket>("POST", `/v1/databases/${dbId}/tunnel`)).data;
  // A test cluster behind an SSH tunnel: FIGALA_TUNNEL_URL replaces the public address.
  return env.FIGALA_TUNNEL_URL ? { ...t, url: env.FIGALA_TUNNEL_URL } : t;
}

export function openSocket(t: Ticket, WS: typeof WebSocket = globalThis.WebSocket): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WS(t.url, [t.protocol, `ticket.${t.ticket}`]);
    ws.binaryType = "arraybuffer";
    const fail = () => reject(new CliError("the database tunnel did not open (the ticket may have expired, or the tunnel service is unreachable)", EXIT.error,
      { code: "tunnel.open_failed", retryable: true }));
    ws.addEventListener("open", () => resolve(ws), { once: true });
    ws.addEventListener("error", fail, { once: true });
    ws.addEventListener("close", fail, { once: true });
  });
}

/** Bytes both ways; the local socket pauses while the WebSocket's send buffer is full. */
function pipe(sock: Socket, ws: WebSocket, out: Out) {
  ws.addEventListener("message", (e) => { if (!sock.destroyed) sock.write(Buffer.from(e.data as ArrayBuffer)); });
  ws.addEventListener("close", (e) => {
    if (e.code === 4502) out.warn("the database is unreachable through the tunnel");
    else if (e.code === 4408) out.warn("the tunnel closed after being idle");
    sock.end();
  });
  sock.on("data", (d: Buffer) => {
    if (ws.readyState !== ws.OPEN) return;
    ws.send(d);
    if (ws.bufferedAmount > HIGH) {
      sock.pause();
      const wait = setInterval(() => { if (ws.readyState !== ws.OPEN || ws.bufferedAmount < HIGH / 4) { clearInterval(wait); sock.resume(); } }, 20);
    }
  });
  sock.on("close", () => { if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close(1000); });
  sock.on("error", () => { if (ws.readyState === ws.OPEN) ws.close(1011); });
  sock.resume();
}

export interface Listener { port: number; connections(): number; close(): Promise<void> }

/** A local port (127.0.0.1 only; 0 picks a free one) that tunnels every connection to the database. */
export async function listen(o: { api: Api; dbId: string; env: NodeJS.ProcessEnv; out: Out; port?: number; WS?: typeof WebSocket }): Promise<Listener> {
  let count = 0;
  const open = new Set<Socket>();
  const server = createServer((sock) => {
    sock.pause();
    open.add(sock);
    sock.on("close", () => open.delete(sock));
    count++;
    ticket(o.api, o.dbId, o.env).then((t) => openSocket(t, o.WS)).then((ws) => pipe(sock, ws, o.out)).catch((e: Error) => {
      o.out.warn(e.message);
      sock.destroy();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", (e: NodeJS.ErrnoException) => reject(new CliError(e.code === "EADDRINUSE" ? `port ${o.port} is in use; pick another with --port` : e.message, EXIT.usage,
      { code: "tunnel.port_in_use" })));
    server.listen(o.port ?? 0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as { port: number }).port;
  return {
    port,
    connections: () => count,
    close: () => new Promise<void>((r) => { for (const s of open) s.destroy(); server.close(() => r()); }),
  };
}

/**
 * The variables rewritten for the tunnels: every `<host>:<port>` of a tunnelled database becomes `127.0.0.1:<local port>`,
 * a value that is exactly the host becomes `127.0.0.1`, and the port next to such a host (`PGPORT`, `MYSQL_PORT`,
 * `REDIS_PORT`) becomes the local port.
 */
export function rewriteForTunnels(vars: Record<string, string>, tunnels: Array<{ hosts: string[]; port: number; localPort: number }>): Record<string, string> {
  const out = { ...vars };
  const hostKeys = new Map<string, number>();
  for (const [k, v] of Object.entries(out)) {
    let nv = v;
    for (const t of tunnels) {
      for (const h of t.hosts) {
        nv = nv.split(`${h}:${t.port}`).join(`127.0.0.1:${t.localPort}`);
        if (nv === h) { nv = "127.0.0.1"; hostKeys.set(k, t.localPort); }
      }
    }
    out[k] = nv;
  }
  for (const [hostKey, localPort] of hostKeys) {
    const portKey = hostKey.replace(/HOST$/, "PORT");
    if (portKey !== hostKey && portKey in out) out[portKey] = String(localPort);
  }
  return out;
}
