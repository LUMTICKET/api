import { NextRequest, NextResponse } from "next/server";
import { eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { users, userPlatformRoles } from "@/drizzle/schema";
import { createPlatformAudit, getPlatformUser } from "@/lib/admin";
import { ensureOperationalSchema } from "@/lib/ensure-schema";

export async function DELETE(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const url = new URL(req.url);
    const idParam = url.searchParams.get("id");
    const emailParam = url.searchParams.get("email");

    let targetId: number | null = null;
    if (idParam) {
      targetId = Number(idParam);
    } else if (emailParam) {
      const [found] = await db
        .select({ id: users.id })
        .from(users)
        .where(sql`lower(${users.email}) = ${emailParam.trim().toLowerCase()}`)
        .limit(1);
      targetId = found?.id ?? null;
    }

    if (!targetId || !Number.isFinite(targetId)) {
      return NextResponse.json({ error: "admin id or email is required" }, { status: 400 });
    }
    if (targetId === user.id) {
      return NextResponse.json({ error: "You cannot delete your own account" }, { status: 400 });
    }

    await db.delete(userPlatformRoles).where(eq(userPlatformRoles.userId, targetId));
    await db.delete(users).where(eq(users.id, targetId));

    await createPlatformAudit(user.email ?? `user-${user.id}`, "Deleted administrator", `platform/${emailParam ?? targetId}`);
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("Delete administrator error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}