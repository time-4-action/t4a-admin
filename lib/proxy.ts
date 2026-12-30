// lib/proxy.ts
import { auth0 } from "@/lib/auth";
import {
  rolesFromIdToken,
  hasAnyAccess,
  canOpen,
  isPortalPath,
  isAgentApiPath,
} from "@/lib/access";
import { loginStop } from "@/lib/login-check";
import { NextResponse, type NextRequest } from "next/server";
import { IMPERSONATION_COOKIE, decodeImpersonation, effectiveRoles } from "@/lib/portal-impersonation-codec";

export async function proxy(req: NextRequest) {
  // The agent API authenticates machines with its own bearer token
  // (lib/agent-api.ts) and has no Auth0 session: pass it straight to the route,
  // before the Auth0 middleware (no session cookie is read or set for it).
  if (isAgentApiPath(req.nextUrl.pathname)) return NextResponse.next();

  const res = await auth0.middleware(req);

  const isAuthRoute = req.nextUrl.pathname.startsWith("/auth");
  if (isAuthRoute) return res;

  const isPublicPage =
    req.nextUrl.pathname === "/forbidden" ||
    req.nextUrl.pathname === "/unauthorized";
  if (isPublicPage) return res;

  const session = await auth0.getSession(req);
  if (!session) {
    const pathname = req.nextUrl.pathname;
    // The B2B portal has a public landing page: a logged-out visitor should
    // learn what they are signing in for (preorders, orders, invoices) instead
    // of being thrown straight at Auth0. Deep links (invite links, bookmarked
    // documents) go to the landing too, carrying the destination so the sign-in
    // button returns there.
    if (pathname === "/portal") return res;
    // The app root is the admin home, but a stranger landing on the bare domain
    // is far more likely a customer: show them the B2B landing, not Auth0.
    if (pathname === "/") return Response.redirect(new URL("/portal", req.nextUrl.origin));
    if (isPortalPath(pathname) && !pathname.startsWith("/api/")) {
      const landing = new URL("/portal", req.nextUrl.origin);
      landing.searchParams.set("returnTo", pathname + req.nextUrl.search);
      return Response.redirect(landing);
    }
    // A page's request gets an answer it can read. A link to a file opens the login.
    if (pathname.startsWith("/api/") && req.headers.get("sec-fetch-mode") !== "navigate") {
      return NextResponse.json({ error: "Log in again." }, { status: 401 });
    }
    const loginUrl = new URL("/auth/login", req.nextUrl.origin);
    loginUrl.searchParams.set("returnTo", pathname);
    return Response.redirect(loginUrl);
  }

  // The session keeps the email and roles from the login. After a block, a new password,
  // another email or other roles the person logs in again.
  const stop = await loginStop(req, session.tokenSet?.idToken);
  if (stop) return stop;

  // Decode roles from the ID token directly (custom claims are in the JWT
  // payload but not forwarded through the userinfo endpoint).
  // A super-admin "viewing as" an Auth0 user (lib/portal-impersonation.ts) is
  // gated by THAT user's roles — the same rule every page and API applies — so
  // they hit /forbidden or the portal exactly where that user would.
  const sessionRoles = rolesFromIdToken(session.tokenSet?.idToken);
  const roles = effectiveRoles(sessionRoles, await readImpersonationCookie(req));
  const admin = hasAnyAccess(roles);

  // The B2B customer portal is open to any authenticated user. A customer holds
  // no role — their identity is the session email, matched to a Metakocka
  // partner inside the portal (unmatched → /portal/no-account).
  if (isPortalPath(req.nextUrl.pathname)) {
    return res;
  }

  // No admin role of any kind — this is a customer. Send them to their portal
  // instead of bouncing to /forbidden.
  if (!admin) {
    return Response.redirect(new URL("/portal", req.nextUrl.origin));
  }

  // Admin, but without the role this path needs, or a path nobody wrote a rule for.
  // API callers get a real 403: a redirect would end in the /forbidden page with a 200,
  // which a page reads as "saved".
  if (!canOpen(roles, req.nextUrl.pathname, req.method)) {
    if (req.nextUrl.pathname.startsWith("/api/")) {
      return NextResponse.json({ error: "You don't have access to this." }, { status: 403 });
    }
    return Response.redirect(new URL("/forbidden", req.nextUrl.origin));
  }

  return res;
}

async function readImpersonationCookie(req: NextRequest) {
  const raw = req.cookies.get(IMPERSONATION_COOKIE)?.value;
  const secret = process.env.AUTH0_SECRET;
  if (!raw || !secret) return null;
  return decodeImpersonation(raw, secret);
}
