import { assertChatPurgeable, CHAT_UNAVAILABLE, ChatUnavailable, purgeChatUser } from "@/lib/chat-db";
import { actingHeaders } from "@/lib/acting-token";
import { auth0 } from "@/lib/auth";
import { getMgmtClient } from "@/lib/mgmt";
import { invalidateAuth0Cache } from "@/lib/auth0-cache";
import { isSuperAdmin } from "@/lib/access";
import { getCurrentUserId } from "@/lib/current-user";
import { auth0Failure, isAdminUser, refuse, requireSection } from "@/lib/route-guard";
import { keepSuperAdmin } from "@/lib/super-admins";
import { userChanges } from "@/lib/user-fields";
import { NextRequest, NextResponse } from "next/server";

// Cache the management API token to avoid a round-trip on every request
let _mgmtToken: string | null = null;
let _mgmtTokenExpiry = 0;

async function getMgmtToken(): Promise<string> {
  if (_mgmtToken && Date.now() < _mgmtTokenExpiry) return _mgmtToken;
  const domain = process.env.AUTH0_ISSUER_BASE_URL!;
  const res = await fetch(`${domain}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "client_credentials",
      client_id: process.env.AUTH0_MGMT_CLIENT_ID!,
      client_secret: process.env.AUTH0_MGMT_CLIENT_SECRET!,
      audience: `${domain}/api/v2/`,
    }),
  });
  const data = await res.json();
  _mgmtToken = data.access_token;
  _mgmtTokenExpiry = Date.now() + (data.expires_in - 60) * 1000;
  return _mgmtToken!;
}

// Change a user: { name?, email?, picture? }, and for a super admin also { password?,
// blocked? }. A blocked person can't log in and keeps everything; nobody blocks themselves,
// and nobody is emailed. The email of someone with an admin role is a super admin's to change,
// one's own is somebody else's: with our own login service a new address ends every login.
export async function PATCH(req: NextRequest) {
  const caller = await requireSection("general");
  if (caller instanceof NextResponse) return caller;
  // Extract ID from URL directly — avoids any params-decoding ambiguity
  const segments = new URL(req.url).pathname.split("/");
  const userId = decodeURIComponent(segments[segments.length - 1]);
  const parsed = userChanges(await req.json().catch(() => null));
  if (!parsed.ok) return refuse(parsed.error, 400);
  const payload = parsed.fields;

  const self = userId === (await getCurrentUserId());
  if (!isSuperAdmin(caller) && ("password" in payload || "blocked" in payload)) {
    return refuse("Only a super admin can set a password or block a user.");
  }
  if ("email" in payload && (self || !isSuperAdmin(caller))) {
    try {
      // The edit form always sends the address: an unchanged one is no change.
      const current = (await getMgmtClient().users.get(userId)) as { email?: string };
      if (current.email === payload.email) delete payload.email;
      else if (self) return refuse("You can't change your own email. Another super admin has to do it.");
      else if (await isAdminUser(userId)) return refuse("Only a super admin can change the email of someone with an admin role.");
    } catch (err) {
      return auth0Failure(err, "Failed to update");
    }
  }
  if (payload.blocked === true && self) return refuse("You can't block yourself.", 400);
  if (Object.keys(payload).length === 0) return NextResponse.json({ ok: true });

  if (payload.blocked !== true) return save(userId, payload);
  try {
    return await keepSuperAdmin(userId, (signal) => save(userId, payload, signal));
  } catch (err) {
    return auth0Failure(err, "Failed to update");
  }
}

async function save(userId: string, payload: object, signal?: AbortSignal): Promise<NextResponse> {
  const domain = process.env.AUTH0_ISSUER_BASE_URL!;
  const token = await getMgmtToken();
  const res = await fetch(`${domain}/api/v2/users/${encodeURIComponent(userId)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, ...(await actingHeaders(auth0)) },
    body: JSON.stringify(payload),
    signal,
  });

  if (!res.ok) {
    return auth0Failure({ statusCode: res.status, body: await res.json().catch(() => ({})) }, "Failed to update");
  }
  invalidateAuth0Cache();
  return NextResponse.json({ ok: true });
}

// Delete a user, with { purge: true } their AI usage, limit and conversations too.
// Someone with an admin role can only be deleted by a super admin, nobody can delete themselves,
// and the last super admin stays.
export async function DELETE(req: NextRequest) {
  const caller = await requireSection("general");
  if (caller instanceof NextResponse) return caller;
  const { purge } = await req.json().catch(() => ({ purge: false }));
  const segments = new URL(req.url).pathname.split("/");
  const userId = decodeURIComponent(segments[segments.length - 1]);
  if (userId === (await getCurrentUserId())) return refuse("You can't delete your own account.", 400);

  if (!isSuperAdmin(caller)) {
    try {
      if (await isAdminUser(userId)) return refuse("Only a super admin can delete someone with an admin role.");
    } catch (err) {
      return auth0Failure(err, "Failed to delete");
    }
  }

  // The AI data lives in the chat app's database. Check that it can be deleted before the
  // user is gone: afterwards there is no page left to ask for the purge again.
  if (purge) {
    try {
      await assertChatPurgeable();
    } catch (err) {
      if (err instanceof ChatUnavailable) {
        return NextResponse.json({ ...CHAT_UNAVAILABLE, error: "The chat app's data cannot be deleted right now. Nothing was deleted." }, { status: 503 });
      }
      throw err;
    }
  }

  try {
    const refused = await keepSuperAdmin(userId, async (abortSignal) => {
      await getMgmtClient().users.delete(userId, { headers: await actingHeaders(auth0), abortSignal });
      return null;
    });
    if (refused) return refused;
  } catch (err) {
    return auth0Failure(err, "Failed to delete");
  }
  invalidateAuth0Cache();

  if (purge) await purgeChatUser(userId);

  return NextResponse.json({ ok: true });
}
