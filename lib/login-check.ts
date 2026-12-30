/**
 * Is the login this person came in with still true? The login service says no after a block, a logout, a new password, a
 * changed email or other roles.
 * Then they go to /auth/login: whoever may still log in comes straight back, with their new roles.
 *
 * Works in proxy.ts (Node) and in middleware.ts (Edge): only web standards, no node: modules.
 *
 * Asks at most once a minute per login, and a second time at once when that fails: a single lost answer is no outage.
 * While the login service doesn't answer, the last answer counts for 10 minutes and it is asked again every 10 seconds,
 * so an outage doesn't slow every page down. Who has no recent answer then gets an error page (503), never a redirect:
 * sending them to a login that doesn't work would go round in circles.
 *
 * With Auth0 in AUTH0_DOMAIN, or nothing, it does nothing, so it can go live before the switch.
 */
const FRESH_MS = 60_000;
const KEEP_MS = 10 * 60_000;
const RETRY_MS = 10_000;
/** Paths a script calls: they get a status, not a redirect. */
const API = /^\/(api|nextapi)(\/|$)/;

/**
 * The host of our own login service, or null while the login is Auth0's or not set. The setting counts in any spelling:
 * with https://, a slash at the end or capital letters.
 */
export function loginServiceHost(): string | null {
  const host = (process.env.AUTH0_DOMAIN ?? "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "");
  return !host || host.endsWith(".auth0.com") ? null : host;
}

type Answer = "yes" | "no" | "unknown";
const seen = new Map<string, { at: number; ok: boolean }>();
const asking = new Map<string, Promise<Answer>>();
let quietUntil = 0;

async function hash(text: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

export async function loginStillTrue(idToken: string | undefined): Promise<Answer> {
  const host = loginServiceHost();
  if (!host) return "yes";
  if (!idToken) return "no";
  const key = await hash(idToken);
  const last = seen.get(key);
  // A "no" is final for this token.
  if (last && (!last.ok || Date.now() - last.at < FRESH_MS)) return last.ok ? "yes" : "no";
  const old: Answer = last && Date.now() - last.at < KEEP_MS ? "yes" : "unknown";
  if (Date.now() < quietUntil) return old;
  // Several requests of one page ask once.
  let answer = asking.get(key);
  if (!answer) {
    answer = ask(host, idToken, key).finally(() => asking.delete(key));
    asking.set(key, answer);
  }
  const now = await answer;
  return now === "unknown" ? old : now;
}

/** One request. Throws when nothing comes back in time, or when the service has a problem of its own (5xx). */
async function request(host: string, idToken: string, ms: number): Promise<Response> {
  const res = await fetch(`https://${host}/api/auth/session-check`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_id: process.env.AUTH0_CLIENT_ID, client_secret: process.env.AUTH0_CLIENT_SECRET, id_token: idToken }),
    cache: "no-store",
    signal: AbortSignal.timeout(ms),
  });
  if (res.status >= 500) throw new Error(`the login service answered ${res.status}`);
  return res;
}

async function ask(host: string, idToken: string, key: string): Promise<Answer> {
  try {
    const res = await request(host, idToken, 2000).catch(async () => {
      await new Promise(go => setTimeout(go, 250));
      return request(host, idToken, 1500);
    });
    if (res.status === 401) throw new Error("the login service refuses this app: AUTH0_CLIENT_ID or AUTH0_CLIENT_SECRET is wrong. Nobody gets in until that is fixed");
    if (!res.ok) throw new Error(`the login service answered ${res.status}`);
    const ok = ((await res.json()) as { active: boolean }).active === true;
    if (seen.size > 5000) seen.clear();
    seen.set(key, { at: Date.now(), ok });
    return ok ? "yes" : "no";
  } catch (e) {
    quietUntil = Date.now() + RETRY_MS;
    console.error("[login-check]", (e as Error).message);
    return "unknown";
  }
}

type AppRequest = { method: string; nextUrl: { origin: string; pathname: string; search: string } };

/** What to answer instead of the page, or null to go on. Call it right after getSession(), when there is a session. */
export async function loginStop(req: AppRequest, idToken: string | undefined): Promise<Response | null> {
  const answer = await loginStillTrue(idToken);
  if (answer === "yes") return null;
  const { origin, pathname, search } = req.nextUrl;
  const api = API.test(pathname);
  if (answer === "unknown") {
    const message = "We can't check your login right now. Try again in a minute.";
    const headers = { "retry-after": "10", "cache-control": "no-store" };
    return api ? Response.json({ error: message }, { status: 503, headers }) : new Response(message, { status: 503, headers });
  }
  if (api) return Response.json({ error: "Log in again." }, { status: 401 });
  const login = new URL("/auth/login", origin);
  login.searchParams.set("returnTo", pathname + search);
  return Response.redirect(login, 303);
}
