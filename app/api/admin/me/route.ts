import { NextRequest, NextResponse } from "next/server";
import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { platformRoles } from "@/drizzle/schema";
import { getPlatformUser } from "@/lib/admin";
import { ensureOperationalSchema } from "@/lib/ensure-schema";

export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const rows = await db.execute<{ tabs: string[] | null }>(sql`
      SELECT r.tabs
      FROM platform_roles r
      JOIN admin_lumticket a ON a.role_id = r.id
      WHERE lower(a.email) = ${String(user.email ?? "").toLowerCase()}
    `);
    if (rows.length === 0) {
      const rows2 = await db.execute<{ tabs: string[] | null }>(sql`
        SELECT r.tabs
        FROM platform_roles r
        JOIN user_platform_roles upr ON upr.role_id = r.id
        WHERE upr.user_id = ${user.id}
      `);
      rows.push(...rows2);
    }

    let allowedTabs: string[] | null = null;
    if (rows.length > 0) {
      const tabs = rows.map((r) => r.tabs).filter((t): t is string[] => Array.isArray(t));
      if (tabs.length > 0) {
        allowedTabs = Array.from(new Set(tabs.flat()));
      }
    }

    return NextResponse.json({ user: { id: user.id, email: user.email, name: user.name }, allowedTabs });
  } catch (err) {
    console.error("Get admin me error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
