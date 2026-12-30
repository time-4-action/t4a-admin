import { NextResponse } from "next/server";
import { getCurrentUserId } from "@/lib/current-user";
import { loginServiceHost } from "@/lib/login-check";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Returns the calling user's own Auth0 id — used by the Super Admins page to
// disable self-revoke in the UI (the roles PATCH route enforces it for real), and by the
// Users page. `endsLogins`: our own login service is in use, where a block or a new email
// ends the logins of now.
export async function GET() {
  return NextResponse.json({ id: await getCurrentUserId(), endsLogins: loginServiceHost() !== null });
}
