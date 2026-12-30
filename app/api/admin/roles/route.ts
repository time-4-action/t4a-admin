import { actingHeaders } from "@/lib/acting-token";
import { auth0 } from "@/lib/auth";
import { getMgmtClient } from "@/lib/mgmt";
import { listAllRoles } from "@/lib/auth0-mgmt";
import { invalidateAuth0Cache } from "@/lib/auth0-cache";
import { isDevRole } from "@/lib/ai-role";
import { auth0Failure, refuse, requireSection, roleChangeRefused } from "@/lib/route-guard";
import { NextRequest, NextResponse } from "next/server";

export async function GET() {
  const caller = await requireSection("access");
  if (caller instanceof NextResponse) return caller;
  try {
    const roles = (await listAllRoles())
      .filter((r: any) => !isDevRole(r.name))
      .map((r: any) => ({ id: r.id, name: r.name, description: r.description ?? "" }));
    return NextResponse.json(roles);
  } catch (err: any) {
    console.error("[GET /api/admin/roles]", err);
    return NextResponse.json({ error: err?.message ?? "Failed to fetch roles" }, { status: 500 });
  }
}

// Create a role. A name that opens an admin section is a super admin's to use.
export async function POST(req: NextRequest) {
  const caller = await requireSection("access");
  if (caller instanceof NextResponse) return caller;
  try {
    const { name, description } = await req.json();
    if (typeof name !== "string" || !name.trim()) return NextResponse.json({ error: "Name required" }, { status: 400 });
    if (isDevRole(name.trim())) return NextResponse.json({ error: "This role name is reserved." }, { status: 400 });
    const refused = roleChangeRefused(caller, name);
    if (refused) return refuse(refused);
    const mgmt = getMgmtClient();
    const data = await mgmt.roles.create({ name: name.trim(), description: description?.trim() ?? "" }, { headers: await actingHeaders(auth0) });
    invalidateAuth0Cache();
    return NextResponse.json({ id: (data as any).id, name: (data as any).name, description: (data as any).description ?? "" }, { status: 201 });
  } catch (err: any) {
    console.error("[POST /api/admin/roles]", err);
    return auth0Failure(err, "Failed to create role");
  }
}
