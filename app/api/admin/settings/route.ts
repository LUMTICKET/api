import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { platformSettings } from "@/drizzle/schema";
import { createPlatformAudit, getPlatformUser } from "@/lib/admin";
import { ensureOperationalSchema } from "@/lib/ensure-schema";

async function readSettings() {
  let [row] = await db.select().from(platformSettings).where(eq(platformSettings.id, 1)).limit(1);
  if (!row) {
    [row] = await db.insert(platformSettings).values({ id: 1 }).returning();
  }
  return {
    platformName: row.platformName,
    supportPhone: row.supportPhone ?? "",
    supportEmail: row.supportEmail ?? "",
    defaultCommission: Number(row.defaultCommission),
    requireProviderVerification: row.requireProviderVerification,
    allowGuestCheckout: row.allowGuestCheckout,
    updatedAt: row.updatedAt,
  };
}

/**
 * System settings (admin System settings screen).
 * GET /api/admin/settings — the platform settings row.
 * PUT /api/admin/settings — { platformName?, supportPhone?, supportEmail?,
 *   defaultCommission?, requireProviderVerification?, allowGuestCheckout? }.
 */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    return NextResponse.json({ settings: await readSettings() });
  } catch (err) {
    console.error("Get platform settings error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function PUT(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const body = await req.json();
    const patch: Partial<typeof platformSettings.$inferInsert> = { updatedAt: new Date() };

    if (body.platformName !== undefined) {
      const name = String(body.platformName).trim();
      if (!name) return NextResponse.json({ error: "platformName cannot be empty" }, { status: 400 });
      patch.platformName = name;
    }
    if (body.supportPhone !== undefined) patch.supportPhone = String(body.supportPhone).trim() || null;
    if (body.supportEmail !== undefined) patch.supportEmail = String(body.supportEmail).trim().toLowerCase() || null;
    if (body.defaultCommission !== undefined) {
      const rate = Number(body.defaultCommission);
      if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
        return NextResponse.json({ error: "defaultCommission must be between 0 and 100" }, { status: 400 });
      }
      patch.defaultCommission = rate.toFixed(2);
    }
    if (body.requireProviderVerification !== undefined) {
      patch.requireProviderVerification = Boolean(body.requireProviderVerification);
    }
    if (body.allowGuestCheckout !== undefined) {
      patch.allowGuestCheckout = Boolean(body.allowGuestCheckout);
    }

    await readSettings(); // makes sure the row exists
    await db.update(platformSettings).set(patch).where(eq(platformSettings.id, 1));

    await createPlatformAudit(user.email ?? `user-${user.id}`, "Updated system settings", "settings");

    return NextResponse.json({ settings: await readSettings() });
  } catch (err) {
    console.error("Update platform settings error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
