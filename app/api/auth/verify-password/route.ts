import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { users } from "@/drizzle/schema";
import { eq } from "drizzle-orm";
import { validateSessionToken } from "@/lib/auth";
import { comparePassword } from "@/lib/auth";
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
    const password = String(body?.password ?? "").trim();
    if (!password) return NextResponse.json({ ok: false }, { status: 400 });

    const rows = await db.select().from(users).where(eq(users.id, decoded.userId)).limit(1);
    const user = rows[0];
    if (!user || !user.password) return NextResponse.json({ ok: false }, { status: 404 });

    const ok = await comparePassword(password, user.password);
    return NextResponse.json({ ok });
  } catch (err) {
    console.error("Verify password error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}