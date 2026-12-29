import { getMgmtClient } from "@/lib/mgmt";
import { auth0Failure, refuse, requireSection } from "@/lib/route-guard";
import { NextRequest, NextResponse } from "next/server";

// Auth0 emails the user a link to set a new password, always to the address on record.
export async function POST(_: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const caller = await requireSection("general");
  if (caller instanceof NextResponse) return caller;
  const userId = decodeURIComponent((await params).id);
  let email: string | undefined;
  try {
    email = ((await getMgmtClient().users.get(userId)) as { email?: string }).email;
  } catch (err) {
    return auth0Failure(err, "Failed to look up the user");
  }
  if (!email) return refuse("This user has no email address.", 400);
  const domain = process.env.AUTH0_ISSUER_BASE_URL!;
  const clientId = process.env.AUTH0_CLIENT_ID!;

  const res = await fetch(`${domain}/dbconnections/change_password`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: clientId,
      email,
      connection: process.env.AUTH0_DB_CONNECTION ?? "Username-Password-Authentication",
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    console.error("[send-password-reset] Auth0 error:", res.status, text);
    return NextResponse.json({ error: text }, { status: res.status });
  }

  return NextResponse.json({ ok: true });
}
