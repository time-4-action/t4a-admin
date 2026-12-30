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
type Session = { tokenSet?: { idToken?: string } } | null | undefined;
type Auth0 = { getSession(): Promise<Session>; getAccessToken(options: { refresh?: boolean }): Promise<unknown> };

export async function actingHeaders(auth0: Auth0, maxAgeSec = 120): Promise<Record<string, string>> {
  const domain = process.env.AUTH0_DOMAIN ?? "";
  if (!domain || domain.endsWith(".auth0.com")) return {};
  let token = (await auth0.getSession())?.tokenSet?.idToken;
  if (token && Date.now() / 1000 - issuedAt(token) > maxAgeSec) {
    try {
      await auth0.getAccessToken({ refresh: true });
      token = (await auth0.getSession())?.tokenSet?.idToken;
    } catch (e) {
      console.error("[acting-token] could not renew the login:", (e as Error).message);
      token = undefined;
    }
  }
  return { "x-acting-token": token ?? "" };
}

function issuedAt(token: string): number {
  const part = token.split(".")[1] ?? "";
  return (JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/"))) as { iat: number }).iat;
}
