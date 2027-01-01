import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { users } from "@/drizzle/schema";
import { eq } from "drizzle-orm";
import { validateSessionToken } from "@/lib/auth";
import { comparePassword, hashPassword, isStrongEnoughPassword } from "@/lib/auth";
import { ensureAuthSchema } from "@/lib/ensure-auth-schema";

export async function POST(req: NextRequest) {
  try {
    await ensureAuthSchema();
    const authHeader = req.headers.get("authorization");
    const token = authHeader?.replace("Bearer ", "");
    if (!token) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const decoded = await validateSessionToken(token);
    if (!decoded) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const body = await req.json().catch(() => null);
    const currentPassword = String(body?.currentPassword ?? body?.current ?? "").trim();
    const newPassword = String(body?.newPassword ?? body?.password ?? "").trim();

    if (!currentPassword) {
      return NextResponse.json({ error: "Enter your current password." }, { status: 400 });
    }
    if (!isStrongEnoughPassword(newPassword)) {
      return NextResponse.json({ error: "Your new password must be at least 8 characters." }, { status: 400 });
    }

    const user = await (async () => {
      const rows = await db.select().from(users).where(eq(users.id, decoded.userId)).limit(1);
      return rows[0] ?? null;
    })();

    if (!user || !user.password) {
      return NextResponse.json({ error: "Account not found." }, { status: 404 });
    }

    const ok = await comparePassword(currentPassword, user.password);
    if (!ok) {
      return NextResponse.json({ error: "Current password is incorrect." }, { status: 400 });
    }

    const hash = await hashPassword(newPassword);
    await db.update(users).set({ password: hash, updatedAt: new Date() }).where(eq(users.id, decoded.userId));

    return NextResponse.json({ success: true });
  } catch (err) {
    console.error("Change password error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}