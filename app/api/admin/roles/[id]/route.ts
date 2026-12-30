import { getMgmtClient } from "@/lib/mgmt";
import { invalidateAuth0Cache } from "@/lib/auth0-cache";
import { isDevRole } from "@/lib/ai-role";
import { isSuperAdmin } from "@/lib/access";
import { refuse, requireSection, roleChangeRefused } from "@/lib/route-guard";
import { NextRequest, NextResponse } from "next/server";

export async function DELETE(_: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const caller = await requireSection("access");
  if (caller instanceof NextResponse) return caller;
  try {
    const { id } = await params;
    const mgmt = getMgmtClient();
    const roleId = decodeURIComponent(id);
    const role = await mgmt.roles.get(roleId);
    if (isDevRole((role as any).name)) {
      return NextResponse.json({ error: "This role cannot be modified." }, { status: 403 });
    }
    const refused = roleChangeRefused(caller, (role as any).name ?? "");
    if (refused) return refuse(refused);
    if (isSuperAdmin([(role as any).name])) return refuse("The super admin role can't be deleted.", 400);
    await mgmt.roles.delete(roleId);
    invalidateAuth0Cache();
    return NextResponse.json({ ok: true });
  } catch (err: any) {
    console.error("[DELETE /api/admin/roles]", err);
    const status = err?.statusCode ?? 500;
    return NextResponse.json({ error: err?.body?.message ?? err?.message ?? "Failed to delete role" }, { status });
  }
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const caller = await requireSection("access");
  if (caller instanceof NextResponse) return caller;
  try {
    const { id } = await params;
    const { name: rawName, description } = await req.json();
    if (rawName !== undefined && (typeof rawName !== "string" || !rawName.trim())) return refuse("Name required", 400);
    const name: string | undefined = rawName?.trim();
    const mgmt = getMgmtClient();
    const roleId = decodeURIComponent(id);
    const role = await mgmt.roles.get(roleId);
    if (isDevRole((role as any).name)) {
      return NextResponse.json({ error: "This role cannot be modified." }, { status: 403 });
    }
    if (name && isDevRole(name)) {
      return NextResponse.json({ error: "This role name is reserved." }, { status: 400 });
    }
    const refused = roleChangeRefused(caller, (role as any).name ?? "") ?? (name ? roleChangeRefused(caller, name) : null);
    if (refused) return refuse(refused);
    if (name && isSuperAdmin([(role as any).name]) && !isSuperAdmin([name])) return refuse("The super admin role can't be renamed.", 400);
    const data = await mgmt.roles.update(roleId, { name, description });
    invalidateAuth0Cache();
    return NextResponse.json({ id: (data as any).id, name: (data as any).name, description: (data as any).description ?? "" });
  } catch (err: any) {
    console.error("[PATCH /api/admin/roles]", err);
    const status = err?.statusCode ?? 500;
    return NextResponse.json({ error: err?.body?.message ?? err?.message ?? "Failed to update role" }, { status });
  }
}
