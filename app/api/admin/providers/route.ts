import { NextRequest, NextResponse } from "next/server";
import { eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { businessProfiles } from "@/drizzle/schema";
import { createPlatformAudit, getPlatformUser } from "@/lib/admin";
import { ensureOperationalSchema } from "@/lib/ensure-schema";
import { parseId } from "@/lib/ownership";
import { providerStatusLabel, providerTypeLabel, serviceLabel } from "@/lib/admin-labels";

const statuses = ["active", "suspended"] as const;

/**
 * Provider management (admin Provider management screen).
 * GET  /api/admin/providers — business profiles with owner, type, service and status.
 * PATCH /api/admin/providers?id=<profileId> — { accountStatus } suspends or reactivates.
 */
export async function GET(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const rows = await db.execute<{
      id: number;
      business_name: string;
      type: string;
      email: string | null;
      phone: string | null;
      country: string | null;
      commission_rate: string | null;
      is_verified: boolean;
      account_status: string;
      created_at: string | Date;
      owner_name: string | null;
      business_type_name: string | null;
    }>(sql`
      SELECT bp."id", bp."business_name", bp."type", bp."email", bp."phone", bp."country",
        bp."commission_rate", bp."is_verified", bp."account_status", bp."created_at",
        u."name" AS owner_name,
        COALESCE(bt."name", wt."name") AS business_type_name
      FROM "business_profiles" bp
      LEFT JOIN "users" u ON u."id" = bp."user_id"
      LEFT JOIN "business_types" bt ON bt."id" = bp."business_type_id"
      LEFT JOIN "business_types" wt ON wt."id" = u."business_type_id"
      ORDER BY bp."created_at" DESC
    `);

    return NextResponse.json({
      providers: rows.map((r) => ({
        id: r.id,
        businessName: r.business_name,
        ownerName: r.owner_name ?? "",
        type: providerTypeLabel(r.type),
        rawType: r.type,
        services: serviceLabel(r.business_type_name),
        email: r.email ?? "",
        phone: r.phone ?? "",
        country: r.country ?? "",
        commissionRate: r.commission_rate === null ? null : Number(r.commission_rate),
        isVerified: r.is_verified,
        accountStatus: r.account_status,
        status: providerStatusLabel(r.is_verified, r.account_status),
        createdAt: r.created_at,
      })),
    });
  } catch (err) {
    console.error("List providers error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest) {
  try {
    await ensureOperationalSchema();
    const user = await getPlatformUser(req);
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const id = parseId(new URL(req.url).searchParams.get("id") ?? "");
    if (!id) return NextResponse.json({ error: "id query param required" }, { status: 400 });

    const body = await req.json();
    const accountStatus = body.accountStatus;
    if (!statuses.includes(accountStatus)) {
      return NextResponse.json({ error: "accountStatus must be active or suspended" }, { status: 400 });
    }

    const [profile] = await db.select().from(businessProfiles).where(eq(businessProfiles.id, id)).limit(1);
    if (!profile) return NextResponse.json({ error: "Provider not found" }, { status: 404 });

    const [updated] = await db
      .update(businessProfiles)
      .set({ accountStatus, updatedAt: new Date() })
      .where(eq(businessProfiles.id, id))
      .returning();

    await createPlatformAudit(
      user.email ?? `user-${user.id}`,
      accountStatus === "suspended" ? "Suspended account" : "Reactivated account",
      `business-profile/${id}`
    );

    return NextResponse.json(updated);
  } catch (err) {
    console.error("Update provider status error:", err);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  }
}
