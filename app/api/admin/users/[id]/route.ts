import { assertChatPurgeable, CHAT_UNAVAILABLE, ChatUnavailable, purgeChatUser } from "@/lib/chat-db";
import { getMgmtClient } from "@/lib/mgmt";
import { invalidateAuth0Cache } from "@/lib/auth0-cache";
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

export async function PATCH(req: NextRequest) {
  // Extract ID from URL directly — avoids any params-decoding ambiguity
  const segments = new URL(req.url).pathname.split("/");
  const userId = decodeURIComponent(segments[segments.length - 1]);
  const payload = await req.json();

  const domain = process.env.AUTH0_ISSUER_BASE_URL!;
  const token = await getMgmtToken();
  const res = await fetch(`${domain}/api/v2/users/${encodeURIComponent(userId)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    return NextResponse.json({ error: err.message ?? "Failed to update" }, { status: res.status });
  }
  invalidateAuth0Cache();
  return NextResponse.json({ ok: true });
}

export async function DELETE(req: NextRequest) {
  const { purge } = await req.json().catch(() => ({ purge: false }));
  const segments = new URL(req.url).pathname.split("/");
  const userId = decodeURIComponent(segments[segments.length - 1]);
  const mgmt = getMgmtClient();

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

  await mgmt.users.delete(userId);
  invalidateAuth0Cache();

  if (purge) await purgeChatUser(userId);

  return NextResponse.json({ ok: true });
}
