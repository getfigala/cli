// What the app answers on "/" right after it went live. The platform calls a deployment live as soon as the app answers, whatever the
// answer is; an app that refuses its own address (Django's ALLOWED_HOSTS) or fails on the first page looks finished and is not.
export interface FirstAnswer { status: number; message: string; fix: string }

/**
 * Waits until the app behind the address answers at all (after a resume or a wake): any answer of the app counts, the platform's
 * "still starting" pages (502, 503, 504) and a timeout do not. Bounded by the number of tries and by the time.
 */
export async function waitAnswer(url: string | null | undefined, doFetch: typeof fetch, sleep: (ms: number) => Promise<unknown>,
  o: { tries: number; totalMs: number } = { tries: 25, totalMs: 90_000 }): Promise<{ answers: boolean; status: number | null; waited_seconds: number } | null> {
  if (!url || !/^https?:\/\//.test(url)) return null;
  const start = Date.now(), waited = () => Math.round((Date.now() - start) / 1000);
  for (let i = 0; i < o.tries && Date.now() - start < o.totalMs; i++) {
    if (i) await sleep(2000);
    try {
      const r = await doFetch(url, { redirect: "manual", signal: AbortSignal.timeout(Math.max(1000, Math.min(20_000, o.totalMs - (Date.now() - start)))), headers: { accept: "text/html,*/*", "user-agent": "figala-first-answer" } });
      await r.body?.cancel().catch(() => {});
      if (![502, 503, 504].includes(r.status)) return { answers: true, status: r.status, waited_seconds: waited() };
    } catch { /* not yet */ }
  }
  return { answers: false, status: null, waited_seconds: waited() };
}

/** null: the page is fine, nobody could be asked, or the answer is the app's own business (a redirect, a sign-in, the platform's gate). */
export async function firstAnswer(url: string | null | undefined, doFetch: typeof fetch, sleep: (ms: number) => Promise<unknown>,
  o: { tries: number; timeoutMs: number } = { tries: 3, timeoutMs: 10_000 }): Promise<FirstAnswer | null> {
  if (!url || !/^https?:\/\//.test(url)) return null;
  let status = 0, body = "";
  // The address of a new service needs a moment, and the first request of some frameworks compiles the page.
  for (let i = 0; i < o.tries; i++) {
    if (i) await sleep(3000);
    try {
      const r = await doFetch(url, { redirect: "manual", signal: AbortSignal.timeout(o.timeoutMs), headers: { accept: "text/html,*/*", "user-agent": "figala-first-answer" } });
      status = r.status;
      body = status >= 400 ? (await r.text()).slice(0, 4000) : "";
    } catch { status = 0; }
    if (status > 0 && status < 400) return null;
  }
  // The platform's own pages carry its name in the title or in the header of the answer.
  if (status === 0 || /No app at this address|figala\.dev\//.test(body)) return null;
  if (/Blocked hosts?|Blocked request|DisallowedHost|Invalid (?:HTTP_HOST|host)|allowedHosts|Host (?:is )?not (?:permitted|allowed)/i.test(body) || (status === 400 && /<h1>Bad Request \(400\)<\/h1>|Bad Request/i.test(body)))
    return { status, message: `The app is live, and it answers ${status} on ${url}: it refuses the address.`,
      fix: "Add the address to the list of allowed hosts: ALLOWED_HOSTS in Django, config.hosts in Rails, host_authorization in Sinatra, allowedHosts in Vite. The app can read it from the FIGALA_PUBLIC_URL variable. Then deploy again." };
  if (status >= 500) return { status, message: `The app is live, and it answers ${status} on ${url}.`, fix: "The reason is in its log: figala logs, or the logs tool. The most common ones: a secret that is not set (APP_KEY in Laravel), and a database without its tables (figala redeploy --predeploy \"<migration command>\", the predeploy parameter of the deploy tool, or predeploy in figala.toml)." };
  if (status === 404) return { status, message: `The app is live, and it has no page at ${url} (404).`, fix: "That is fine for an API. Otherwise check that the build writes the pages into the folder the app serves." };
  return null;
}
