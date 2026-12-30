/**
 * The header that proves to the login service which super admin is behind
 * a change to an admin or an admin role. The service takes only a login token of the last five minutes, so an older one
 * is renewed first.
 *
 * Only in route handlers and server actions, right before a change: renewing writes the session cookie, which a page
 * can't do. After logging out the header is empty and the change is refused. Through the agent's bridge there is no login
 * to show, so it is refused there as well.
 *
 * With Auth0 as the domain it does nothing: no header, no renewing.
 */
import type { Auth0Client } from "@auth0/nextjs-auth0/server";

type Auth0 = Pick<Auth0Client, "getSession" | "updateSession"> & { getAccessToken(options: { refresh?: boolean }): Promise<unknown> };
type Session = NonNullable<Awaited<ReturnType<Auth0["getSession"]>>>;

/**
 * The newest tokens of each login that was renewed here. A page that loads during a change can write its older session
 * cookie back after the renewed one, with a refresh token that is used up. Lost at a restart: then such a person is told
 * to log in again. On globalThis because each route can get its own copy of this file.
 */
const shared = globalThis as unknown as { _renewedLogins?: Map<string, Session["tokenSet"]> };
const newest: Map<string, Session["tokenSet"]> = (shared._renewedLogins ??= new Map());

export async function actingHeaders(auth0: Auth0, maxAgeSec = 120): Promise<Record<string, string>> {
  const domain = process.env.AUTH0_DOMAIN ?? "";
  if (!domain || domain.endsWith(".auth0.com")) return {};
  const session = await auth0.getSession();
  let token = session?.tokenSet?.idToken;
  if (!session || !token) return { "x-acting-token": "" };
  try {
    const known = newest.get(session.internal.sid);
    if (known?.idToken && issuedAt(known.idToken) > issuedAt(token)) {
      await auth0.updateSession({ ...session, tokenSet: known });
      token = known.idToken;
    }
    if (Date.now() / 1000 - issuedAt(token) > maxAgeSec) {
      await auth0.getAccessToken({ refresh: true });
      const renewed = (await auth0.getSession())?.tokenSet;
      if (newest.size > 1000) newest.clear();
      if (renewed) newest.set(session.internal.sid, renewed);
      token = renewed?.idToken;
    }
  } catch (e) {
    console.error("[acting-token] could not renew the login:", (e as Error).message);
    token = undefined;
  }
  return { "x-acting-token": token ?? "" };
}

function issuedAt(token: string): number {
  const part = token.split(".")[1] ?? "";
  return (JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/"))) as { iat: number }).iat;
}
